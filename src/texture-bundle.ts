// Texture bundle container: one HTTP request per asset category instead of one
// request per tile.
//
// A Render Pack is authored and reviewed as individual WebP tiles
// (texture/<pack>/{walls,flats,sprites,hud}/<NAME>.webp, indexed by the pack's
// manifest.json). At build time `node tools/gen-texture-bundles.js` (run by
// build.js) concatenates every manifest-listed tile of a category into
// `<manifest dir>/bundles/<category>.bin`, so switching to a pack costs a
// handful of requests (~4 per pack) instead of ~1,700 — enough to trip the
// per-client burst limiter of static hosts such as GitHub Pages (HTTP 429).
// The loaders slice tiles straight out of the bundle and still pack them into
// 2048² atlas pages at runtime, so the GPU side is unchanged. If a bundle is
// missing (e.g. unbuilt checkout) or fails to load, the per-tile fetch path is
// used automatically. Bundles are gitignored build output; the tiles stay the
// source of truth.
//
// Layout (little-endian):
//   0  : magic "DTXB"
//   4  : u32 container version (1)
//   8  : u32 directory byte length (UTF-8 JSON)
//   12 : directory JSON { "version": 1, "files": { "<walls/NAME.webp>": [offset, length], ... } }
//   12 + dirLen : payload — concatenated tile bytes; offsets are relative to the payload start.

import { AssetFetchGate, defaultAssetFetchGate, fetchAsset } from './asset-fetch.js';

export const TEXTURE_BUNDLE_MAGIC = 'DTXB';
export const TEXTURE_BUNDLE_VERSION = 1;
export const TEXTURE_BUNDLE_HEADER_BYTES = 12;
/** Directory name (relative to a pack's manifest) that holds `<category>.bin` bundles. */
export const TEXTURE_BUNDLE_DIR = 'bundles';
/** Loads after which a bundle that keeps failing for non-rate-limit reasons is given up on (tiles are used instead). */
export const MAX_BUNDLE_RETRY_LOADS = 2;

export interface TextureBundleEntry {
  readonly offset: number;
  readonly length: number;
}

/** Relative URL of a category's bundle next to its manifest (e.g. `bundles/walls.bin`). */
export function textureBundleFile(category: string): string {
  return `${TEXTURE_BUNDLE_DIR}/${category}.bin`;
}

/** Parsed, bounds-checked bundle: zero-copy views into the downloaded payload. */
export class TextureBundle {
  constructor(
    readonly files: ReadonlyMap<string, TextureBundleEntry>,
    private readonly payload: Uint8Array<ArrayBuffer>,
  ) {}

  get fileCount(): number {
    return this.files.size;
  }

  get payloadBytes(): number {
    return this.payload.byteLength;
  }

  has(file: string): boolean {
    return this.files.has(file);
  }

  /** Raw bytes of one tile (a view, not a copy), or null when the bundle lacks it. */
  bytes(file: string): Uint8Array<ArrayBuffer> | null {
    const e = this.files.get(file);
    if (!e) return null;
    return this.payload.subarray(e.offset, e.offset + e.length);
  }

  /** Tile bytes as a Blob ready for createImageBitmap(), or null when absent. */
  blob(file: string, type = 'image/webp'): Blob | null {
    const b = this.bytes(file);
    if (!b) return null;
    return new Blob([b], { type });
  }
}

/** Validate an untrusted buffer into a TextureBundle (null on any structural problem). */
export function parseTextureBundle(data: ArrayBuffer | Uint8Array): TextureBundle | null {
  const buf: Uint8Array<ArrayBuffer> = data instanceof Uint8Array ? (data as Uint8Array<ArrayBuffer>) : new Uint8Array(data);
  if (buf.byteLength < TEXTURE_BUNDLE_HEADER_BYTES) return null;
  const magic = String.fromCharCode(buf[0], buf[1], buf[2], buf[3]);
  if (magic !== TEXTURE_BUNDLE_MAGIC) return null;
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);
  if (view.getUint32(4, true) !== TEXTURE_BUNDLE_VERSION) return null;
  const dirLen = view.getUint32(8, true);
  const payloadStart = TEXTURE_BUNDLE_HEADER_BYTES + dirLen;
  if (dirLen === 0 || payloadStart > buf.byteLength) return null;

  let dir: unknown;
  try {
    dir = JSON.parse(new TextDecoder().decode(buf.subarray(TEXTURE_BUNDLE_HEADER_BYTES, payloadStart)));
  } catch {
    return null;
  }
  if (!dir || typeof dir !== 'object') return null;
  const rawFiles = (dir as { files?: unknown }).files;
  if (!rawFiles || typeof rawFiles !== 'object') return null;

  const payload = buf.subarray(payloadStart);
  const files = new Map<string, TextureBundleEntry>();
  for (const [name, val] of Object.entries(rawFiles as Record<string, unknown>)) {
    if (!Array.isArray(val) || val.length !== 2) continue;
    const [offset, length] = val as unknown[];
    if (typeof offset !== 'number' || typeof length !== 'number') continue;
    if (!Number.isInteger(offset) || !Number.isInteger(length) || offset < 0 || length <= 0) continue;
    if (offset + length > payload.byteLength) continue;
    files.set(name, { offset, length });
  }
  return new TextureBundle(files, payload);
}

