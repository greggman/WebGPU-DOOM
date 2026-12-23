// Physically-Based Rendering (PBR) texture map loader, atlas packer,
// runtime control interface, and dual WGSL / GLSL Cook-Torrance GGX shading
// helpers (consumed by both WebGPU and WebGL2 backends).
//
// Design:
//   - Two curated PBR map sets live under:
//       ./texture/pbr/original/manifest.json  (1x WAD-derived -> "Retro PBR")
//       ./texture/pbr/upscaled/manifest.json  (AI-upscaled-derived -> "Retro Upscaled PBR")
//   - Each material entry provides opaque RGB WebP maps:
//       normal   (.nrm.webp)  — tangent-space normal (+X right, +Y down, +Z out)
//       orm      (.orm.webp)  — R = AO, G = Roughness, B = Metallic
//       emissive (.emi.webp)  — optional RGB emissive glow (PBR_FLAG_EMISSIVE)
//   - Normal, ORM, and Emissive atlases share one deterministic PackedAtlasLayout
//     per level/sprite set so one HdEntry storage buffer indexes all 3 maps.
//   - Like the upscaled pack, each category's maps ship as one build-time
//     bundle (./texture/pbr/<set>/bundles/<category>.bin, see texture-bundle.ts):
//     a PBR pack switch is ~4 requests instead of ~1,700, with gated per-tile
//     fetches as the fallback.

import {
  ATLAS_PAGE_SIZE,
  HD_ENTRY_FLOATS,
  fetchTileBlob,
  packAtlasSlots,
  type PackItem,
  type PackedAtlasLayout,
} from './upscaled.js';
import { AssetFetchGate, defaultAssetFetchGate, fetchAsset } from './asset-fetch.js';
import { TextureBundle, TextureBundleCache } from './texture-bundle.js';

export type PbrCategory = 'walls' | 'flats' | 'sprites' | 'hud';

export type PbrStatus = 'off' | 'loading' | 'on' | 'error';

export const DEFAULT_PBR_ORIGINAL_MANIFEST_URL = './texture/pbr/original/manifest.json';
export const DEFAULT_PBR_UPSCALED_MANIFEST_URL = './texture/pbr/upscaled/manifest.json';

export const MAX_PBR_LIGHTS = 24;
export const PBR_FLAG_EMISSIVE = 4;
export const PBR_FLAG_HUD_SHADE = 8;
export const PBR_FLAG_LIQUID = 16;

/** Uniform byte size for WGSL PbrUniforms:
 *  camPos(16) + params(16) + lightPosRad[24](384) + lightColInt[24](384) = 800 bytes. */
export const PBR_UNIFORM_BYTES = 16 + 16 + MAX_PBR_LIGHTS * 16 * 2;

export interface PbrEntry {
  normal: string;
  orm: string;
  emissive?: string;
  origWidth: number;
  origHeight: number;
  width: number;
  height: number;
  scale: number;
  tiling: boolean;
  masked: boolean;
}

export interface PbrManifest {
  version: number;
  source: string;
  format: string;
  basePath: string;
  categories: Record<PbrCategory, Record<string, PbrEntry>>;
}

export interface PbrConfig {
  enabled: boolean;
  manifestUrl?: string;
  /** Optional delta/overlay PBR manifest URL whose normal/ORM/emissive maps override base entries. */
  overlayManifestUrl?: string;
}

/** Public PBR control seam exposed on Renderer (driven by RenderPackController). */
export interface PbrControl {
  readonly enabled: boolean;
  readonly status: PbrStatus;
  readonly activeManifestUrl: string | null;
  readonly manifest: PbrManifest | null;
  setConfig(cfg: PbrConfig): Promise<boolean>;
  onChange(listener: (enabled: boolean, status: PbrStatus) => void): () => void;
}

const SAFE_PBR_REL_FILE = /^(walls|flats|sprites|hud)\/[A-Za-z0-9_[\]^\\-]+\.(nrm|orm|emi)\.(webp|png)$/;

/** Validate untrusted JSON into a typed PbrManifest (or null if invalid). */
export function parsePbrManifest(raw: unknown): PbrManifest | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) return null;
  if (typeof obj.source !== 'string' || !obj.source) return null;
  if (typeof obj.format !== 'string' || !obj.format) return null;
  if (typeof obj.basePath !== 'string' || !obj.basePath) return null;
  if (!obj.categories || typeof obj.categories !== 'object') return null;

  const rawCats = obj.categories as Record<string, unknown>;
  const categories: Record<PbrCategory, Record<string, PbrEntry>> = {
    walls: {},
    flats: {},
    sprites: {},
    hud: {},
  };

  for (const cat of ['walls', 'flats', 'sprites', 'hud'] as const) {
    const src = rawCats[cat];
    if (!src || typeof src !== 'object') return null;
    const dst = categories[cat];
    for (const [name, val] of Object.entries(src as Record<string, unknown>)) {
      if (!val || typeof val !== 'object') continue;
      const e = val as Record<string, unknown>;
      if (typeof e.normal !== 'string' || !SAFE_PBR_REL_FILE.test(e.normal)) continue;
      if (typeof e.orm !== 'string' || !SAFE_PBR_REL_FILE.test(e.orm)) continue;
      if (e.emissive !== undefined && (typeof e.emissive !== 'string' || !SAFE_PBR_REL_FILE.test(e.emissive))) {
        continue;
      }
      if (typeof e.width !== 'number' || typeof e.height !== 'number') continue;
      if (e.width <= 0 || e.height <= 0 || e.width > ATLAS_PAGE_SIZE - 16 || e.height > ATLAS_PAGE_SIZE - 16) continue;
      if (typeof e.origWidth !== 'number' || typeof e.origHeight !== 'number' || e.origWidth <= 0 || e.origHeight <= 0) continue;
      dst[name.toUpperCase()] = {
        normal: e.normal,
        orm: e.orm,
        emissive: typeof e.emissive === 'string' ? e.emissive : undefined,
        origWidth: e.origWidth,
        origHeight: e.origHeight,
        width: e.width,
        height: e.height,
        scale: typeof e.scale === 'number' && e.scale > 0 ? e.scale : e.width / e.origWidth,
        tiling: Boolean(e.tiling),
        masked: Boolean(e.masked),
      };
    }
  }

  return {
    version: 1,
    source: obj.source,
    format: obj.format,
    basePath: obj.basePath,
    categories,
  };
}

export interface PbrAssetRequest {
  layer: number;
  category: PbrCategory;
  name: string;
  skyWrapX?: boolean;
  hudShade?: boolean;
  liquid?: boolean;
}

export interface PbrPackedAssets {
  layout: PackedAtlasLayout;
  normalBitmaps: Map<number, ImageBitmap>;
  ormBitmaps: Map<number, ImageBitmap>;
  emissiveBitmaps: Map<number, ImageBitmap>;
  loadedCount: number;
  emissiveCount: number;
}

/**
 * Asynchronous loader + ImageBitmap cache for a PBR map pack (normal + ORM +
 * optional emissive). Safe against concurrent loads, missing manifests, or 404s.
 * Maps come from one bundle per category when available; otherwise each file
 * is fetched individually through the shared asset-fetch gate.
 */
export class PbrPackLoader {
  private manifestPromise: Promise<PbrManifest | null> | null = null;
  private manifestData: PbrManifest | null = null;
  private readonly bitmapCache = new Map<string, Promise<ImageBitmap | null>>();
  private readonly bundles: TextureBundleCache;

  constructor(
    public readonly manifestUrl = DEFAULT_PBR_ORIGINAL_MANIFEST_URL,
    private readonly fetchImpl: typeof fetch = (...a) => globalThis.fetch(...a),
    private readonly gate: AssetFetchGate = defaultAssetFetchGate,
  ) {
    this.bundles = new TextureBundleCache((file) => this.resolveAssetUrl(file), fetchImpl, gate, 'pbr');
  }

  get manifest(): PbrManifest | null {
    return this.manifestData;
  }

  async loadManifest(): Promise<PbrManifest | null> {
    let p = this.manifestPromise;
    if (!p) {
      p = (async () => {
        try {
          const res = await fetchAsset(this.fetchImpl, this.manifestUrl, this.gate);
          if (!res || !res.ok) return null;
          const raw = await res.json();
          const parsed = parsePbrManifest(raw);
          this.manifestData = parsed;
          return parsed;
        } catch {
          return null;
        }
      })();
      this.manifestPromise = p;
    }
    const manifest = await p;
    // A failed manifest fetch (transient 503 / rate limit) must not pin the pack to
    // "unavailable" for the rest of the session: let the next attempt retry.
    if (!manifest && this.manifestPromise === p) this.manifestPromise = null;
    return manifest;
  }

  resolveAssetUrl(file: string): string {
    const slash = this.manifestUrl.lastIndexOf('/');
    const dir = slash >= 0 ? this.manifestUrl.slice(0, slash + 1) : './';
    return dir + file;
  }

