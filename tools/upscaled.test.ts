// Automated test suite for Render Packs & AI-upscaled textures:
//   1. Manifest parsing & path-traversal security validation
//   2. 2D packed atlas layout invariants (no overlaps, 8px gutter/mip isolation, -1 fallback)
//   3. Loader fallback & caching behavior (missing manifest, partial 404s)
//   4. RenderPackRegistry defaults, ordering, validation, dynamic PBR/mesh registration & URL parsing
//   5. RenderPackController switching, cycling, activate/deactivate hooks, failure rollback & race safety
//   6. Full manifest + WebP binary integrity audit across 100% of doom1.wad assets
//   7. Render Pack selector UI placement: joins #toolbar next to Controls ▾ (never a
//      floating box over it); floating HUD fallback only on toolbar-less pages

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import path from 'node:path';

import { Wad } from '../src/wad.js';
import { loadTextures } from '../src/textures.js';
import { initSpriteDefs } from '../src/sprites.js';
import { spriteTextures } from '../src/things.js';
import { decodePatch } from '../src/patch.js';
import { statusBarLumps, weaponSpriteLumps, fontLumps } from '../src/st_stuff.js';
import { menuLumps } from '../src/m_menu.js';
import { wiLumps } from '../src/wi_stuff.js';
import {
  ATLAS_GUTTER,
  ATLAS_PAGE_SIZE,
  ATLAS_SLOT_ALIGN,
  HD_ENTRY_FLOATS,
  UpscaledPackLoader,
  createEmptyHdInfo,
  packAtlasSlots,
  parseUpscaledManifest,
  type PackItem,
  type UpscaledControl,
  type UpscaledStatus,
} from '../src/upscaled.js';
import type { PbrControl } from '../src/pbr.js';
import {
  RETRO_PACK_ID,
  RETRO_UPSCALE_PACK_ID,
  RenderPackRegistry,
  createDefaultRenderPackRegistry,
  createRenderPackController,
  type RenderPack,
  type RenderPackState,
} from '../src/render-packs.js';
import type { Renderer } from '../src/renderer.js';
import { RATE_LIMITED_HINT, wireRenderPackSelector } from '../src/render-pack-ui.js';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync, cpSync } from 'node:fs';
import os from 'node:os';
import {
  AssetFetchGate,
  fetchAsset,
  isRetryableStatus,
  parseRetryAfterMs,
} from '../src/asset-fetch.js';
import {
  TEXTURE_BUNDLE_HEADER_BYTES,
  parseTextureBundle,
  textureBundleFile,
} from '../src/texture-bundle.js';
import {
  DEFAULT_TEXTURE_MANIFESTS,
  collectManifestTiles,
  encodeTextureBundle,
  generateTextureBundles,
} from '../tools/gen-texture-bundles.js';

/** Parse WebP container header (VP8 / VP8L / VP8X) in pure JS to verify dimensions and alpha bit. */
function parseWebpHeader(buf: Uint8Array): { width: number; height: number; hasAlpha: boolean; chunk: string } {
  assert.ok(buf.length >= 30, 'WebP buffer too small');
  const riff = String.fromCharCode(buf[0], buf[1], buf[2], buf[3]);
  const webp = String.fromCharCode(buf[8], buf[9], buf[10], buf[11]);
  assert.equal(riff, 'RIFF', 'missing RIFF header');
  assert.equal(webp, 'WEBP', 'missing WEBP magic');

  const chunk = String.fromCharCode(buf[12], buf[13], buf[14], buf[15]);
  const view = new DataView(buf.buffer, buf.byteOffset, buf.byteLength);

  if (chunk === 'VP8X') {
    const flags = buf[20];
    const hasAlpha = (flags & 0x10) !== 0;
    const width = 1 + (buf[24] | (buf[25] << 8) | (buf[26] << 16));
    const height = 1 + (buf[27] | (buf[28] << 8) | (buf[29] << 16));
    return { width, height, hasAlpha, chunk };
  }
  if (chunk === 'VP8 ') {
    // Lossy bitstream: 3-byte frame tag + 3-byte start code 9d 01 2a + 2x uint16LE dims
    assert.equal(buf[23], 0x9d, 'VP8 start code byte 0');
    assert.equal(buf[24], 0x01, 'VP8 start code byte 1');
    assert.equal(buf[25], 0x2a, 'VP8 start code byte 2');
    const width = view.getUint16(26, true) & 0x3fff;
    const height = view.getUint16(28, true) & 0x3fff;
    return { width, height, hasAlpha: false, chunk };
  }
  if (chunk === 'VP8L') {
    assert.equal(buf[20], 0x2f, 'VP8L signature byte');
    const bits = view.getUint32(21, true);
    const width = (bits & 0x3fff) + 1;
    const height = ((bits >> 14) & 0x3fff) + 1;
    const hasAlpha = ((bits >> 28) & 1) !== 0;
    return { width, height, hasAlpha, chunk };
  }
  throw new Error(`Unsupported WebP chunk: ${chunk}`);
}

test('parseUpscaledManifest validates schema and blocks path traversal', () => {
  assert.equal(parseUpscaledManifest(null), null);
  assert.equal(parseUpscaledManifest({ version: 2 }), null);

  const valid = parseUpscaledManifest({
    version: 1,
    scale: 4,
    format: 'webp',
    basePath: './texture/upscaled',
    categories: {
      walls: {
        STARTAN2: { file: 'walls/STARTAN2.webp', origWidth: 128, origHeight: 128, width: 512, height: 512, scale: 4, masked: false, tiling: true },
        EVIL1: { file: '../secret.webp', origWidth: 64, origHeight: 64, width: 256, height: 256, scale: 4, masked: false, tiling: true },
        EVIL2: { file: 'https://evil.example/a.webp', origWidth: 64, origHeight: 64, width: 256, height: 256, scale: 4, masked: false, tiling: true },
        OVERSIZE: { file: 'walls/BIG.webp', origWidth: 1024, origHeight: 1024, width: 4096, height: 4096, scale: 4, masked: false, tiling: true },
      },
      flats: {},
      sprites: {},
      hud: {},
    },
  });

  assert.ok(valid);
  assert.ok(valid.categories.walls.STARTAN2);
  assert.equal(valid.categories.walls.EVIL1, undefined, 'traversal entry must be rejected');
  assert.equal(valid.categories.walls.EVIL2, undefined, 'external URL entry must be rejected');
  assert.equal(valid.categories.walls.OVERSIZE, undefined, 'oversized entry must be rejected');
});

test('packAtlasSlots packs deterministically with zero overlap, 8px gutter isolation, and -1 fallback', () => {
  const items: PackItem[] = [
    { layer: 0, width: 1024, height: 512, tiling: true, masked: false },
    { layer: 1, width: 512, height: 512, tiling: true, masked: false },
    { layer: 2, width: 256, height: 512, tiling: true, masked: false },
    { layer: 4, width: 164, height: 224, tiling: false, masked: true }, // layer 3 intentionally missing!
    { layer: 5, width: 1280, height: 800, tiling: false, masked: false },
    { layer: 6, width: 1280, height: 800, tiling: false, masked: false },
    { layer: 7, width: 1280, height: 800, tiling: false, masked: false }, // forces multi-page!
  ];

  const layout = packAtlasSlots(8, items);
  assert.ok(layout.pageCount >= 2, 'large items should spill cleanly to page 2');
  assert.equal(layout.placements.length, items.length);

  // Layer 3 was omitted -> sentinel page = -1 so shader falls back to original indexed WAD texture
  assert.equal(layout.infoData[3 * HD_ENTRY_FLOATS + 4], -1);

  // Check alignment, page bounds, and pairwise non-overlap INCLUDING 8px gutters!
  for (let i = 0; i < layout.placements.length; i++) {
    const a = layout.placements[i];
    assert.equal((a.x - ATLAS_GUTTER) % ATLAS_SLOT_ALIGN, 0, 'slot X must align to 8px for mip isolation');
    assert.equal((a.y - ATLAS_GUTTER) % ATLAS_SLOT_ALIGN, 0, 'slot Y must align to 8px for mip isolation');
    assert.ok(a.x >= ATLAS_GUTTER && a.y >= ATLAS_GUTTER);
    assert.ok(a.x + a.width + ATLAS_GUTTER <= ATLAS_PAGE_SIZE);
    assert.ok(a.y + a.height + ATLAS_GUTTER <= ATLAS_PAGE_SIZE);

    const o = a.layer * HD_ENTRY_FLOATS;
    assert.equal(layout.infoData[o + 4], a.page);
    assert.equal(layout.infoData[o + 6], a.width);
    assert.equal(layout.infoData[o + 7], a.height);

    for (let j = i + 1; j < layout.placements.length; j++) {
      const b = layout.placements[j];
      if (a.page !== b.page) continue;
      // Gutter rects must not overlap!
      const ax0 = a.x - ATLAS_GUTTER, ay0 = a.y - ATLAS_GUTTER;
      const ax1 = a.x + a.width + ATLAS_GUTTER, ay1 = a.y + a.height + ATLAS_GUTTER;
      const bx0 = b.x - ATLAS_GUTTER, by0 = b.y - ATLAS_GUTTER;
      const bx1 = b.x + b.width + ATLAS_GUTTER, by1 = b.y + b.height + ATLAS_GUTTER;
      const overlap = ax0 < bx1 && ax1 > bx0 && ay0 < by1 && ay1 > by0;
      assert.equal(overlap, false, `gutter rects overlap between layers ${a.layer} and ${b.layer}`);
    }
  }
});

test('createEmptyHdInfo sets page=-1 fallback on every layer', () => {
  const info = createEmptyHdInfo(5);
  assert.equal(info.length, 5 * HD_ENTRY_FLOATS);
  for (let i = 0; i < 5; i++) {
    assert.equal(info[i * HD_ENTRY_FLOATS + 4], -1);
  }
});

