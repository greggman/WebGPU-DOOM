// WebGPU implementation of the Renderer seam. Owns device/context, the four
// passes (world, sky, sprites, HUD), palette/colormap textures, screen-melt,
// automap, optional upscaled texture atlases, and optional realtime PBR
// normal/ORM/emissive atlases + dynamic lighting uniforms.

import { createPass, writeGlobals } from '../render.js';
import { createSkyPass, writeSkyGlobals } from '../sky.js';
import { createBillboardPass, INSTANCE_STRIDE } from '../billboard.js';
import { createHud2D } from '../hud2d.js';
import { createWipe } from '../wipe.js';
import { createAutomap, automapLumps } from '../automap.js';
import { createPaletteResources } from '../palette.js';
import type { PostProcess } from './postprocess.js';
import { buildTextureArray, type TextureArray } from '../textures.js';
import { createPackRenderer } from './packs.js';
import { HOLIDAY_BANNER_PATCH_NAME, createHolidayBannerPlaceholderPatch } from '../christmas-greeting.js';
import { spriteTextures } from '../things.js';
import { initSpriteDefs } from '../sprites.js';
import { statusBarLumps, weaponSpriteLumps, fontLumps } from '../st_stuff.js';
import { CROSSHAIR_PATCH_NAME, createCrosshairPatch } from '../crosshair.js';
import { STBAR_SIDE_NAME, createStbarSidePatch } from '../stbar_side.js';
import { menuLumps } from '../m_menu.js';
import { wiLumps } from '../wi_stuff.js';
import { finaleLumps, finaleFlats } from '../f_finale.js';
import { borderLumps, borderFlats } from '../viewborder.js';
import { allThinkers } from '../p_tick.js';
import type { Wad } from '../wad.js';
import type { LevelGeometry } from '../level.js';
import type { Renderer, AutomapControl } from '../renderer.js';

// Second render target for post-processing: geometric normal (xyz) + linear view
// depth (w). Only allocated when a post-process factory is supplied, so the plain
// build never pulls in postprocess.ts or the effect library.
const GBUFFER_FORMAT: GPUTextureFormat = 'rgba16float';
// Clear depth to 0 so regions outside the 3D viewport (e.g. wings beside the
// centered 4:3 STBAR or letterbox bars) read as non-world/UI and are left
// untouched by post-process sky/SSAO effects.
const GBUFFER_CLEAR = { r: 0, g: 0, b: 0, a: 0 };
// A third G-buffer target holding integer per-pixel meta, point-sampled in
// post-process: .rg = uv*65535, .b = mobj type, .a = category|flip<<3|rotation<<4.
// uint (not float) so the ids stay exact and unpack with bit ops.
const GUV_FORMAT: GPUTextureFormat = 'rgba16uint';
const GUV_CLEAR = { r: 0, g: 0, b: 0, a: 0 };

/** Builds the post-process filter. Injected by main-postprocess.ts so the plain
 *  entry (main.ts) tree-shakes the whole effect library out of its bundle. */
export type PostProcessFactory = (device: GPUDevice, format: GPUTextureFormat) => PostProcess;

interface LevelGpu {
  atlas: TextureArray;
  vbo: GPUBuffer;
  vboCapacity: number;
  count: number;
  opaqueCount: number;
  liquidCount: number;
  maskedCount: number;
  skyVbo: GPUBuffer;
  skyVboCapacity: number;
  skyCount: number;
  sectorLightBuf: GPUBuffer;
  texTransBuf: GPUBuffer;
  bindGroup: GPUBindGroup;
  skyBindGroup: GPUBindGroup;
  spriteBindGroup: GPUBindGroup;
  spriteLayer: Map<string, number>;
}