  /** Fetch (once per load attempt) the bundle holding every map of `category`; null when unavailable. */
  loadBundle(category: PbrCategory): Promise<TextureBundle | null> {
    return this.bundles.load(category);
  }

  /**
   * Decode one map file, cached by path. `bundle` is the category bundle already
   * resolved by the caller (null = fetch the file individually); when omitted it
   * is looked up here.
   */
  loadFileBitmap(file: string, category: PbrCategory, bundle?: TextureBundle | null): Promise<ImageBitmap | null> {
    let p = this.bitmapCache.get(file);
    if (!p) {
      p = (async () => {
        try {
          const bun = bundle === undefined ? await this.loadBundle(category) : bundle;
          let blob = bun?.blob(file) ?? null;
          if (!blob) {
            const tile = await fetchTileBlob(this.fetchImpl, this.resolveAssetUrl(file), this.gate);
            if (tile.kind === 'unavailable') {
              // Transient (429/5xx/network): forget it so the next pack switch retries.
              this.bitmapCache.delete(file);
              return null;
            }
            if (tile.kind === 'missing') return null;
            blob = tile.blob;
          }
          return await createImageBitmap(blob);
        } catch {
          this.bitmapCache.delete(file);
          return null;
        }
      })();
      this.bitmapCache.set(file, p);
    }
    return p;
  }

  /**
   * Fetch all requested layers' maps and pack them into one shared atlas layout.
   * Each needed category bundle is requested once up front; `concurrency`
   * bounds parallel decodes (network concurrency is capped by the gate).
   */
  async loadAndPack(
    layerCount: number,
    requests: PbrAssetRequest[],
    concurrency = 16,
  ): Promise<PbrPackedAssets | null> {
    const manifest = await this.loadManifest();
    if (!manifest) return null;

    const categories = new Set<PbrCategory>();
    for (const req of requests) {
      if (manifest.categories[req.category]?.[req.name.toUpperCase()]) categories.add(req.category);
    }
    const bundles = await this.bundles.loadAll(categories);

    const normalBitmaps = new Map<number, ImageBitmap>();
    const ormBitmaps = new Map<number, ImageBitmap>();
    const emissiveBitmaps = new Map<number, ImageBitmap>();
    const items: PackItem[] = [];
    const hasEmissiveLayers = new Set<number>();
    const hasHudShadeLayers = new Set<number>();
    const hasLiquidLayers = new Set<number>();
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < requests.length) {
        const req = requests[cursor++];
        const upper = req.name.toUpperCase();
        const entry = manifest.categories[req.category]?.[upper];
        if (!entry) continue;

        const bundle = bundles.get(req.category) ?? null;
        const [nrmBmp, ormBmp, emiBmp] = await Promise.all([
          this.loadFileBitmap(entry.normal, req.category, bundle),
          this.loadFileBitmap(entry.orm, req.category, bundle),
          entry.emissive ? this.loadFileBitmap(entry.emissive, req.category, bundle) : Promise.resolve(null),
        ]);
        if (!nrmBmp || !ormBmp) continue;

        normalBitmaps.set(req.layer, nrmBmp);
        ormBitmaps.set(req.layer, ormBmp);
        if (emiBmp) {
          emissiveBitmaps.set(req.layer, emiBmp);
          hasEmissiveLayers.add(req.layer);
        }
        if (req.hudShade) {
          hasHudShadeLayers.add(req.layer);
        }
        if (req.liquid) {
          hasLiquidLayers.add(req.layer);
        }
        items.push({
          layer: req.layer,
          width: nrmBmp.width,
          height: nrmBmp.height,
          tiling: entry.tiling,
          masked: entry.masked,
          skyWrapX: req.skyWrapX,
        });
      }
    };

    const workers: Promise<void>[] = [];
    const n = Math.min(concurrency, Math.max(1, requests.length));
    for (let i = 0; i < n; i++) workers.push(worker());
    await Promise.all(workers);

    const layout = packAtlasSlots(layerCount, items);
    for (const layer of hasEmissiveLayers) {
      if (layer >= 0 && layer < layerCount) {
        layout.infoData[layer * HD_ENTRY_FLOATS + 5] |= PBR_FLAG_EMISSIVE;
      }
    }
    for (const layer of hasHudShadeLayers) {
      if (layer >= 0 && layer < layerCount) {
        layout.infoData[layer * HD_ENTRY_FLOATS + 5] |= PBR_FLAG_HUD_SHADE;
      }
    }
    for (const layer of hasLiquidLayers) {
      if (layer >= 0 && layer < layerCount) {
        layout.infoData[layer * HD_ENTRY_FLOATS + 5] |= PBR_FLAG_LIQUID;
      }
    }

    return {
      layout,
      normalBitmaps,
      ormBitmaps,
      emissiveBitmaps,
      loadedCount: items.length,
      emissiveCount: hasEmissiveLayers.size,
    };
  }
}

/**
 * Load & pack PBR normal/ORM/emissive atlases from a base PbrPackLoader layered
 * with an optional delta/overlay PbrPackLoader (reusing the cached base bundles
 * so switching e.g. Retro PBR -> Christmas Retro PBR never re-fetches base maps).
 */
export async function loadAndPackPbrLayered(
  layerCount: number,
  requests: PbrAssetRequest[],
  baseLoader: PbrPackLoader,
  overlayLoader: PbrPackLoader | null,
  concurrency = 16,
): Promise<PbrPackedAssets | null> {
  if (!overlayLoader) {
    return baseLoader.loadAndPack(layerCount, requests, concurrency);
  }
  const [baseManifest, overlayManifest] = await Promise.all([
    baseLoader.loadManifest(),
    overlayLoader.loadManifest(),
  ]);
  if (!baseManifest || !overlayManifest) return null;

  const baseCats = new Set<PbrCategory>();
  const overlayCats = new Set<PbrCategory>();
  for (const req of requests) {
    const upper = req.name.toUpperCase();
    if (overlayManifest.categories[req.category]?.[upper]) {
      overlayCats.add(req.category);
    } else if (baseManifest.categories[req.category]?.[upper]) {
      baseCats.add(req.category);
    }
  }

  const [baseBundles, overlayBundles] = await Promise.all([
    baseCats.size > 0
      ? Promise.all([...baseCats].map(async (c) => [c, await baseLoader.loadBundle(c)] as const)).then((p) => new Map(p))
      : Promise.resolve(new Map<PbrCategory, TextureBundle | null>()),
    overlayCats.size > 0
      ? Promise.all([...overlayCats].map(async (c) => [c, await overlayLoader.loadBundle(c)] as const)).then((p) => new Map(p))
      : Promise.resolve(new Map<PbrCategory, TextureBundle | null>()),
  ]);

  const normalBitmaps = new Map<number, ImageBitmap>();
  const ormBitmaps = new Map<number, ImageBitmap>();
  const emissiveBitmaps = new Map<number, ImageBitmap>();
  const items: PackItem[] = [];
  const hasEmissiveLayers = new Set<number>();
  const hasHudShadeLayers = new Set<number>();
  const hasLiquidLayers = new Set<number>();
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (cursor < requests.length) {
      const req = requests[cursor++];
      const upper = req.name.toUpperCase();
      const overlayEntry = overlayManifest.categories[req.category]?.[upper];
      const baseEntry = baseManifest.categories[req.category]?.[upper];
      const useOverlay = Boolean(overlayEntry);
      const entry = overlayEntry ?? baseEntry;
      if (!entry) continue;

      const activeLoader = useOverlay ? overlayLoader : baseLoader;
      const bundle = (useOverlay ? overlayBundles : baseBundles).get(req.category) ?? null;

      let [nrmBmp, ormBmp, emiBmp] = await Promise.all([
        activeLoader.loadFileBitmap(entry.normal, req.category, bundle),
        activeLoader.loadFileBitmap(entry.orm, req.category, bundle),
        entry.emissive ? activeLoader.loadFileBitmap(entry.emissive, req.category, bundle) : Promise.resolve(null),
      ]);
      // Fall back to base entry if an overlay tile failed to decode
      if ((!nrmBmp || !ormBmp) && useOverlay && baseEntry) {
        const fbBundle = baseBundles.get(req.category) ?? await baseLoader.loadBundle(req.category);
        [nrmBmp, ormBmp, emiBmp] = await Promise.all([
          baseLoader.loadFileBitmap(baseEntry.normal, req.category, fbBundle),
          baseLoader.loadFileBitmap(baseEntry.orm, req.category, fbBundle),
          baseEntry.emissive ? baseLoader.loadFileBitmap(baseEntry.emissive, req.category, fbBundle) : Promise.resolve(null),
        ]);
      }
      if (!nrmBmp || !ormBmp) continue;

      normalBitmaps.set(req.layer, nrmBmp);
      ormBitmaps.set(req.layer, ormBmp);
      if (emiBmp) {
        emissiveBitmaps.set(req.layer, emiBmp);
        hasEmissiveLayers.add(req.layer);
      }
      if (req.hudShade) hasHudShadeLayers.add(req.layer);
      if (req.liquid) hasLiquidLayers.add(req.layer);
      items.push({
        layer: req.layer,
        width: nrmBmp.width,
        height: nrmBmp.height,
        tiling: entry.tiling,
        masked: entry.masked,
        skyWrapX: req.skyWrapX,
      });
    }
  };

  const workers: Promise<void>[] = [];
  const n = Math.min(concurrency, Math.max(1, requests.length));
  for (let i = 0; i < n; i++) workers.push(worker());
  await Promise.all(workers);

  const layout = packAtlasSlots(layerCount, items);
  for (const layer of hasEmissiveLayers) {
    if (layer >= 0 && layer < layerCount) layout.infoData[layer * HD_ENTRY_FLOATS + 5] |= PBR_FLAG_EMISSIVE;
  }
  for (const layer of hasHudShadeLayers) {
    if (layer >= 0 && layer < layerCount) layout.infoData[layer * HD_ENTRY_FLOATS + 5] |= PBR_FLAG_HUD_SHADE;
  }
  for (const layer of hasLiquidLayers) {
    if (layer >= 0 && layer < layerCount) layout.infoData[layer * HD_ENTRY_FLOATS + 5] |= PBR_FLAG_LIQUID;
  }

  return {
    layout,
    normalBitmaps,
    ormBitmaps,
    emissiveBitmaps,
    loadedCount: items.length,
    emissiveCount: hasEmissiveLayers.size,
  };
}

