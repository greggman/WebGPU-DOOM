// Upscaled HD texture pack manifest, bitmap cache, and 2D packed texture-array
// atlas builder (backend-agnostic; consumed by both WebGPU and WebGL2 backends).
//
// Design:
//   - Assets live under ./texture/upscaled/{walls,flats,sprites,hud}/<NAME>.webp
//     indexed by ./texture/upscaled/manifest.json.
//   - All textures are packed at runtime into 2048x2048 rgba8unorm array pages
//     with 8px gutters (wrapped for tiling walls/flats, X-wrapped/Y-clamped for
//     skies, edge-clamped for sprites/HUD) on 8px-aligned slots, allowing 4 clean
//     mip levels (0..3, lodMaxClamp = 3.0) with zero cross-tile bleed and zero
//     wrap seams via textureSampleGrad / textureGrad.
//   - Missing or failed assets get page = -1 in the per-layer HdEntry table,
//     causing shaders to fall back seamlessly to the original indexed WAD layer.
//   - Tiles are fetched from one build-time bundle per category
//     (./texture/upscaled/bundles/<category>.bin, see texture-bundle.ts) so a
//     pack switch is a handful of requests instead of ~800 individual files;
//     per-tile fetches remain the fallback, rate-limited and retried through
//     the shared asset-fetch gate.

import { AssetFetchGate, defaultAssetFetchGate, fetchAsset } from './asset-fetch.js';
import { TextureBundle, TextureBundleCache } from './texture-bundle.js';

export type UpscaledCategory = 'walls' | 'flats' | 'sprites' | 'hud';

export type UpscaledStatus = 'off' | 'loading' | 'on' | 'error';

export interface UpscaledEntry {
  file: string;
  origWidth: number;
  origHeight: number;
  width: number;
  height: number;
  scale: number;
  masked: boolean;
  tiling: boolean;
  leftOffset?: number;
  topOffset?: number;
}

export interface UpscaledManifest {
  version: number;
  scale: number;
  format: string;
  basePath: string;
  categories: Record<UpscaledCategory, Record<string, UpscaledEntry>>;
}

export interface UpscaledConfig {
  enabled: boolean;
  /** Base full-pack manifest URL (omit to keep WAD textures as base and only apply overlay). */
  manifestUrl?: string;
  /** Optional delta/overlay manifest URL whose entries override base textures. */
  overlayManifestUrl?: string;
  /** Sample the atlas with nearest-neighbor filtering (crisp 1x retro overrides). */
  nearestFilter?: boolean;
}

/** Public control seam exposed on Renderer (and bridged to UI / window.__game /
 *  follow-up Realtime PBR cards). */
export interface UpscaledControl {
  readonly enabled: boolean;
  readonly status: UpscaledStatus;
  readonly manifest: UpscaledManifest | null;
  setEnabled(on: boolean): Promise<boolean>;
  setConfig?(cfg: UpscaledConfig): Promise<boolean>;
  toggle(): Promise<boolean>;
  onChange(listener: (enabled: boolean, status: UpscaledStatus) => void): () => void;
}

export const ATLAS_PAGE_SIZE = 2048;
export const ATLAS_GUTTER = 8;
export const ATLAS_MIP_LEVELS = 4; // levels 0, 1, 2, 3 -> 8px gutter shrinks to 1px at mip 3
export const ATLAS_SLOT_ALIGN = 8;

/** 8 floats per layer:
 *    [0..3] rect: (u0, v0, uW, vH) in normalized [0..1] atlas page coordinates
 *    [4]    page: array layer index (>= 0), or -1 when unavailable (fallback to original)
 *    [5]    flags: bit 0 = tiling, bit 1 = masked
 *    [6..7] pixelSize: (width, height) of the upscaled tile in texels */
export const HD_ENTRY_FLOATS = 8;
export const HD_ENTRY_BYTES = HD_ENTRY_FLOATS * 4;

export const HD_FLAG_TILING = 1;
export const HD_FLAG_MASKED = 2;

