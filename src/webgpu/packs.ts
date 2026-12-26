// WebGPU resources for everything a Render Pack can add on top of the classic
// WAD renderer: upscaled/overlay atlases, realtime PBR material maps + lighting
// uniforms, and the Christmas wall lights / snow.
//
// backend.ts creates this only in the full builds (`import.meta.LITE` unset), so
// the plain page (dist/doom.js) ships none of it. backend.ts owns the bind groups;
// this module supplies the extra entries and says when they need rebuilding.

import type { Hud2D } from '../hud2d.js';
import type { LevelGeometry } from '../level.js';
import type { Renderer } from '../renderer.js';
import { isLiquidFlat } from '../surfaceid.js';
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

/** The Render Pack resources of the current level. */
interface PackLevelGpu {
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

export interface PackRendererDeps {
  device: GPUDevice;
  format: GPUTextureFormat;
  /** Set when the G-buffer (post-process) targets are attached. */
  gbf: GPUTextureFormat | undefined;
  hud: Hud2D;
  /** World sprites, in atlas order (they follow the level's textures). */
  sprTex: ReadonlyArray<{ name: string }>;
  /** HUD patch names that are first-person weapon sprites. */
  weaponSet: ReadonlySet<string>;
  /** The level's bind groups must be rebuilt with fresh worldEntries()/skyEntries()/spriteEntries(). */
  onBindingsChanged(): void;
}

export type PackRenderer = ReturnType<typeof createPackRenderer>;

export function createPackRenderer(deps: PackRendererDeps) {
  const { device, format, gbf, hud, sprTex, weaponSet, onBindingsChanged } = deps;
  const hudPacks = hud.packs!; // always present alongside this module (both are non-lite)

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
    ? [{ format }, { format: gbf }, { format: 'rgba16uint' }]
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
    ? [{ format, blend: christmasAddBlend }, { format: gbf, writeMask: 0 }, { format: 'rgba16uint', writeMask: 0 }]
    : [{ format, blend: christmasAddBlend }];
  const christmasSnowTargets: GPUColorTargetState[] = gbf
    ? [{ format, blend: christmasAlphaBlend }, { format: gbf, writeMask: 0 }, { format: 'rgba16uint', writeMask: 0 }]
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
  let gpu: PackLevelGpu | null = null;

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

  const hdRequestCurrent = (cache: HdConfigCache, gen: number, cur: PackLevelGpu | null): boolean =>
    upscaledWant && upscaledKey === cache.key && gen === levelGen && gpu === cur;

  /** Install a loaded upscaled pack's sprite/HUD atlases + coordinate tables together and make it the drawn pack. */
  function publishHd(cache: HdConfigCache): void {
    const shared = cache.sharedSet!;
    activeHdKey = cache.key;
    hudPacks.setHdAtlas(shared.hudTex ?? dummyHdTex, shared.hudInfo);
    hudPacks.setUpscaled(true, cache.nearestFilter);
    if (gpu) {
      gpu.spriteHdInfoBuf.destroy();
      gpu.spriteHdInfoBuf = makeStorageBuffer('hd-sprite-info', buildSpriteInfoForLevel(gpu.worldTextures.length, shared.spriteInfo));
      onBindingsChanged();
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

  const pbrRequestCurrent = (cache: PbrManifestCache, gen: number, cur: PackLevelGpu | null): boolean =>
    pbrWant && pbrCacheKey === cache.key && gen === levelGen && gpu === cur;

  /** Install a loaded PBR pack's sprite/HUD maps + coordinate tables together and make it the drawn pack. */
  function publishPbr(cache: PbrManifestCache): void {
    activePbrKey = cache.key;
    const hudSet = cache.hudSet;
    if (hudSet) hudPacks.setPbrAtlas(hudSet.normalTex, hudSet.ormTex, hudSet.emiTex, hudSet.infoData);
    if (gpu) {
      gpu.spritePbrInfoBuf.destroy();
      gpu.spritePbrInfoBuf = makeStorageBuffer(
        'pbr-sprite-info',
        buildSpriteInfoForLevel(gpu.worldTextures.length, cache.spriteSet?.infoData ?? null),
      );
      onBindingsChanged();
    }
    if (!pbrEnabled || pbrStatus !== 'on') {
      pbrEnabled = true;
      pbrStatus = 'on';
      hudPacks.setPbr(true);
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
      hudPacks.setUpscaled(false, false);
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
      hudPacks.setUpscaled(false, false);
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
      hudPacks.setUpscaled(false, false);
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
        hudPacks.setPbr(false);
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
        hudPacks.setPbr(false);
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
        hudPacks.setPbr(false);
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

  function makeStaticVbo(label: string, data: Float32Array<ArrayBuffer>): GPUBuffer | null {
    if (data.byteLength === 0) return null;
    const b = device.createBuffer({ label, size: data.byteLength, usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST });
    device.queue.writeBuffer(b, 0, data);
    return b;
  }

  function uploadChristmasBuffers(cur: PackLevelGpu, data: ChristmasLevelData): void {
    cur.christmasWireVbo = makeStaticVbo('christmas-wire-vbo', data.wallLights.wireVertices);
    cur.christmasWireCount = data.wallLights.wireVertexCount;
    cur.christmasHaloVbo = makeStaticVbo('christmas-halo-vbo', data.wallLights.haloInstances);
    cur.christmasHaloCount = data.wallLights.haloCount;
    cur.christmasSnowVbo = makeStaticVbo('christmas-snow-vbo', data.snow.instances);
    cur.christmasSnowCount = data.snow.count;
  }

  const hdCache = (): HdConfigCache | null => (activeHdKey ? hdCaches.get(activeHdKey) ?? null : null);
  const spritePbrSet = (): PbrGpuSet | null => (activePbrKey ? pbrCaches.get(activePbrKey)?.spriteSet ?? null : null);
  const albedoSampler = (): GPUSampler => (hdCache()?.nearestFilter ? hdNearestSampler : hdSampler);
  const arrayView = (tex: GPUTexture): GPUTextureView => tex.createView({ dimension: '2d-array' });
  const worldAlbedoView = (): GPUTextureView => arrayView(gpu!.worldHdTex ?? dummyHdTex);

  /** Render Pack bindings 7..16 of the world pass (render.ts). */
  function worldEntries(): GPUBindGroupEntry[] {
    const cur = gpu!;
    return [
      { binding: 7, resource: worldAlbedoView() },
      { binding: 8, resource: albedoSampler() },
      { binding: 9, resource: { buffer: cur.worldHdInfoBuf } },
      { binding: 10, resource: arrayView(cur.worldPbr?.normalTex ?? dummyPbrNormalTex) },
      { binding: 11, resource: arrayView(cur.worldPbr?.ormTex ?? dummyPbrOrmTex) },
      { binding: 12, resource: arrayView(cur.worldPbr?.emiTex ?? dummyPbrEmiTex) },
      { binding: 13, resource: { buffer: cur.worldPbrInfoBuf } },
      { binding: 14, resource: { buffer: pbrUniformBuf } },
      { binding: 15, resource: pbrAttrSampler },
      { binding: 16, resource: hdSampler }, // material normals: never the nearest albedo sampler
    ];
  }

  /** Render Pack bindings 4..6 of the sky pass (sky.ts). */
  function skyEntries(): GPUBindGroupEntry[] {
    return [
      { binding: 4, resource: worldAlbedoView() },
      { binding: 5, resource: albedoSampler() },
      { binding: 6, resource: { buffer: gpu!.worldHdInfoBuf } },
    ];
  }

  /** Render Pack bindings 6..15 of the sprite pass (billboard.ts). */
  function spriteEntries(): GPUBindGroupEntry[] {
    const cur = gpu!;
    const pbrSet = spritePbrSet();
    return [
      { binding: 6, resource: arrayView(hdCache()?.sharedSet?.spriteTex ?? dummyHdTex) },
      { binding: 7, resource: albedoSampler() },
      { binding: 8, resource: { buffer: cur.spriteHdInfoBuf } },
      { binding: 9, resource: arrayView(pbrSet?.normalTex ?? dummyPbrNormalTex) },
      { binding: 10, resource: arrayView(pbrSet?.ormTex ?? dummyPbrOrmTex) },
      { binding: 11, resource: arrayView(pbrSet?.emiTex ?? dummyPbrEmiTex) },
      { binding: 12, resource: { buffer: cur.spritePbrInfoBuf } },
      { binding: 13, resource: { buffer: pbrUniformBuf } },
      { binding: 14, resource: pbrAttrSampler },
      { binding: 15, resource: hdSampler }, // material normals: never the nearest albedo sampler
    ];
  }

  /**
   * Replace the previous level's pack resources with (empty) ones for `geo` and
   * start loading the requested packs' world textures. The loads finish
   * asynchronously, so the caller can build its bind groups right after this.
   */
  function setLevel(geo: LevelGeometry): void {
    levelGen++;
    if (gpu) {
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

    const activeHdCache = activeHdKey ? hdCaches.get(activeHdKey) ?? null : null;
    const worldHdInfoBuf = makeStorageBuffer('hd-world-info', createEmptyHdInfo(geo.textures.length));
    const spriteHdInfoBuf = makeStorageBuffer('hd-sprite-info', buildSpriteInfoForLevel(geo.textures.length, activeHdCache?.sharedSet?.spriteInfo ?? null));

    const activeSprPbrInfo = activePbrKey ? (pbrCaches.get(activePbrKey)?.spriteSet?.infoData ?? null) : null;
    const worldPbrInfoBuf = makeStorageBuffer('pbr-world-info', createEmptyHdInfo(geo.textures.length));
    const spritePbrInfoBuf = makeStorageBuffer('pbr-sprite-info', buildSpriteInfoForLevel(geo.textures.length, activeSprPbrInfo));

    gpu = {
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
  }

  const setPbrLighting: NonNullable<Renderer['setPbrLighting']> = (
    camPos, lightPosRad, lightColInt, lightCount, timeSec, yawRad = 0, playerLight = 0.8, extraLight = 0,
  ) => {
    if (!pbrEnabled) {
      hudPacks.setPbr(false);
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
    hudPacks.setPbr(true, yawRad, playerLight, extraLight, timeSec);
  };

  function drawChristmasEffects(
    rp: GPURenderPassEncoder,
    vp: { x: number; y: number; w: number; h: number },
    ...[mvp, cameraRight, cameraUp, timeSec, opts]: Parameters<NonNullable<Renderer['drawChristmasEffects']>>
  ): void {
    if (!gpu) return;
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

    rp.setViewport(vp.x, vp.y, vp.w, vp.h, 0, 1);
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
  }
  return {
    get upscaledEnabled() { return upscaledEnabled; },
    get pbrEnabled() { return pbrEnabled; },
    get christmasMode() { return christmasMode; },
    upscaled,
    pbr,
    worldEntries,
    skyEntries,
    spriteEntries,
    setLevel,
    setPbrLighting,
    setChristmasMode(enabled: boolean, retroStyle = false): void {
      christmasMode = enabled;
      christmasRetro = retroStyle;
    },
    drawChristmasEffects,
  };
}