// ---- Shared WGSL / GLSL Cook-Torrance GGX PBR Shading Helpers ---------------
//
// Core PBR shading (WGSL_PBR_CORE_HELPERS / GLSL_PBR_CORE_HELPERS) and
// standalone procedural liquid PBR (WGSL_PBR_LIQUID_HELPERS / GLSL_PBR_LIQUID_HELPERS)
// are split so specialized opaque/masked pipelines never pay register pressure
// for liquid noise, while WGSL_PBR_SHADE_HELPERS / GLSL_PBR_SHADE_HELPERS
// re-export the complete combined helper blocks for backwards compatibility.

export const WGSL_PBR_CORE_HELPERS = /* wgsl */ `
const PBR_PI : f32 = 3.14159265;
const PBR_INV_PI : f32 = 0.31830989;
const MAX_PBR_LIGHTS : u32 = ${MAX_PBR_LIGHTS}u;
const PBR_FLAG_EMISSIVE : u32 = ${PBR_FLAG_EMISSIVE}u;
const PBR_FLAG_LIQUID : u32 = ${PBR_FLAG_LIQUID}u;

struct PbrUniforms {
  camPos      : vec4f, // xyz = camera world pos
  params      : vec4f, // x = lightCount, y = timeSec, z = mode, w = unused
  lightPosRad : array<vec4f, ${MAX_PBR_LIGHTS}>, // xyz = world pos, w = 1 / (radius * radius)
  lightColInt : array<vec4f, ${MAX_PBR_LIGHTS}>, // rgb = linear color, w = intensity
};

// Fast pow-free sRGB <-> linear conversions (matches gamma 2.2 within <0.004 / <0.002).
fn pbrToLinear(c : vec3f) -> vec3f {
  let x = max(c, vec3f(0.0));
  return x * x * (0.24 * x + vec3f(0.76));
}

fn pbrToSrgb(c : vec3f) -> vec3f {
  let x = max(c, vec3f(0.0));
  let s1 = sqrt(x);
  let s2 = sqrt(s1);
  return max(vec3f(0.0), 0.995 * s1 + 0.075 * s2 - 0.07 * x);
}

fn pbrDistributionGGX(NdotH : f32, roughness : f32) -> f32 {
  let a = roughness * roughness;
  let a2 = a * a;
  let denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
  return a2 / max(PBR_PI * denom * denom, 0.0001);
}

fn pbrGeometrySchlickGGX(NdotV : f32, roughness : f32) -> f32 {
  let r = roughness + 1.0;
  let k = (r * r) * 0.125;
  return NdotV / max(NdotV * (1.0 - k) + k, 0.0001);
}

fn pbrGeometrySmith(NdotV : f32, NdotL : f32, roughness : f32) -> f32 {
  return pbrGeometrySchlickGGX(NdotV, roughness) * pbrGeometrySchlickGGX(NdotL, roughness);
}

fn pbrFresnelSchlick(cosTheta : f32, F0 : vec3f) -> vec3f {
  let m = clamp(1.0 - cosTheta, 0.0, 1.0);
  let m2 = m * m;
  return F0 + (vec3f(1.0) - F0) * (m2 * m2 * m);
}

fn pbrFresnelSchlickRoughness(cosTheta : f32, F0 : vec3f, roughness : f32) -> vec3f {
  let m = clamp(1.0 - cosTheta, 0.0, 1.0);
  let m2 = m * m;
  return F0 + (max(vec3f(1.0 - roughness), F0) - F0) * (m2 * m2 * m);
}

// Analytical 2.5D tangent-space normal perturbation for DOOM geometry:
//   - Flats (floors/ceilings) are strictly horizontal: T=(1,0,0), B=(0,0,1), N=(0,±1,0)
//   - Walls are strictly vertical: B=(0,-1,0), N=(nx,0,nz), T=(nz,0,-nx)
// Eliminates per-pixel 2x2 UV-derivative matrix inversion and Gram-Schmidt.
fn perturbNormalDoom25D(
  isFlat : bool,
  NgeoIn : vec3f,
  V : vec3f,
  nSample : vec3f,
) -> vec3f {
  let nMap = nSample * 2.0 - vec3f(1.0);
  let nz = max(nMap.z, 0.05);
  if (isFlat) {
    let sgn = select(-1.0, 1.0, V.y >= 0.0);
    return normalize(vec3f(nMap.x, sgn * nz, nMap.y));
  }
  var Ng = vec2f(NgeoIn.x, NgeoIn.z);
  let nLen2 = dot(Ng, Ng);
  if (nLen2 < 1e-8) { return vec3f(0.0, 1.0, 0.0); }
  Ng = Ng * inverseSqrt(nLen2);
  if (Ng.x * V.x + Ng.y * V.z < 0.0) { Ng = -Ng; }
  return normalize(vec3f(Ng.y * nMap.x + Ng.x * nz, -nMap.y, -Ng.x * nMap.x + Ng.y * nz));
}

fn perturbNormalSprite(camRight : vec3f, V : vec3f, mirror : u32, nSample : vec3f) -> vec3f {
  let rLen = max(length(camRight), 1e-5);
  let rightDir = camRight / rLen;
  var N = vec3f(rightDir.z, 0.0, -rightDir.x); // cross(rightDir, (0,1,0)) for horizontal camRight
  if (dot(N, V) < 0.0) { N = -N; }
  let T = select(rightDir, -rightDir, mirror != 0u);
  let nMap = nSample * 2.0 - vec3f(1.0);
  return normalize(T * nMap.x + vec3f(0.0, -nMap.y, 0.0) + N * max(nMap.z, 0.05));
}

// Procedural hemisphere + ceiling-strip / horizon environment IBL (pow-free Schlick lobe).
fn evalPbrEnv(dir : vec3f, roughness : f32) -> vec3f {
  let y = dir.y;
  var sky = mix(vec3f(0.32, 0.28, 0.24), vec3f(0.62, 0.66, 0.74), smoothstep(0.0, 0.75, y));
  sky = mix(sky, vec3f(0.08, 0.07, 0.06), smoothstep(0.0, 0.65, -y));
  let d1 = max(dot(dir, vec3f(0.5467, 0.7754, 0.3181)), 0.0);
  let d2 = max(dot(dir, vec3f(-0.6203, 0.6403, -0.4502)), 0.0);
  let e1 = mix(20.0, 2.5, roughness);
  let e2 = mix(16.0, 2.5, roughness);
  let band1 = d1 / max(e1 - e1 * d1 + d1, 1e-4);
  let band2 = d2 / max(e2 - e2 * d2 + d2, 1e-4);
  return sky + vec3f(0.85, 0.78, 0.66) * (band1 * 0.55) + vec3f(0.45, 0.62, 0.85) * (band2 * 0.38);
}

fn evalCookTorranceLight(
  N : vec3f,
  V : vec3f,
  L : vec3f,
  radiance : vec3f,
  albedoLin : vec3f,
  metallic : f32,
  roughness : f32,
  F0 : vec3f,
) -> vec3f {
  let NdotL = max(dot(N, L), 0.0);
  if (NdotL <= 0.0) { return vec3f(0.0); }
  let NdotV = max(dot(N, V), 0.04);
  let H = normalize(V + L);
  let NdotH = max(dot(N, H), 0.0);
  let HdotV = max(dot(H, V), 0.0);

  let NDF = pbrDistributionGGX(NdotH, roughness);
  let r = roughness + 1.0;
  let k = (r * r) * 0.125;
  let omk = 1.0 - k;
  let vis = 0.25 / max((NdotV * omk + k) * (NdotL * omk + k), 0.00025);
  let F = pbrFresnelSchlick(HdotV, F0);

  let spec = (NDF * vis) * F;
  let kD = (vec3f(1.0) - F) * (1.0 - metallic);
  return (kD * albedoLin * PBR_INV_PI + spec) * radiance * NdotL;
}

fn shadeDoomPbr(
  albedoSrgb : vec3f,
  N : vec3f,
  worldPos : vec3f,
  orm : vec3f,
  emissiveSrgb : vec3f,
  row : i32,
  palRow : u32,
  isFullbright : bool,
) -> vec3f {
  if (row == 32) {
    let luma = dot(albedoSrgb, vec3f(0.299, 0.587, 0.114));
    return applyDoomPaletteTint(vec3f(1.0 - luma), palRow);
  }

  let albedoLin = pbrToLinear(albedoSrgb);
  let ao = clamp(orm.r, 0.15, 1.0);
  let roughness = clamp(orm.g, 0.06, 0.96);
  let metallic = clamp(orm.b, 0.0, 0.96);
  let V = normalize(pbr.camPos.xyz - worldPos);
  let NdotV = max(dot(N, V), 0.05);
  let F0 = mix(vec3f(0.04), albedoLin, metallic);
  let oneMinusF0 = vec3f(1.0) - F0;
  let oneMinusMetallic = 1.0 - metallic;

  // Faithful DOOM sector luminance & distance falloff (pow-free gamma 2.15 fit)
  let doomShade = select(clamp(1.0 - f32(row) * (1.0 / 32.0), 0.02, 1.0), 1.0, isFullbright);
  let sectorLin = doomShade * doomShade * (0.188 * doomShade + 0.812);
  let secAo = sectorLin * ao;

  // Precompute pixel-invariant GGX terms once for key + all dynamic lights.
  let a = roughness * roughness;
  let a2 = a * a;
  let a2m1 = a2 - 1.0;
  let a2OverPi = a2 * PBR_INV_PI;
  let rK = roughness + 1.0;
  let k = (rK * rK) * 0.125;
  let omk = 1.0 - k;
  let gV = max(NdotV * omk + k, 0.0001);
  let specScale = a2OverPi * (0.25 / gV);
  let diffBase = albedoLin * (oneMinusMetallic * PBR_INV_PI);

  // Ambient + procedural IBL reflection
  let F_ibl = pbrFresnelSchlickRoughness(NdotV, F0, roughness);
  let kD_ibl = (vec3f(1.0) - F_ibl) * oneMinusMetallic;
  let hemi = mix(vec3f(0.54, 0.50, 0.48), vec3f(1.05, 1.02, 0.98), N.y * 0.5 + 0.5);
  let R = reflect(-V, N);
  let envSample = evalPbrEnv(R, roughness);
  let envStrength = mix(0.28, 1.15, metallic) * (1.0 - 0.58 * roughness);
  let ambient = (kD_ibl * albedoLin * hemi * 0.52 + F_ibl * envSample * envStrength) * secAo;

  // Overhead sector key light + opposing fill (pre-normalized directions)
  var Lo = vec3f(0.0);
  let keyDir = vec3f(0.3607, 0.8417, 0.4008);
  let keyNdotL = max(dot(N, keyDir), 0.0);
  if (keyNdotL > 0.0) {
    let Hk = normalize(V + keyDir);
    let NdotHk = max(dot(N, Hk), 0.0);
    let HdotVk = max(dot(Hk, V), 0.0);
    let denomK = NdotHk * NdotHk * a2m1 + 1.0;
    let specK = specScale / max(denomK * denomK * (keyNdotL * omk + k), 0.00001);
    let mk = 1.0 - HdotVk;
    let mk2 = mk * mk;
    let Fk = F0 + oneMinusF0 * (mk2 * mk2 * mk);
    Lo += (diffBase + Fk * (vec3f(specK) - diffBase)) * (vec3f(1.08, 1.04, 0.98) * (secAo * keyNdotL));
  }

  let bounceNdotL = max(dot(N, vec3f(-0.4253, -0.5873, -0.6886)), 0.0);
  Lo += diffBase * vec3f(0.28, 0.30, 0.34) * (secAo * bounceNdotL);

  // Frustum- & REJECT-culled dynamic point lights with squared-distance & backface early-out
  let lightCount = min(u32(pbr.params.x + 0.5), MAX_PBR_LIGHTS);
  for (var i = 0u; i < lightCount; i++) {
    let lp = pbr.lightPosRad[i];
    let delta = lp.xyz - worldPos;
    let dist2 = dot(delta, delta);
    let invR2 = lp.w;
    if (dist2 * invR2 < 1.0) {
      let ndlRaw = dot(N, delta);
      if (ndlRaw > 0.0) {
        let lc = pbr.lightColInt[i];
        let invDist = inverseSqrt(max(dist2, 1.0));
        let L = delta * invDist;
        let NdotL = ndlRaw * invDist;
        let d2Clamp = max(dist2, 1024.0);
        let win = max(1.0 - d2Clamp * invR2, 0.0);
        let atten = (win * win) / (1.0 + d2Clamp * 0.00020);
        let H = normalize(V + L);
        let NdotH = max(dot(N, H), 0.0);
        let HdotV = max(dot(H, V), 0.0);
        let denom = NdotH * NdotH * a2m1 + 1.0;
        let spec = specScale / max(denom * denom * (NdotL * omk + k), 0.00001);
        let m = 1.0 - HdotV;
        let m2 = m * m;
        let F = F0 + oneMinusF0 * (m2 * m2 * m);
        Lo += (diffBase + F * (vec3f(spec) - diffBase)) * (lc.rgb * (lc.w * atten * NdotL));
      }
    }
  }

  let emiLin = pbrToLinear(emissiveSrgb) * select(1.15, 1.55, isFullbright);
  let hdr = ambient + Lo + emiLin;
  let mapped = hdr / (vec3f(1.0) + hdr * 0.18);
  let srgb = clamp(pbrToSrgb(mapped), vec3f(0.0), vec3f(1.0));
  return applyDoomPaletteTint(srgb, palRow);
}
`;