export const DEFAULT_MANIFEST_URL = './texture/upscaled/manifest.json';

// Strict relative-path allow-list to prevent traversal or unexpected URLs from manifest data.
const SAFE_REL_FILE = /^(walls|flats|sprites|hud)\/[A-Za-z0-9_[\]^\\-]+\.(webp|png)$/;

/** Validate untrusted JSON into a typed UpscaledManifest (or null if invalid). */
export function parseUpscaledManifest(raw: unknown): UpscaledManifest | null {
  if (!raw || typeof raw !== 'object') return null;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1) return null;
  if (typeof obj.scale !== 'number' || !Number.isFinite(obj.scale) || obj.scale <= 0) return null;
  if (typeof obj.format !== 'string' || !obj.format) return null;
  if (typeof obj.basePath !== 'string' || !obj.basePath) return null;
  if (!obj.categories || typeof obj.categories !== 'object') return null;

  const rawCats = obj.categories as Record<string, unknown>;
  const categories: Record<UpscaledCategory, Record<string, UpscaledEntry>> = {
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
      if (typeof e.file !== 'string' || !SAFE_REL_FILE.test(e.file)) continue;
      if (typeof e.width !== 'number' || typeof e.height !== 'number') continue;
      if (e.width <= 0 || e.height <= 0 || e.width > ATLAS_PAGE_SIZE - 2 * ATLAS_GUTTER || e.height > ATLAS_PAGE_SIZE - 2 * ATLAS_GUTTER) continue;
      if (typeof e.origWidth !== 'number' || typeof e.origHeight !== 'number' || e.origWidth <= 0 || e.origHeight <= 0) continue;
      dst[name.toUpperCase()] = {
        file: e.file,
        origWidth: e.origWidth,
        origHeight: e.origHeight,
        width: e.width,
        height: e.height,
        scale: typeof e.scale === 'number' && e.scale > 0 ? e.scale : e.width / e.origWidth,
        masked: Boolean(e.masked),
        tiling: Boolean(e.tiling),
        leftOffset: typeof e.leftOffset === 'number' ? e.leftOffset : undefined,
        topOffset: typeof e.topOffset === 'number' ? e.topOffset : undefined,
      };
    }
  }

  return {
    version: 1,
    scale: obj.scale,
    format: obj.format,
    basePath: obj.basePath,
    categories,
  };
}

export interface PackItem {
  layer: number;
  width: number;
  height: number;
  tiling: boolean;
  masked: boolean;
  skyWrapX?: boolean;
}

export interface PlacedItem extends PackItem {
  page: number;
  /** Top-left of the tile interior inside the page (excluding the gutter). */
  x: number;
  y: number;
}

export interface PackedAtlasLayout {
  pageSize: number;
  gutter: number;
  pageCount: number;
  placements: PlacedItem[];
  /** Float32Array of length layerCount * HD_ENTRY_FLOATS (page = -1 for missing layers). */
  infoData: Float32Array<ArrayBuffer>;
}

const alignUp = (v: number, align: number): number => Math.ceil(v / align) * align;

/**
 * Deterministic shelf-based 2D texture atlas packer.
 * Aligns every padded slot to `align` (8px) with `gutter` (8px) on all 4 sides
 * so mip levels 0..3 stay strictly isolated inside each tile's own gutter.
 */
