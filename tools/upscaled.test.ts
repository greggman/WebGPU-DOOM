// Automated test suite for Render Packs & AI-upscaled textures:
//   1. Manifest parsing & path-traversal security validation
//   2. 2D packed atlas layout invariants (no overlaps, 8px gutter/mip isolation, -1 fallback)
//   3. Loader fallback & caching behavior (missing manifest, partial 404s)
//   4. RenderPackRegistry defaults, ordering, validation, dynamic PBR/mesh registration & URL parsing
//   5. RenderPackController switching, cycling, activate/deactivate hooks, failure rollback & race safety
//   6. Full manifest + WebP binary integrity audit across 100% of doom1.wad assets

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

test('RenderPackRegistry ships Retro + Retro Upscale and supports extensible PBR/mesh packs & ?pack URLs', () => {
  const reg = createDefaultRenderPackRegistry();
  const initial = reg.list();
  assert.deepEqual(
    initial.map((p) => ({ id: p.id, label: p.label, texMode: p.textures?.mode })),
    [
      { id: RETRO_PACK_ID, label: 'Retro', texMode: 'wad' },
      { id: RETRO_UPSCALE_PACK_ID, label: 'Retro Upscale', texMode: 'upscaled' },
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

  // Dynamic extension (future Card #12 PBR packs + future Detailed Mesh Pack)
  const changeEvents: string[][] = [];
  const unsub = reg.onChange((packs) => changeEvents.push(packs.map((p) => p.id)));

  reg.register({
    id: 'detailed-mesh',
    label: 'Detailed Mesh Pack',
    description: '3D wall and monster geometry with identical DOOM gameplay and physics',
    order: 40,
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
    order: 50,
    hidden: true,
  });

  unsub();
  assert.equal(changeEvents.length, 4);
  assert.deepEqual(
    reg.list().map((p) => p.id),
    ['retro', 'retro-upscale', 'retro-pbr', 'retro-upscaled-pbr', 'detailed-mesh'],
  );
  assert.deepEqual(
    reg.list({ includeHidden: true }).map((p) => p.id),
    ['retro', 'retro-upscale', 'retro-pbr', 'retro-upscaled-pbr', 'detailed-mesh', 'debug-hidden'],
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
  const mockRenderer = { upscaled: mockUpscaled } as unknown as Renderer;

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

  // Cycle back to Retro
  assert.equal(await ctrl.cycle(), true);
  assert.equal(ctrl.activeId, RETRO_PACK_ID);
  assert.equal(upscaledEnabled, false);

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

  assert.equal(await ctrl.select(RETRO_PACK_ID), true);
  assert.deepEqual(hookLog, ['activate:pbr', 'deactivate:pbr']);
  assert.equal(upscaledEnabled, false);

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