test('RenderPackRegistry ships all 8 built-in Render Packs in order and supports extensible mesh packs & ?pack URLs', () => {
  const reg = createDefaultRenderPackRegistry();
  const initial = reg.list();
  assert.deepEqual(
    initial.map((p) => ({ id: p.id, label: p.label, texMode: p.textures?.mode, matMode: p.materials?.mode })),
    [
      { id: RETRO_PACK_ID, label: 'Retro', texMode: 'wad', matMode: 'classic' },
      { id: RETRO_UPSCALE_PACK_ID, label: 'Retro Upscale', texMode: 'upscaled', matMode: 'classic' },
      { id: 'retro-pbr', label: 'Retro PBR', texMode: 'wad', matMode: 'pbr' },
      { id: 'retro-upscaled-pbr', label: 'Retro Upscaled PBR', texMode: 'upscaled', matMode: 'pbr' },
      { id: 'christmas-retro', label: 'Christmas Retro', texMode: 'wad', matMode: 'classic' },
      { id: 'christmas-upscaled', label: 'Christmas Upscaled', texMode: 'upscaled', matMode: 'classic' },
      { id: 'christmas-retro-pbr', label: 'Christmas Retro PBR', texMode: 'wad', matMode: 'pbr' },
      { id: 'christmas-upscaled-pbr', label: 'Christmas Upscaled PBR', texMode: 'upscaled', matMode: 'pbr' },
    ],
  );

  // URL resolution: ?pack=<id> primary, unknown falls back to retro, legacy ?hd=1 still resolves to retro-upscale
  assert.equal(reg.resolveInitialPackId(''), RETRO_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pp=crt'), RETRO_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=unknown'), RETRO_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=retro'), RETRO_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=retro-upscale'), RETRO_UPSCALE_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=Retro%20Upscale'), RETRO_UPSCALE_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?hd=1'), RETRO_UPSCALE_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?hd=0'), RETRO_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?dev&upscaled=on'), RETRO_UPSCALE_PACK_ID);

  // Validation guards
  assert.throws(() => reg.register({ id: 'Bad Id!', label: 'Bad', description: '' }));
  assert.throws(() => reg.register({ id: 'empty-label', label: '   ', description: '' }));

  // Dynamic extension (future Detailed Mesh Pack) + re-registering the built-in
  // PBR packs keeps their registration order stable.
  const changeEvents: string[][] = [];
  const unsub = reg.onChange((packs) => changeEvents.push(packs.map((p) => p.id)));

  reg.register({
    id: 'detailed-mesh',
    label: 'Detailed Mesh Pack',
    description: '3D wall and monster geometry with identical DOOM gameplay and physics',
    order: 60,
    textures: { mode: 'upscaled', scale: 4 },
    geometry: { mode: 'mesh', wallMeshes: true, spriteMeshes: true },
  });
  reg.register({
    id: 'retro-pbr',
    label: 'Retro PBR',
    description: 'Original textures with realtime PBR normal/roughness/metal maps',
    order: 20,
    textures: { mode: 'wad', scale: 1 },
    materials: { mode: 'pbr', normalMaps: true, roughnessMaps: true, metallicMaps: true },
  });
  reg.register({
    id: 'retro-upscaled-pbr',
    label: 'Retro Upscaled PBR',
    description: '4x AI-upscaled textures with realtime PBR lighting',
    order: 30,
    textures: { mode: 'upscaled', scale: 4 },
    materials: { mode: 'pbr', normalMaps: true, roughnessMaps: true, metallicMaps: true },
  });
  reg.register({
    id: 'debug-hidden',
    label: 'Hidden Debug Pack',
    description: 'Internal pack',
    order: 70,
    hidden: true,
  });

  unsub();
  assert.equal(changeEvents.length, 4);
  assert.deepEqual(
    reg.list().map((p) => p.id),
    ['retro', 'retro-upscale', 'retro-pbr', 'retro-upscaled-pbr', 'christmas-retro', 'christmas-upscaled', 'christmas-retro-pbr', 'christmas-upscaled-pbr', 'detailed-mesh'],
  );
  assert.deepEqual(
    reg.list({ includeHidden: true }).map((p) => p.id),
    ['retro', 'retro-upscale', 'retro-pbr', 'retro-upscaled-pbr', 'christmas-retro', 'christmas-upscaled', 'christmas-retro-pbr', 'christmas-upscaled-pbr', 'detailed-mesh', 'debug-hidden'],
  );
  assert.equal(reg.resolveInitialPackId('?pack=retro-upscaled-pbr'), 'retro-upscaled-pbr');
  assert.equal(reg.resolveInitialPackId('?pack=debug-hidden'), 'debug-hidden');
  assert.equal(reg.find('Retro PBR')?.id, 'retro-pbr');
  assert.equal(reg.unregister('debug-hidden'), true);
  assert.equal(reg.has('debug-hidden'), false);
});

test('RenderPackController handles live switching, hooks, rollback on failure, and concurrent races', async () => {
  const reg = createDefaultRenderPackRegistry();
  let upscaledEnabled = false;
  let upscaledStatus: UpscaledStatus = 'off';
  let failUpscaled = false;
  let delayUpscaledMs = 0;

  const mockUpscaled: UpscaledControl = {
    get enabled() { return upscaledEnabled; },
    get status() { return upscaledStatus; },
    get manifest() { return null; },
    async setEnabled(on: boolean): Promise<boolean> {
      if (delayUpscaledMs > 0) await new Promise((r) => setTimeout(r, delayUpscaledMs));
      if (on && failUpscaled) {
        upscaledEnabled = false;
        upscaledStatus = 'error';
        return false;
      }
      upscaledEnabled = on;
      upscaledStatus = on ? 'on' : 'off';
      return on;
    },
    async toggle() { return this.setEnabled(!upscaledEnabled); },
    onChange() { return () => {}; },
  };
  // Minimal realtime-PBR control so PBR-material packs are selectable on this mock backend.
  let pbrEnabled = false;
  const mockPbr: PbrControl = {
    get enabled() { return pbrEnabled; },
    get status() { return pbrEnabled ? 'on' : 'off'; },
    get activeManifestUrl() { return null; },
    get manifest() { return null; },
    async setConfig(cfg) { pbrEnabled = cfg.enabled; return true; },
    onChange() { return () => {}; },
  };
  const mockRenderer = { upscaled: mockUpscaled, pbr: mockPbr } as unknown as Renderer;

  const ctrl = createRenderPackController(mockRenderer, reg);
  const transitions: Array<{ active: string; pending: string | null; status: string }> = [];
  ctrl.onChange((s: RenderPackState) => transitions.push({ active: s.activeId, pending: s.pendingId, status: s.status }));

  assert.equal(ctrl.activeId, RETRO_PACK_ID);
  assert.equal(ctrl.status, 'ready');

  // Switch Retro -> Retro Upscale
  assert.equal(await ctrl.select(RETRO_UPSCALE_PACK_ID), true);
  assert.equal(ctrl.activeId, RETRO_UPSCALE_PACK_ID);
  assert.equal(upscaledEnabled, true);
  assert.equal(transitions[0].status, 'loading');
  assert.equal(transitions[0].pending, RETRO_UPSCALE_PACK_ID);
  assert.equal(transitions[1].status, 'ready');
  assert.equal(transitions[1].active, RETRO_UPSCALE_PACK_ID);

  // Cycle advances through the 4 built-in packs: Retro Upscale -> Retro PBR
  assert.equal(await ctrl.cycle(), true);
  assert.equal(ctrl.activeId, 'retro-pbr');
  assert.equal(upscaledEnabled, false);
  assert.equal(pbrEnabled, true);

  // Back to Retro
  assert.equal(await ctrl.select(RETRO_PACK_ID), true);
  assert.equal(ctrl.activeId, RETRO_PACK_ID);
  assert.equal(upscaledEnabled, false);
  assert.equal(pbrEnabled, false);

  // Failure when upscaled asset pack fails to load keeps active pack on Retro
  failUpscaled = true;
  assert.equal(await ctrl.select(RETRO_UPSCALE_PACK_ID), false);
  assert.equal(ctrl.activeId, RETRO_PACK_ID);
  assert.equal(ctrl.status, 'error');
  assert.ok(ctrl.error);
  failUpscaled = false;

  // Custom PBR/Mesh pack lifecycle hooks + rollback on activate() failure
  const hookLog: string[] = [];
  const pbrPack: RenderPack = {
    id: 'retro-upscaled-pbr',
    label: 'Retro Upscaled PBR',
    description: 'Test PBR pack',
    order: 30,
    textures: { mode: 'upscaled', scale: 4 },
    materials: { mode: 'pbr', normalMaps: true },
    activate: () => { hookLog.push('activate:pbr'); return true; },
    deactivate: () => { hookLog.push('deactivate:pbr'); },
  };
  const brokenPack: RenderPack = {
    id: 'broken-mesh',
    label: 'Broken Mesh Pack',
    description: 'Fails activation',
    order: 40,
    textures: { mode: 'upscaled', scale: 4 },
    geometry: { mode: 'mesh', wallMeshes: true },
    activate: () => { hookLog.push('activate:broken'); return false; },
  };
  reg.register(pbrPack);
  reg.register(brokenPack);

  assert.equal(await ctrl.select('retro-upscaled-pbr'), true);
  assert.equal(ctrl.activeId, 'retro-upscaled-pbr');
  assert.equal(upscaledEnabled, true);
  assert.equal(pbrEnabled, true);

  assert.equal(await ctrl.select(RETRO_PACK_ID), true);
  assert.deepEqual(hookLog, ['activate:pbr', 'deactivate:pbr']);
  assert.equal(upscaledEnabled, false);
  assert.equal(pbrEnabled, false);

  // Broken pack rolls upscaled texture mode back to false
  assert.equal(await ctrl.select('broken-mesh'), false);
  assert.equal(ctrl.activeId, RETRO_PACK_ID);
  assert.equal(ctrl.status, 'error');
  assert.equal(upscaledEnabled, false);

  // Concurrent race: slow switch to retro-upscale superseded by immediate switch back to retro
  delayUpscaledMs = 30;
  const slowUpscale = ctrl.select(RETRO_UPSCALE_PACK_ID);
  delayUpscaledMs = 0;
  const fastRetro = ctrl.select(RETRO_PACK_ID);
  assert.equal(await fastRetro, true);
  assert.equal(await slowUpscale, false);
  assert.equal(ctrl.activeId, RETRO_PACK_ID);
  assert.equal(ctrl.status, 'ready');

  // Unknown pack leaves state untouched
  assert.equal(await ctrl.select('does-not-exist'), false);
  assert.equal(ctrl.activeId, RETRO_PACK_ID);

  // Backend without upscaled control cleanly rejects upscaled packs
  const bareCtrl = createRenderPackController({} as unknown as Renderer, new RenderPackRegistry(reg.list()));
  assert.equal(await bareCtrl.select(RETRO_UPSCALE_PACK_ID), false);
  assert.equal(bareCtrl.activeId, RETRO_PACK_ID);
  assert.equal(bareCtrl.status, 'error');
});