export function packAtlasSlots(
  layerCount: number,
  items: PackItem[],
  pageSize = ATLAS_PAGE_SIZE,
  gutter = ATLAS_GUTTER,
  align = ATLAS_SLOT_ALIGN,
): PackedAtlasLayout {
  const infoData = new Float32Array(Math.max(1, layerCount) * HD_ENTRY_FLOATS);
  for (let i = 0; i < Math.max(1, layerCount); i++) {
    infoData[i * HD_ENTRY_FLOATS + 4] = -1; // default sentinel: fallback to original
  }

  // Sort tallest-first for high shelf utilization (tie-break by width, then layer for determinism).
  const sorted = items
    .filter((it) => it.width > 0 && it.height > 0 && it.width + 2 * gutter <= pageSize && it.height + 2 * gutter <= pageSize)
    .slice()
    .sort((a, b) => (b.height - a.height) || (b.width - a.width) || (a.layer - b.layer));

  const placements: PlacedItem[] = [];
  let page = 0;
  let cursorX = 0;
  let cursorY = 0;
  let shelfH = 0;

  for (const it of sorted) {
    const slotW = alignUp(it.width + 2 * gutter, align);
    const slotH = alignUp(it.height + 2 * gutter, align);

    if (cursorX + slotW > pageSize) {
      cursorX = 0;
      cursorY += shelfH;
      shelfH = 0;
    }
    if (cursorY + slotH > pageSize) {
      page++;
      cursorX = 0;
      cursorY = 0;
      shelfH = 0;
    }

    const x = cursorX + gutter;
    const y = cursorY + gutter;
    placements.push({ ...it, page, x, y });

    if (it.layer >= 0 && it.layer < layerCount) {
      const o = it.layer * HD_ENTRY_FLOATS;
      infoData[o + 0] = x / pageSize;
      infoData[o + 1] = y / pageSize;
      infoData[o + 2] = it.width / pageSize;
      infoData[o + 3] = it.height / pageSize;
      infoData[o + 4] = page;
      infoData[o + 5] = (it.tiling ? HD_FLAG_TILING : 0) | (it.masked ? HD_FLAG_MASKED : 0);
      infoData[o + 6] = it.width;
      infoData[o + 7] = it.height;
    }

    cursorX += slotW;
    if (slotH > shelfH) shelfH = slotH;
  }

  const pageCount = placements.length > 0 ? page + 1 : 1;
  return { pageSize, gutter, pageCount, placements, infoData };
}

/** Build a fallback HdEntry buffer where every layer has page = -1 (use original). */
export function createEmptyHdInfo(layerCount: number): Float32Array<ArrayBuffer> {
  const data = new Float32Array(Math.max(1, layerCount) * HD_ENTRY_FLOATS);
  for (let i = 0; i < Math.max(1, layerCount); i++) {
    data[i * HD_ENTRY_FLOATS + 4] = -1;
  }
  return data;
}

export interface AtlasPageMips {
  /** Mip canvases [level 0 (2048), level 1 (1024), level 2 (512), level 3 (256)]. */
  levels: HTMLCanvasElement[];
}

/** Draw one bitmap into a page canvas with 8px wrapped/clamped gutter on all 4 sides. */
function drawTileWithGutter(
  ctx: CanvasRenderingContext2D,
  bmp: ImageBitmap,
  x: number,
  y: number,
  w: number,
  h: number,
  g: number,
  wrapX: boolean,
  wrapY: boolean,
): void {
  // Center interior
  ctx.drawImage(bmp, 0, 0, bmp.width, bmp.height, x, y, w, h);

  const sxL = wrapX ? Math.max(0, bmp.width - g) : 0;
  const swL = wrapX ? Math.min(g, bmp.width) : 1;
  const sxR = wrapX ? 0 : bmp.width - 1;
  const swR = wrapX ? Math.min(g, bmp.width) : 1;

  const syT = wrapY ? Math.max(0, bmp.height - g) : 0;
  const shT = wrapY ? Math.min(g, bmp.height) : 1;
  const syB = wrapY ? 0 : bmp.height - 1;
  const shB = wrapY ? Math.min(g, bmp.height) : 1;

  // Left & right gutters
  ctx.drawImage(bmp, sxL, 0, swL, bmp.height, x - g, y, g, h);
  ctx.drawImage(bmp, sxR, 0, swR, bmp.height, x + w, y, g, h);

  // Top & bottom gutters
  ctx.drawImage(bmp, 0, syT, bmp.width, shT, x, y - g, w, g);
  ctx.drawImage(bmp, 0, syB, bmp.width, shB, x, y + h, w, g);

  // 4 corner gutters
  ctx.drawImage(bmp, sxL, syT, swL, shT, x - g, y - g, g, g);
  ctx.drawImage(bmp, sxR, syT, swR, shT, x + w, y - g, g, g);
  ctx.drawImage(bmp, sxL, syB, swL, shB, x - g, y + h, g, g);
  ctx.drawImage(bmp, sxR, syB, swR, shB, x + w, y + h, g, g);
}