/** Outcome of fetching a category bundle: `missing`/corrupt is remembered, `unavailable` is retried on a later load. */
export type BundleFetchResult =
  | { kind: 'ok'; bundle: TextureBundle }
  | { kind: 'missing' }
  | { kind: 'unavailable'; status: number | null };

/**
 * Fetch (through the shared asset-fetch gate) and parse a category bundle.
 * Anything but `ok` makes callers fall back to per-tile fetches.
 */
export async function fetchTextureBundle(fetchImpl: typeof fetch, url: string, gate: AssetFetchGate): Promise<BundleFetchResult> {
  try {
    const res = await fetchAsset(fetchImpl, url, gate);
    if (!res) return { kind: 'unavailable', status: null };
    if (!res.ok) return res.status === 404 || res.status === 410 ? { kind: 'missing' } : { kind: 'unavailable', status: res.status };
    const bundle = parseTextureBundle(await res.arrayBuffer());
    return bundle ? { kind: 'ok', bundle } : { kind: 'missing' };
  } catch {
    return { kind: 'unavailable', status: null };
  }
}

/**
 * Per-pack cache of category bundles shared by the texture / PBR loaders.
 *
 * `load(category)` fetches `<manifest dir>/bundles/<category>.bin` at most once
 * per load attempt and resolves to null when the bundle cannot be used (callers
 * then fetch that category's tiles individually). A definitively missing or
 * corrupt bundle (404) is remembered for the session; a rate-limited (429)
 * attempt is forgotten so the next pack switch tries the bundle again instead
 * of hundreds of tiles; other transient failures get MAX_BUNDLE_RETRY_LOADS
 * tries before the cache gives up on that bundle.
 */
export class TextureBundleCache {
  private readonly bundles = new Map<string, Promise<TextureBundle | null>>();
  private readonly failures = new Map<string, number>();
  private readonly warned = new Set<string>();

  constructor(
    /** Resolves a manifest-relative path (e.g. `bundles/walls.bin`) to a fetchable URL. */
    private readonly resolveUrl: (file: string) => string,
    private readonly fetchImpl: typeof fetch = (...a) => globalThis.fetch(...a),
    private readonly gate: AssetFetchGate = defaultAssetFetchGate,
    /** Prefix for the one-time console warning when a category falls back to per-tile fetches. */
    private readonly label = 'texture-bundle',
  ) {}

  load(category: string): Promise<TextureBundle | null> {
    let p = this.bundles.get(category);
    if (!p) {
      const file = textureBundleFile(category);
      p = fetchTextureBundle(this.fetchImpl, this.resolveUrl(file), this.gate).then((result) => {
        if (result.kind === 'ok') return result.bundle;
        if (result.kind === 'unavailable') {
          const failures = result.status === 429 ? 0 : (this.failures.get(category) ?? 0) + 1;
          this.failures.set(category, failures);
          if (failures < MAX_BUNDLE_RETRY_LOADS && this.bundles.get(category) === p) this.bundles.delete(category);
        }
        if (!this.warned.has(category)) {
          this.warned.add(category);
          console.warn(`[${this.label}] bundle ${file} ${result.kind}; fetching ${category} tiles individually`);
        }
        return null;
      });
      this.bundles.set(category, p);
    }
    return p;
  }

  /** Resolve the bundles for every given category once (one request each, in parallel). */
  async loadAll(categories: Iterable<string>): Promise<Map<string, TextureBundle | null>> {
    const out = new Map<string, TextureBundle | null>();
    await Promise.all([...new Set(categories)].map(async (c) => { out.set(c, await this.load(c)); }));
    return out;
  }
}
