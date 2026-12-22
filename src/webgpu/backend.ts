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
import {
  ATLAS_MIP_LEVELS,
  createEmptyHdInfo,
  renderAtlasPages,
  UpscaledPackLoader,
  type AssetRequest,
  type PackedAtlasLayout,
  type UpscaledControl,
  type UpscaledStatus,
} from '../upscaled.js';
import {
  DEFAULT_PBR_ORIGINAL_MANIFEST_URL,
  MAX_PBR_LIGHTS,
  PBR_UNIFORM_BYTES,
  PbrPackLoader,
  type PbrAssetRequest,
  type PbrConfig,
  type PbrControl,
  type PbrManifest,
  type PbrStatus,
} from '../pbr.js';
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
import { isLiquidFlat } from '../surfaceid.js';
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

interface PbrGpuSet {
  manifestUrl: string;
  normalTex: GPUTexture;
  ormTex: GPUTexture;
  emiTex: GPUTexture;
  infoData: Float32Array<ArrayBuffer>;
}

interface PbrManifestCache {
  loader: PbrPackLoader;
  spriteSet: PbrGpuSet | null;
  hudSet: PbrGpuSet | null;
  sharedPromise: Promise<boolean> | null;
}

const METALLIC_HUD_PANELS = new Set(['STBAR', 'STARMS', 'STFB0']);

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
  worldTextures: LevelGeometry['textures'];
  skyLayer: number;
  worldHdTex: GPUTexture | null;
  worldHdInfoBuf: GPUBuffer;
  spriteHdInfoBuf: GPUBuffer;
  worldPbr: {
    manifestUrl: string;
    normalTex: GPUTexture;
    ormTex: GPUTexture;
    emiTex: GPUTexture;
  } | null;
  worldPbrInfoBuf: GPUBuffer;
  spritePbrInfoBuf: GPUBuffer;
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
  // typical desktop/mobile GPUs expose 2048). Do not artificially cap at 1024.
  const NEEDED_LAYERS = 600;
  const wantLayers = adapter.limits.maxTextureArrayLayers;
  const device = await adapter.requestDevice({ requiredLimits: { maxTextureArrayLayers: wantLayers } });
  if (device.limits.maxTextureArrayLayers < NEEDED_LAYERS) {
    console.warn(`maxTextureArrayLayers is ${device.limits.maxTextureArrayLayers}; levels need up to 562.`);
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

  const context = canvas.getContext('webgpu')!;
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
    [
      { name: CROSSHAIR_PATCH_NAME, img: createCrosshairPatch() },
      { name: STBAR_SIDE_NAME, img: createStbarSidePatch() },
    ],
  );

  // ---- Shared samplers & dummy fallback textures --------------------------
  const hdSampler = device.createSampler({
    label: 'hd-sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    maxAnisotropy: 4,
    lodMaxClamp: ATLAS_MIP_LEVELS - 1,
  });
  const pbrAttrSampler = device.createSampler({
    label: 'pbr-attr-sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    maxAnisotropy: 1,
    lodMaxClamp: ATLAS_MIP_LEVELS - 1,
  });

  function makeSolidDummyArrayTex(label: string, r: number, g: number, b: number, a: number): GPUTexture {
    const t = device.createTexture({
      label,
      size: [1, 1, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture(
      { texture: t, origin: [0, 0, 0] },
      new Uint8Array([r, g, b, a]),
      { bytesPerRow: 4, rowsPerImage: 1 },
      [1, 1, 1],
    );
    return t;
  }

  const dummyHdTex = makeSolidDummyArrayTex('hd-dummy', 0, 0, 0, 0);
  const dummyPbrNormalTex = makeSolidDummyArrayTex('pbr-nrm-dummy', 128, 128, 255, 255);
  const dummyPbrOrmTex = makeSolidDummyArrayTex('pbr-orm-dummy', 255, 192, 0, 255);
  const dummyPbrEmiTex = makeSolidDummyArrayTex('pbr-emi-dummy', 0, 0, 0, 255);

  const pbrUniformBuf = device.createBuffer({
    label: 'pbr-uniforms',
    size: PBR_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const pbrUniformScratch = new Float32Array(PBR_UNIFORM_BYTES / 4);

  function uploadPackedAtlasTexture(
    label: string,
    layout: PackedAtlasLayout,
    bitmaps: Map<number, ImageBitmap>,
    clearColor?: string,
  ): GPUTexture {
    const pages = renderAtlasPages(layout, bitmaps, ATLAS_MIP_LEVELS, clearColor);
    const tex = device.createTexture({
      label,
      size: [layout.pageSize, layout.pageSize, layout.pageCount],
      mipLevelCount: ATLAS_MIP_LEVELS,
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
    });
    for (let p = 0; p < pages.length; p++) {
      for (let m = 0; m < pages[p].levels.length; m++) {
        const c = pages[p].levels[m];
        device.queue.copyExternalImageToTexture(
          { source: c },
          { texture: tex, origin: [0, 0, p], mipLevel: m },
          [c.width, c.height],
        );
      }
    }
    return tex;
  }

  function makeStorageBuffer(label: string, data: Float32Array<ArrayBuffer>): GPUBuffer {
    const buf = device.createBuffer({
      label,
      size: Math.max(32, data.byteLength),
      usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
    });
    device.queue.writeBuffer(buf, 0, data);
    return buf;
  }

  // ---- Upscaled texture state ---------------------------------------------
  const hdLoader = new UpscaledPackLoader();
  let spriteHdTex: GPUTexture | null = null;
  let spriteHdLayoutInfo: Float32Array<ArrayBuffer> | null = null;
  let hudHdLoaded = false;
  let sharedHdPromise: Promise<boolean> | null = null;

  let upscaledWant = false;
  let upscaledEnabled = false;
  let upscaledStatus: UpscaledStatus = 'off';
  let upscaledSeq = 0;
  const upscaledListeners = new Set<(enabled: boolean, status: UpscaledStatus) => void>();

  // ---- PBR texture & shading state ----------------------------------------
  const pbrCaches = new Map<string, PbrManifestCache>();
  let pbrWant = false;
  let pbrEnabled = false;
  let pbrStatus: PbrStatus = 'off';
  let pbrManifestUrl: string | null = null;
  let pbrSeq = 0;
  const pbrListeners = new Set<(enabled: boolean, status: PbrStatus) => void>();

  let levelGen = 0;

  function getPbrCache(manifestUrl: string): PbrManifestCache {
    let c = pbrCaches.get(manifestUrl);
    if (!c) {
      c = { loader: new PbrPackLoader(manifestUrl), spriteSet: null, hudSet: null, sharedPromise: null };
      pbrCaches.set(manifestUrl, c);
    }
    return c;
  }

  function notifyUpscaled(): void {
    for (const fn of upscaledListeners) fn(upscaledEnabled, upscaledStatus);
  }
  function notifyPbr(): void {
    for (const fn of pbrListeners) fn(pbrEnabled, pbrStatus);
  }

  function buildSpriteInfoForLevel(worldCount: number, spriteInfo: Float32Array<ArrayBuffer> | null): Float32Array<ArrayBuffer> {
    const total = worldCount + sprTex.length;
    const out = createEmptyHdInfo(total);
    if (spriteInfo) {
      out.set(spriteInfo, worldCount * 8);
    }
    return out;
  }

  function rebuildLevelBindGroups(cur: LevelGpu): void {
    const worldView = (cur.worldHdTex ?? dummyHdTex).createView({ dimension: '2d-array' });
    const sprView = (spriteHdTex ?? dummyHdTex).createView({ dimension: '2d-array' });

    const activeSpritePbr = pbrManifestUrl ? getPbrCache(pbrManifestUrl).spriteSet : null;
    const worldPbrNrm = (cur.worldPbr?.normalTex ?? dummyPbrNormalTex).createView({ dimension: '2d-array' });
    const worldPbrOrm = (cur.worldPbr?.ormTex ?? dummyPbrOrmTex).createView({ dimension: '2d-array' });
    const worldPbrEmi = (cur.worldPbr?.emiTex ?? dummyPbrEmiTex).createView({ dimension: '2d-array' });

    const sprPbrNrm = (activeSpritePbr?.normalTex ?? dummyPbrNormalTex).createView({ dimension: '2d-array' });
    const sprPbrOrm = (activeSpritePbr?.ormTex ?? dummyPbrOrmTex).createView({ dimension: '2d-array' });
    const sprPbrEmi = (activeSpritePbr?.emiTex ?? dummyPbrEmiTex).createView({ dimension: '2d-array' });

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
        { binding: 7, resource: worldView },
        { binding: 8, resource: hdSampler },
        { binding: 9, resource: { buffer: cur.worldHdInfoBuf } },
        { binding: 10, resource: worldPbrNrm },
        { binding: 11, resource: worldPbrOrm },
        { binding: 12, resource: worldPbrEmi },
        { binding: 13, resource: { buffer: cur.worldPbrInfoBuf } },
        { binding: 14, resource: { buffer: pbrUniformBuf } },
        { binding: 15, resource: pbrAttrSampler },
      ],
    });
    cur.skyBindGroup = device.createBindGroup({
      layout: skyPass.layout,
      entries: [
        { binding: 0, resource: { buffer: skyPass.globals } },
        { binding: 1, resource: paletteView },
        { binding: 2, resource: cur.atlas.texture.createView() },
        { binding: 3, resource: { buffer: cur.atlas.sizes } },
        { binding: 4, resource: worldView },
        { binding: 5, resource: hdSampler },
        { binding: 6, resource: { buffer: cur.worldHdInfoBuf } },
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
        { binding: 6, resource: sprView },
        { binding: 7, resource: hdSampler },
        { binding: 8, resource: { buffer: cur.spriteHdInfoBuf } },
        { binding: 9, resource: sprPbrNrm },
        { binding: 10, resource: sprPbrOrm },
        { binding: 11, resource: sprPbrEmi },
        { binding: 12, resource: { buffer: cur.spritePbrInfoBuf } },
        { binding: 13, resource: { buffer: pbrUniformBuf } },
        { binding: 14, resource: pbrAttrSampler },
      ],
    });
  }

  async function ensureSharedHdLoaded(): Promise<boolean> {
    if (spriteHdTex && hudHdLoaded) return true;
    if (!sharedHdPromise) {
      sharedHdPromise = (async () => {
        const manifest = await hdLoader.loadManifest();
        if (!manifest) return false;

        const sprReqs: AssetRequest[] = sprTex.map((t, i) => ({
          layer: i,
          category: 'sprites',
          name: t.name,
        }));
        const hudReqs: AssetRequest[] = hud.patchNames.map((name, i) => ({
          layer: i,
          category: weaponSet.has(name) ? 'sprites' : 'hud',
          name,
        }));

        const [sprPacked, hudPacked] = await Promise.all([
          hdLoader.loadAndPack(sprTex.length, sprReqs),
          hdLoader.loadAndPack(hud.patchNames.length, hudReqs),
        ]);
        if (!sprPacked || !hudPacked) return false;
        if (sprPacked.loadedCount === 0 && hudPacked.loadedCount === 0) return false;

        spriteHdTex = uploadPackedAtlasTexture('hd-sprites', sprPacked.layout, sprPacked.bitmaps);
        spriteHdLayoutInfo = sprPacked.layout.infoData;
        const hudHdTex = uploadPackedAtlasTexture('hd-hud', hudPacked.layout, hudPacked.bitmaps);
        hud.setHdAtlas(hudHdTex, hudPacked.layout.infoData);
        hudHdLoaded = true;
        return true;
      })();
    }
    const ok = await sharedHdPromise;
    if (!ok) sharedHdPromise = null;
    return ok;
  }

  async function loadWorldHdForCurrentLevel(gen: number): Promise<boolean> {
    const cur = gpu;
    if (!cur) return true;
    const reqs: AssetRequest[] = cur.worldTextures.map((t, i) => ({
      layer: i,
      category: t.category === 'flats' ? 'flats' : 'walls',
      name: t.name,
      skyWrapX: i === cur.skyLayer,
    }));
    const packed = await hdLoader.loadAndPack(cur.worldTextures.length, reqs);
    if (!packed || gen !== levelGen || gpu !== cur) return false;
    const nextTex = uploadPackedAtlasTexture('hd-world', packed.layout, packed.bitmaps);
    if (gen !== levelGen || gpu !== cur) {
      nextTex.destroy();
      return false;
    }
    cur.worldHdTex?.destroy();
    cur.worldHdInfoBuf.destroy();
    cur.spriteHdInfoBuf.destroy();
    cur.worldHdTex = nextTex;
    cur.worldHdInfoBuf = makeStorageBuffer('hd-world-info', packed.layout.infoData);
    cur.spriteHdInfoBuf = makeStorageBuffer('hd-sprite-info', buildSpriteInfoForLevel(cur.worldTextures.length, spriteHdLayoutInfo));
    rebuildLevelBindGroups(cur);
    return true;
  }

  async function ensureSharedPbrLoaded(manifestUrl: string): Promise<boolean> {
    const cache = getPbrCache(manifestUrl);
    if (cache.spriteSet && cache.hudSet) return true;
    if (!cache.sharedPromise) {
      cache.sharedPromise = (async () => {
        const manifest = await cache.loader.loadManifest();
        if (!manifest) return false;
        const sprReqs: PbrAssetRequest[] = sprTex.map((t, i) => ({
          layer: i,
          category: 'sprites',
          name: t.name,
        }));
        // Only decode & pack HUD patches that actually receive PBR shading (weapons + metallic panels).
        const hudReqs: PbrAssetRequest[] = [];
        for (let i = 0; i < hud.patchNames.length; i++) {
          const name = hud.patchNames[i];
          const isWeapon = weaponSet.has(name);
          if (!isWeapon && !METALLIC_HUD_PANELS.has(name)) continue;
          hudReqs.push({
            layer: i,
            category: isWeapon ? 'sprites' : 'hud',
            name,
            hudShade: true,
          });
        }
        const [sprPacked, hudPacked] = await Promise.all([
          cache.loader.loadAndPack(sprTex.length, sprReqs),
          cache.loader.loadAndPack(hud.patchNames.length, hudReqs),
        ]);
        if (!sprPacked || sprPacked.loadedCount === 0 || !hudPacked) return false;

        cache.spriteSet = {
          manifestUrl,
          normalTex: uploadPackedAtlasTexture('pbr-spr-nrm', sprPacked.layout, sprPacked.normalBitmaps, '#8080ff'),
          ormTex: uploadPackedAtlasTexture('pbr-spr-orm', sprPacked.layout, sprPacked.ormBitmaps, '#ffc000'),
          emiTex: sprPacked.emissiveCount > 0
            ? uploadPackedAtlasTexture('pbr-spr-emi', sprPacked.layout, sprPacked.emissiveBitmaps, '#000000')
            : makeSolidDummyArrayTex('pbr-spr-emi-empty', 0, 0, 0, 255),
          infoData: sprPacked.layout.infoData,
        };
        cache.hudSet = {
          manifestUrl,
          normalTex: uploadPackedAtlasTexture('pbr-hud-nrm', hudPacked.layout, hudPacked.normalBitmaps, '#8080ff'),
          ormTex: uploadPackedAtlasTexture('pbr-hud-orm', hudPacked.layout, hudPacked.ormBitmaps, '#ffc000'),
          emiTex: hudPacked.emissiveCount > 0
            ? uploadPackedAtlasTexture('pbr-hud-emi', hudPacked.layout, hudPacked.emissiveBitmaps, '#000000')
            : makeSolidDummyArrayTex('pbr-hud-emi-empty', 0, 0, 0, 255),
          infoData: hudPacked.layout.infoData,
        };
        return true;
      })();
    }
    const ok = await cache.sharedPromise;
    if (!ok) cache.sharedPromise = null;
    return ok;
  }

  async function loadWorldPbrForCurrentLevel(manifestUrl: string, gen: number): Promise<boolean> {
    const cur = gpu;
    if (!cur) return true;
    const cache = getPbrCache(manifestUrl);
    const reqs: PbrAssetRequest[] = cur.worldTextures.map((t, i) => ({
      layer: i,
      category: t.category === 'flats' ? 'flats' : 'walls',
      name: t.name,
      skyWrapX: i === cur.skyLayer,
      liquid: t.category === 'flats' && isLiquidFlat(t.name),
    }));
    const packed = await cache.loader.loadAndPack(cur.worldTextures.length, reqs);
    if (!packed || packed.loadedCount === 0 || gen !== levelGen || gpu !== cur) return false;

    const normalTex = uploadPackedAtlasTexture('pbr-world-nrm', packed.layout, packed.normalBitmaps, '#8080ff');
    const ormTex = uploadPackedAtlasTexture('pbr-world-orm', packed.layout, packed.ormBitmaps, '#ffc000');
    const emiTex = packed.emissiveCount > 0
      ? uploadPackedAtlasTexture('pbr-world-emi', packed.layout, packed.emissiveBitmaps, '#000000')
      : makeSolidDummyArrayTex('pbr-world-emi-empty', 0, 0, 0, 255);

    if (gen !== levelGen || gpu !== cur) {
      normalTex.destroy();
      ormTex.destroy();
      emiTex.destroy();
      return false;
    }

    if (cur.worldPbr) {
      cur.worldPbr.normalTex.destroy();
      cur.worldPbr.ormTex.destroy();
      cur.worldPbr.emiTex.destroy();
    }
    cur.worldPbrInfoBuf.destroy();
    cur.spritePbrInfoBuf.destroy();

    const infoBuf = makeStorageBuffer('pbr-world-info', packed.layout.infoData);
    cur.worldPbr = { manifestUrl, normalTex, ormTex, emiTex };
    cur.worldPbrInfoBuf = infoBuf;
    cur.spritePbrInfoBuf = makeStorageBuffer(
      'pbr-sprite-info',
      buildSpriteInfoForLevel(cur.worldTextures.length, cache.spriteSet?.infoData ?? null),
    );
    rebuildLevelBindGroups(cur);
    return true;
  }

  const upscaled: UpscaledControl = {
    get enabled() { return upscaledEnabled; },
    get status() { return upscaledStatus; },
    get manifest() { return hdLoader.manifest; },
    async setEnabled(on: boolean): Promise<boolean> {
      const seq = ++upscaledSeq;
      upscaledWant = on;
      if (!on) {
        upscaledEnabled = false;
        upscaledStatus = 'off';
        hud.setUpscaled(false);
        notifyUpscaled();
        return false;
      }
      if (upscaledEnabled && upscaledStatus === 'on' && (!gpu || gpu.worldHdTex)) {
        return true;
      }
      upscaledStatus = 'loading';
      notifyUpscaled();
      const sharedOk = await ensureSharedHdLoaded();
      if (seq !== upscaledSeq || !upscaledWant) return false;
      if (!sharedOk) {
        upscaledEnabled = false;
        upscaledStatus = 'error';
        hud.setUpscaled(false);
        notifyUpscaled();
        return false;
      }
      if (gpu && !gpu.worldHdTex) {
        await loadWorldHdForCurrentLevel(levelGen);
      }
      if (seq !== upscaledSeq || !upscaledWant) return false;
      upscaledEnabled = true;
      upscaledStatus = 'on';
      hud.setUpscaled(true);
      notifyUpscaled();
      return true;
    },
    toggle(): Promise<boolean> {
      return this.setEnabled(!upscaledWant);
    },
    onChange(listener) {
      upscaledListeners.add(listener);
      return () => { upscaledListeners.delete(listener); };
    },
  };

  const pbr: PbrControl = {
    get enabled() { return pbrEnabled; },
    get status() { return pbrStatus; },
    get activeManifestUrl() { return pbrManifestUrl; },
    get manifest(): PbrManifest | null {
      return pbrManifestUrl ? getPbrCache(pbrManifestUrl).loader.manifest : null;
    },
    async setConfig(cfg: PbrConfig): Promise<boolean> {
      const seq = ++pbrSeq;
      pbrWant = cfg.enabled;
      if (!cfg.enabled) {
        pbrEnabled = false;
        pbrStatus = 'off';
        hud.setPbr(false);
        notifyPbr();
        return true;
      }

      const url = cfg.manifestUrl ?? DEFAULT_PBR_ORIGINAL_MANIFEST_URL;
      const prevUrl = pbrManifestUrl;
      pbrManifestUrl = url;

      if (pbrEnabled && pbrStatus === 'on' && prevUrl === url && (!gpu || gpu.worldPbr?.manifestUrl === url)) {
        return true;
      }

      pbrStatus = 'loading';
      notifyPbr();

      const sharedOk = await ensureSharedPbrLoaded(url);
      if (seq !== pbrSeq || !pbrWant) return false;
      if (!sharedOk) {
        pbrEnabled = false;
        pbrStatus = 'error';
        hud.setPbr(false);
        notifyPbr();
        return false;
      }

      if (gpu && gpu.worldPbr?.manifestUrl !== url) {
        const worldOk = await loadWorldPbrForCurrentLevel(url, levelGen);
        if (seq !== pbrSeq || !pbrWant) return false;
        if (!worldOk) {
          pbrEnabled = false;
          pbrStatus = 'error';
          hud.setPbr(false);
          notifyPbr();
          return false;
        }
      } else if (gpu) {
        gpu.spritePbrInfoBuf.destroy();
        gpu.spritePbrInfoBuf = makeStorageBuffer(
          'pbr-sprite-info',
          buildSpriteInfoForLevel(gpu.worldTextures.length, getPbrCache(url).spriteSet?.infoData ?? null),
        );
        rebuildLevelBindGroups(gpu);
      }

      const hudSet = getPbrCache(url).hudSet;
      if (hudSet) {
        hud.setPbrAtlas(hudSet.normalTex, hudSet.ormTex, hudSet.emiTex, hudSet.infoData);
      }
      pbrEnabled = true;
      pbrStatus = 'on';
      hud.setPbr(true);
      notifyPbr();
      return true;
    },
    onChange(listener) {
      pbrListeners.add(listener);
      return () => { pbrListeners.delete(listener); };
    },
  };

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
    levelGen++;
    if (gpu) {
      gpu.atlas.texture.destroy(); gpu.atlas.sizes.destroy();
      gpu.vbo.destroy(); gpu.skyVbo.destroy(); gpu.sectorLightBuf.destroy(); gpu.texTransBuf.destroy();
      gpu.worldHdTex?.destroy(); gpu.worldHdInfoBuf.destroy(); gpu.spriteHdInfoBuf.destroy();
      if (gpu.worldPbr) {
        gpu.worldPbr.normalTex.destroy();
        gpu.worldPbr.ormTex.destroy();
        gpu.worldPbr.emiTex.destroy();
      }
      gpu.worldPbrInfoBuf.destroy();
      gpu.spritePbrInfoBuf.destroy();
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

    const worldHdInfoBuf = makeStorageBuffer('hd-world-info', createEmptyHdInfo(geo.textures.length));
    const spriteHdInfoBuf = makeStorageBuffer('hd-sprite-info', buildSpriteInfoForLevel(geo.textures.length, spriteHdLayoutInfo));

    const activeSprPbrInfo = pbrManifestUrl ? (getPbrCache(pbrManifestUrl).spriteSet?.infoData ?? null) : null;
    const worldPbrInfoBuf = makeStorageBuffer('pbr-world-info', createEmptyHdInfo(geo.textures.length));
    const spritePbrInfoBuf = makeStorageBuffer('pbr-sprite-info', buildSpriteInfoForLevel(geo.textures.length, activeSprPbrInfo));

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
      worldTextures: geo.textures,
      skyLayer: geo.skyLayer,
      worldHdTex: null,
      worldHdInfoBuf,
      spriteHdInfoBuf,
      worldPbr: null,
      worldPbrInfoBuf,
      spritePbrInfoBuf,
    };
    rebuildLevelBindGroups(gpu);
    if (upscaledWant) {
      const gen = levelGen;
      void ensureSharedHdLoaded().then((ok) => {
        if (ok && upscaledWant && gen === levelGen) void loadWorldHdForCurrentLevel(gen);
      });
    }
    if (pbrWant && pbrManifestUrl) {
      const gen = levelGen;
      const url = pbrManifestUrl;
      void ensureSharedPbrLoaded(url).then((ok) => {
        if (ok && pbrWant && pbrManifestUrl === url && gen === levelGen) {
          void loadWorldPbrForCurrentLevel(url, gen);
        }
      });
    }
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
    toggle: () => automapCtl.toggle(),
    stop: () => automapCtl.stop(),
    resetLevel: () => automapCtl.resetLevel(),
    setFollowMode: (on) => automapCtl.setFollowMode(on),
    setGrid: (on) => automapCtl.setGrid(on),
    key: (c, down, repeat) => automapCtl.key(c, down, repeat),
    clearHeldKeys: () => automapCtl.clearHeldKeys(),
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
    upscaled,
    pbr,
    setPbrLighting(camPos, lightPosRad, lightColInt, lightCount, timeSec, yawRad = 0, playerLight = 0.8, extraLight = 0) {
      if (!pbrEnabled) {
        hud.setPbr(false);
        return;
      }
      pbrUniformScratch[0] = camPos[0];
      pbrUniformScratch[1] = camPos[1];
      pbrUniformScratch[2] = camPos[2];
      pbrUniformScratch[3] = 1.0;
      const n = Math.min(lightCount, MAX_PBR_LIGHTS);
      pbrUniformScratch[4] = n;
      pbrUniformScratch[5] = timeSec;
      pbrUniformScratch[6] = 1;
      pbrUniformScratch[7] = 0;
      for (let i = 0; i < n; i++) {
        const src = i * 4;
        const dst = 8 + src;
        pbrUniformScratch[dst] = lightPosRad[src];
        pbrUniformScratch[dst + 1] = lightPosRad[src + 1];
        pbrUniformScratch[dst + 2] = lightPosRad[src + 2];
        const rad = Math.max(lightPosRad[src + 3], 1);
        pbrUniformScratch[dst + 3] = 1 / (rad * rad);
      }
      if (n > 0) {
        pbrUniformScratch.set(lightColInt.subarray(0, n * 4), 8 + MAX_PBR_LIGHTS * 4);
      }
      device.queue.writeBuffer(pbrUniformBuf, 0, pbrUniformScratch);
      hud.setPbr(true, yawRad, playerLight, extraLight, timeSec);
    },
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
      writeSkyGlobals(device, skyPass, mvp, right, forward, tanHalfX, tanHalfY, vpX, vpY, vpW, vpH, skyLayer, paletteRow, upscaledEnabled);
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
      const waterPbrOn = Boolean(postprocess?.isWaterPbrEnabled());
      writeGlobals(
        device,
        pass,
        mvp,
        paletteRow,
        fixedMap,
        extralight,
        upscaledEnabled,
        pbrEnabled,
        waterPbrOn,
      );
      device.queue.writeBuffer(gpu!.sectorLightBuf, 0, sectorLight);
      device.queue.writeBuffer(gpu!.texTransBuf, 0, texTrans);
      rp!.setViewport(vpX, vpY, vpW, vpH, 0, 1);
      rp!.setBindGroup(0, gpu!.bindGroup);
      rp!.setVertexBuffer(0, gpu!.vbo);

      const { opaqueCount, liquidCount, maskedCount } = gpu!;
      const solidAndLiquid = opaqueCount + liquidCount;
      if (!pbrEnabled) {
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
          rp!.setPipeline(pass.depthPrepassPipeline);
          rp!.draw(solidAndLiquid, 1, 0, 0);
        }
        const pbrOpaque = prepass ? pass.pbrOpaqueEqPipeline : pass.pbrOpaquePipeline;
        if (postprocess) {
          if (waterPbrOn) {
            if (opaqueCount > 0) {
              rp!.setPipeline(pbrOpaque);
              rp!.draw(opaqueCount, 1, 0, 0);
            }
            if (liquidCount > 0) {
              // Liquid flats defer to post-process Water/Liquid PBR: write albedo + G-buffer meta only.
              rp!.setPipeline(prepass && pass.classicOpaqueEqPipeline ? pass.classicOpaqueEqPipeline : pass.classicOpaquePipeline);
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
          if (liquidCount > 0 && pass.pbrLiquidPipeline) {
            rp!.setPipeline(prepass && pass.pbrLiquidEqPipeline ? pass.pbrLiquidEqPipeline : pass.pbrLiquidPipeline);
            rp!.draw(liquidCount, 1, opaqueCount, 0);
          }
        }
        if (maskedCount > 0) {
          rp!.setPipeline(pass.pbrMaskedPipeline);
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
        rp!.setPipeline(pbrEnabled ? spritePass.getPbrPipeline() : spritePass.pipeline);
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