test('UpscaledPackLoader gracefully falls back when manifest or individual assets fail', async () => {
  // 1. Missing manifest -> null (no throw)
  const missingLoader = new UpscaledPackLoader('./texture/upscaled/manifest.json', async () => new Response('not found', { status: 404 }));
  assert.equal(await missingLoader.loadManifest(), null);
  assert.equal(await missingLoader.loadAndPack(4, [{ layer: 0, category: 'walls', name: 'STARTAN2' }]), null);

  // 2. Partial asset failure -> valid assets load and missing layer falls back to page = -1
  const origCreateBitmap = (globalThis as Record<string, unknown>).createImageBitmap;
  let fetchCount = 0;
  try {
    (globalThis as Record<string, unknown>).createImageBitmap = async () => ({ width: 256, height: 256, close() {} });
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      fetchCount++;
      if (url.endsWith('manifest.json')) {
        return new Response(JSON.stringify({
          version: 1,
          scale: 4,
          format: 'webp',
          basePath: './texture/upscaled',
          categories: {
            walls: {
              OKWALL: { file: 'walls/OKWALL.webp', origWidth: 64, origHeight: 64, width: 256, height: 256, scale: 4, masked: false, tiling: true },
              BADWALL: { file: 'walls/BADWALL.webp', origWidth: 64, origHeight: 64, width: 256, height: 256, scale: 4, masked: false, tiling: true },
            },
            flats: {}, sprites: {}, hud: {},
          },
        }), { status: 200 });
      }
      if (url.endsWith('OKWALL.webp')) return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
      return new Response('missing', { status: 404 });
    };

    const loader = new UpscaledPackLoader('./texture/upscaled/manifest.json', mockFetch);
    const res1 = await loader.loadAndPack(2, [
      { layer: 0, category: 'walls', name: 'OKWALL' },
      { layer: 1, category: 'walls', name: 'BADWALL' },
    ]);
    assert.ok(res1);
    assert.equal(res1.loadedCount, 1);
    assert.equal(res1.layout.infoData[0 * HD_ENTRY_FLOATS + 4], 0, 'OKWALL should be packed on page 0');
    assert.equal(res1.layout.infoData[1 * HD_ENTRY_FLOATS + 4], -1, 'BADWALL should fall back to -1');

    // Second load hits bitmap cache without re-fetching OKWALL
    const fetchesBefore = fetchCount;
    const res2 = await loader.loadAndPack(1, [{ layer: 0, category: 'walls', name: 'OKWALL' }]);
    assert.ok(res2);
    assert.equal(res2.loadedCount, 1);
    assert.equal(fetchCount, fetchesBefore, 'cached bitmap must not be re-fetched');
  } finally {
    (globalThis as Record<string, unknown>).createImageBitmap = origCreateBitmap;
  }
});

test('Upscaled asset pack covers 100% of doom1.wad assets with valid WebP dimensions & preserved alpha', () => {
  const manifestPath = path.resolve('texture/upscaled/manifest.json');
  assert.ok(existsSync(manifestPath), `Missing manifest at ${manifestPath}`);

  const raw = JSON.parse(readFileSync(manifestPath, 'utf8'));
  const manifest = parseUpscaledManifest(raw);
  assert.ok(manifest, 'manifest.json failed schema validation');

  const wadBuf = readFileSync('doom1.wad');
  const wad = new Wad(wadBuf.buffer.slice(wadBuf.byteOffset, wadBuf.byteOffset + wadBuf.byteLength));

  // Collect every single asset across all 4 WAD namespaces
  const expected: Array<{ cat: 'walls' | 'flats' | 'sprites' | 'hud'; name: string; w: number; h: number; masked: boolean }> = [];

  for (const t of loadTextures(wad).values()) {
    expected.push({ cat: 'walls', name: t.name, w: t.width, h: t.height, masked: t.masked && t.name !== 'SKY1' });
  }
  const fStart = wad.checkNumForName('F_START');
  const fEnd = wad.checkNumForName('F_END');
  for (let i = fStart + 1; i < fEnd; i++) {
    if (wad.lumps[i].size === 4096) {
      expected.push({ cat: 'flats', name: wad.lumps[i].name, w: 64, h: 64, masked: false });
    }
  }
  const sprTex = spriteTextures(wad, initSpriteDefs(wad));
  const sprNames = new Set<string>();
  for (const t of sprTex) {
    sprNames.add(t.name);
    expected.push({ cat: 'sprites', name: t.name, w: t.width, h: t.height, masked: true });
  }
  // HUD lumps the engine draws that are not part of the 901-asset pack (e.g. extra
  // vanilla menu/status-bar patches) fall back to their classic indexed patches.
  const hudNames = [...new Set(['TITLEPIC', 'CREDIT', ...statusBarLumps(), ...menuLumps(), ...fontLumps(), ...wiLumps()])]
    .filter((n) => wad.checkNumForName(n) >= 0 && !sprNames.has(n) && n in manifest.categories.hud);
  for (const name of hudNames) {
    const img = decodePatch(wad.lump(name));
    let masked = false;
    for (let k = 1; k < img.data.length; k += 2) {
      if (img.data[k] === 0) { masked = true; break; }
    }
    expected.push({ cat: 'hud', name, w: img.width, h: img.height, masked });
  }

  assert.equal(expected.length, 901, 'doom1.wad should contain 901 total texture/sprite/HUD assets');

  let checked = 0;
  let totalBytes = 0;
  for (const item of expected) {
    const entry = manifest.categories[item.cat][item.name];
    assert.ok(entry, `Missing manifest entry for ${item.cat}/${item.name}`);
    assert.equal(entry.origWidth, item.w, `origWidth mismatch on ${item.cat}/${item.name}`);
    assert.equal(entry.origHeight, item.h, `origHeight mismatch on ${item.cat}/${item.name}`);
    assert.equal(entry.width, item.w * manifest.scale, `upscaled width mismatch on ${item.cat}/${item.name}`);
    assert.equal(entry.height, item.h * manifest.scale, `upscaled height mismatch on ${item.cat}/${item.name}`);

    const absFile = path.resolve('texture/upscaled', entry.file);
    assert.ok(existsSync(absFile), `Missing asset file ${absFile}`);
    const bytes = readFileSync(absFile);
    assert.ok(bytes.length > 0, `Empty file ${absFile}`);
    totalBytes += bytes.length;

    const hdr = parseWebpHeader(bytes);
    assert.equal(hdr.width, entry.width, `WebP header width mismatch on ${entry.file}`);
    assert.equal(hdr.height, entry.height, `WebP header height mismatch on ${entry.file}`);
    if (item.masked) {
      assert.equal(hdr.hasAlpha, true, `Masked asset ${entry.file} must preserve WebP alpha channel`);
    }
    checked++;
  }

  assert.equal(checked, 901);
  // Sanity: keep total web bundle reasonable (< 80 MB)
  assert.ok(totalBytes < 80 * 1024 * 1024, `Total upscaled assets too large: ${(totalBytes / 1024 / 1024).toFixed(1)} MB`);
});

// ---------------------------------------------------------------------------
// 7. Render Pack selector UI placement (src/render-pack-ui.ts)
//
// node:test has no DOM, so a minimal stand-in covers exactly what the wiring
// touches: querySelector/closest with `tag#id.class` selectors, child lists,
// dataset/style/attributes, <select> options/value and event listeners.
// ---------------------------------------------------------------------------

class FakeNode {
  id = '';
  className = '';
  title = '';
  htmlFor = '';
  value = '';
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attributes = new Map<string, string>();
  children: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  listeners = new Map<string, Array<(e: FakeEvent) => void>>();
  rect = { left: 0, top: 0, right: 0, bottom: 0, width: 0, height: 0 };
  private text = '';