export async function createWebGPUBackend(
  canvas: HTMLCanvasElement,
  wad: Wad,
  opts: { postProcessFactory?: PostProcessFactory } = {},
): Promise<Renderer> {
  if (!navigator.gpu) throw new Error('WebGPU not available in this browser');
  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) throw new Error('no WebGPU adapter');

  // Ask for as many array layers as the adapter exposes (spec min is 256;
  // typical desktop/mobile GPUs expose 2048). Full 4-episode retail/Ultimate
  // DOOM & Freedoom IWADs can need up to ~1080 layers (sprites + map textures).
  const NEEDED_LAYERS = 1080;
  const wantLayers = adapter.limits.maxTextureArrayLayers;
  const device = await adapter.requestDevice({ requiredLimits: { maxTextureArrayLayers: wantLayers } });
  if (device.limits.maxTextureArrayLayers < NEEDED_LAYERS) {
    console.warn(`maxTextureArrayLayers is ${device.limits.maxTextureArrayLayers}; full Ultimate DOOM / retail levels can need up to ${NEEDED_LAYERS}.`);
  }

  const fatal = (msg: string): void => {
    console.error(msg);
    const el = document.createElement('pre');
    el.style.cssText = 'position:fixed;top:0;left:0;right:0;margin:0;padding:8px;z-index:99;' +
      'background:#600;color:#fff;font:12px monospace;white-space:pre-wrap';
    el.textContent = msg;
    document.body.appendChild(el);
  };
  device.lost.then((info) => fatal(`WebGPU DEVICE LOST: ${info.reason} — ${info.message}`));
  device.addEventListener('uncapturederror', (e) => console.error('WebGPU error:', (e as GPUUncapturedErrorEvent).error));

  const context = canvas.getContext('webgpu');
  if (!context) throw new Error('WebGPU canvas context not available');
  const format = navigator.gpu.getPreferredCanvasFormat();
  context.configure({ device, format, alphaMode: 'opaque' });

  const gbf = opts.postProcessFactory ? GBUFFER_FORMAT : undefined;
  const postprocess: PostProcess | null = opts.postProcessFactory ? opts.postProcessFactory(device, format) : null;

  const wipe = createWipe(device, format);
  const automapCtl = createAutomap(device, format, gbf);
  const paletteRes = createPaletteResources(device, wad);
  const { paletteTex, colormapTex } = paletteRes;
  const paletteView = paletteTex.createView();
  const colormapView = colormapTex.createView();
  const pass = createPass(device, format, gbf);
  const skyPass = createSkyPass(device, format, gbf);
  const spritePass = createBillboardPass(device, format, gbf);
  const spriteDefs = initSpriteDefs(wad);
  const sprTex = spriteTextures(wad, spriteDefs);
  const weaponSet = new Set(weaponSpriteLumps());
  const hud = createHud2D(
    device, format, paletteView, colormapView, wad,
    [
      'TITLEPIC', 'CREDIT', 'HELP1', 'HELP2', 'HELP',
      ...statusBarLumps(), ...weaponSpriteLumps(), ...menuLumps(),
      ...fontLumps(), ...wiLumps(), ...finaleLumps(), ...borderLumps(), ...automapLumps(),
    ],
    gbf,
    [...finaleFlats(), ...borderFlats()],
    import.meta.LITE ? [] : [
      { name: CROSSHAIR_PATCH_NAME, img: createCrosshairPatch() },
      { name: STBAR_SIDE_NAME, img: createStbarSidePatch() },
      { name: HOLIDAY_BANNER_PATCH_NAME, img: createHolidayBannerPlaceholderPatch() },
    ],
  );

  // Render Packs (upscaled / PBR / Christmas). The lite build has none of them.
  const packs = import.meta.LITE ? null : createPackRenderer({
    device, format, gbf, hud, sprTex, weaponSet,
    onBindingsChanged: () => { if (gpu) rebuildLevelBindGroups(gpu); },
  });

  function rebuildLevelBindGroups(cur: LevelGpu): void {
    cur.bindGroup = device.createBindGroup({
      layout: pass.layout,
      entries: [
        { binding: 0, resource: { buffer: pass.globals } },
        { binding: 1, resource: paletteView },
        { binding: 2, resource: colormapView },
        { binding: 3, resource: cur.atlas.texture.createView() },
        { binding: 4, resource: { buffer: cur.atlas.sizes } },
        { binding: 5, resource: { buffer: cur.sectorLightBuf } },
        { binding: 6, resource: { buffer: cur.texTransBuf } },
        ...(packs?.worldEntries() ?? []),
      ],
    });
    cur.skyBindGroup = device.createBindGroup({
      layout: skyPass.layout,
      entries: [
        { binding: 0, resource: { buffer: skyPass.globals } },
        { binding: 1, resource: paletteView },
        { binding: 2, resource: cur.atlas.texture.createView() },
        { binding: 3, resource: { buffer: cur.atlas.sizes } },
        ...(packs?.skyEntries() ?? []),
      ],
    });
    cur.spriteBindGroup = device.createBindGroup({
      layout: spritePass.layout,
      entries: [
        { binding: 0, resource: { buffer: pass.globals } },
        { binding: 1, resource: paletteView },
        { binding: 2, resource: colormapView },
        { binding: 3, resource: cur.atlas.texture.createView() },
        { binding: 4, resource: { buffer: cur.atlas.sizes } },
        { binding: 5, resource: { buffer: spritePass.camera } },
        ...(packs?.spriteEntries() ?? []),
      ],
    });
  }

  const MAX_SPRITES = 1024;
  const instanceBuf = device.createBuffer({
    label: 'sprite-instances', size: MAX_SPRITES * INSTANCE_STRIDE,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  const camScratch = new ArrayBuffer(16);
  const camF32 = new Float32Array(camScratch, 0, 3);
  const camU32 = new Uint32Array(camScratch, 12, 1);

  let depth: GPUTexture | null = null;
  let depthView: GPUTextureView | null = null;
  let fuzzBg: GPUTexture | null = null;
  let fuzzBgBindGroup: GPUBindGroup | null = null;
  let gColor: GPUTexture | null = null;   // post-process only
  let gNd: GPUTexture | null = null;      // post-process only: normal.xyz, depth.w
  let gUV: GPUTexture | null = null;      // post-process only: surface uv.xy
  let gColorView: GPUTextureView | null = null;
  let gNdView: GPUTextureView | null = null;
  let gUVView: GPUTextureView | null = null;
  let width = 0, height = 0;
  let vpX = 0, vpY = 0, vpW = 1, vpH = 1;
  let gpu: LevelGpu | null = null;
  let enc: GPUCommandEncoder | null = null;
  let rp: GPURenderPassEncoder | null = null;
  const useDepthPrepass = true;

  function resize(): void {
    const dpr = Math.min(window.devicePixelRatio, 2);
    width = canvas.width = Math.max(1, Math.floor(canvas.clientWidth * dpr));
    height = canvas.height = Math.max(1, Math.floor(canvas.clientHeight * dpr));
    depth?.destroy();
    depth = device.createTexture({ size: [width, height], format: 'depth24plus', usage: GPUTextureUsage.RENDER_ATTACHMENT });
    depthView = depth.createView();
    fuzzBg?.destroy();
    fuzzBg = device.createTexture({
      label: 'fuzz-bg',
      size: [width, height],
      format,
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    fuzzBgBindGroup = device.createBindGroup({
      layout: spritePass.fuzzLayout,
      entries: [{ binding: 0, resource: fuzzBg.createView() }],
    });
    wipe.resize(width, height);
    if (postprocess) {
      gColor?.destroy(); gNd?.destroy(); gUV?.destroy();
      const usage = GPUTextureUsage.RENDER_ATTACHMENT | GPUTextureUsage.TEXTURE_BINDING;
      gColor = device.createTexture({ size: [width, height], format, usage: usage | GPUTextureUsage.COPY_SRC });
      gNd = device.createTexture({ size: [width, height], format: GBUFFER_FORMAT, usage });
      gUV = device.createTexture({ size: [width, height], format: GUV_FORMAT, usage });
      gColorView = gColor.createView();
      gNdView = gNd.createView();
      gUVView = gUV.createView();
      postprocess.setInputs(gColorView, gNdView, gUVView);
    }
  }

  function setLevel(geo: LevelGeometry, sectorCount: number): void {
    if (gpu) {
      gpu.atlas.texture.destroy(); gpu.atlas.sizes.destroy();
      gpu.vbo.destroy(); gpu.skyVbo.destroy(); gpu.sectorLightBuf.destroy(); gpu.texTransBuf.destroy();
    }
    const spriteLayer = new Map<string, number>();
    for (let i = 0; i < sprTex.length; i++) spriteLayer.set(sprTex[i].name, geo.textures.length + i);
    const atlas = buildTextureArray(device, [...geo.textures, ...sprTex]);

    const vboCapacity = Math.max(16, Math.ceil(geo.vertices.byteLength * 1.5));
    const vbo = device.createBuffer({ label: 'level', size: vboCapacity, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    if (geo.vertices.byteLength > 0) device.queue.writeBuffer(vbo, 0, geo.vertices);

    const skyVboCapacity = Math.max(16, Math.ceil(geo.skyVertices.byteLength * 1.5));
    const skyVbo = device.createBuffer({ label: 'level-sky', size: skyVboCapacity, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    if (geo.skyVertices.byteLength > 0) device.queue.writeBuffer(skyVbo, 0, geo.skyVertices);

    const sectorLightBuf = device.createBuffer({ label: 'sector-light', size: Math.max(16, sectorCount * 4), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });

    const texTransData = new Uint32Array(geo.textures.length);
    for (let i = 0; i < texTransData.length; i++) texTransData[i] = i;
    const texTransBuf = device.createBuffer({ label: 'tex-translation', size: Math.max(16, texTransData.byteLength), usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(texTransBuf, 0, texTransData);

    packs?.setLevel(geo);
    gpu = {
      atlas, vbo, vboCapacity, count: geo.count,
      opaqueCount: geo.opaqueCount,
      liquidCount: geo.liquidCount,
      maskedCount: geo.maskedCount,
      skyVbo, skyVboCapacity, skyCount: geo.skyCount,
      sectorLightBuf, texTransBuf,
      bindGroup: null as unknown as GPUBindGroup,
      skyBindGroup: null as unknown as GPUBindGroup,
      spriteBindGroup: null as unknown as GPUBindGroup,
      spriteLayer,
    };
    rebuildLevelBindGroups(gpu);
    console.log(`${geo.count / 3} tris, ${atlas.layerCount} layers, ${allThinkers().length} thinkers`);
  }

  function updateGeometry(geo: LevelGeometry): void {
    if (!gpu) return;
    if (geo.vertices.byteLength > gpu.vboCapacity) {
      gpu.vboCapacity = Math.max(16, Math.ceil(geo.vertices.byteLength * 1.5));
      gpu.vbo.destroy();
      gpu.vbo = device.createBuffer({ label: 'level', size: gpu.vboCapacity, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    }
    if (geo.vertices.byteLength > 0) device.queue.writeBuffer(gpu.vbo, 0, geo.vertices);
    gpu.count = geo.count;
    gpu.opaqueCount = geo.opaqueCount;
    gpu.liquidCount = geo.liquidCount;
    gpu.maskedCount = geo.maskedCount;

    if (geo.skyVertices.byteLength > gpu.skyVboCapacity) {
      gpu.skyVboCapacity = Math.max(16, Math.ceil(geo.skyVertices.byteLength * 1.5));
      gpu.skyVbo.destroy();
      gpu.skyVbo = device.createBuffer({ label: 'level-sky', size: gpu.skyVboCapacity, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    }
    if (geo.skyVertices.byteLength > 0) device.queue.writeBuffer(gpu.skyVbo, 0, geo.skyVertices);
    gpu.skyCount = geo.skyCount;
  }

  const automap: AutomapControl = {
    get active() { return automapCtl.active; },
    get followMode() { return automapCtl.followMode; },
    get grid() { return automapCtl.grid; },
    get bigState() { return automapCtl.bigState; },
    toggle: () => automapCtl.toggle(),
    stop: () => automapCtl.stop(),
    resetLevel: () => automapCtl.resetLevel(),
    setFollowMode: (on) => automapCtl.setFollowMode(on),
    setGrid: (on) => automapCtl.setGrid(on),
    key: (c, down, repeat) => automapCtl.key(c, down, repeat),
    clearHeldKeys: () => automapCtl.clearHeldKeys(),
    panByNdc: (dx, dy) => automapCtl.panByNdc?.(dx, dy),
    zoomByFactor: (f) => automapCtl.zoomByFactor?.(f),
    tick: () => automapCtl.tick(),
    cheatCycle: () => automapCtl.cheatCycle(),
    consumeMessage: () => automapCtl.consumeMessage(),
    prepare: (lines, player, things, aspect, allmap, statusBarVisible, gridOriginX, gridOriginY) =>
      automapCtl.prepare(lines, player, things, aspect, allmap, statusBarVisible, gridOriginX, gridOriginY),
    hudQuads: (patchOf, mapName, statusBarVisible) => automapCtl.hudQuads(patchOf, mapName, statusBarVisible),
  };

  resize();

  let baseVpX = 0, baseVpY = 0, baseVpW = width, baseVpH = height;
  let hudScaleXCur = 1, hudScaleYCur = 1;
  return {
    clipZeroToOne: true,
    patchOf: hud.patchOf,
    get width() { return width; },
    get height() { return height; },
    automap,
    postProcess: postprocess ?? undefined,
    ...(packs && {
      upscaled: packs.upscaled,
      pbr: packs.pbr,
      setPbrLighting: packs.setPbrLighting,
      setChristmasMode: packs.setChristmasMode,
      setHolidayBanner: (bannerCanvas: HTMLCanvasElement | null, nearestFilter = false) =>
        hud.packs?.setHolidayBanner(bannerCanvas, nearestFilter),
      drawChristmasEffects: (...args: Parameters<NonNullable<Renderer['drawChristmasEffects']>>) => {
        if (rp) packs.drawChristmasEffects(rp, { x: vpX, y: vpY, w: vpW, h: vpH }, ...args);
      },
    }),
    spriteLayerOf: (name) => gpu?.spriteLayer.get(name),
    resize,
    setLevel,
    updateGeometry,
    setGamma: (level) => paletteRes.setGamma(level),
    setViewRect(vx, vy, vw, vh) {
      if (!rp || width <= 0 || height <= 0) return;
      const boxW = width * hudScaleXCur;
      const boxH = height * hudScaleYCur;
      const boxX = (width - boxW) * 0.5;
      const boxY = (height - boxH) * 0.5;
      const x0 = Math.max(0, Math.min(width - 1, Math.round(boxX + (vx / 320) * boxW)));
      const y0 = Math.max(0, Math.min(height - 1, Math.round(boxY + (vy / 200) * boxH)));
      const x1 = Math.max(x0 + 1, Math.min(width, Math.round(boxX + ((vx + vw) / 320) * boxW)));
      const y1 = Math.max(y0 + 1, Math.min(height, Math.round(boxY + ((vy + vh) / 200) * boxH)));
      vpX = x0; vpY = y0; vpW = x1 - x0; vpH = y1 - y0;
      rp.setViewport(vpX, vpY, vpW, vpH, 0, 1);
      rp.setScissorRect(vpX, vpY, vpW, vpH);
    },
    resetViewRect() {
      if (!rp || width <= 0 || height <= 0) return;
      vpX = baseVpX; vpY = baseVpY; vpW = baseVpW; vpH = baseVpH;
      rp.setViewport(0, 0, width, height, 0, 1);
      rp.setScissorRect(0, 0, width, height);
    },
    isMelting: () => wipe.melting(),
    requestWipe: () => wipe.request(),
    beginFrame(clearMagenta) {
      enc = device.createCommandEncoder();
      wipe.capture(enc);
      const clearValue = clearMagenta ? { r: 1, g: 0, b: 1, a: 1 } : { r: 0, g: 0, b: 0, a: 1 };
      const colorAttachments: GPURenderPassColorAttachment[] = postprocess
        ? [
            { view: gColorView!, clearValue, loadOp: 'clear', storeOp: 'store' },
            { view: gNdView!, clearValue: GBUFFER_CLEAR, loadOp: 'clear', storeOp: 'store' },
            { view: gUVView!, clearValue: GUV_CLEAR, loadOp: 'clear', storeOp: 'store' },
          ]
        : [{ view: wipe.sceneView(), clearValue, loadOp: 'clear', storeOp: 'store' }];
      rp = enc.beginRenderPass({
        colorAttachments,
        depthStencilAttachment: { view: depthView!, depthClearValue: 1.0, depthLoadOp: 'clear', depthStoreOp: 'store' },
      });
    },
    setViewport(x, y, w, h, hudScaleX, hudScaleY, fuzzTick) {
      vpX = x; vpY = y; vpW = w; vpH = h;
      baseVpX = x; baseVpY = y; baseVpW = w; baseVpH = h;
      hudScaleXCur = hudScaleX; hudScaleYCur = hudScaleY;
      hud.setGlobals(hudScaleX, hudScaleY, fuzzTick);
    },
    hudBeginFrame: () => hud.beginFrame(),
    drawSky(mvp, right, _up, forward, tanHalfX, tanHalfY, skyLayer, paletteRow) {
      writeSkyGlobals(device, skyPass, mvp, right, forward, tanHalfX, tanHalfY, vpX, vpY, vpW, vpH, skyLayer, paletteRow, packs?.upscaledEnabled);
      rp!.setViewport(vpX, vpY, vpW, vpH, 0, 1);
      rp!.setBindGroup(0, gpu!.skyBindGroup);
      if (gpu!.skyCount > 0) {
        rp!.setPipeline(skyPass.polyPipeline);
        rp!.setVertexBuffer(0, gpu!.skyVbo);
        rp!.draw(gpu!.skyCount);
      }
      rp!.setPipeline(skyPass.bgPipeline);
      rp!.draw(3);
    },
    drawWorld(mvp, paletteRow, fixedMap, extralight, sectorLight, texTrans) {
      const pbrPass = packs?.pbrEnabled ? pass.pbr : null;
      const waterPbrOn = Boolean(postprocess?.isWaterPbrEnabled());
      writeGlobals(
        device,
        pass,
        mvp,
        paletteRow,
        fixedMap,
        extralight,
        packs?.upscaledEnabled,
        packs?.pbrEnabled,
        waterPbrOn,
        packs?.christmasMode,
      );
      device.queue.writeBuffer(gpu!.sectorLightBuf, 0, sectorLight);
      device.queue.writeBuffer(gpu!.texTransBuf, 0, texTrans);
      rp!.setViewport(vpX, vpY, vpW, vpH, 0, 1);
      rp!.setBindGroup(0, gpu!.bindGroup);
      rp!.setVertexBuffer(0, gpu!.vbo);

      const { opaqueCount, liquidCount, maskedCount } = gpu!;
      const solidAndLiquid = opaqueCount + liquidCount;
      if (import.meta.LITE || !pbrPass) {
        if (solidAndLiquid > 0) {
          rp!.setPipeline(pass.classicOpaquePipeline);
          rp!.draw(solidAndLiquid, 1, 0, 0);
        }
        if (maskedCount > 0) {
          rp!.setPipeline(pass.classicMaskedPipeline);
          rp!.draw(maskedCount, 1, solidAndLiquid, 0);
        }
      } else {
        const prepass = useDepthPrepass && solidAndLiquid > 0;
        if (prepass) {
          rp!.setPipeline(pbrPass.depthPrepassPipeline);
          rp!.draw(solidAndLiquid, 1, 0, 0);
        }
        const pbrOpaque = prepass ? pbrPass.opaqueEqPipeline : pbrPass.opaquePipeline;
        if (postprocess) {
          if (waterPbrOn) {
            if (opaqueCount > 0) {
              rp!.setPipeline(pbrOpaque);
              rp!.draw(opaqueCount, 1, 0, 0);
            }
            if (liquidCount > 0) {
              // Liquid flats defer to post-process Water/Liquid PBR: write albedo + G-buffer meta only.
              rp!.setPipeline(prepass && pbrPass.classicOpaqueEqPipeline ? pbrPass.classicOpaqueEqPipeline : pass.classicOpaquePipeline);
              rp!.draw(liquidCount, 1, opaqueCount, 0);
            }
          } else if (solidAndLiquid > 0) {
            rp!.setPipeline(pbrOpaque);
            rp!.draw(solidAndLiquid, 1, 0, 0);
          }
        } else {
          if (opaqueCount > 0) {
            rp!.setPipeline(pbrOpaque);
            rp!.draw(opaqueCount, 1, 0, 0);
          }
          if (liquidCount > 0 && pbrPass.liquidPipeline) {
            rp!.setPipeline(prepass && pbrPass.liquidEqPipeline ? pbrPass.liquidEqPipeline : pbrPass.liquidPipeline);
            rp!.draw(liquidCount, 1, opaqueCount, 0);
          }
        }
        if (maskedCount > 0) {
          rp!.setPipeline(pbrPass.maskedPipeline);
          rp!.draw(maskedCount, 1, solidAndLiquid, 0);
        }
      }
    },
    drawSprites(instances, opaqueCount, fuzzCount, cameraRight, fuzzTick) {
      const total = opaqueCount + fuzzCount;
      if (total <= 0) return;
      camF32.set(cameraRight, 0);
      camU32[0] = fuzzTick >>> 0;
      device.queue.writeBuffer(spritePass.camera, 0, camScratch);
      device.queue.writeBuffer(instanceBuf, 0, instances, 0, total * (INSTANCE_STRIDE / 4));
      rp!.setViewport(vpX, vpY, vpW, vpH, 0, 1);
      if (opaqueCount > 0) {
        rp!.setPipeline(!import.meta.LITE && packs?.pbrEnabled ? spritePass.getPbrPipeline() : spritePass.pipeline);
        rp!.setBindGroup(0, gpu!.spriteBindGroup);
        rp!.setVertexBuffer(0, instanceBuf);
        rp!.draw(6, opaqueCount);
      }
      if (fuzzCount > 0) {
        // Snapshot the rendered opaque scene (sky + world + opaque sprites),
        // then draw MF_SHADOW fuzz sprites with depth-write disabled so they
        // refract what is behind them without ever clipping/erasing actors.
        rp!.end();
        const sceneSrc = postprocess ? gColor! : wipe.sceneTexture();
        enc!.copyTextureToTexture({ texture: sceneSrc }, { texture: fuzzBg! }, [width, height]);
        const colorAttachments: GPURenderPassColorAttachment[] = postprocess
          ? [
              { view: gColorView!, loadOp: 'load', storeOp: 'store' },
              { view: gNdView!, loadOp: 'load', storeOp: 'store' },
              { view: gUVView!, loadOp: 'load', storeOp: 'store' },
            ]
          : [{ view: wipe.sceneView(), loadOp: 'load', storeOp: 'store' }];
        rp = enc!.beginRenderPass({
          colorAttachments,
          depthStencilAttachment: { view: depthView!, depthLoadOp: 'load', depthStoreOp: 'store' },
        });
        rp.setViewport(vpX, vpY, vpW, vpH, 0, 1);
        rp.setPipeline(spritePass.fuzzPipeline);
        rp.setBindGroup(0, gpu!.spriteBindGroup);
        rp.setBindGroup(1, fuzzBgBindGroup!);
        rp.setVertexBuffer(0, instanceBuf, opaqueCount * INSTANCE_STRIDE);
        rp.draw(6, fuzzCount);
      }
    },
    drawAutomap: () => {
      rp!.setViewport(vpX, vpY, vpW, vpH, 0, 1);
      automapCtl.draw(rp!);
    },
    drawHud: (quads, paletteRow) => {
      rp!.setViewport(0, 0, width, height, 0, 1);
      hud.draw(rp!, quads, paletteRow);
    },
    present(dtMs) {
      rp!.end();
      if (postprocess) postprocess.render(enc!, wipe.sceneView(), width, height, dtMs);
      wipe.present(enc!, context.getCurrentTexture().createView(), dtMs);
      device.queue.submit([enc!.finish()]);
      rp = null; enc = null;
    },
  };
}
