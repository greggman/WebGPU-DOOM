// Pack every Render Pack's WebP tiles into one archive per asset category.
//
// The packs are authored as thousands of small WebP files (texture/<pack>/
// {walls,flats,sprites,hud}/<NAME>.webp, listed in the pack's manifest.json).
// Fetching them one by one costs ~1,700 requests per pack switch, which is
// enough to trip the per-client burst limiter of static hosts such as GitHub
// Pages (HTTP 429 for minutes). This script concatenates the tiles of each
// manifest category into `<manifest dir>/bundles/<category>.bin` — a tiny
// self-describing container (see src/texture-bundle.ts for the layout and the
// runtime parser) — so a pack switch is a handful of requests instead.
//
//   node tools/gen-texture-bundles.js          (also run automatically by build.js)
//
// Output is deterministic (sorted directory, byte-identical for identical
// tiles), skipped when unchanged, and gitignored: the individual tiles remain
// the source of truth and the runtime falls back to them when a bundle is
// missing.

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';

export const TEXTURE_BUNDLE_MAGIC = 'DTXB';
export const TEXTURE_BUNDLE_VERSION = 1;
export const TEXTURE_BUNDLE_DIR = 'bundles';

/** Manifests whose tiles get bundled (relative to the repo root). */
export const DEFAULT_TEXTURE_MANIFESTS = [
  'texture/upscaled/manifest.json',
  'texture/pbr/original/manifest.json',
  'texture/pbr/upscaled/manifest.json',
  'texture/christmas/retro/manifest.json',
  'texture/christmas/upscaled/manifest.json',
  'texture/christmas/pbr/original/manifest.json',
  'texture/christmas/pbr/upscaled/manifest.json',
];

/** Same allow-list as the runtime manifest parsers: category dir + safe name + (sub)extension. */
export const TILE_FILE_RE = /^(walls|flats|sprites|hud)\/[A-Za-z0-9_[\]^\\-]+(?:\.[a-z]+)?\.(webp|png)$/;

const REPO_ROOT = process.cwd();

/** Encode [name, bytes] pairs into the DTXB container (directory sorted by name). */
export function encodeTextureBundle(files) {
  const sorted = [...files].sort((a, b) => (a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : 0));
  const dir = { version: TEXTURE_BUNDLE_VERSION, files: {} };
  let offset = 0;
  for (const [name, bytes] of sorted) {
    if (bytes.byteLength === 0) throw new Error(`refusing to bundle empty file ${name}`);
    dir.files[name] = [offset, bytes.byteLength];
    offset += bytes.byteLength;
  }
  const dirBytes = new TextEncoder().encode(JSON.stringify(dir));
  const out = new Uint8Array(12 + dirBytes.byteLength + offset);
  const view = new DataView(out.buffer);
  out.set([0x44, 0x54, 0x58, 0x42], 0); // "DTXB"
  view.setUint32(4, TEXTURE_BUNDLE_VERSION, true);
  view.setUint32(8, dirBytes.byteLength, true);
  out.set(dirBytes, 12);
  let cursor = 12 + dirBytes.byteLength;
  for (const [, bytes] of sorted) {
    out.set(bytes, cursor);
    cursor += bytes.byteLength;
  }
  return out;
}

/** Collect, per manifest category, every tile path referenced by its entries (any string field). */
export function collectManifestTiles(manifest) {
  const byCategory = new Map();
  const categories = manifest && typeof manifest === 'object' ? manifest.categories : null;
  if (!categories || typeof categories !== 'object') return byCategory;
  for (const [category, entries] of Object.entries(categories)) {
    if (!entries || typeof entries !== 'object') continue;
    const files = new Set();
    for (const entry of Object.values(entries)) {
      if (!entry || typeof entry !== 'object') continue;
      for (const value of Object.values(entry)) {
        if (typeof value === 'string' && TILE_FILE_RE.test(value)) files.add(value);
      }
    }
    if (files.size > 0) byCategory.set(category, [...files].sort());
  }
  return byCategory;
}

/**
 * Generate `<manifest dir>/bundles/<category>.bin` for each manifest (paths relative to `root`,
 * the repo root / cwd by default). Returns one stats record per bundle; throws if a manifest
 * references a missing tile.
 */
export function generateTextureBundles({ manifests = DEFAULT_TEXTURE_MANIFESTS, root = REPO_ROOT, log = null } = {}) {
  const stats = [];
  for (const rel of manifests) {
    const manifestPath = path.resolve(root, rel);
    if (!existsSync(manifestPath)) {
      log?.(`  skip ${rel} (not found)`);
      continue;
    }
    const manifestDir = path.dirname(manifestPath);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf8'));
    const outDir = path.join(manifestDir, TEXTURE_BUNDLE_DIR);
    for (const [category, files] of collectManifestTiles(manifest)) {
      const pairs = files.map((file) => {
        const abs = path.join(manifestDir, file);
        if (!existsSync(abs)) throw new Error(`${rel}: ${category} references missing tile ${file}`);
        return [file, new Uint8Array(readFileSync(abs))];
      });
      const encoded = encodeTextureBundle(pairs);
      const outPath = path.join(outDir, `${category}.bin`);
      let written = false;
      const previous = existsSync(outPath) ? readFileSync(outPath) : null;
      if (!previous || previous.byteLength !== encoded.byteLength || !previous.equals(encoded)) {
        mkdirSync(outDir, { recursive: true });
        writeFileSync(outPath, encoded);
        written = true;
      }
      const record = {
        manifest: rel,
        category,
        path: path.relative(root, outPath),
        files: pairs.length,
        bytes: encoded.byteLength,
        written,
      };
      stats.push(record);
      log?.(`  ${record.path.padEnd(44)} ${String(record.files).padStart(5)} tiles ${(record.bytes / 1048576).toFixed(2).padStart(7)} MB${written ? '' : '  (unchanged)'}`);
    }
  }
  return stats;
}

// CLI entry point. Compared by basename (not import.meta.url) because the esbuild-bundled test
// suites import this module, and inside such a bundle import.meta.url would equal argv[1].
if (process.argv[1] && path.basename(process.argv[1]) === 'gen-texture-bundles.js') {
  console.log('texture bundles:');
  const stats = generateTextureBundles({ log: (line) => console.log(line) });
  const total = stats.reduce((n, s) => n + s.files, 0);
  console.log(`  ${stats.length} bundles, ${total} tiles`);
}