  constructor(public tagName: string, private readonly doc: FakeDoc) {
    this.tagName = tagName.toUpperCase();
  }
  get textContent(): string { return this.text + this.children.map((c) => c.textContent).join(''); }
  set textContent(v: string) { this.children = []; this.text = v; }
  get options(): FakeNode[] { return this.children.filter((c) => c.tagName === 'OPTION'); }
  setAttribute(k: string, v: string): void { this.attributes.set(k, v); if (k === 'id') this.id = v; }
  getAttribute(k: string): string | null { return this.attributes.get(k) ?? null; }
  remove(): void {
    const p = this.parentNode;
    if (!p) return;
    const i = p.children.indexOf(this);
    if (i >= 0) p.children.splice(i, 1);
    this.parentNode = null;
  }
  appendChild(child: FakeNode): FakeNode { return this.insertBefore(child, null); }
  insertBefore(child: FakeNode, ref: FakeNode | null): FakeNode {
    child.remove();
    child.parentNode = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, child);
    else this.children.push(child);
    return child;
  }
  replaceChildren(): void { for (const c of this.children) c.parentNode = null; this.children = []; }
  matches(selector: string): boolean {
    const m = /^([a-z]+)?(#[\w-]+)?((?:\.[\w-]+)*)$/i.exec(selector);
    if (!m) throw new Error(`FakeNode: unsupported selector ${selector}`);
    if (m[1] && m[1].toUpperCase() !== this.tagName) return false;
    if (m[2] && this.id !== m[2].slice(1)) return false;
    const classes = this.className.split(/\s+/).filter(Boolean);
    return m[3].split('.').filter(Boolean).every((c) => classes.includes(c));
  }
  querySelector(selector: string): FakeNode | null {
    for (const c of this.children) {
      if (c.matches(selector)) return c;
      const found = c.querySelector(selector);
      if (found) return found;
    }
    return null;
  }
  closest(selector: string): FakeNode | null {
    for (let n: FakeNode | null = this; n; n = n.parentNode) if (n.matches(selector)) return n;
    return null;
  }
  contains(other: FakeNode | null): boolean { return other === this || this.children.some((c) => c.contains(other)); }
  getBoundingClientRect() { return this.rect; }
  addEventListener(type: string, fn: (e: FakeEvent) => void): void {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  dispatch(type: string, init: Record<string, unknown> = {}): FakeEvent {
    const ev: FakeEvent = { type, stopped: false, stopPropagation() { this.stopped = true; }, ...init };
    for (const fn of this.listeners.get(type) ?? []) fn(ev);
    return ev;
  }
  focus(): void { this.doc.activeElement = this; }
  blur(): void { if (this.doc.activeElement === this) this.doc.activeElement = null; }
}
interface FakeEvent { type: string; stopped: boolean; stopPropagation(): void; [k: string]: unknown }

class FakeDoc {
  body: FakeNode;
  activeElement: FakeNode | null = null;
  constructor() { this.body = new FakeNode('body', this); }
  createElement(tag: string): FakeNode { return new FakeNode(tag, this); }
  createTextNode(text: string): FakeNode { const t = new FakeNode('#text', this); t.textContent = text; return t; }
  querySelector(selector: string): FakeNode | null { return this.body.querySelector(selector); }
}

/** Minimal RenderPackControl over the real default registry, with a manual state emitter. */
function fakePackControl() {
  const registry = createDefaultRenderPackRegistry();
  const listeners = new Set<(s: RenderPackState) => void>();
  const ctl = {
    registry,
    activeId: RETRO_PACK_ID,
    activePack: registry.get(RETRO_PACK_ID)!,
    pendingId: null as string | null,
    status: 'ready' as RenderPackState['status'],
    error: null as string | null,
    list: (o?: { includeHidden?: boolean }) => registry.list(o),
    async select(id: string) {
      const pack = registry.find(id);
      if (!pack) return false;
      ctl.activeId = pack.id;
      ctl.activePack = pack;
      ctl.emit({});
      return true;
    },
    async cycle() { return true; },
    onChange(l: (s: RenderPackState) => void) { listeners.add(l); return () => { listeners.delete(l); }; },
    emit(patch: Partial<RenderPackState>) {
      const s: RenderPackState = { activeId: ctl.activeId, activePack: ctl.activePack, pendingId: ctl.pendingId, status: ctl.status, error: ctl.error, ...patch };
      for (const l of listeners) l(s);
    },
  };
  return ctl;
}

/** render-pack-ui reads the page URL at wire time; node has no `location` / `history`. */
async function withPageGlobals<T>(fn: () => T | Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const saved = { location: g.location, history: g.history };
  g.location = { search: '', pathname: '/index.html' };
  g.history = { replaceState() {} };
  try { return await fn(); }
  finally { g.location = saved.location; g.history = saved.history; }
}

function plainToolbarPage(withControlsButton = true) {
  // index.html / index-webgl2.html: <div id=toolbar> title, spacer, Controls ▾ </div> + canvas
  const doc = new FakeDoc();
  const toolbar = doc.createElement('div');
  toolbar.id = 'toolbar';
  const title = doc.createElement('span');
  title.className = 'c-title';
  title.textContent = 'WebGPU Doom';
  const spacer = doc.createElement('span');
  spacer.className = 'spacer';
  toolbar.appendChild(title);
  toolbar.appendChild(spacer);
  let controls: FakeNode | null = null;
  if (withControlsButton) {
    controls = doc.createElement('button');
    controls.id = 'controls-btn';
    controls.className = 'c-controls';
    controls.rect = { left: 1180, top: 6, right: 1272, bottom: 34, width: 92, height: 28 };
    toolbar.appendChild(controls);
  }
  doc.body.appendChild(toolbar);
  const canvas = doc.createElement('canvas');
  canvas.id = 'screen';
  doc.body.appendChild(canvas);
  return { doc, toolbar, spacer, controls, canvas };
}

test('wireRenderPackSelector joins #toolbar right before the Controls button instead of floating over it (index.html / index-webgl2.html)', async () => {
  await withPageGlobals(() => {
    const { doc, toolbar, spacer, controls, canvas } = plainToolbarPage();
    const packs = fakePackControl();
    const messages: string[] = [];

    const sel = wireRenderPackSelector(canvas as unknown as HTMLCanvasElement, packs, (m) => messages.push(m), { document: doc as unknown as Document });
    const node = sel as unknown as FakeNode;

    // Regression: no fixed-position HUD box may be appended to <body> on a page with a toolbar.
    assert.equal(doc.querySelector('#render-pack-ui'), null, 'floating #render-pack-ui box must not exist');
    assert.equal(doc.body.children.filter((c) => c.style.position === 'fixed' || /position:\s*fixed/.test(c.style.cssText ?? '')).length, 0);
    assert.equal(node.style.cssText, undefined, 'toolbar select is styled by style.css, not inline');

    // Same structure as the static post-process markup: #toolbar > span.c-pack > [text, select#render-pack, span#render-pack-status]
    assert.equal(node.id, 'render-pack');
    assert.equal(node.getAttribute('aria-label'), 'Render Pack');
    const wrap = node.closest('.c-pack');
    assert.ok(wrap, 'select is wrapped in span.c-pack');
    assert.equal(wrap.tagName, 'SPAN');
    assert.equal(wrap.parentNode, toolbar, '.c-pack is a direct flex item of #toolbar');
    assert.ok(toolbar.contains(node), '#render-pack lives inside #toolbar');
    assert.equal(wrap.children[0].textContent, 'render pack: ');
    assert.equal(wrap.children[1], node);
    assert.equal(wrap.children[2].id, 'render-pack-status');
    assert.equal(wrap.children[2].getAttribute('aria-live'), 'polite');
    assert.equal(doc.querySelector('#render-pack-status'), wrap.children[2]);

    // Placed immediately before Controls ▾ (after the spacer), so both are laid out side by side and
    // Controls keeps receiving pointer events.
    const order = toolbar.children;
    assert.deepEqual(order.map((c) => c.id || c.className), ['c-title', 'spacer', 'c-pack', 'controls-btn']);
    assert.equal(order.indexOf(wrap), order.indexOf(controls!) - 1);
    assert.equal(order.indexOf(wrap), order.indexOf(spacer) + 1);

    // Options come from the registry (Retro first) and the current pack is selected.
    const ids = packs.registry.list().map((p) => p.id);
    assert.deepEqual(node.options.map((o) => o.value), ids);
    assert.equal(node.options[0].textContent, 'Retro');
    assert.ok(ids.includes(RETRO_UPSCALE_PACK_ID));
    assert.equal(node.value, RETRO_PACK_ID);
    assert.equal(node.dataset.state, 'ready');
    assert.equal(node.dataset.pack, RETRO_PACK_ID);

    // Status text is driven by controller state; toolbar containers get no inline box colours
    // (style.css `#toolbar #render-pack[data-state]` handles that).
    packs.emit({ status: 'loading', pendingId: RETRO_UPSCALE_PACK_ID });
    assert.equal(wrap.children[2].textContent, 'Loading...');
    assert.equal(node.dataset.state, 'loading');
    assert.equal(wrap.style.background, undefined);
    assert.equal(wrap.style.borderColor, undefined);
    packs.emit({ status: 'error', error: 'boom' });
    assert.equal(wrap.children[2].textContent, 'Unavailable');
    assert.equal(node.title, 'boom');
    packs.emit({ status: 'ready' });
    assert.equal(wrap.children[2].textContent, '');

    // Pointer events on the selector never reach the canvas / pointer-lock handlers.
    for (const type of ['mousedown', 'pointerdown', 'click']) {
      assert.equal(wrap.dispatch(type).stopped, true, `${type} is stopped at .c-pack`);
    }
    assert.equal(node.dispatch('keydown', { key: 'Escape' }).stopped, true);
    assert.equal(doc.activeElement, canvas, 'Escape hands focus back to the canvas');

    // Newly registered packs show up live (dynamic registry → options), selection preserved.
    packs.registry.register({ id: 'test-mesh', label: 'Test Mesh', description: 'test', order: 500 });
    assert.deepEqual(node.options.map((o) => o.value), [...ids, 'test-mesh']);
    assert.equal(node.value, RETRO_PACK_ID);
    packs.registry.unregister('test-mesh');
  });
});

test('wireRenderPackSelector appends .c-pack to a #toolbar without a Controls button', async () => {
  await withPageGlobals(() => {
    const { doc, toolbar, canvas } = plainToolbarPage(false);
    const sel = wireRenderPackSelector(canvas as unknown as HTMLCanvasElement, fakePackControl(), undefined, { document: doc as unknown as Document });
    const wrap = (sel as unknown as FakeNode).closest('.c-pack')!;
    assert.equal(wrap.parentNode, toolbar);
    assert.equal(toolbar.children[toolbar.children.length - 1], wrap);
    assert.equal(doc.querySelector('#render-pack-ui'), null);
  });
});

test('wireRenderPackSelector binds to existing static toolbar markup without adding elements (post-process pages)', async () => {
  await withPageGlobals(() => {
    const doc = new FakeDoc();
    const toolbar = doc.createElement('div');
    toolbar.id = 'toolbar';
    const pack = doc.createElement('span');
    pack.className = 'c-pack';
    pack.appendChild(doc.createTextNode('render pack: '));
    const staticSel = doc.createElement('select');
    staticSel.id = 'render-pack';
    const staticStatus = doc.createElement('span');
    staticStatus.id = 'render-pack-status';
    pack.appendChild(staticSel);
    pack.appendChild(staticStatus);
    const controls = doc.createElement('button');
    controls.id = 'controls-btn';
    toolbar.appendChild(pack);
    toolbar.appendChild(controls);
    doc.body.appendChild(toolbar);
    const canvas = doc.createElement('canvas');
    doc.body.appendChild(canvas);

    const packs = fakePackControl();
    const sel = wireRenderPackSelector(canvas as unknown as HTMLCanvasElement, packs, undefined, { document: doc as unknown as Document });
    assert.equal(sel as unknown as FakeNode, staticSel, 'reuses the page-provided <select>');
    assert.deepEqual(toolbar.children, [pack, controls], 'toolbar structure untouched');
    assert.equal(doc.body.children.length, 2, 'nothing appended to <body>');
    assert.equal(doc.querySelector('#render-pack-ui'), null);
    assert.ok(staticSel.options.length >= 2);
    packs.emit({ status: 'loading' });
    assert.equal(staticStatus.textContent, 'Loading...');
    assert.equal(pack.style.background, undefined, 'static container keeps CSS-driven colours');
  });
});

test('wireRenderPackSelector only falls back to a floating HUD box when the page has no #toolbar, stacked under a floating Controls button', async () => {
  await withPageGlobals(() => {
    const doc = new FakeDoc();
    const canvas = doc.createElement('canvas');
    doc.body.appendChild(canvas);
    // controls-ui.ts' toolbar-less fallback: a position:fixed top-right button.
    const floatingControls = doc.createElement('button');
    floatingControls.id = 'controls-btn';
    floatingControls.className = 'c-controls ctrl-floating';
    floatingControls.rect = { left: 1180, top: 8, right: 1272, bottom: 34, width: 92, height: 26 };
    doc.body.appendChild(floatingControls);

    const packs = fakePackControl();
    const sel = wireRenderPackSelector(canvas as unknown as HTMLCanvasElement, packs, undefined, { document: doc as unknown as Document });
    const node = sel as unknown as FakeNode;
    const box = doc.querySelector('#render-pack-ui');
    assert.ok(box, 'floating fallback box exists');
    assert.equal(box.parentNode, doc.body);
    assert.match(box.style.cssText, /position:fixed/);
    assert.match(box.style.cssText, /right:8px/);
    assert.equal(box.style.top, '40px', 'sits below the floating Controls button (34px bottom + 6px gap)');
    assert.ok(box.contains(node));
    assert.equal(box.querySelector('label')!.htmlFor, 'render-pack');
    assert.equal(box.querySelector('#render-pack-status')!.id, 'render-pack-status');
    assert.equal(node.closest('.c-pack'), null);

    // The floating box paints its own state colours.
    packs.emit({ status: 'loading' });
    assert.equal(box.style.borderColor, '#58a6ff');
    packs.emit({ status: 'error', error: 'x' });
    assert.equal(box.style.borderColor, '#f85149');
    packs.emit({ status: 'ready' });
    assert.equal(box.style.borderColor, '#444');
    for (const type of ['mousedown', 'pointerdown', 'click']) assert.equal(box.dispatch(type).stopped, true);
  });
});

test('wireRenderPackSelector floating fallback keeps the default top offset when no floating Controls button exists', async () => {
  await withPageGlobals(() => {
    const doc = new FakeDoc();
    const canvas = doc.createElement('canvas');
    doc.body.appendChild(canvas);
    wireRenderPackSelector(canvas as unknown as HTMLCanvasElement, fakePackControl(), undefined, { document: doc as unknown as Document });
    const box = doc.querySelector('#render-pack-ui')!;
    assert.equal(box.style.top, undefined);
    assert.match(box.style.cssText, /top:8px/);
  });
});

// ---------------------------------------------------------------------------
// 8. Texture bundles + resilient asset fetching (GitHub Pages 429 mitigation)
// ---------------------------------------------------------------------------

/** Deterministic gate: virtual clock, instant sleeps that advance it, fixed jitter. */
function makeFakeGate(maxInFlight = 6, tripThreshold = 1000) {
  let t = 1_000_000;
  const sleeps: number[] = [];
  const gate = new AssetFetchGate({
    maxInFlight,
    tripThreshold,
    now: () => t,
    sleep: async (ms) => { sleeps.push(ms); t += ms; },
    random: () => 0.5, // backoff = base * 2^attempt exactly
  });
  return { gate, sleeps, now: () => t, advance: (ms: number) => { t += ms; } };
}

const bytesOf = (s: string): Uint8Array => new TextEncoder().encode(s);

function sampleManifest(extra: Record<string, unknown> = {}): Record<string, unknown> {
  return {
    version: 1,
    scale: 4,
    format: 'webp',
    basePath: './texture/upscaled',
    categories: {
      walls: {
        STARTAN2: { file: 'walls/STARTAN2.webp', origWidth: 128, origHeight: 128, width: 512, height: 512, scale: 4, masked: false, tiling: true },
        BROWN1: { file: 'walls/BROWN1.webp', origWidth: 64, origHeight: 128, width: 256, height: 512, scale: 4, masked: false, tiling: true },
      },
      flats: {
        FLOOR0_1: { file: 'flats/FLOOR0_1.webp', origWidth: 64, origHeight: 64, width: 256, height: 256, scale: 4, masked: false, tiling: true },
      },
      sprites: {
        TROOA1: { file: 'sprites/TROOA1.webp', origWidth: 41, origHeight: 57, width: 164, height: 228, scale: 4, masked: true, tiling: false },
      },
      hud: {},
      ...extra,
    },
  };
}

test('parseTextureBundle round-trips the generator container and rejects malformed input', () => {
  const tiles: Array<[string, Uint8Array]> = [
    ['walls/STARTAN2.webp', bytesOf('RIFF-startan2')],
    ['walls/BROWN1.webp', bytesOf('RIFF-brown1-longer')],
    ['walls/AAA.webp', bytesOf('x')],
  ];
  const encoded = encodeTextureBundle(tiles);
  assert.equal(String.fromCharCode(...encoded.subarray(0, 4)), 'DTXB');

  const bundle = parseTextureBundle(encoded);
  assert.ok(bundle);
  assert.equal(bundle.fileCount, 3);
  assert.equal(bundle.payloadBytes, 13 + 18 + 1);
  // Directory is sorted by name so identical inputs give byte-identical bundles.
  assert.deepEqual([...bundle.files.keys()], ['walls/AAA.webp', 'walls/BROWN1.webp', 'walls/STARTAN2.webp']);
  assert.equal(new TextDecoder().decode(bundle.bytes('walls/STARTAN2.webp')!), 'RIFF-startan2');
  assert.equal(new TextDecoder().decode(bundle.bytes('walls/BROWN1.webp')!), 'RIFF-brown1-longer');
  assert.equal(bundle.bytes('walls/NOPE.webp'), null);
  assert.equal(bundle.blob('walls/NOPE.webp'), null);
  const blob = bundle.blob('walls/BROWN1.webp')!;
  assert.equal(blob.size, 18);
  assert.equal(blob.type, 'image/webp');
  // Same bytes whether parsed from an ArrayBuffer or a Uint8Array view at a non-zero offset.
  const padded = new Uint8Array(encoded.byteLength + 7);
  padded.set(encoded, 7);
  const viaView = parseTextureBundle(padded.subarray(7));
  assert.ok(viaView);
  assert.equal(new TextDecoder().decode(viaView.bytes('walls/AAA.webp')!), 'x');
  assert.deepEqual(encodeTextureBundle([...tiles].reverse()), encoded, 'input order must not change the output');
  assert.throws(() => encodeTextureBundle([['walls/EMPTY.webp', new Uint8Array(0)]]), /empty/);

  // Malformed containers: short, bad magic, bad version, directory longer than the file, bad JSON.
  assert.equal(parseTextureBundle(new Uint8Array(4)), null);
  const badMagic = encoded.slice(); badMagic[0] = 0x58;
  assert.equal(parseTextureBundle(badMagic), null);
  const badVersion = encoded.slice(); new DataView(badVersion.buffer).setUint32(4, 2, true);
  assert.equal(parseTextureBundle(badVersion), null);
  const badDirLen = encoded.slice(); new DataView(badDirLen.buffer).setUint32(8, 0x7fffffff, true);
  assert.equal(parseTextureBundle(badDirLen), null);
  const badJson = encoded.slice(); badJson[TEXTURE_BUNDLE_HEADER_BYTES] = 0x21;
  assert.equal(parseTextureBundle(badJson), null);
  assert.equal(parseTextureBundle(encoded.subarray(0, TEXTURE_BUNDLE_HEADER_BYTES + 3)), null);

  // Out-of-range or non-integer directory entries are dropped, valid siblings survive.
  const dir = JSON.stringify({ version: 1, files: { 'walls/OK.webp': [0, 3], 'walls/FAR.webp': [2, 5], 'walls/NEG.webp': [-1, 2], 'walls/ZERO.webp': [0, 0], 'walls/STR.webp': ['0', 3], 'walls/BAD.webp': 'nope' } });
  const dirBytes = bytesOf(dir);
  const crafted = new Uint8Array(TEXTURE_BUNDLE_HEADER_BYTES + dirBytes.byteLength + 4);
  crafted.set([0x44, 0x54, 0x58, 0x42], 0);
  new DataView(crafted.buffer).setUint32(4, 1, true);
  new DataView(crafted.buffer).setUint32(8, dirBytes.byteLength, true);
  crafted.set(dirBytes, TEXTURE_BUNDLE_HEADER_BYTES);
  crafted.set([1, 2, 3, 4], TEXTURE_BUNDLE_HEADER_BYTES + dirBytes.byteLength);
  const partial = parseTextureBundle(crafted);
  assert.ok(partial);
  assert.deepEqual([...partial.files.keys()], ['walls/OK.webp']);
  assert.deepEqual([...partial.bytes('walls/OK.webp')!], [1, 2, 3]);

  assert.equal(textureBundleFile('walls'), 'bundles/walls.bin');
});

test('gen-texture-bundles writes one deterministic archive per manifest category and skips unchanged output', () => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'doom-bundles-'));
  try {
    const packDir = path.join(root, 'texture', 'pack');
    const manifest = sampleManifest({
      hud: {
        STBAR: { file: 'hud/STBAR.webp', origWidth: 320, origHeight: 32, width: 1280, height: 128, scale: 4, masked: false, tiling: false },
        // Extra string fields that name tiles (e.g. PBR normal / ORM maps) are bundled too; other strings are not.
        PBRISH: { file: 'hud/PBRISH.webp', normal: 'hud/PBRISH.nrm.webp', orm: 'hud/PBRISH.orm.webp', note: 'walls/not-a-tile', origWidth: 8, origHeight: 8, width: 32, height: 32 },
      },
    });
    const tiles: Record<string, string> = {
      'walls/STARTAN2.webp': 'startan2-bytes',
      'walls/BROWN1.webp': 'brown1-bytes-longer',
      'flats/FLOOR0_1.webp': 'floor',
      'sprites/TROOA1.webp': 'troo',
      'hud/STBAR.webp': 'stbar',
      'hud/PBRISH.webp': 'pbrish-colour',
      'hud/PBRISH.nrm.webp': 'pbrish-normal',
      'hud/PBRISH.orm.webp': 'pbrish-orm',
    };
    for (const [rel, content] of Object.entries(tiles)) {
      mkdirSync(path.dirname(path.join(packDir, rel)), { recursive: true });
      writeFileSync(path.join(packDir, rel), content);
    }
    writeFileSync(path.join(packDir, 'manifest.json'), JSON.stringify(manifest));

    const collected = collectManifestTiles(manifest);
    assert.deepEqual([...collected.keys()], ['walls', 'flats', 'sprites', 'hud']);
    assert.deepEqual(collected.get('hud'), ['hud/PBRISH.nrm.webp', 'hud/PBRISH.orm.webp', 'hud/PBRISH.webp', 'hud/STBAR.webp']);

    const manifests = ['texture/pack/manifest.json', 'texture/absent/manifest.json'];
    const logLines: string[] = [];
    const first = generateTextureBundles({ root, manifests, log: (l: string) => logLines.push(l) });
    assert.deepEqual(first.map((s) => [s.category, s.files, s.written]), [['walls', 2, true], ['flats', 1, true], ['sprites', 1, true], ['hud', 4, true]]);
    assert.ok(logLines.some((l) => /skip texture\/absent/.test(l)), 'missing manifests are skipped with a note');
    for (const s of first) {
      assert.equal(s.path, path.join('texture', 'pack', 'bundles', `${s.category}.bin`));
      const bundle = parseTextureBundle(readFileSync(path.join(root, s.path)));
      assert.ok(bundle, `${s.path} must parse`);
      assert.equal(bundle.fileCount, s.files);
      for (const [file, content] of Object.entries(tiles)) {
        if (!file.startsWith(`${s.category}/`)) continue;
        assert.equal(new TextDecoder().decode(bundle.bytes(file)!), content, `${file} bytes inside ${s.path}`);
      }
    }
    assert.ok(!existsSync(path.join(root, 'texture', 'pack', 'bundles', 'note.bin')));

    // Second run: byte-identical, nothing rewritten.
    const before = Object.fromEntries(first.map((s) => [s.path, readFileSync(path.join(root, s.path))]));
    const second = generateTextureBundles({ root, manifests });
    assert.deepEqual(second.map((s) => s.written), [false, false, false, false]);
    for (const s of second) assert.ok(before[s.path].equals(readFileSync(path.join(root, s.path))));

    // A tile change is picked up, a manifest entry pointing at a missing tile fails loudly.
    writeFileSync(path.join(packDir, 'flats/FLOOR0_1.webp'), 'floor-v2');
    const third = generateTextureBundles({ root, manifests });
    assert.deepEqual(third.map((s) => s.written), [false, true, false, false]);
    assert.equal(new TextDecoder().decode(parseTextureBundle(readFileSync(path.join(root, 'texture/pack/bundles/flats.bin')))!.bytes('flats/FLOOR0_1.webp')!), 'floor-v2');
    rmSync(path.join(packDir, 'sprites/TROOA1.webp'));
    assert.throws(() => generateTextureBundles({ root, manifests }), /missing tile sprites\/TROOA1\.webp/);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('shipped upscaled pack bundles cover every manifest tile byte-for-byte (build.js output)', () => {
  assert.equal(DEFAULT_TEXTURE_MANIFESTS[0], 'texture/upscaled/manifest.json');
  assert.ok(DEFAULT_TEXTURE_MANIFESTS.includes('texture/pbr/original/manifest.json'));
  assert.ok(DEFAULT_TEXTURE_MANIFESTS.includes('texture/pbr/upscaled/manifest.json'));
  // Generate into a scratch copy of the pack so the test never touches the working tree.
  const root = mkdtempSync(path.join(os.tmpdir(), 'doom-upscaled-pack-'));
  try {
    cpSync(path.resolve(process.cwd(), 'texture/upscaled'), path.join(root, 'texture/upscaled'), {
      recursive: true,
      filter: (src) => !/[\\/]bundles([\\/]|$)/.test(src),
    });
    const stats = generateTextureBundles({ root });
    const manifest = parseUpscaledManifest(JSON.parse(readFileSync(path.join(root, 'texture/upscaled/manifest.json'), 'utf8')));
    assert.ok(manifest);
    assert.deepEqual(stats.map((s) => s.category), ['walls', 'flats', 'sprites', 'hud']);
    let tiles = 0;
    for (const s of stats) {
      const bundle = parseTextureBundle(readFileSync(path.join(root, s.path)));
      assert.ok(bundle);
      const entries = Object.values(manifest.categories[s.category as 'walls']);
      assert.equal(bundle.fileCount, entries.length, `${s.category}: one bundle entry per manifest entry`);
      for (const e of entries) {
        const onDisk = readFileSync(path.join(root, 'texture/upscaled', e.file));
        const inBundle = bundle.bytes(e.file);
        assert.ok(inBundle, `${e.file} missing from ${s.path}`);
        assert.ok(onDisk.equals(inBundle), `${e.file} differs inside ${s.path}`);
        tiles++;
      }
      const webp = parseWebpHeader(bundle.bytes(entries[0].file)!);
      assert.ok(webp.width > 0 && webp.height > 0, 'bundle slices are intact WebP files');
    }
    assert.equal(tiles, 901, 'all 901 upscaled tiles are bundled');
    assert.ok(stats.every((s) => s.bytes > TEXTURE_BUNDLE_HEADER_BYTES));
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('AssetFetchGate caps in-flight requests, shares one cooldown, trips a breaker, and backs off with Retry-After as a floor', async () => {
  const { gate, sleeps, now, advance } = makeFakeGate(2, 3);
  assert.equal(gate.maxInFlight, 2);
  assert.equal(gate.tripThreshold, 3);

  // Slots: 2 immediate, the rest wait for release() in FIFO order.
  const order: number[] = [];
  const acquirers = [0, 1, 2, 3].map((i) => gate.acquire().then(() => order.push(i)));
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, [0, 1]);
  assert.equal(gate.inFlight, 2);
  gate.release();
  await new Promise((r) => setImmediate(r));
  assert.deepEqual(order, [0, 1, 2]);
  assert.equal(gate.inFlight, 2);
  gate.release();
  await Promise.all(acquirers);
  assert.deepEqual(order, [0, 1, 2, 3]);
  assert.equal(gate.inFlight, 2);
  gate.release(); gate.release();
  assert.equal(gate.inFlight, 0);
  gate.release();
  assert.equal(gate.inFlight, 0, 'never goes negative');

  // Cooldown: acquire() sleeps until it has passed; extending only ever lengthens it.
  const t0 = now();
  gate.cooldown(1500);
  gate.cooldown(900);
  assert.equal(gate.cooldownRemainingMs, 1500);
  await gate.acquire();
  gate.release();
  assert.equal(now() - t0, 1500);
  assert.deepEqual(sleeps, [1500]);
  assert.equal(gate.cooldownRemainingMs, 0);
  gate.cooldown(0); gate.cooldown(-5); gate.cooldown(Number.NaN);
  assert.equal(gate.cooldownRemainingMs, 0);

  // Breaker: trip() opens it for a capped duration, reset() closes it, time closes it too.
  assert.equal(gate.trippedRemainingMs, 0);
  assert.equal(gate.rateLimited, false);
  gate.trip(5000, 429);
  assert.equal(gate.trippedRemainingMs, 5000);
  assert.equal(gate.rateLimited, true);
  gate.trip(1000, 503);
  assert.equal(gate.trippedRemainingMs, 5000, 'a shorter trip never shortens an open breaker');
  assert.equal(gate.rateLimited, true, 'and keeps the longer trip\'s status');
  gate.trip(600_000, 503);
  assert.equal(gate.trippedRemainingMs, 120_000, 'trips are capped at 2 minutes');
  assert.equal(gate.rateLimited, false, 'a 503 trip is an outage, not a rate limit');
  assert.equal(gate.trippedResponse().status, 503);
  advance(120_000);
  assert.equal(gate.trippedRemainingMs, 0);
  gate.trip(0, 429); gate.trip(-1, 429);
  assert.equal(gate.trippedRemainingMs, 0);
  gate.trip(3000, 429);
  gate.reset();
  assert.equal(gate.trippedRemainingMs, 0);
  assert.equal(gate.rateLimited, false);

  // Consecutive failures across URLs open the breaker for the outage pause; success resets the streak.
  assert.equal(gate.noteFailure(503), 1);
  assert.equal(gate.noteFailure(502), 2);
  gate.noteSuccess();
  assert.equal(gate.noteFailure(503), 1);
  assert.equal(gate.noteFailure(503), 2);
  assert.equal(gate.trippedRemainingMs, 0);
  assert.equal(gate.noteFailure(504), 3);
  assert.equal(gate.trippedRemainingMs, 10_000);
  assert.equal(gate.trippedResponse().status, 504);
  assert.equal(gate.rateLimited, false);
  gate.reset();

  // Backoff schedule (random fixed at 0.5 → 1.0x): 400, 800, 1600 … capped at 8000; Retry-After is a floor.
  assert.equal(gate.backoffDelay(0, null), 400);
  assert.equal(gate.backoffDelay(1, null), 800);
  assert.equal(gate.backoffDelay(2, null), 1600);
  assert.equal(gate.backoffDelay(9, null), 8000);
  assert.equal(gate.backoffDelay(0, 2000), 2000);
  assert.equal(gate.backoffDelay(0, 60_000), 8000);
  assert.equal(gate.backoffDelay(0, null, { baseDelayMs: 100, maxDelayMs: 150 }), 100);
  assert.equal(gate.backoffDelay(3, null, { baseDelayMs: 100, maxDelayMs: 150 }), 150);

  // Retry-After parsing: delay-seconds, HTTP-date, and the useless `0` GitHub Pages sends.
  assert.equal(parseRetryAfterMs('3', now()), 3000);
  assert.equal(parseRetryAfterMs(' 12 ', now()), 12_000);
  assert.equal(parseRetryAfterMs('0', now()), null);
  assert.equal(parseRetryAfterMs(null), null);
  assert.equal(parseRetryAfterMs(undefined), null);
  assert.equal(parseRetryAfterMs('', now()), null);
  assert.equal(parseRetryAfterMs('soon', now()), null);
  const wall = Date.UTC(2030, 0, 1, 12, 0, 0);
  assert.equal(parseRetryAfterMs(new Date(wall + 5000).toUTCString(), wall), 5000);
  assert.equal(parseRetryAfterMs(new Date(wall - 5000).toUTCString(), wall), null);

  for (const s of [408, 425, 429, 500, 502, 503, 504]) assert.equal(isRetryableStatus(s), true, `${s} retryable`);
  for (const s of [200, 304, 400, 401, 403, 404, 410, 418, 505]) assert.equal(isRetryableStatus(s), false, `${s} not retryable`);
});

test('fetchAsset retries 5xx/network errors with backoff, returns 404 at once, fails fast on 429, and bounds concurrency', async () => {
  const { gate, sleeps, advance } = makeFakeGate(3);
  const calls: string[] = [];
  const script: Record<string, Array<() => Response | Error>> = {
    'a.webp': [() => new Response('busy', { status: 503 }), () => new Response('busy', { status: 502 }), () => new Response('ok-a', { status: 200 })],
    'b.webp': [() => new Response('busy', { status: 503, headers: { 'Retry-After': '2' } }), () => new Response('ok-b', { status: 200 })],
    'c.webp': [() => new Error('ECONNRESET'), () => new Response('ok-c', { status: 200 })],
    'd.webp': [() => new Response('gone', { status: 404 })],
    'e.webp': [() => new Response('busy', { status: 503 }), () => new Response('busy', { status: 503 }), () => new Response('busy', { status: 503 }), () => new Response('busy', { status: 503 }), () => new Response('never', { status: 200 })],
    'f.webp': [() => new Error('down'), () => new Error('down'), () => new Error('down'), () => new Error('down')],
    'g.webp': [() => new Response('rl', { status: 429, headers: { 'Retry-After': '5' } }), () => new Response('ok-g', { status: 200 })],
    'i.webp': [() => new Response('rl', { status: 429, headers: { 'Retry-After': '0' } }), () => new Response('never', { status: 200 })],
    'j.webp': [() => new Response('ok-j', { status: 200 })],
    'k.webp': [() => new Response('rl', { status: 429, headers: { 'Retry-After': '600' } })],
  };
  const mockFetch: typeof fetch = async (input) => {
    const url = String(input);
    calls.push(url);
    const next = script[url]?.shift();
    if (!next) throw new Error(`unexpected fetch ${url}`);
    const r = next();
    if (r instanceof Error) throw r;
    return r;
  };
  const count = (u: string): number => calls.filter((c) => c === u).length;

  const a = await fetchAsset(mockFetch, 'a.webp', gate);
  assert.equal(a?.status, 200);
  assert.equal(await a!.text(), 'ok-a');
  assert.equal(count('a.webp'), 3);
  assert.deepEqual(sleeps.splice(0), [400, 800], 'own backoff schedule');

  const b = await fetchAsset(mockFetch, 'b.webp', gate);
  assert.equal(await b!.text(), 'ok-b');
  assert.deepEqual(sleeps.splice(0), [2000], 'Retry-After: 2 overrides the 400 ms backoff');

  const c = await fetchAsset(mockFetch, 'c.webp', gate);
  assert.equal(await c!.text(), 'ok-c');
  assert.deepEqual(sleeps.splice(0), [400], 'network errors are retried');

  const d = await fetchAsset(mockFetch, 'd.webp', gate);
  assert.equal(d?.status, 404);
  assert.equal(count('d.webp'), 1, '404 is definitive: no retry');
  assert.deepEqual(sleeps.splice(0), []);

  const e = await fetchAsset(mockFetch, 'e.webp', gate);
  assert.equal(e?.status, 503, 'last failed response is returned after 4 attempts');
  assert.equal(count('e.webp'), 4);
  assert.deepEqual(sleeps.splice(0), [400, 800, 1600]);
  assert.equal(script['e.webp'].length, 1, 'the 5th scripted response was never requested');

  const f = await fetchAsset(mockFetch, 'f.webp', gate, { maxAttempts: 2 });
  assert.equal(f, null, 'all-network-failure resolves to null');
  assert.equal(count('f.webp'), 2);
  assert.deepEqual(sleeps.splice(0), [400]);
  assert.equal(gate.inFlight, 0, 'slots are always released');
  assert.equal(gate.trippedRemainingMs, 0, 'failure streak (6) stays under this gate\'s threshold');

  // 429 with a short explicit Retry-After: wait it out once (shared cooldown), then succeed.
  const g = await fetchAsset(mockFetch, 'g.webp', gate);
  assert.equal(await g!.text(), 'ok-g');
  assert.equal(count('g.webp'), 2);
  assert.deepEqual(sleeps.splice(0), [5000]);
  assert.equal(gate.trippedRemainingMs, 0);

  // 429 with Retry-After: 0 (GitHub Pages): no retry, breaker opens for 20 s, later requests fail fast.
  const i = await fetchAsset(mockFetch, 'i.webp', gate);
  assert.equal(i?.status, 429);
  assert.equal(count('i.webp'), 1, 'a locked-out client does not retry the same tile');
  assert.equal(gate.trippedRemainingMs, 20_000);
  assert.equal(gate.rateLimited, true);
  const j1 = await fetchAsset(mockFetch, 'j.webp', gate);
  assert.equal(j1?.status, 429, 'synthetic fail-fast response');
  assert.equal(count('j.webp'), 0, 'no network traffic while the breaker is open');
  assert.deepEqual(sleeps.splice(0), [], 'and no waiting either');
  advance(20_000);
  const j2 = await fetchAsset(mockFetch, 'j.webp', gate);
  assert.equal(await j2!.text(), 'ok-j', 'requests flow again once the breaker expires');
  assert.equal(gate.rateLimited, false);

  // A long Retry-After on 429 is honoured as the breaker duration (capped at 2 minutes).
  const k = await fetchAsset(mockFetch, 'k.webp', gate);
  assert.equal(k?.status, 429);
  assert.equal(gate.trippedRemainingMs, 120_000);
  gate.reset();

  // Consecutive failures across different URLs trip the outage breaker (threshold 3 here).
  const { gate: outageGate } = makeFakeGate(6, 3);
  let served = 0;
  const flaky: typeof fetch = async () => { served++; return new Response('busy', { status: 503 }); };
  assert.equal((await fetchAsset(flaky, 'o1.webp', outageGate, { maxAttempts: 1 }))?.status, 503);
  assert.equal((await fetchAsset(flaky, 'o2.webp', outageGate, { maxAttempts: 1 }))?.status, 503);
  assert.equal(outageGate.trippedRemainingMs, 0);
  assert.equal((await fetchAsset(flaky, 'o3.webp', outageGate, { maxAttempts: 1 }))?.status, 503);
  assert.equal(outageGate.trippedRemainingMs, 10_000, 'third consecutive failure opens the outage breaker');
  assert.equal(outageGate.rateLimited, false);
  assert.equal((await fetchAsset(flaky, 'o4.webp', outageGate))?.status, 503);
  assert.equal(served, 3, 'o4 never reached the network');

  // Concurrency cap: 10 simultaneous requests never exceed maxInFlight = 3 in the fetch impl.
  let active = 0, peak = 0;
  const slowFetch: typeof fetch = async () => {
    active++; peak = Math.max(peak, active);
    await new Promise((r) => setTimeout(r, 2));
    active--;
    return new Response('ok', { status: 200 });
  };
  const results = await Promise.all(Array.from({ length: 10 }, (_, n) => fetchAsset(slowFetch, `t${n}.webp`, gate)));
  assert.ok(results.every((r) => r?.status === 200));
  assert.equal(peak, 3);

  // Abort is rethrown, never retried.
  const ac = new AbortController();
  ac.abort();
  const abortingFetch: typeof fetch = async (_u, init) => { if (init?.signal?.aborted) throw new DOMException('aborted', 'AbortError'); return new Response('ok'); };
  await assert.rejects(fetchAsset(abortingFetch, 'x.webp', gate, { signal: ac.signal }), /aborted/);
});

test('UpscaledPackLoader loads tiles from one bundle per category and only falls back to gated per-tile fetches', async () => {
  const tileBytes: Record<string, Uint8Array> = {
    'walls/STARTAN2.webp': bytesOf('startan2-webp-bytes'),
    'walls/BROWN1.webp': bytesOf('brown1'),
    'flats/FLOOR0_1.webp': bytesOf('floor0_1-webp'),
    'sprites/TROOA1.webp': bytesOf('trooa1-webp-sprite'),
  };
  const bundles: Record<string, Uint8Array> = {
    walls: encodeTextureBundle(Object.entries(tileBytes).filter(([f]) => f.startsWith('walls/'))),
    flats: encodeTextureBundle(Object.entries(tileBytes).filter(([f]) => f.startsWith('flats/'))),
    // sprites bundle intentionally missing (404) → per-tile fallback for that category
  };
  const origCreateBitmap = (globalThis as Record<string, unknown>).createImageBitmap;
  const origWarn = console.warn;
  const decoded: number[] = [];
  const calls: string[] = [];
  const warnings: string[] = [];
  const { gate, sleeps } = makeFakeGate(6);
  try {
    (globalThis as Record<string, unknown>).createImageBitmap = async (blob: Blob) => { decoded.push(blob.size); return { width: 64, height: 64, close() {} }; };
    console.warn = (...args: unknown[]) => { warnings.push(args.map(String).join(' ')); };
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('manifest.json')) return new Response(JSON.stringify(sampleManifest()), { status: 200 });
      const bm = /\/bundles\/(\w+)\.bin$/.exec(url);
      if (bm) return bundles[bm[1]] ? new Response(bundles[bm[1]], { status: 200 }) : new Response('nope', { status: 404 });
      const tm = /texture\/upscaled\/(.+)$/.exec(url);
      if (tm && tileBytes[tm[1]]) return new Response(tileBytes[tm[1]], { status: 200 });
      return new Response('missing', { status: 404 });
    };
    const loader = new UpscaledPackLoader('./texture/upscaled/manifest.json', mockFetch, gate);

    const res = await loader.loadAndPack(4, [
      { layer: 0, category: 'walls', name: 'STARTAN2' },
      { layer: 1, category: 'walls', name: 'brown1' },
      { layer: 2, category: 'flats', name: 'FLOOR0_1' },
      { layer: 3, category: 'sprites', name: 'TROOA1' },
    ]);
    assert.ok(res);
    assert.equal(res.loadedCount, 4);
    assert.deepEqual(decoded.sort((x, y) => x - y), [6, 13, 18, 19], 'bitmaps are decoded from exact tile byte ranges');
    const tileFetches = calls.filter((u) => /\.webp$/.test(u));
    assert.deepEqual(tileFetches, ['./texture/upscaled/sprites/TROOA1.webp'], 'bundled categories issue zero per-tile requests');
    assert.deepEqual(calls.filter((u) => /bundles\//.test(u)).sort(), [
      './texture/upscaled/bundles/flats.bin',
      './texture/upscaled/bundles/sprites.bin',
      './texture/upscaled/bundles/walls.bin',
    ], 'exactly one bundle request per needed category');
    assert.equal(calls.length, 1 + 3 + 1, 'manifest + 3 bundles + 1 fallback tile');
    assert.deepEqual(sleeps, [], 'no backoff needed on a healthy server');
    assert.deepEqual(warnings, ['[upscaled] bundle bundles/sprites.bin missing; fetching sprites tiles individually']);

    // Second level load: cached bitmaps, no network at all (the 404 bundle is remembered too).
    const before = calls.length;
    const res2 = await loader.loadAndPack(2, [
      { layer: 0, category: 'walls', name: 'STARTAN2' },
      { layer: 1, category: 'sprites', name: 'TROOA1' },
    ]);
    assert.equal(res2?.loadedCount, 2);
    assert.equal(calls.length, before, 'no re-fetch of bundles, tiles, or the missing sprites bundle');

    // Categories not referenced by the requests never trigger a bundle fetch.
    const before2 = calls.length;
    await loader.loadAndPack(1, [{ layer: 0, category: 'hud', name: 'STBAR' }]);
    assert.equal(calls.length, before2);
    assert.equal(warnings.length, 1, 'fallback warning is logged once per category');
  } finally {
    (globalThis as Record<string, unknown>).createImageBitmap = origCreateBitmap;
    console.warn = origWarn;
  }
});

test('UpscaledPackLoader survives rate limiting: fails fast while locked out, never caches transient failures, recovers on retry', async () => {
  const origCreateBitmap = (globalThis as Record<string, unknown>).createImageBitmap;
  const origWarn = console.warn;
  const { gate, sleeps, advance } = makeFakeGate(6);
  const calls: string[] = [];
  const count = (re: RegExp): number => calls.filter((u) => re.test(u)).length;
  let rateLimited = true;
  let manifestDown = true;
  const flatsBundle = encodeTextureBundle([['flats/FLOOR0_1.webp', bytesOf('floor')]]);
  const brown: Response[] = [new Response('busy', { status: 503 }), new Response('brown1', { status: 200 })];
  try {
    (globalThis as Record<string, unknown>).createImageBitmap = async () => ({ width: 64, height: 64, close() {} });
    console.warn = () => {};
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('manifest.json')) return manifestDown ? new Response('busy', { status: 503 }) : new Response(JSON.stringify(sampleManifest()), { status: 200 });
      if (rateLimited) return new Response('Rate limit exceeded', { status: 429, headers: { 'Retry-After': '0' } });
      if (/bundles\/walls\.bin$/.test(url)) return new Response('busy', { status: 503 }); // walls bundle never recovers → tile path
      if (/bundles\/flats\.bin$/.test(url)) return new Response(flatsBundle, { status: 200 });
      if (/bundles\//.test(url)) return new Response('nope', { status: 404 });
      if (/STARTAN2\.webp$/.test(url)) return new Response('startan2', { status: 200 });
      if (/BROWN1\.webp$/.test(url)) return brown.shift() ?? new Response('brown1', { status: 200 });
      return new Response('missing', { status: 404 });
    };
    const loader = new UpscaledPackLoader('./texture/upscaled/manifest.json', mockFetch, gate);
    const reqs = [
      { layer: 0, category: 'walls' as const, name: 'STARTAN2' },
      { layer: 1, category: 'walls' as const, name: 'BROWN1' },
      { layer: 2, category: 'flats' as const, name: 'FLOOR0_1' },
    ];

    // 1. Manifest 503s: 4 attempts with backoff, then null — but NOT remembered forever.
    assert.equal(await loader.loadAndPack(3, reqs), null);
    assert.equal(count(/manifest\.json$/), 4);
    assert.deepEqual(sleeps.splice(0), [400, 800, 1600]);
    manifestDown = false;

    // 2. Locked out (GitHub Pages style 429 / Retry-After: 0): the two bundle requests trip the
    //    breaker and every tile fails fast — 3 requests total instead of 1 + 2×4 + tiles×4.
    const r1 = await loader.loadAndPack(3, reqs);
    assert.ok(r1);
    assert.equal(r1.loadedCount, 0);
    assert.equal(count(/manifest\.json$/), 5, 'manifest re-fetched once after the earlier failure');
    assert.equal(count(/bundles\/walls\.bin$/), 1);
    assert.equal(count(/bundles\/flats\.bin$/), 1);
    assert.equal(count(/\.webp$/), 0, 'no per-tile fallback flood while rate limited');
    assert.deepEqual(sleeps, [], 'no waiting while locked out');
    assert.equal(gate.rateLimited, true);
    assert.equal(gate.trippedRemainingMs, 20_000);
    for (let i = 0; i < 3; i++) assert.equal(r1.layout.infoData[i * HD_ENTRY_FLOATS + 4], -1);

    // 3. Another switch during the breaker window costs zero requests.
    const callsBefore = calls.length;
    assert.equal((await loader.loadAndPack(3, reqs))?.loadedCount, 0);
    assert.equal(calls.length, callsBefore);

    // 4. Breaker expired and the edge recovered: bundles retried (the 429 failures were not cached),
    //    walls bundle now 503s (4 attempts) → tiles; BROWN1 hits one 503 then succeeds; flats from bundle.
    advance(20_000);
    rateLimited = false;
    const r2 = await loader.loadAndPack(3, reqs);
    assert.ok(r2);
    assert.equal(r2.loadedCount, 3, 'all three layers load once the edge recovers');
    assert.equal(count(/bundles\/flats\.bin$/), 2);
    assert.equal(count(/bundles\/walls\.bin$/), 1 + 4);
    assert.equal(count(/STARTAN2\.webp$/), 1);
    assert.equal(count(/BROWN1\.webp$/), 2);
    assert.equal(count(/FLOOR0_1\.webp$/), 0, 'flats tile came from the bundle');
    assert.ok(sleeps.length > 0 && sleeps.every((ms) => ms >= 400 && ms <= 8000), 'every wait is a bounded backoff');
    sleeps.length = 0;

    // 5. The walls bundle gets one more chance per load (bounded by MAX_BUNDLE_RETRY_LOADS), tiles stay cached.
    const callsBefore2 = calls.length;
    assert.equal((await loader.loadAndPack(3, reqs))?.loadedCount, 3);
    assert.equal(calls.length - callsBefore2, 4, 'only the walls bundle was retried (4 attempts)');
    const callsBefore3 = calls.length;
    assert.equal((await loader.loadAndPack(3, reqs))?.loadedCount, 3);
    assert.equal(calls.length - callsBefore3, 0, 'after two failed loads the broken bundle is given up on: fully cached, zero requests');
  } finally {
    (globalThis as Record<string, unknown>).createImageBitmap = origCreateBitmap;
    console.warn = origWarn;
  }
});