export const WGSL_PBR_LIQUID_HELPERS = /* wgsl */ `
// Trig-free 2D value-noise hash (Dave Hoskins) for fast single-pass liquid PBR.
fn pbrLiquidHash21(p : vec2f) -> f32 {
  var p3 = fract(vec3f(p.x, p.y, p.x) * 0.1031);
  p3 += dot(p3, vec3f(p3.y, p3.z, p3.x) + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

fn pbrLiquidValueNoise(p : vec2f) -> f32 {
  let i = floor(p);
  let f = fract(p);
  let u = f * f * (vec2f(3.0) - 2.0 * f);
  let a = pbrLiquidHash21(i);
  let b = pbrLiquidHash21(i + vec2f(1.0, 0.0));
  let c = pbrLiquidHash21(i + vec2f(0.0, 1.0));
  let d = pbrLiquidHash21(i + vec2f(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

fn pbrLiquidNz(world : vec2f, invScale : f32, vel : vec2f, t : f32) -> f32 {
  return pbrLiquidValueNoise((world + vel * t) * invScale);
}

fn pbrLiquidSwell(p : vec2f, t : f32) -> f32 {
  return pbrLiquidNz(p, 1.0 / 70.0, vec2f(3.0, 1.7), t);
}

fn pbrLiquidSkin(p : vec2f, t : f32) -> f32 {
  return pbrLiquidSwell(p, t) * 0.55
       + pbrLiquidNz(p, 1.0 / 24.0, vec2f(-2.2, 2.8), t) * 0.30
       + pbrLiquidNz(p, 1.0 /  8.0, vec2f( 1.4, -1.9), t) * 0.15;
}

// Standalone single-pass liquid realtime PBR (world-space ripples, Beer-Lambert
// scattering, Fresnel reflections) when no post-process G-buffer liquid pass runs.
fn shadeDoomLiquidPbr(
  albedoSrgb : vec3f,
  worldPos : vec3f,
  viewDepth : f32,
  row : i32,
  palRow : u32,
) -> vec3f {
  if (row == 32) {
    let luma = dot(albedoSrgb, vec3f(0.299, 0.587, 0.114));
    return applyDoomPaletteTint(vec3f(1.0 - luma), palRow);
  }
  let viewDir = normalize(worldPos - pbr.camPos.xyz);
  let t = pbr.params.y;
  let fp = max(viewDepth * 0.0014, 0.05);
  let e = max(2.0, fp * 1.6);
  let s = pbrLiquidSwell(worldPos.xz, t);
  let h = s * 0.55
        + pbrLiquidNz(worldPos.xz, 1.0 / 24.0, vec2f(-2.2, 2.8), t) * 0.30
        + pbrLiquidNz(worldPos.xz, 1.0 /  8.0, vec2f( 1.4, -1.9), t) * 0.15;
  let gx = (h - pbrLiquidSkin(worldPos.xz + vec2f(e, 0.0), t)) / e;
  let gz = (h - pbrLiquidSkin(worldPos.xz + vec2f(0.0, e), t)) / e;
  let RELIEF = 11.0;
  let N = normalize(vec3f(gx * RELIEF, 1.0, gz * RELIEF));

  let eL = max(6.0, fp * 3.0);
  let sgx = (s - pbrLiquidSwell(worldPos.xz + vec2f(eL, 0.0), t)) / eL;
  let sgz = (s - pbrLiquidSwell(worldPos.xz + vec2f(0.0, eL), t)) / eL;
  let Nlo = normalize(vec3f(sgx * RELIEF, 1.0, sgz * RELIEF));

  let R = refract(viewDir, Nlo, 1.0 / 1.33);
  let murk = pbrLiquidNz(worldPos.xz + R.xz * 12.0, 1.0 / 120.0, vec2f(1.1, -0.9), t);
  let body = pbrLiquidNz(worldPos.xz + R.xz * 30.0, 1.0 / 300.0, vec2f(-0.5, 0.4), t);
  let thick = 0.30 + 1.70 * (body * 0.62 + murk * 0.38);

  let isGreen = albedoSrgb.g > albedoSrgb.r * 1.15 && albedoSrgb.g > albedoSrgb.b * 1.15;
  let tint = albedoSrgb / max(max(albedoSrgb.r, max(albedoSrgb.g, albedoSrgb.b)), 0.08);
  let absorb = select(vec3f(4.2) - tint * 3.1, vec3f(3.4, 0.95, 4.2), isGreen);
  let deepCol = select(tint * 0.06, vec3f(0.020, 0.055, 0.016), isGreen);
  let scatter = select(tint * 0.95, vec3f(0.42, 0.95, 0.24), isGreen);
  let trans = exp(-absorb * thick * 1.5);

  let sun = vec3f(0.458, 0.814, 0.356);
  let wrap = clamp(dot(N, sun) * 0.5 + 0.5, 0.0, 1.0);
  let fwd0 = clamp(dot(viewDir, -sun) * 0.5 + 0.5, 0.0, 1.0);
  let fwd2 = fwd0 * fwd0;
  let fwd = fwd2 * fwd2;
  let sectorShade = mix(0.45, 1.0, clamp(1.0 - f32(row) * (1.0 / 32.0), 0.02, 1.0));
  var col = (deepCol + trans * (wrap * 0.60 + fwd * 0.80) * scatter) * sectorShade;
  let murkCol = select(tint * 0.14, vec3f(0.06, 0.15, 0.035), isGreen);
  col += murkCol * murk * max(trans.g, max(trans.r, trans.b));

  let H = normalize(sun - viewDir);
  let ndh = max(dot(N, H), 0.0);
  let ndh2 = ndh * ndh; let ndh4 = ndh2 * ndh2; let ndh8 = ndh4 * ndh4; let ndh16 = ndh8 * ndh8;
  let spec = ndh16 * ndh16 * ndh8 * ndh4 * ndh;
  let mf = 1.0 - max(dot(N, -viewDir), 0.0);
  let mf2 = mf * mf;
  let fres = mf2 * mf2 * mf;
  let envSrgb = pbrToSrgb(evalPbrEnv(reflect(viewDir, N), 0.08));
  col = mix(col, envSrgb, clamp(0.06 + fres * 0.85, 0.0, 0.62));
  col += vec3f(0.75, 0.95, 0.70) * spec * sectorShade;
  return applyDoomPaletteTint(clamp(col, vec3f(0.0), vec3f(1.0)), palRow);
}
`;