/**
 * Render all packed pages and their 4-level mip pyramids on 2D canvases.
 * Both WebGPU (copyExternalImageToTexture) and WebGL2 (texSubImage3D) upload
 * straight from these canvases without CPU pixel readback.
 */
export function renderAtlasPages(
  layout: PackedAtlasLayout,
  bitmapByLayer: Map<number, ImageBitmap>,
  mipLevels = ATLAS_MIP_LEVELS,
  clearColor?: string,
): AtlasPageMips[] {
  const pages: HTMLCanvasElement[] = [];
  const ctxs: CanvasRenderingContext2D[] = [];
  for (let p = 0; p < layout.pageCount; p++) {
    const c = document.createElement('canvas');
    c.width = layout.pageSize;
    c.height = layout.pageSize;
    const ctx = c.getContext('2d')!;
    ctx.imageSmoothingEnabled = false;
    if (clearColor) {
      ctx.fillStyle = clearColor;
      ctx.fillRect(0, 0, layout.pageSize, layout.pageSize);
    } else {
      ctx.clearRect(0, 0, layout.pageSize, layout.pageSize);
    }
    pages.push(c);
    ctxs.push(ctx);
  }

  for (const pl of layout.placements) {
    const bmp = bitmapByLayer.get(pl.layer);
    if (!bmp) continue;
    const wrapX = pl.tiling || Boolean(pl.skyWrapX);
    const wrapY = pl.tiling && !pl.skyWrapX;
    drawTileWithGutter(ctxs[pl.page], bmp, pl.x, pl.y, pl.width, pl.height, layout.gutter, wrapX, wrapY);
  }

  return pages.map((base) => {
    const levels: HTMLCanvasElement[] = [base];
    let prev = base;
    for (let m = 1; m < mipLevels; m++) {
      const sz = Math.max(1, layout.pageSize >> m);
      const next = document.createElement('canvas');
      next.width = sz;
      next.height = sz;
      const nctx = next.getContext('2d')!;
      nctx.imageSmoothingEnabled = true;
      nctx.imageSmoothingQuality = 'high';
      nctx.drawImage(prev, 0, 0, prev.width, prev.height, 0, 0, sz, sz);
      levels.push(next);
      prev = next;
    }
    return { levels };
  });
}

export interface AssetRequest {
  layer: number;
  category: UpscaledCategory;
  name: string;
  skyWrapX?: boolean;
}

/** Outcome of fetching one tile outside a bundle. `missing` (e.g. 404) is cached; `unavailable` is retried on the next load. */
export type TileFetchResult =
  | { kind: 'ok'; blob: Blob }
  | { kind: 'missing' }
  | { kind: 'unavailable'; status: number | null };

/**
 * Fetch a single tile through the shared gate (in-flight cap, retry/backoff,
 * page-wide cooldown) and classify the outcome for the bitmap caches.
 */
export async function fetchTileBlob(fetchImpl: typeof fetch, url: string, gate: AssetFetchGate): Promise<TileFetchResult> {
  const res = await fetchAsset(fetchImpl, url, gate);
  if (!res) return { kind: 'unavailable', status: null };
  if (res.ok) return { kind: 'ok', blob: await res.blob() };
  if (res.status === 404 || res.status === 410) return { kind: 'missing' };
  return { kind: 'unavailable', status: res.status };
}

/**
 * Shared asynchronous loader + ImageBitmap cache for the upscaled texture pack.
 * Safe against concurrent loads, missing manifests, or individual 404 images.
 * Tiles come from one bundle per category when available; otherwise each tile
 * is fetched individually through the shared asset-fetch gate.
 */