test('Render Pack selector reports rate limiting instead of a bare "Unavailable" and gives manual retries a fresh attempt', async () => {
  await withPageGlobals(async () => {
    const { gate } = makeFakeGate(6);
    const { doc, canvas } = plainToolbarPage();
    const packs = fakePackControl();
    const messages: string[] = [];
    let selectCalls = 0;
    let tripOnSelect = false;
    packs.select = async () => {
      selectCalls++;
      if (tripOnSelect) gate.trip(20_000, 429); // what a 429'd bundle fetch does inside the loaders
      packs.status = 'error';
      packs.error = 'Failed to load texture assets for "Retro Upscale"';
      packs.emit({});
      return false;
    };
    const sel = wireRenderPackSelector(canvas as unknown as HTMLCanvasElement, packs, (m) => messages.push(m), { document: doc as unknown as Document, assetGate: gate });
    const node = sel as unknown as FakeNode;
    const statusEl = doc.querySelector('#render-pack-status')!;

    // Plain failure → "Unavailable".
    node.value = RETRO_UPSCALE_PACK_ID;
    node.dispatch('change');
    await new Promise((r) => setImmediate(r));
    assert.equal(selectCalls, 1);
    assert.equal(statusEl.textContent, 'Unavailable');
    assert.equal(node.title, 'Failed to load texture assets for "Retro Upscale"');
    assert.deepEqual(messages.splice(0), ['RENDER PACK UNAVAILABLE']);

    // Failure while the shared gate's breaker is open from a 429 → rate-limit wording + hint.
    tripOnSelect = true;
    node.dispatch('change');
    await new Promise((r) => setImmediate(r));
    assert.equal(selectCalls, 2);
    assert.equal(statusEl.textContent, 'Rate limited');
    assert.match(node.title, /^Failed to load texture assets for "Retro Upscale" \u2014 .*HTTP 429/);
    assert.deepEqual(messages.splice(0), ['RENDER PACK RATE LIMITED - RETRY SHORTLY']);
    assert.equal(gate.rateLimited, true);

    // A manual change closes the breaker before selecting, so the switch gets one real attempt.
    tripOnSelect = false;
    packs.select = async () => { assert.equal(gate.trippedRemainingMs, 0, 'breaker reset before select()'); selectCalls++; packs.status = 'error'; packs.emit({}); return false; };
    node.dispatch('change');
    await new Promise((r) => setImmediate(r));
    assert.equal(selectCalls, 3);
    assert.equal(statusEl.textContent, 'Unavailable', 'breaker closed → plain wording again');
    assert.equal(gate.rateLimited, false);

    // Error states emitted by the controller while the breaker is open also get the wording (no change event needed).
    gate.trip(5_000, 429);
    packs.emit({ status: 'error', error: 'boom' });
    assert.equal(statusEl.textContent, 'Rate limited');
    assert.equal(node.title, `boom \u2014 ${RATE_LIMITED_HINT}`);
    gate.reset();
    packs.emit({ status: 'error', error: 'boom' });
    assert.equal(statusEl.textContent, 'Unavailable');
    assert.equal(node.title, 'boom');
  });
});