// General screen-space tangent-frame fallback (retained for WGSL/GLSL parity & future arbitrary 3D meshes).
const WGSL_PBR_LEGACY_TBN = /* wgsl */ `
fn perturbNormalWorld(
  NgeoIn : vec3f,
  V : vec3f,
  dPdx : vec3f,
  dPdy : vec3f,
  duvdx : vec2f,
  duvdy : vec2f,
  nSample : vec3f,
) -> vec3f {
  var N = NgeoIn;
  let nLen2 = dot(N, N);
  if (nLen2 < 1e-8) { return vec3f(0.0, 1.0, 0.0); }
  N = N * inverseSqrt(nLen2);
  if (dot(N, V) < 0.0) { N = -N; }

  let nMap = nSample * 2.0 - vec3f(1.0);
  let det = duvdx.x * duvdy.y - duvdx.y * duvdy.x;
  if (abs(det) < 1e-9) { return N; }
  let invDet = 1.0 / det;
  var T = (dPdx * duvdy.y - dPdy * duvdx.y) * invDet;
  var B = (dPdy * duvdx.x - dPdx * duvdy.x) * invDet;
  T = T - N * dot(N, T);
  B = B - N * dot(N, B);
  let tLen2 = dot(T, T);
  let bLen2 = dot(B, B);
  if (tLen2 < 1e-8 || bLen2 < 1e-8) { return N; }
  T = T * inverseSqrt(tLen2);
  B = B * inverseSqrt(bLen2);
  return normalize(T * nMap.x + B * nMap.y + N * max(nMap.z, 0.05));
}
`;

export const WGSL_PBR_SHADE_HELPERS = `${WGSL_PBR_CORE_HELPERS}${WGSL_PBR_LEGACY_TBN}${WGSL_PBR_LIQUID_HELPERS}`;

export const WGSL_HUD_PBR_HELPER = /* wgsl */ `
const PBR_FLAG_EMISSIVE : u32 = ${PBR_FLAG_EMISSIVE}u;
const PBR_FLAG_HUD_SHADE : u32 = ${PBR_FLAG_HUD_SHADE}u;

fn shadeHudPbr(
  albedoSrgb : vec3f,
  nSample : vec3f,
  ormSample : vec3f,
  emiSample : vec3f,
  uv : vec2f,
  yawRad : f32,
  playerLight : f32,
  extraLight : f32,
  isWeapon : bool,
  palRow : u32,
) -> vec3f {
  let xAlb = max(albedoSrgb, vec3f(0.0));
  let albedoLin = xAlb * xAlb * (0.24 * xAlb + vec3f(0.76));
  let ao = clamp(ormSample.r, 0.2, 1.0);
  let roughness = clamp(ormSample.g, 0.08, 0.94);
  let metallic = clamp(ormSample.b, 0.0, 0.94);

  var nMap = nSample * 2.0 - vec3f(1.0);
  nMap.y = -nMap.y;
  let N = normalize(vec3f(nMap.xy, max(nMap.z, 0.10)));
  let V = normalize(vec3f((0.5 - uv.x) * 0.25, (uv.y - 0.5) * 0.20, 1.0));
  let NdotV = max(dot(N, V), 0.08);
  let F0 = mix(vec3f(0.04), albedoLin, metallic);

  // Rotating directional key light as the player turns + overhead bounce
  let keyDir = normalize(vec3f(sin(yawRad + 0.65) * 0.62, 0.68, 0.55 + 0.20 * cos(yawRad)));
  let H = normalize(V + keyDir);
  let NdotL = max(dot(N, keyDir), 0.0);
  let NdotH = max(dot(N, H), 0.0);
  let a = roughness * roughness;
  let a2 = a * a;
  let denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
  let NDF = a2 / max(3.14159265 * denom * denom, 0.0001);
  let rK = roughness + 1.0;
  let k = (rK * rK) * 0.125;
  let omk = 1.0 - k;
  let vis = 0.25 / max((NdotV * omk + k) * (max(NdotL, 0.05) * omk + k), 0.0005);
  let mF = clamp(1.0 - max(dot(H, V), 0.0), 0.0, 1.0);
  let mF2 = mF * mF;
  let F = F0 + (vec3f(1.0) - F0) * (mF2 * mF2 * mF);
  let spec = (NDF * vis) * F;
  let kD = (vec3f(1.0) - F) * (1.0 - metallic);

  let sectorBase = select(0.76, clamp(playerLight, 0.24, 1.0), isWeapon);
  let sectorLin = sectorBase * sectorBase * (0.20 + 0.80 * sqrt(sectorBase));
  let flashBoost = clamp(extraLight, 0.0, 2.0) * select(0.28, 0.72, isWeapon);

  let R = reflect(-V, N);
  let dEnv = max(dot(R, keyDir), 0.0);
  let eEnv = mix(14.0, 2.0, roughness);
  let envBand = dEnv / max(eEnv - eEnv * dEnv + dEnv, 1e-4);
  let envCol = mix(vec3f(0.26, 0.25, 0.24), vec3f(0.75, 0.78, 0.85), R.y * 0.5 + 0.5) + vec3f(0.85, 0.80, 0.72) * (envBand * 0.55);
  let mIbl = clamp(1.0 - NdotV, 0.0, 1.0);
  let mIbl2 = mIbl * mIbl;
  let F_ibl = F0 + (max(vec3f(1.0 - roughness), F0) - F0) * (mIbl2 * mIbl2 * mIbl);

  let ambient = ((vec3f(1.0) - F_ibl) * (1.0 - metallic) * albedoLin * 0.62 + F_ibl * envCol * mix(0.25, 1.05, metallic) * (1.0 - 0.5 * roughness)) * sectorLin * ao;
  let keyTerm = (kD * albedoLin * 0.31830989 + spec) * vec3f(1.05, 1.02, 0.98) * (sectorLin + flashBoost * 0.45) * NdotL * ao;
  let flashTerm = (kD * albedoLin * 0.32 + F0 * 0.35) * vec3f(1.0, 0.68, 0.28) * flashBoost * max(dot(N, vec3f(0.0, 0.3522, 0.9359)), 0.0);
  let xEmi = max(emiSample, vec3f(0.0));
  let emiLin = xEmi * xEmi * (0.24 * xEmi + vec3f(0.76)) * 1.25;

  let hdr = ambient + keyTerm + flashTerm + emiLin;
  let mapped = max(hdr / (vec3f(1.0) + hdr * 0.16), vec3f(0.0));
  let s1 = sqrt(mapped);
  let s2 = sqrt(s1);
  let srgb = clamp(0.995 * s1 + 0.075 * s2 - 0.07 * mapped, vec3f(0.0), vec3f(1.0));
  return applyDoomPaletteTint(srgb, palRow);
}
`;