export class UpscaledPackLoader {
  private manifestPromise: Promise<UpscaledManifest | null> | null = null;
  private manifestData: UpscaledManifest | null = null;
  private readonly bitmapCache = new Map<string, Promise<ImageBitmap | null>>();
  private readonly bundles: TextureBundleCache;

  constructor(
    private readonly manifestUrl = DEFAULT_MANIFEST_URL,
    private readonly fetchImpl: typeof fetch = (...a) => globalThis.fetch(...a),
    private readonly gate: AssetFetchGate = defaultAssetFetchGate,
  ) {
    this.bundles = new TextureBundleCache((file) => this.resolveAssetUrl(file), fetchImpl, gate, 'upscaled');
  }

  get manifest(): UpscaledManifest | null {
    return this.manifestData;
  }

  async loadManifest(): Promise<UpscaledManifest | null> {
    let p = this.manifestPromise;
    if (!p) {
      p = (async () => {
        try {
          const res = await fetchAsset(this.fetchImpl, this.manifestUrl, this.gate);
          if (!res || !res.ok) return null;
          const raw = await res.json();
          const parsed = parseUpscaledManifest(raw);
          this.manifestData = parsed;
          return parsed;
        } catch {
          return null;
        }
      })();
      this.manifestPromise = p;
    }
    const manifest = await p;
    // A failed manifest fetch (e.g. transient 503 / rate limit) must not pin the pack
    // to "unavailable" for the rest of the session: allow the next attempt to retry.
    if (!manifest && this.manifestPromise === p) this.manifestPromise = null;
    return manifest;
  }

  /** Resolve a relative asset path safely against the manifest URL's directory. */
  resolveAssetUrl(file: string): string {
    const slash = this.manifestUrl.lastIndexOf('/');
    const dir = slash >= 0 ? this.manifestUrl.slice(0, slash + 1) : './';
    return dir + file;
  }

  /**
   * Fetch (once per load attempt) the build-time bundle holding every tile of
   * `category`; null when unavailable (see TextureBundleCache for the policy).
   */
  loadBundle(category: UpscaledCategory): Promise<TextureBundle | null> {
    return this.bundles.load(category);
  }

  /**
   * Load a single (category, name) ImageBitmap, cached across level swaps.
   * `bundle` is the category bundle already resolved by the caller (null = fetch
   * the tile individually); when omitted the bundle is looked up here.
   */
  loadBitmap(category: UpscaledCategory, name: string, bundle?: TextureBundle | null): Promise<ImageBitmap | null> {
    const manifest = this.manifestData;
    if (!manifest) return Promise.resolve(null);
    const upper = name.toUpperCase();
    const entry = manifest.categories[category]?.[upper];
    if (!entry) return Promise.resolve(null);

    const key = `${category}/${upper}`;
    let p = this.bitmapCache.get(key);
    if (!p) {
      p = (async () => {
        try {
          const bun = bundle === undefined ? await this.loadBundle(category) : bundle;
          let blob = bun?.blob(entry.file) ?? null;
          if (!blob) {
            const tile = await fetchTileBlob(this.fetchImpl, this.resolveAssetUrl(entry.file), this.gate);
            if (tile.kind === 'unavailable') {
              // Transient (429/5xx/network): forget it so the next pack switch retries.
              this.bitmapCache.delete(key);
              return null;
            }
            if (tile.kind === 'missing') return null;
            blob = tile.blob;
          }
          return await createImageBitmap(blob);
        } catch {
          this.bitmapCache.delete(key);
          return null;
        }
      })();
      this.bitmapCache.set(key, p);
    }
    return p;
  }

