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
  DEFAULT_MANIFEST_URL,
  createEmptyHdInfo,
  loadAndPackUpscaledLayered,
  renderAtlasPages,
  UpscaledPackLoader,
  type AssetRequest,
  type PackedAtlasLayout,
  type UpscaledConfig,
  type UpscaledControl,
  type UpscaledStatus,
} from '../upscaled.js';
import {
  DEFAULT_PBR_ORIGINAL_MANIFEST_URL,
  MAX_PBR_LIGHTS,
  PBR_UNIFORM_BYTES,
  PbrPackLoader,
  loadAndPackPbrLayered,
  type PbrAssetRequest,
  type PbrConfig,
  type PbrControl,
  type PbrManifest,
  type PbrStatus,
} from '../pbr.js';
import {
  CHRISTMAS_HALO_STRIDE,
  CHRISTMAS_SNOW_STRIDE,
  CHRISTMAS_UNIFORM_BYTES,
  CHRISTMAS_WIRE_STRIDE,
  WGSL_CHRISTMAS_HALO_SHADER,
  WGSL_CHRISTMAS_SNOW_SHADER,
  WGSL_CHRISTMAS_WIRE_SHADER,
  type ChristmasLevelData,
} from '../christmas.js';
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

interface HdGpuSet {
  key: string;
  spriteTex: GPUTexture | null;
  spriteInfo: Float32Array<ArrayBuffer>;
  hudTex: GPUTexture | null;
  hudInfo: Float32Array<ArrayBuffer>;
  hasWorldAssets: boolean;
}

interface HdConfigCache {
  key: string;
  baseUrl: string | null;
  overlayUrl: string | null;
  nearestFilter: boolean;
  sharedSet: HdGpuSet | null;
  sharedPromise: Promise<boolean> | null;
}

interface PbrGpuSet {
  key: string;
  normalTex: GPUTexture;
  ormTex: GPUTexture;
  emiTex: GPUTexture;
  infoData: Float32Array<ArrayBuffer>;
}