export const GLSL_PBR_CORE_HELPERS = /* glsl */ `
const float PBR_PI = 3.14159265;
const float PBR_INV_PI = 0.31830989;
const int MAX_PBR_LIGHTS = ${MAX_PBR_LIGHTS};
const int PBR_FLAG_EMISSIVE = ${PBR_FLAG_EMISSIVE};
const int PBR_FLAG_LIQUID = ${PBR_FLAG_LIQUID};

uniform vec3 u_pbrCamPos;
uniform vec4 u_pbrParams;
uniform vec4 u_pbrLightPosRad[${MAX_PBR_LIGHTS}];
uniform vec4 u_pbrLightColInt[${MAX_PBR_LIGHTS}];

vec3 pbrToLinear(vec3 c) {
  vec3 x = max(c, vec3(0.0));
  return x * x * (0.24 * x + vec3(0.76));
}

vec3 pbrToSrgb(vec3 c) {
  vec3 x = max(c, vec3(0.0));
  vec3 s1 = sqrt(x);
  vec3 s2 = sqrt(s1);
  return max(vec3(0.0), 0.995 * s1 + 0.075 * s2 - 0.07 * x);
}

float pbrDistributionGGX(float NdotH, float roughness) {
  float a = roughness * roughness;
  float a2 = a * a;
  float denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
  return a2 / max(PBR_PI * denom * denom, 0.0001);
}

float pbrGeometrySchlickGGX(float NdotV, float roughness) {
  float r = roughness + 1.0;
  float k = (r * r) * 0.125;
  return NdotV / max(NdotV * (1.0 - k) + k, 0.0001);
}

float pbrGeometrySmith(float NdotV, float NdotL, float roughness) {
  return pbrGeometrySchlickGGX(NdotV, roughness) * pbrGeometrySchlickGGX(NdotL, roughness);
}

vec3 pbrFresnelSchlick(float cosTheta, vec3 F0) {
  float m = clamp(1.0 - cosTheta, 0.0, 1.0);
  float m2 = m * m;
  return F0 + (vec3(1.0) - F0) * (m2 * m2 * m);
}

vec3 pbrFresnelSchlickRoughness(float cosTheta, vec3 F0, float roughness) {
  float m = clamp(1.0 - cosTheta, 0.0, 1.0);
  float m2 = m * m;
  return F0 + (max(vec3(1.0 - roughness), F0) - F0) * (m2 * m2 * m);
}

vec3 perturbNormalDoom25D(
  bool isFlat,
  vec3 NgeoIn,
  vec3 V,
  vec3 nSample
) {
  vec3 nMap = nSample * 2.0 - vec3(1.0);
  float nz = max(nMap.z, 0.05);
  if (isFlat) {
    float sgn = (V.y >= 0.0) ? 1.0 : -1.0;
    return normalize(vec3(nMap.x, sgn * nz, nMap.y));
  }
  vec2 Ng = vec2(NgeoIn.x, NgeoIn.z);
  float nLen2 = dot(Ng, Ng);
  if (nLen2 < 1e-8) return vec3(0.0, 1.0, 0.0);
  Ng = Ng * inversesqrt(nLen2);
  if (Ng.x * V.x + Ng.y * V.z < 0.0) Ng = -Ng;
  return normalize(vec3(Ng.y * nMap.x + Ng.x * nz, -nMap.y, -Ng.x * nMap.x + Ng.y * nz));
}

vec3 perturbNormalSprite(vec3 camRight, vec3 V, int mirror, vec3 nSample) {
  float rLen = max(length(camRight), 1e-5);
  vec3 rightDir = camRight / rLen;
  vec3 N = vec3(rightDir.z, 0.0, -rightDir.x);
  if (dot(N, V) < 0.0) N = -N;
  vec3 T = (mirror != 0) ? -rightDir : rightDir;
  vec3 nMap = nSample * 2.0 - vec3(1.0);
  return normalize(T * nMap.x + vec3(0.0, -nMap.y, 0.0) + N * max(nMap.z, 0.05));
}

vec3 evalPbrEnv(vec3 dir, float roughness) {
  float y = dir.y;
  vec3 sky = mix(vec3(0.32, 0.28, 0.24), vec3(0.62, 0.66, 0.74), smoothstep(0.0, 0.75, y));
  sky = mix(sky, vec3(0.08, 0.07, 0.06), smoothstep(0.0, 0.65, -y));
  float d1 = max(dot(dir, vec3(0.5467, 0.7754, 0.3181)), 0.0);
  float d2 = max(dot(dir, vec3(-0.6203, 0.6403, -0.4502)), 0.0);
  float e1 = mix(20.0, 2.5, roughness);
  float e2 = mix(16.0, 2.5, roughness);
  float band1 = d1 / max(e1 - e1 * d1 + d1, 1e-4);
  float band2 = d2 / max(e2 - e2 * d2 + d2, 1e-4);
  return sky + vec3(0.85, 0.78, 0.66) * (band1 * 0.55) + vec3(0.45, 0.62, 0.85) * (band2 * 0.38);
}

vec3 evalCookTorranceLight(
  vec3 N,
  vec3 V,
  vec3 L,
  vec3 radiance,
  vec3 albedoLin,
  float metallic,
  float roughness,
  vec3 F0
) {
  float NdotL = max(dot(N, L), 0.0);
  if (NdotL <= 0.0) return vec3(0.0);
  float NdotV = max(dot(N, V), 0.04);
  vec3 H = normalize(V + L);
  float NdotH = max(dot(N, H), 0.0);
  float HdotV = max(dot(H, V), 0.0);

  float NDF = pbrDistributionGGX(NdotH, roughness);
  float r = roughness + 1.0;
  float k = (r * r) * 0.125;
  float omk = 1.0 - k;
  float vis = 0.25 / max((NdotV * omk + k) * (NdotL * omk + k), 0.00025);
  vec3 F = pbrFresnelSchlick(HdotV, F0);

  vec3 spec = (NDF * vis) * F;
  vec3 kD = (vec3(1.0) - F) * (1.0 - metallic);
  return (kD * albedoLin * PBR_INV_PI + spec) * radiance * NdotL;
}

vec3 shadeDoomPbr(
  vec3 albedoSrgb,
  vec3 N,
  vec3 worldPos,
  vec3 orm,
  vec3 emissiveSrgb,
  int row,
  int palRow,
  bool isFullbright
) {
  if (row == 32) {
    float luma = dot(albedoSrgb, vec3(0.299, 0.587, 0.114));
    return applyDoomPaletteTint(vec3(1.0 - luma), palRow);
  }

  vec3 albedoLin = pbrToLinear(albedoSrgb);
  float ao = clamp(orm.r, 0.15, 1.0);
  float roughness = clamp(orm.g, 0.06, 0.96);
  float metallic = clamp(orm.b, 0.0, 0.96);
  vec3 V = normalize(u_pbrCamPos - worldPos);
  float NdotV = max(dot(N, V), 0.05);
  vec3 F0 = mix(vec3(0.04), albedoLin, metallic);
  vec3 oneMinusF0 = vec3(1.0) - F0;
  float oneMinusMetallic = 1.0 - metallic;

  float doomShade = isFullbright ? 1.0 : clamp(1.0 - float(row) * (1.0 / 32.0), 0.02, 1.0);
  float sectorLin = doomShade * doomShade * (0.188 * doomShade + 0.812);
  float secAo = sectorLin * ao;

  float a = roughness * roughness;
  float a2 = a * a;
  float a2m1 = a2 - 1.0;
  float a2OverPi = a2 * PBR_INV_PI;
  float rK = roughness + 1.0;
  float k = (rK * rK) * 0.125;
  float omk = 1.0 - k;
  float gV = max(NdotV * omk + k, 0.0001);
  float specScale = a2OverPi * (0.25 / gV);
  vec3 diffBase = albedoLin * (oneMinusMetallic * PBR_INV_PI);

  vec3 F_ibl = pbrFresnelSchlickRoughness(NdotV, F0, roughness);
  vec3 kD_ibl = (vec3(1.0) - F_ibl) * oneMinusMetallic;
  vec3 hemi = mix(vec3(0.54, 0.50, 0.48), vec3(1.05, 1.02, 0.98), N.y * 0.5 + 0.5);
  vec3 R = reflect(-V, N);
  vec3 envSample = evalPbrEnv(R, roughness);
  float envStrength = mix(0.28, 1.15, metallic) * (1.0 - 0.58 * roughness);
  vec3 ambient = (kD_ibl * albedoLin * hemi * 0.52 + F_ibl * envSample * envStrength) * secAo;

  vec3 Lo = vec3(0.0);
  vec3 keyDir = vec3(0.3607, 0.8417, 0.4008);
  float keyNdotL = max(dot(N, keyDir), 0.0);
  if (keyNdotL > 0.0) {
    vec3 Hk = normalize(V + keyDir);
    float NdotHk = max(dot(N, Hk), 0.0);
    float HdotVk = max(dot(Hk, V), 0.0);
    float denomK = NdotHk * NdotHk * a2m1 + 1.0;
    float specK = specScale / max(denomK * denomK * (keyNdotL * omk + k), 0.00001);
    float mk = 1.0 - HdotVk;
    float mk2 = mk * mk;
    vec3 Fk = F0 + oneMinusF0 * (mk2 * mk2 * mk);
    Lo += (diffBase + Fk * (vec3(specK) - diffBase)) * (vec3(1.08, 1.04, 0.98) * (secAo * keyNdotL));
  }

  float bounceNdotL = max(dot(N, vec3(-0.4253, -0.5873, -0.6886)), 0.0);
  Lo += diffBase * vec3(0.28, 0.30, 0.34) * (secAo * bounceNdotL);

  int lightCount = min(int(u_pbrParams.x + 0.5), MAX_PBR_LIGHTS);
  for (int i = 0; i < MAX_PBR_LIGHTS; i++) {
    if (i >= lightCount) break;
    vec4 lp = u_pbrLightPosRad[i];
    vec3 delta = lp.xyz - worldPos;
    float dist2 = dot(delta, delta);
    float invR2 = lp.w;
    if (dist2 * invR2 < 1.0) {
      float ndlRaw = dot(N, delta);
      if (ndlRaw > 0.0) {
        vec4 lc = u_pbrLightColInt[i];
        float invDist = inversesqrt(max(dist2, 1.0));
        vec3 L = delta * invDist;
        float NdotL = ndlRaw * invDist;
        float d2Clamp = max(dist2, 1024.0);
        float win = max(1.0 - d2Clamp * invR2, 0.0);
        float atten = (win * win) / (1.0 + d2Clamp * 0.00020);
        vec3 H = normalize(V + L);
        float NdotH = max(dot(N, H), 0.0);
        float HdotV = max(dot(H, V), 0.0);
        float denom = NdotH * NdotH * a2m1 + 1.0;
        float spec = specScale / max(denom * denom * (NdotL * omk + k), 0.00001);
        float m = 1.0 - HdotV;
        float m2 = m * m;
        vec3 F = F0 + oneMinusF0 * (m2 * m2 * m);
        Lo += (diffBase + F * (vec3(spec) - diffBase)) * (lc.rgb * (lc.w * atten * NdotL));
      }
    }
  }

  vec3 emiLin = pbrToLinear(emissiveSrgb) * (isFullbright ? 1.55 : 1.15);
  vec3 hdr = ambient + Lo + emiLin;
  vec3 mapped = hdr / (vec3(1.0) + hdr * 0.18);
  vec3 srgb = clamp(pbrToSrgb(mapped), vec3(0.0), vec3(1.0));
  return applyDoomPaletteTint(srgb, palRow);
}
`;