  /**
   * Fetch all requested layers and pack every successfully decoded tile into a
   * 2048x2048 atlas layout. Each needed category bundle is requested once up
   * front; `concurrency` bounds parallel tile decodes (network concurrency is
   * capped by the shared asset-fetch gate).
   */
  async loadAndPack(
    layerCount: number,
    requests: AssetRequest[],
    concurrency = 16,
  ): Promise<{ layout: PackedAtlasLayout; bitmaps: Map<number, ImageBitmap>; loadedCount: number } | null> {
    const manifest = await this.loadManifest();
    if (!manifest) return null;

    const categories = new Set<UpscaledCategory>();
    for (const req of requests) {
      if (manifest.categories[req.category]?.[req.name.toUpperCase()]) categories.add(req.category);
    }
    // One bundle request per category, resolved once for this whole load (a bundle that
    // fails here is not re-requested per tile; its tiles go through the per-tile path).
    const bundles = await this.bundles.loadAll(categories);

    const bitmaps = new Map<number, ImageBitmap>();
    const items: PackItem[] = [];
    let cursor = 0;

    const worker = async (): Promise<void> => {
      while (cursor < requests.length) {
        const req = requests[cursor++];
        const upper = req.name.toUpperCase();
        const entry = manifest.categories[req.category]?.[upper];
        if (!entry) continue;
        const bmp = await this.loadBitmap(req.category, upper, bundles.get(req.category) ?? null);
        if (!bmp) continue;
        bitmaps.set(req.layer, bmp);
        items.push({
          layer: req.layer,
          width: bmp.width,
          height: bmp.height,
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
    return { layout, bitmaps, loadedCount: items.length };
  }
}

/**
 * Load & pack a texture layer combining an optional base UpscaledPackLoader with
 * an optional delta/overlay UpscaledPackLoader (e.g. Christmas sprite overrides
 * layered on top of either WAD textures or the full 4x upscaled pack).
 * Only categories that actually have requested entries in a loader fetch that
 * loader's category bundle — zero wasted fetches.
 */
export async function loadAndPackUpscaledLayered(
  layerCount: number,
  requests: AssetRequest[],
  baseLoader: UpscaledPackLoader | null,
  overlayLoader: UpscaledPackLoader | null,
  concurrency = 16,
): Promise<{ layout: PackedAtlasLayout; bitmaps: Map<number, ImageBitmap>; matchedCount: number; loadedCount: number; overlayCount: number } | null> {
  const [baseManifest, overlayManifest] = await Promise.all([
    baseLoader ? baseLoader.loadManifest() : Promise.resolve(null),
    overlayLoader ? overlayLoader.loadManifest() : Promise.resolve(null),
  ]);
  if (baseLoader && !baseManifest) return null;
  if (overlayLoader && !overlayManifest) return null;

  const baseCats = new Set<UpscaledCategory>();
  const overlayCats = new Set<UpscaledCategory>();
  for (const req of requests) {
    const upper = req.name.toUpperCase();
    if (overlayManifest?.categories[req.category]?.[upper]) {
      overlayCats.add(req.category);
    } else if (baseManifest?.categories[req.category]?.[upper]) {
      baseCats.add(req.category);
    }
  }

  const [baseBundles, overlayBundles] = await Promise.all([
    baseLoader && baseCats.size > 0
      ? Promise.all([...baseCats].map(async (c) => [c, await baseLoader.loadBundle(c)] as const)).then((pairs) => new Map(pairs))
      : Promise.resolve(new Map<UpscaledCategory, TextureBundle | null>()),
    overlayLoader && overlayCats.size > 0
      ? Promise.all([...overlayCats].map(async (c) => [c, await overlayLoader.loadBundle(c)] as const)).then((pairs) => new Map(pairs))
      : Promise.resolve(new Map<UpscaledCategory, TextureBundle | null>()),
  ]);

  const bitmaps = new Map<number, ImageBitmap>();
  const items: PackItem[] = [];
  let matchedCount = 0;
  let overlayCount = 0;
  let cursor = 0;

  const worker = async (): Promise<void> => {
    while (cursor < requests.length) {
      const req = requests[cursor++];
      const upper = req.name.toUpperCase();
      const overlayEntry = overlayManifest?.categories[req.category]?.[upper];
      const baseEntry = baseManifest?.categories[req.category]?.[upper];
      if (overlayEntry || baseEntry) matchedCount++;
      if (overlayEntry && overlayLoader) {
        const bmp = await overlayLoader.loadBitmap(req.category, upper, overlayBundles.get(req.category) ?? null);
        if (bmp) {
          bitmaps.set(req.layer, bmp);
          items.push({
            layer: req.layer,
            width: bmp.width,
            height: bmp.height,
            tiling: overlayEntry.tiling,
            masked: overlayEntry.masked,
            skyWrapX: req.skyWrapX,
          });
          overlayCount++;
          continue;
        }
      }
      if (baseEntry && baseLoader) {
        // Categories the overlay fully covered were never prefetched from the base pack:
        // pass undefined (not null) so a fallback here still checks the base bundle cache.
        const baseBundle = baseBundles.has(req.category) ? (baseBundles.get(req.category) ?? null) : undefined;
        const bmp = await baseLoader.loadBitmap(req.category, upper, baseBundle);
        if (bmp) {
          bitmaps.set(req.layer, bmp);
          items.push({
            layer: req.layer,
            width: bmp.width,
            height: bmp.height,
            tiling: baseEntry.tiling,
            masked: baseEntry.masked,
            skyWrapX: req.skyWrapX,
          });
        }
      }
    }
  };

  const workers: Promise<void>[] = [];
  const n = Math.min(concurrency, Math.max(1, requests.length));
  for (let i = 0; i < n; i++) workers.push(worker());
  await Promise.all(workers);

  const layout = packAtlasSlots(layerCount, items);
  return { layout, bitmaps, matchedCount, loadedCount: items.length, overlayCount };
}

/** Reusable WGSL shading snippet matching DOOM's COLORMAP luminance ramp and PLAYPAL tints. */
export const WGSL_DOOM_SHADE_HELPERS = /* wgsl */ `
struct HdEntry {
  rect : vec4f, // (u0, v0, uW, vH) in normalized atlas page coords
  info : vec4f, // x = page (<0 fallback), y = flags, zw = pixel size (w, h)
};

fn applyDoomPaletteTint(c : vec3f, palRow : u32) -> vec3f {
  if (palRow == 0u) { return c; }
  if (palRow <= 8u) {
    return mix(c, vec3f(1.0, 0.0, 0.0), f32(palRow) / 9.0);
  }
  if (palRow <= 12u) {
    return mix(c, vec3f(0.843, 0.725, 0.271), f32(palRow - 8u) / 8.0);
  }
  if (palRow == 13u) {
    return mix(c, vec3f(0.0, 1.0, 0.0), 0.125);
  }
  return c;
}

fn applyDoomShade(albedo : vec3f, row : i32, palRow : u32) -> vec3f {
  var c : vec3f;
  if (row == 32) {
    let luma = dot(albedo, vec3f(0.299, 0.587, 0.114));
    c = vec3f(1.0 - luma);
  } else {
    let shade = clamp(1.0 - f32(row) / 32.0, 0.02, 1.0);
    c = albedo * shade;
  }
  return applyDoomPaletteTint(c, palRow);
}
`;

/** Reusable GLSL ES 3.0 shading snippet matching WGSL_DOOM_SHADE_HELPERS. */
export const GLSL_DOOM_SHADE_HELPERS = /* glsl */ `
vec3 applyDoomPaletteTint(vec3 c, int palRow) {
  if (palRow == 0) return c;
  if (palRow <= 8) return mix(c, vec3(1.0, 0.0, 0.0), float(palRow) / 9.0);
  if (palRow <= 12) return mix(c, vec3(0.843, 0.725, 0.271), float(palRow - 8) / 8.0);
  if (palRow == 13) return mix(c, vec3(0.0, 1.0, 0.0), 0.125);
  return c;
}

vec3 applyDoomShade(vec3 albedo, int row, int palRow) {
  vec3 c;
  if (row == 32) {
    float luma = dot(albedo, vec3(0.299, 0.587, 0.114));
    c = vec3(1.0 - luma);
  } else {
    float shade = clamp(1.0 - float(row) / 32.0, 0.02, 1.0);
    c = albedo * shade;
  }
  return applyDoomPaletteTint(c, palRow);
}
`;