interface PbrManifestCache {
  key: string;
  baseUrl: string;
  overlayUrl: string | null;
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
  worldHdKey: string | null;
  worldHdTex: GPUTexture | null;
  worldHdInfoBuf: GPUBuffer;
  spriteHdInfoBuf: GPUBuffer;
  worldPbr: {
    key: string;
    normalTex: GPUTexture;
    ormTex: GPUTexture;
    emiTex: GPUTexture;
  } | null;
  worldPbrInfoBuf: GPUBuffer;
  spritePbrInfoBuf: GPUBuffer;
  christmasWireVbo: GPUBuffer | null;
  christmasWireCount: number;
  christmasHaloVbo: GPUBuffer | null;
  christmasHaloCount: number;
  christmasSnowVbo: GPUBuffer | null;
  christmasSnowCount: number;
  /** Source of this level's Christmas buffers until they're uploaded on the first Christmas draw. */
  christmasPending: { readonly christmas: ChristmasLevelData } | null;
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
    [
      { name: CROSSHAIR_PATCH_NAME, img: createCrosshairPatch() },
      { name: STBAR_SIDE_NAME, img: createStbarSidePatch() },
      { name: HOLIDAY_BANNER_PATCH_NAME, img: createHolidayBannerPlaceholderPatch() },
    ],
  );

  // ---- Christmas 3D environment pipelines (wall light strands + outdoor snow) ----
  const christmasUniformBuf = device.createBuffer({
    label: 'christmas-uniforms',
    size: CHRISTMAS_UNIFORM_BYTES,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const christmasUniformScratch = new Float32Array(CHRISTMAS_UNIFORM_BYTES / 4);
  const christmasLayout = device.createBindGroupLayout({
    entries: [{ binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } }],
  });
  const christmasBindGroup = device.createBindGroup({
    layout: christmasLayout,
    entries: [{ binding: 0, resource: { buffer: christmasUniformBuf } }],
  });
  const christmasPipeLayout = device.createPipelineLayout({ bindGroupLayouts: [christmasLayout] });
  const christmasOpaqueTargets: GPUColorTargetState[] = gbf
    ? [{ format }, { format: gbf }, { format: GUV_FORMAT }]
    : [{ format }];
  const christmasAlphaBlend: GPUBlendState = {
    color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  };
  const christmasAddBlend: GPUBlendState = {
    color: { srcFactor: 'src-alpha', dstFactor: 'one', operation: 'add' },
    alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  };
  const christmasHaloTargets: GPUColorTargetState[] = gbf
    ? [{ format, blend: christmasAddBlend }, { format: gbf, writeMask: 0 }, { format: GUV_FORMAT, writeMask: 0 }]
    : [{ format, blend: christmasAddBlend }];
  const christmasSnowTargets: GPUColorTargetState[] = gbf
    ? [{ format, blend: christmasAlphaBlend }, { format: gbf, writeMask: 0 }, { format: GUV_FORMAT, writeMask: 0 }]
    : [{ format, blend: christmasAlphaBlend }];

  const christmasWirePipeline = device.createRenderPipeline({
    label: 'christmas-wire',
    layout: christmasPipeLayout,
    vertex: {
      module: device.createShaderModule({ label: 'christmas-wire', code: WGSL_CHRISTMAS_WIRE_SHADER(!!gbf) }),
      entryPoint: 'vs',
      buffers: [{
        arrayStride: CHRISTMAS_WIRE_STRIDE,
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x3' },
          { shaderLocation: 1, offset: 12, format: 'float32x3' },
          { shaderLocation: 2, offset: 24, format: 'float32' },
          { shaderLocation: 3, offset: 28, format: 'float32' },
        ],
      }],
    },
    fragment: {
      module: device.createShaderModule({ label: 'christmas-wire-fs', code: WGSL_CHRISTMAS_WIRE_SHADER(!!gbf) }),
      entryPoint: 'fs',
      targets: christmasOpaqueTargets,
    },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
  });

  const christmasHaloMod = device.createShaderModule({ label: 'christmas-halo', code: WGSL_CHRISTMAS_HALO_SHADER(!!gbf) });
  const christmasHaloPipeline = device.createRenderPipeline({
    label: 'christmas-halo',
    layout: christmasPipeLayout,
    vertex: {
      module: christmasHaloMod,
      entryPoint: 'vs',
      buffers: [{
        arrayStride: CHRISTMAS_HALO_STRIDE,
        stepMode: 'instance',
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x4' },
          { shaderLocation: 1, offset: 16, format: 'float32x4' },
        ],
      }],
    },
    fragment: { module: christmasHaloMod, entryPoint: 'fs', targets: christmasHaloTargets },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less' },
  });

  const christmasSnowMod = device.createShaderModule({ label: 'christmas-snow', code: WGSL_CHRISTMAS_SNOW_SHADER(!!gbf) });
  const christmasSnowPipeline = device.createRenderPipeline({
    label: 'christmas-snow',
    layout: christmasPipeLayout,
    vertex: {
      module: christmasSnowMod,
      entryPoint: 'vs',
      buffers: [{
        arrayStride: CHRISTMAS_SNOW_STRIDE,
        stepMode: 'instance',
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x4' },
          { shaderLocation: 1, offset: 16, format: 'float32x4' },
        ],
      }],
    },
    fragment: { module: christmasSnowMod, entryPoint: 'fs', targets: christmasSnowTargets },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less' },
  });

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
  const hdNearestSampler = device.createSampler({
    label: 'hd-nearest-sampler',
    magFilter: 'nearest',
    minFilter: 'nearest',
    mipmapFilter: 'nearest',
    lodMaxClamp: 0,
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

  // ---- Upscaled & overlay texture state (cached by base+overlay key) ------
  const hdLoaders = new Map<string, UpscaledPackLoader>();
  const hdCaches = new Map<string, HdConfigCache>();
  const getHdLoader = (url: string): UpscaledPackLoader => {
    let l = hdLoaders.get(url);
    if (!l) { l = new UpscaledPackLoader(url); hdLoaders.set(url, l); }
    return l;
  };
  const makeHdKey = (baseUrl: string | null, overlayUrl: string | null, nearest: boolean): string =>
    `${baseUrl ?? 'wad'}|${overlayUrl ?? ''}|${nearest ? 'n' : 'l'}`;
  const getHdCache = (baseUrl: string | null, overlayUrl: string | null, nearestFilter: boolean): HdConfigCache => {
    const key = makeHdKey(baseUrl, overlayUrl, nearestFilter);
    let c = hdCaches.get(key);
    if (!c) {
      c = { key, baseUrl, overlayUrl, nearestFilter, sharedSet: null, sharedPromise: null };
      hdCaches.set(key, c);
    }
    return c;
  };

  let upscaledWant = false;
  let upscaledEnabled = false;
  let upscaledStatus: UpscaledStatus = 'off';
  // Requested pack key (changes as soon as a switch is asked for) vs the pack whose
  // textures + coordinate tables are actually installed and bound. Bind groups only
  // ever use the active key, so a switch never mixes two packs' data.
  let upscaledKey: string | null = null;
  let activeHdKey: string | null = null;
  let upscaledSeq = 0;
  const upscaledListeners = new Set<(enabled: boolean, status: UpscaledStatus) => void>();

  // ---- PBR texture & shading state (base loaders shared across overlays) --
  const pbrLoaders = new Map<string, PbrPackLoader>();
  const pbrCaches = new Map<string, PbrManifestCache>();
  const getPbrLoader = (url: string): PbrPackLoader => {
    let l = pbrLoaders.get(url);
    if (!l) { l = new PbrPackLoader(url); pbrLoaders.set(url, l); }
    return l;
  };
  const makePbrKey = (baseUrl: string, overlayUrl: string | null): string =>
    `${baseUrl}|${overlayUrl ?? ''}`;
  const getPbrCache = (baseUrl: string, overlayUrl: string | null = null): PbrManifestCache => {
    const key = makePbrKey(baseUrl, overlayUrl);
    let c = pbrCaches.get(key);
    if (!c) {
      c = { key, baseUrl, overlayUrl, spriteSet: null, hudSet: null, sharedPromise: null };
      pbrCaches.set(key, c);
    }
    return c;
  };

  let pbrWant = false;
  let pbrEnabled = false;
  let pbrStatus: PbrStatus = 'off';
  let pbrManifestUrl: string | null = null;
  let pbrCacheKey: string | null = null;
  let activePbrKey: string | null = null;
  let pbrSeq = 0;
  const pbrListeners = new Set<(enabled: boolean, status: PbrStatus) => void>();

  let christmasMode = false;
  let christmasRetro = false;
  let levelGen = 0;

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
    const activeHdCache = activeHdKey ? hdCaches.get(activeHdKey) : null;
    const activeSpriteHdTex = activeHdCache?.sharedSet?.spriteTex ?? null;
    const activeHdSampler = activeHdCache?.nearestFilter ? hdNearestSampler : hdSampler;
    const worldView = (cur.worldHdTex ?? dummyHdTex).createView({ dimension: '2d-array' });
    const sprView = (activeSpriteHdTex ?? dummyHdTex).createView({ dimension: '2d-array' });

    const activeSpritePbr = activePbrKey ? pbrCaches.get(activePbrKey)?.spriteSet ?? null : null;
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
        { binding: 8, resource: activeHdSampler },
        { binding: 9, resource: { buffer: cur.worldHdInfoBuf } },
        { binding: 10, resource: worldPbrNrm },
        { binding: 11, resource: worldPbrOrm },
        { binding: 12, resource: worldPbrEmi },
        { binding: 13, resource: { buffer: cur.worldPbrInfoBuf } },
        { binding: 14, resource: { buffer: pbrUniformBuf } },
        { binding: 15, resource: pbrAttrSampler },
        { binding: 16, resource: hdSampler }, // material normals: never the nearest albedo sampler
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
        { binding: 5, resource: activeHdSampler },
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
        { binding: 7, resource: activeHdSampler },
        { binding: 8, resource: { buffer: cur.spriteHdInfoBuf } },
        { binding: 9, resource: sprPbrNrm },
        { binding: 10, resource: sprPbrOrm },
        { binding: 11, resource: sprPbrEmi },
        { binding: 12, resource: { buffer: cur.spritePbrInfoBuf } },
        { binding: 13, resource: { buffer: pbrUniformBuf } },
        { binding: 14, resource: pbrAttrSampler },
        { binding: 15, resource: hdSampler }, // material normals: never the nearest albedo sampler
      ],
    });
  }

  async function ensureSharedHdLoaded(cache: HdConfigCache): Promise<boolean> {
    if (cache.sharedSet) return true;
    if (!cache.sharedPromise) {
      cache.sharedPromise = (async () => {
        const baseLoader = cache.baseUrl ? getHdLoader(cache.baseUrl) : null;
        const overlayLoader = cache.overlayUrl ? getHdLoader(cache.overlayUrl) : null;
        const [baseManifest, overlayManifest] = await Promise.all([
          baseLoader ? baseLoader.loadManifest() : Promise.resolve(null),
          overlayLoader ? overlayLoader.loadManifest() : Promise.resolve(null),
        ]);
        if (baseLoader && !baseManifest) return false;
        if (overlayLoader && !overlayManifest) return false;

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
          loadAndPackUpscaledLayered(sprTex.length, sprReqs, baseLoader, overlayLoader),
          loadAndPackUpscaledLayered(hud.patchNames.length, hudReqs, baseLoader, overlayLoader),
        ]);
        if (!sprPacked || !hudPacked) return false;
        // Only treat 0 loaded assets as an error if the manifest actually matched
        // entries whose downloads all failed; non-shareware / custom WADs may
        // legitimately have zero matching sprites/HUD and fall back to WAD art.
        if (sprPacked.loadedCount === 0 && hudPacked.loadedCount === 0 &&
            (sprPacked.matchedCount > 0 || hudPacked.matchedCount > 0)) {
          return false;
        }

        const hasWorldAssets = Boolean(
          (baseManifest && (Object.keys(baseManifest.categories.walls).length > 0 || Object.keys(baseManifest.categories.flats).length > 0)) ||
          (overlayManifest && (Object.keys(overlayManifest.categories.walls).length > 0 || Object.keys(overlayManifest.categories.flats).length > 0)),
        );

        cache.sharedSet = {
          key: cache.key,
          spriteTex: sprPacked.loadedCount > 0 ? uploadPackedAtlasTexture('hd-sprites', sprPacked.layout, sprPacked.bitmaps) : null,
          spriteInfo: sprPacked.layout.infoData,
          hudTex: hudPacked.loadedCount > 0 ? uploadPackedAtlasTexture('hd-hud', hudPacked.layout, hudPacked.bitmaps) : null,
          hudInfo: hudPacked.layout.infoData,
          hasWorldAssets,
        };
        return true;
      })();
    }
    const ok = await cache.sharedPromise;
    if (!ok) cache.sharedPromise = null;
    return ok;
  }

  /** 'stale' = a newer pack request or level change superseded this load (nothing installed). */
  type LoadResult = 'ok' | 'stale' | 'failed';

  const hdRequestCurrent = (cache: HdConfigCache, gen: number, cur: LevelGpu | null): boolean =>
    upscaledWant && upscaledKey === cache.key && gen === levelGen && gpu === cur;

  /** Install a loaded upscaled pack's sprite/HUD atlases + coordinate tables together and make it the drawn pack. */
  function publishHd(cache: HdConfigCache): void {
    const shared = cache.sharedSet!;
    activeHdKey = cache.key;
    hud.setHdAtlas(shared.hudTex ?? dummyHdTex, shared.hudInfo);
    hud.setUpscaled(true, cache.nearestFilter);
    if (gpu) {
      gpu.spriteHdInfoBuf.destroy();
      gpu.spriteHdInfoBuf = makeStorageBuffer('hd-sprite-info', buildSpriteInfoForLevel(gpu.worldTextures.length, shared.spriteInfo));
      rebuildLevelBindGroups(gpu);
    }
    if (!upscaledEnabled || upscaledStatus !== 'on') {
      upscaledEnabled = true;
      upscaledStatus = 'on';
      notifyUpscaled();
    }
  }

  async function loadWorldHdForCurrentLevel(cache: HdConfigCache, gen: number): Promise<LoadResult> {
    const cur = gpu;
    const shared = cache.sharedSet;
    if (!shared || !hdRequestCurrent(cache, gen, cur)) return 'stale';
    if (!cur) {
      publishHd(cache);
      return 'ok';
    }
    if (!shared.hasWorldAssets) {
      // Delta overlay with sprites only (e.g. Christmas Retro / Christmas Retro PBR): keep 1x WAD walls/flats!
      cur.worldHdTex?.destroy();
      cur.worldHdTex = null;
      cur.worldHdKey = cache.key;
      cur.worldHdInfoBuf.destroy();
      cur.worldHdInfoBuf = makeStorageBuffer('hd-world-info', createEmptyHdInfo(cur.worldTextures.length));
      publishHd(cache);
      return 'ok';
    }

    const baseLoader = cache.baseUrl ? getHdLoader(cache.baseUrl) : null;
    const overlayLoader = cache.overlayUrl ? getHdLoader(cache.overlayUrl) : null;
    const reqs: AssetRequest[] = cur.worldTextures.map((t, i) => ({
      layer: i,
      category: t.category === 'flats' ? 'flats' : 'walls',
      name: t.name,
      skyWrapX: i === cur.skyLayer,
    }));
    const packed = await loadAndPackUpscaledLayered(cur.worldTextures.length, reqs, baseLoader, overlayLoader);
    if (!hdRequestCurrent(cache, gen, cur)) return 'stale';
    if (!packed) return 'failed';
    const nextTex = packed.loadedCount > 0 ? uploadPackedAtlasTexture('hd-world', packed.layout, packed.bitmaps) : null;
    cur.worldHdTex?.destroy();
    cur.worldHdInfoBuf.destroy();
    cur.worldHdTex = nextTex;
    cur.worldHdKey = cache.key;
    cur.worldHdInfoBuf = makeStorageBuffer('hd-world-info', packed.layout.infoData);
    publishHd(cache);
    return 'ok';
  }

  // HUD material sets keyed by the manifests that actually supply them: an overlay
  // that touches no HUD/weapon material (e.g. Christmas PBR) shares its base pack's
  // set instead of uploading a second identical copy.
  const hudPbrSets = new Map<string, Promise<PbrGpuSet | null>>();
  const getHudPbrSet = (
    key: string,
    reqs: PbrAssetRequest[],
    baseLoader: PbrPackLoader,
    overlayLoader: PbrPackLoader | null,
  ): Promise<PbrGpuSet | null> => {
    let p = hudPbrSets.get(key);
    if (!p) {
      p = loadAndPackPbrLayered(hud.patchNames.length, reqs, baseLoader, overlayLoader).then((packed) => {
        if (!packed || (packed.matchedCount > 0 && packed.loadedCount === 0)) return null;
        return {
          key,
          normalTex: packed.loadedCount > 0
            ? uploadPackedAtlasTexture('pbr-hud-nrm', packed.layout, packed.normalBitmaps, '#8080ff')
            : makeSolidDummyArrayTex('pbr-hud-nrm-empty', 128, 128, 255, 255),
          ormTex: packed.loadedCount > 0
            ? uploadPackedAtlasTexture('pbr-hud-orm', packed.layout, packed.ormBitmaps, '#ffc000')
            : makeSolidDummyArrayTex('pbr-hud-orm-empty', 255, 192, 0, 255),
          emiTex: packed.emissiveCount > 0
            ? uploadPackedAtlasTexture('pbr-hud-emi', packed.layout, packed.emissiveBitmaps, '#000000')
            : makeSolidDummyArrayTex('pbr-hud-emi-empty', 0, 0, 0, 255),
          infoData: packed.layout.infoData,
        };
      });
      hudPbrSets.set(key, p);
      void p.then((set) => { if (!set) hudPbrSets.delete(key); });
    }
    return p;
  };

  async function ensureSharedPbrLoaded(cache: PbrManifestCache): Promise<boolean> {
    if (cache.spriteSet && cache.hudSet) return true;
    if (!cache.sharedPromise) {
      cache.sharedPromise = (async () => {
        const baseLoader = getPbrLoader(cache.baseUrl);
        const overlayLoader = cache.overlayUrl ? getPbrLoader(cache.overlayUrl) : null;
        const [baseManifest, overlayManifest] = await Promise.all([
          baseLoader.loadManifest(),
          overlayLoader ? overlayLoader.loadManifest() : Promise.resolve(null),
        ]);
        if (!baseManifest || (overlayLoader && !overlayManifest)) return false;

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
        const overlayHasHud = Boolean(overlayManifest) &&
          hudReqs.some((r) => overlayManifest!.categories[r.category]?.[r.name.toUpperCase()]);
        const hudKey = `${cache.baseUrl}|${overlayHasHud ? cache.overlayUrl : ''}`;
        const [sprPacked, hudSet] = await Promise.all([
          loadAndPackPbrLayered(sprTex.length, sprReqs, baseLoader, overlayLoader),
          getHudPbrSet(hudKey, hudReqs, baseLoader, overlayHasHud ? overlayLoader : null),
        ]);
        if (!sprPacked || (sprPacked.matchedCount > 0 && sprPacked.loadedCount === 0) || !hudSet) return false;

        cache.spriteSet = {
          key: cache.key,
          normalTex: sprPacked.loadedCount > 0
            ? uploadPackedAtlasTexture('pbr-spr-nrm', sprPacked.layout, sprPacked.normalBitmaps, '#8080ff')
            : makeSolidDummyArrayTex('pbr-spr-nrm-empty', 128, 128, 255, 255),
          ormTex: sprPacked.loadedCount > 0
            ? uploadPackedAtlasTexture('pbr-spr-orm', sprPacked.layout, sprPacked.ormBitmaps, '#ffc000')
            : makeSolidDummyArrayTex('pbr-spr-orm-empty', 255, 192, 0, 255),
          emiTex: sprPacked.emissiveCount > 0
            ? uploadPackedAtlasTexture('pbr-spr-emi', sprPacked.layout, sprPacked.emissiveBitmaps, '#000000')
            : makeSolidDummyArrayTex('pbr-spr-emi-empty', 0, 0, 0, 255),
          infoData: sprPacked.layout.infoData,
        };
        cache.hudSet = hudSet;
        return true;
      })();
    }
    const ok = await cache.sharedPromise;
    if (!ok) cache.sharedPromise = null;
    return ok;
  }

  const pbrRequestCurrent = (cache: PbrManifestCache, gen: number, cur: LevelGpu | null): boolean =>
    pbrWant && pbrCacheKey === cache.key && gen === levelGen && gpu === cur;

  /** Install a loaded PBR pack's sprite/HUD maps + coordinate tables together and make it the drawn pack. */
  function publishPbr(cache: PbrManifestCache): void {
    activePbrKey = cache.key;
    const hudSet = cache.hudSet;
    if (hudSet) hud.setPbrAtlas(hudSet.normalTex, hudSet.ormTex, hudSet.emiTex, hudSet.infoData);
    if (gpu) {
      gpu.spritePbrInfoBuf.destroy();
      gpu.spritePbrInfoBuf = makeStorageBuffer(
        'pbr-sprite-info',
        buildSpriteInfoForLevel(gpu.worldTextures.length, cache.spriteSet?.infoData ?? null),
      );
      rebuildLevelBindGroups(gpu);
    }
    if (!pbrEnabled || pbrStatus !== 'on') {
      pbrEnabled = true;
      pbrStatus = 'on';
      hud.setPbr(true);
      notifyPbr();
    }
  }

  async function loadWorldPbrForCurrentLevel(cache: PbrManifestCache, gen: number): Promise<LoadResult> {
    const cur = gpu;
    if (!cache.spriteSet || !pbrRequestCurrent(cache, gen, cur)) return 'stale';
    if (!cur) {
      publishPbr(cache);
      return 'ok';
    }
    const baseLoader = getPbrLoader(cache.baseUrl);
    const overlayLoader = cache.overlayUrl ? getPbrLoader(cache.overlayUrl) : null;
    const reqs: PbrAssetRequest[] = cur.worldTextures.map((t, i) => ({
      layer: i,
      category: t.category === 'flats' ? 'flats' : 'walls',
      name: t.name,
      skyWrapX: i === cur.skyLayer,
      liquid: t.category === 'flats' && isLiquidFlat(t.name),
    }));
    const packed = await loadAndPackPbrLayered(cur.worldTextures.length, reqs, baseLoader, overlayLoader);
    if (!pbrRequestCurrent(cache, gen, cur)) return 'stale';
    // Non-shareware Episode 2–4 or custom PWAD maps may use textures absent from
    // a shareware-only PBR manifest (matchedCount === 0): keep PBR active with
    // neutral material fallback rather than failing the pack.
    if (!packed || (packed.matchedCount > 0 && packed.loadedCount === 0)) return 'failed';

    const normalTex = packed.loadedCount > 0
      ? uploadPackedAtlasTexture('pbr-world-nrm', packed.layout, packed.normalBitmaps, '#8080ff')
      : makeSolidDummyArrayTex('pbr-world-nrm-empty', 128, 128, 255, 255);
    const ormTex = packed.loadedCount > 0
      ? uploadPackedAtlasTexture('pbr-world-orm', packed.layout, packed.ormBitmaps, '#ffc000')
      : makeSolidDummyArrayTex('pbr-world-orm-empty', 255, 192, 0, 255);
    const emiTex = packed.emissiveCount > 0
      ? uploadPackedAtlasTexture('pbr-world-emi', packed.layout, packed.emissiveBitmaps, '#000000')
      : makeSolidDummyArrayTex('pbr-world-emi-empty', 0, 0, 0, 255);

    if (cur.worldPbr) {
      cur.worldPbr.normalTex.destroy();
      cur.worldPbr.ormTex.destroy();
      cur.worldPbr.emiTex.destroy();
    }
    cur.worldPbrInfoBuf.destroy();
    cur.worldPbr = { key: cache.key, normalTex, ormTex, emiTex };
    cur.worldPbrInfoBuf = makeStorageBuffer('pbr-world-info', packed.layout.infoData);
    publishPbr(cache);
    return 'ok';
  }

  async function applyUpscaledConfig(cfg: UpscaledConfig): Promise<boolean> {
    const seq = ++upscaledSeq;
    upscaledWant = cfg.enabled;
    if (!cfg.enabled) {
      upscaledEnabled = false;
      upscaledStatus = 'off';
      hud.setUpscaled(false, false);
      notifyUpscaled();
      return false;
    }

    const baseUrl = cfg.manifestUrl ?? (cfg.overlayManifestUrl ? null : DEFAULT_MANIFEST_URL);
    const overlayUrl = cfg.overlayManifestUrl ?? null;
    const nearest = Boolean(cfg.nearestFilter);
    const cache = getHdCache(baseUrl, overlayUrl, nearest);
    upscaledKey = cache.key;

    if (upscaledEnabled && upscaledStatus === 'on' && activeHdKey === cache.key && (!gpu || gpu.worldHdKey === cache.key)) {
      return true;
    }

    // Keep drawing the active pack (if any) until the requested one is fully loaded.
    upscaledStatus = 'loading';
    notifyUpscaled();
    const sharedOk = await ensureSharedHdLoaded(cache);
    if (seq !== upscaledSeq || !upscaledWant) return false;
    if (!sharedOk) {
      upscaledEnabled = false;
      upscaledStatus = 'error';
      hud.setUpscaled(false, false);
      notifyUpscaled();
      return false;
    }

    if (gpu && gpu.worldHdKey === cache.key) {
      publishHd(cache);
      return true;
    }
    const result = await loadWorldHdForCurrentLevel(cache, levelGen);
    if (seq !== upscaledSeq || !upscaledWant) return false;
    if (result === 'failed') {
      upscaledEnabled = false;
      upscaledStatus = 'error';
      hud.setUpscaled(false, false);
      notifyUpscaled();
      return false;
    }
    // 'stale' here means the level changed mid-load: setLevel() reloads and publishes the requested pack.
    return result === 'ok';
  }

  const upscaled: UpscaledControl = {
    get enabled() { return upscaledEnabled; },
    get status() { return upscaledStatus; },
    get manifest() {
      const c = upscaledKey ? hdCaches.get(upscaledKey) : null;
      const url = c?.overlayUrl ?? c?.baseUrl ?? DEFAULT_MANIFEST_URL;
      return hdLoaders.get(url)?.manifest ?? null;
    },
    setEnabled(on: boolean): Promise<boolean> {
      return applyUpscaledConfig({ enabled: on, manifestUrl: DEFAULT_MANIFEST_URL });
    },
    setConfig: applyUpscaledConfig,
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
      return pbrManifestUrl ? getPbrLoader(pbrManifestUrl).manifest : null;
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
      const overlayUrl = cfg.overlayManifestUrl ?? null;
      const cache = getPbrCache(url, overlayUrl);
      pbrManifestUrl = url;
      pbrCacheKey = cache.key;

      if (pbrEnabled && pbrStatus === 'on' && activePbrKey === cache.key && (!gpu || gpu.worldPbr?.key === cache.key)) {
        return true;
      }

      // Keep drawing the active pack (if any) until the requested one is fully loaded.
      pbrStatus = 'loading';
      notifyPbr();

      const sharedOk = await ensureSharedPbrLoaded(cache);
      if (seq !== pbrSeq || !pbrWant) return false;
      if (!sharedOk) {
        pbrEnabled = false;
        pbrStatus = 'error';
        hud.setPbr(false);
        notifyPbr();
        return false;
      }

      if (gpu && gpu.worldPbr?.key === cache.key) {
        publishPbr(cache);
        return true;
      }
      const result = await loadWorldPbrForCurrentLevel(cache, levelGen);
      if (seq !== pbrSeq || !pbrWant) return false;
      if (result === 'failed') {
        pbrEnabled = false;
        pbrStatus = 'error';
        hud.setPbr(false);
        notifyPbr();
        return false;
      }
      // 'stale' here means the level changed mid-load: setLevel() reloads and publishes the requested pack.
      return result === 'ok';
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

  function makeStaticVbo(label: string, data: Float32Array<ArrayBuffer>): GPUBuffer | null {
    if (data.byteLength === 0) return null;
    const b = device.createBuffer({ label, size: data.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(b, 0, data);
    return b;
  }

  function uploadChristmasBuffers(cur: LevelGpu, data: ChristmasLevelData): void {
    cur.christmasWireVbo = makeStaticVbo('christmas-wire-vbo', data.wallLights.wireVertices);
    cur.christmasWireCount = data.wallLights.wireVertexCount;
    cur.christmasHaloVbo = makeStaticVbo('christmas-halo-vbo', data.wallLights.haloInstances);
    cur.christmasHaloCount = data.wallLights.haloCount;
    cur.christmasSnowVbo = makeStaticVbo('christmas-snow-vbo', data.snow.instances);
    cur.christmasSnowCount = data.snow.count;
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
      gpu.christmasWireVbo?.destroy();
      gpu.christmasHaloVbo?.destroy();
      gpu.christmasSnowVbo?.destroy();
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

    const activeHdCache = activeHdKey ? hdCaches.get(activeHdKey) ?? null : null;
    const worldHdInfoBuf = makeStorageBuffer('hd-world-info', createEmptyHdInfo(geo.textures.length));
    const spriteHdInfoBuf = makeStorageBuffer('hd-sprite-info', buildSpriteInfoForLevel(geo.textures.length, activeHdCache?.sharedSet?.spriteInfo ?? null));

    const activeSprPbrInfo = activePbrKey ? (pbrCaches.get(activePbrKey)?.spriteSet?.infoData ?? null) : null;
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
      worldHdKey: null,
      worldHdTex: null,
      worldHdInfoBuf,
      spriteHdInfoBuf,
      worldPbr: null,
      worldPbrInfoBuf,
      spritePbrInfoBuf,
      // Christmas strands + snow are generated/uploaded on the first Christmas draw.
      christmasWireVbo: null,
      christmasWireCount: 0,
      christmasHaloVbo: null,
      christmasHaloCount: 0,
      christmasSnowVbo: null,
      christmasSnowCount: 0,
      christmasPending: geo,
    };
    rebuildLevelBindGroups(gpu);
    const requestedHdCache = upscaledKey ? hdCaches.get(upscaledKey) ?? null : null;
    if (upscaledWant && requestedHdCache) {
      const gen = levelGen;
      void ensureSharedHdLoaded(requestedHdCache).then((ok) => {
        if (ok) void loadWorldHdForCurrentLevel(requestedHdCache, gen);
      });
    }
    const requestedPbrCache = pbrCacheKey ? pbrCaches.get(pbrCacheKey) ?? null : null;
    if (pbrWant && requestedPbrCache) {
      const gen = levelGen;
      void ensureSharedPbrLoaded(requestedPbrCache).then((ok) => {
        if (ok) void loadWorldPbrForCurrentLevel(requestedPbrCache, gen);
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
    setChristmasMode(enabled: boolean, retroStyle = false) {
      christmasMode = enabled;
      christmasRetro = retroStyle;
    },
    setHolidayBanner(bannerCanvas: HTMLCanvasElement | null, nearestFilter = false) {
      hud.setHolidayBanner(bannerCanvas, nearestFilter);
    },
    drawChristmasEffects(mvp, cameraRight, cameraUp, timeSec, opts) {
      if (!gpu || !rp) return;
      const showLights = opts?.wallLights ?? true;
      const showSnow = opts?.outdoorSnow ?? true;
      const retro = opts?.retroStyle ?? christmasRetro;
      const opaque = opts?.phase !== 'translucent';
      const translucent = opts?.phase !== 'opaque';
      if (!showLights && !showSnow) return;
      if (gpu.christmasPending) {
        uploadChristmasBuffers(gpu, gpu.christmasPending.christmas);
        gpu.christmasPending = null;
      }

      christmasUniformScratch.set(mvp, 0);
      christmasUniformScratch[16] = cameraRight[0];
      christmasUniformScratch[17] = cameraRight[1];
      christmasUniformScratch[18] = cameraRight[2];
      christmasUniformScratch[19] = 0;
      christmasUniformScratch[20] = cameraUp[0];
      christmasUniformScratch[21] = cameraUp[1];
      christmasUniformScratch[22] = cameraUp[2];
      christmasUniformScratch[23] = 0;
      christmasUniformScratch[24] = timeSec;
      christmasUniformScratch[25] = retro ? 1.0 : 0.0;
      christmasUniformScratch[26] = 0;
      christmasUniformScratch[27] = 0;
      device.queue.writeBuffer(christmasUniformBuf, 0, christmasUniformScratch);

      rp.setViewport(vpX, vpY, vpW, vpH, 0, 1);
      rp.setBindGroup(0, christmasBindGroup);

      if (opaque && showLights && gpu.christmasWireVbo && gpu.christmasWireCount > 0) {
        rp.setPipeline(christmasWirePipeline);
        rp.setVertexBuffer(0, gpu.christmasWireVbo);
        rp.draw(gpu.christmasWireCount);
      }
      if (translucent && showLights && gpu.christmasHaloVbo && gpu.christmasHaloCount > 0) {
        rp.setPipeline(christmasHaloPipeline);
        rp.setVertexBuffer(0, gpu.christmasHaloVbo);
        rp.draw(6, gpu.christmasHaloCount);
      }
      if (translucent && showSnow && gpu.christmasSnowVbo && gpu.christmasSnowCount > 0) {
        rp.setPipeline(christmasSnowPipeline);
        rp.setVertexBuffer(0, gpu.christmasSnowVbo);
        rp.draw(6, gpu.christmasSnowCount);
      }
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
        christmasMode,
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