export const GLSL_PBR_LIQUID_HELPERS = /* glsl */ `
float pbrLiquidHash21(vec2 p) {
  vec3 p3 = fract(vec3(p.x, p.y, p.x) * 0.1031);
  p3 += dot(p3, vec3(p3.y, p3.z, p3.x) + 33.33);
  return fract((p3.x + p3.y) * p3.z);
}

float pbrLiquidValueNoise(vec2 p) {
  vec2 i = floor(p);
  vec2 f = fract(p);
  vec2 u = f * f * (vec2(3.0) - 2.0 * f);
  float a = pbrLiquidHash21(i);
  float b = pbrLiquidHash21(i + vec2(1.0, 0.0));
  float c = pbrLiquidHash21(i + vec2(0.0, 1.0));
  float d = pbrLiquidHash21(i + vec2(1.0, 1.0));
  return mix(mix(a, b, u.x), mix(c, d, u.x), u.y);
}

float pbrLiquidNz(vec2 world, float invScale, vec2 vel, float t) {
  return pbrLiquidValueNoise((world + vel * t) * invScale);
}

float pbrLiquidSwell(vec2 p, float t) {
  return pbrLiquidNz(p, 1.0 / 70.0, vec2(3.0, 1.7), t);
}

float pbrLiquidSkin(vec2 p, float t) {
  return pbrLiquidSwell(p, t) * 0.55
       + pbrLiquidNz(p, 1.0 / 24.0, vec2(-2.2, 2.8), t) * 0.30
       + pbrLiquidNz(p, 1.0 /  8.0, vec2( 1.4, -1.9), t) * 0.15;
}

vec3 shadeDoomLiquidPbr(
  vec3 albedoSrgb,
  vec3 worldPos,
  float viewDepth,
  int row,
  int palRow
) {
  if (row == 32) {
    float luma = dot(albedoSrgb, vec3(0.299, 0.587, 0.114));
    return applyDoomPaletteTint(vec3(1.0 - luma), palRow);
  }
  vec3 viewDir = normalize(worldPos - u_pbrCamPos);
  float t = u_pbrParams.y;
  float fp = max(viewDepth * 0.0014, 0.05);
  float e = max(2.0, fp * 1.6);
  float s = pbrLiquidSwell(worldPos.xz, t);
  float h = s * 0.55
          + pbrLiquidNz(worldPos.xz, 1.0 / 24.0, vec2(-2.2, 2.8), t) * 0.30
          + pbrLiquidNz(worldPos.xz, 1.0 /  8.0, vec2( 1.4, -1.9), t) * 0.15;
  float gx = (h - pbrLiquidSkin(worldPos.xz + vec2(e, 0.0), t)) / e;
  float gz = (h - pbrLiquidSkin(worldPos.xz + vec2(0.0, e), t)) / e;
  float RELIEF = 11.0;
  vec3 N = normalize(vec3(gx * RELIEF, 1.0, gz * RELIEF));

  float eL = max(6.0, fp * 3.0);
  float sgx = (s - pbrLiquidSwell(worldPos.xz + vec2(eL, 0.0), t)) / eL;
  float sgz = (s - pbrLiquidSwell(worldPos.xz + vec2(0.0, eL), t)) / eL;
  vec3 Nlo = normalize(vec3(sgx * RELIEF, 1.0, sgz * RELIEF));

  vec3 R = refract(viewDir, Nlo, 1.0 / 1.33);
  float murk = pbrLiquidNz(worldPos.xz + R.xz * 12.0, 1.0 / 120.0, vec2(1.1, -0.9), t);
  float body = pbrLiquidNz(worldPos.xz + R.xz * 30.0, 1.0 / 300.0, vec2(-0.5, 0.4), t);
  float thick = 0.30 + 1.70 * (body * 0.62 + murk * 0.38);

  bool isGreen = albedoSrgb.g > albedoSrgb.r * 1.15 && albedoSrgb.g > albedoSrgb.b * 1.15;
  vec3 tint = albedoSrgb / max(max(albedoSrgb.r, max(albedoSrgb.g, albedoSrgb.b)), 0.08);
  vec3 absorb = isGreen ? vec3(3.4, 0.95, 4.2) : (vec3(4.2) - tint * 3.1);
  vec3 deepCol = isGreen ? vec3(0.020, 0.055, 0.016) : (tint * 0.06);
  vec3 scatter = isGreen ? vec3(0.42, 0.95, 0.24) : (tint * 0.95);
  vec3 trans = exp(-absorb * thick * 1.5);

  vec3 sun = vec3(0.458, 0.814, 0.356);
  float wrap = clamp(dot(N, sun) * 0.5 + 0.5, 0.0, 1.0);
  float fwd0 = clamp(dot(viewDir, -sun) * 0.5 + 0.5, 0.0, 1.0);
  float fwd2 = fwd0 * fwd0;
  float fwd = fwd2 * fwd2;
  float sectorShade = mix(0.45, 1.0, clamp(1.0 - float(row) * (1.0 / 32.0), 0.02, 1.0));
  vec3 col = (deepCol + trans * (wrap * 0.60 + fwd * 0.80) * scatter) * sectorShade;
  vec3 murkCol = isGreen ? vec3(0.06, 0.15, 0.035) : (tint * 0.14);
  col += murkCol * murk * max(trans.g, max(trans.r, trans.b));

  vec3 H = normalize(sun - viewDir);
  float ndh = max(dot(N, H), 0.0);
  float ndh2 = ndh * ndh; float ndh4 = ndh2 * ndh2; float ndh8 = ndh4 * ndh4; float ndh16 = ndh8 * ndh8;
  float spec = ndh16 * ndh16 * ndh8 * ndh4 * ndh;
  float mf = 1.0 - max(dot(N, -viewDir), 0.0);
  float mf2 = mf * mf;
  float fres = mf2 * mf2 * mf;
  vec3 envSrgb = pbrToSrgb(evalPbrEnv(reflect(viewDir, N), 0.08));
  col = mix(col, envSrgb, clamp(0.06 + fres * 0.85, 0.0, 0.62));
  col += vec3(0.75, 0.95, 0.70) * spec * sectorShade;
  return applyDoomPaletteTint(clamp(col, vec3(0.0), vec3(1.0)), palRow);
}
`;

const GLSL_PBR_LEGACY_TBN = /* glsl */ `
vec3 perturbNormalWorld(
  vec3 NgeoIn,
  vec3 V,
  vec3 dPdx,
  vec3 dPdy,
  vec2 duvdx,
  vec2 duvdy,
  vec3 nSample
) {
  vec3 N = NgeoIn;
  float nLen2 = dot(N, N);
  if (nLen2 < 1e-8) return vec3(0.0, 1.0, 0.0);
  N = N * inversesqrt(nLen2);
  if (dot(N, V) < 0.0) N = -N;

  vec3 nMap = nSample * 2.0 - vec3(1.0);
  float det = duvdx.x * duvdy.y - duvdx.y * duvdy.x;
  if (abs(det) < 1e-9) return N;
  float invDet = 1.0 / det;
  vec3 T = (dPdx * duvdy.y - dPdy * duvdx.y) * invDet;
  vec3 B = (dPdy * duvdx.x - dPdx * duvdy.x) * invDet;
  T = T - N * dot(N, T);
  B = B - N * dot(N, B);
  float tLen2 = dot(T, T);
  float bLen2 = dot(B, B);
  if (tLen2 < 1e-8 || bLen2 < 1e-8) return N;
  T = T * inversesqrt(tLen2);
  B = B * inversesqrt(bLen2);
  return normalize(T * nMap.x + B * nMap.y + N * max(nMap.z, 0.05));
}
`;

export const GLSL_PBR_SHADE_HELPERS = `${GLSL_PBR_CORE_HELPERS}${GLSL_PBR_LEGACY_TBN}${GLSL_PBR_LIQUID_HELPERS}`;

export const GLSL_HUD_PBR_HELPER = /* glsl */ `
const int PBR_FLAG_EMISSIVE = ${PBR_FLAG_EMISSIVE};
const int PBR_FLAG_HUD_SHADE = ${PBR_FLAG_HUD_SHADE};

vec3 shadeHudPbr(
  vec3 albedoSrgb,
  vec3 nSample,
  vec3 ormSample,
  vec3 emiSample,
  vec2 uv,
  float yawRad,
  float playerLight,
  float extraLight,
  bool isWeapon,
  int palRow
) {
  vec3 xAlb = max(albedoSrgb, vec3(0.0));
  vec3 albedoLin = xAlb * xAlb * (0.24 * xAlb + vec3(0.76));
  float ao = clamp(ormSample.r, 0.2, 1.0);
  float roughness = clamp(ormSample.g, 0.08, 0.94);
  float metallic = clamp(ormSample.b, 0.0, 0.94);

  vec3 nMap = nSample * 2.0 - vec3(1.0);
  nMap.y = -nMap.y;
  vec3 N = normalize(vec3(nMap.xy, max(nMap.z, 0.10)));
  vec3 V = normalize(vec3((0.5 - uv.x) * 0.25, (uv.y - 0.5) * 0.20, 1.0));
  float NdotV = max(dot(N, V), 0.08);
  vec3 F0 = mix(vec3(0.04), albedoLin, metallic);

  vec3 keyDir = normalize(vec3(sin(yawRad + 0.65) * 0.62, 0.68, 0.55 + 0.20 * cos(yawRad)));
  vec3 H = normalize(V + keyDir);
  float NdotL = max(dot(N, keyDir), 0.0);
  float NdotH = max(dot(N, H), 0.0);
  float a = roughness * roughness;
  float a2 = a * a;
  float denom = NdotH * NdotH * (a2 - 1.0) + 1.0;
  float NDF = a2 / max(3.14159265 * denom * denom, 0.0001);
  float rK = roughness + 1.0;
  float k = (rK * rK) * 0.125;
  float omk = 1.0 - k;
  float vis = 0.25 / max((NdotV * omk + k) * (max(NdotL, 0.05) * omk + k), 0.0005);
  float mF = clamp(1.0 - max(dot(H, V), 0.0), 0.0, 1.0);
  float mF2 = mF * mF;
  vec3 F = F0 + (vec3(1.0) - F0) * (mF2 * mF2 * mF);
  vec3 spec = (NDF * vis) * F;
  vec3 kD = (vec3(1.0) - F) * (1.0 - metallic);

  float sectorBase = isWeapon ? clamp(playerLight, 0.24, 1.0) : 0.76;
  float sectorLin = sectorBase * sectorBase * (0.20 + 0.80 * sqrt(sectorBase));
  float flashBoost = clamp(extraLight, 0.0, 2.0) * (isWeapon ? 0.72 : 0.28);

  vec3 R = reflect(-V, N);
  float dEnv = max(dot(R, keyDir), 0.0);
  float eEnv = mix(14.0, 2.0, roughness);
  float envBand = dEnv / max(eEnv - eEnv * dEnv + dEnv, 1e-4);
  vec3 envCol = mix(vec3(0.26, 0.25, 0.24), vec3(0.75, 0.78, 0.85), R.y * 0.5 + 0.5) + vec3(0.85, 0.80, 0.72) * (envBand * 0.55);
  float mIbl = clamp(1.0 - NdotV, 0.0, 1.0);
  float mIbl2 = mIbl * mIbl;
  vec3 F_ibl = F0 + (max(vec3(1.0 - roughness), F0) - F0) * (mIbl2 * mIbl2 * mIbl);

  vec3 ambient = ((vec3(1.0) - F_ibl) * (1.0 - metallic) * albedoLin * 0.62 + F_ibl * envCol * mix(0.25, 1.05, metallic) * (1.0 - 0.5 * roughness)) * sectorLin * ao;
  vec3 keyTerm = (kD * albedoLin * 0.31830989 + spec) * vec3(1.05, 1.02, 0.98) * (sectorLin + flashBoost * 0.45) * NdotL * ao;
  vec3 flashTerm = (kD * albedoLin * 0.32 + F0 * 0.35) * vec3(1.0, 0.68, 0.28) * flashBoost * max(dot(N, vec3(0.0, 0.3522, 0.9359)), 0.0);
  vec3 xEmi = max(emiSample, vec3(0.0));
  vec3 emiLin = xEmi * xEmi * (0.24 * xEmi + vec3(0.76)) * 1.25;

  vec3 hdr = ambient + keyTerm + flashTerm + emiLin;
  vec3 mapped = max(hdr / (vec3(1.0) + hdr * 0.16), vec3(0.0));
  vec3 s1 = sqrt(mapped);
  vec3 s2 = sqrt(s1);
  vec3 srgb = clamp(0.995 * s1 + 0.075 * s2 - 0.07 * mapped, vec3(0.0), vec3(1.0));
  return applyDoomPaletteTint(srgb, palRow);
}
`;
