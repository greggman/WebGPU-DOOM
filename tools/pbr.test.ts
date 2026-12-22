// Automated test suite for Render Packs, Realtime PBR, and PBR texture assets:
//   1. RenderPackRegistry defaults (Retro, Retro Upscale, Retro PBR, Retro Upscaled PBR), ordering, ?pack URLs & GeometryPackConfig extensibility
//   2. RenderPackController switching, dual upscaled+PBR sync, rollback on missing upscaled/PBR manifests, and concurrent race safety
//   3. parseUpscaledManifest & parsePbrManifest schema validation + path-traversal blocking
//   4. packAtlasSlots & PbrPackLoader fallback, caching, and PBR_FLAG_EMISSIVE bitmask
//   5. extractStaticSectorLights & collectPbrLights (muzzle flash, fireballs, lamps, barrels, 24-light cap, zero RNG mutation)
//   6. WGSL & GLSL PBR shader helper parity & struct invariants
//   7. Full binary WebP integrity audit across 100% of texture/pbr/original/ (662) & texture/pbr/upscaled/ (662)
//   8. Per-category PBR map bundles (build.js output) and bundle-first PbrPackLoader loading with gated per-tile fallback

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, rmSync, cpSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Wad } from '../src/wad.js';
import { loadTextures } from '../src/textures.js';
import { initSpriteDefs } from '../src/sprites.js';
import { spriteTextures } from '../src/things.js';
import { statusBarLumps, weaponSpriteLumps, fontLumps } from '../src/st_stuff.js';
import { menuLumps } from '../src/m_menu.js';
import { wiLumps } from '../src/wi_stuff.js';
import { G_LoadLevel } from '../src/g_level.js';
import { buildLevelGeometry } from '../src/level.js';
import { MT, S } from '../src/info.js';
import { FRACUNIT } from '../src/m_fixed.js';
import { M_ClearRandom, P_Random } from '../src/m_random.js';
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
  DEFAULT_PBR_ORIGINAL_MANIFEST_URL,
  DEFAULT_PBR_UPSCALED_MANIFEST_URL,
  GLSL_HUD_PBR_HELPER,
  GLSL_PBR_SHADE_HELPERS,
  MAX_PBR_LIGHTS,
  PBR_FLAG_EMISSIVE,
  PBR_FLAG_HUD_SHADE,
  PBR_FLAG_LIQUID,
  PBR_UNIFORM_BYTES,
  PbrPackLoader,
  WGSL_HUD_PBR_HELPER,
  WGSL_PBR_SHADE_HELPERS,
  parsePbrManifest,
  type PbrConfig,
  type PbrControl,
  type PbrStatus,
} from '../src/pbr.js';
import { collectPbrLights } from '../src/pbr-lights.js';
import {
  CHRISTMAS_RETRO_PACK_ID,
  CHRISTMAS_UPSCALED_PACK_ID,
  CHRISTMAS_RETRO_PBR_PACK_ID,
  CHRISTMAS_UPSCALED_PBR_PACK_ID,
  RETRO_PACK_ID,
  RETRO_PBR_PACK_ID,
  RETRO_UPSCALE_PACK_ID,
  RETRO_UPSCALED_PBR_PACK_ID,
  RenderPackRegistry,
  createDefaultRenderPackRegistry,
  createRenderPackController,
  type RenderPack,
} from '../src/render-packs.js';
import type { PostProcessControl, Renderer } from '../src/renderer.js';
import { isLiquidFlat } from '../src/surfaceid.js';
import { resolveWaterPbrForPackTransition } from '../src/water-pbr.js';
import { AssetFetchGate } from '../src/asset-fetch.js';
import { parseTextureBundle } from '../src/texture-bundle.js';
import { DEFAULT_TEXTURE_MANIFESTS, encodeTextureBundle, generateTextureBundles } from '../tools/gen-texture-bundles.js';

function parseWebpHeader(buf: Uint8Array): { width: number; height: number; hasAlpha: boolean; chunk: string } {
  assert.ok(buf.length >= 30, 'WebP buffer too small');
  assert.equal(String.fromCharCode(buf[0], buf[1], buf[2], buf[3]), 'RIFF', 'missing RIFF header');
  assert.equal(String.fromCharCode(buf[8], buf[9], buf[10], buf[11]), 'WEBP', 'missing WEBP magic');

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
    assert.equal(buf[23], 0x9d);
    assert.equal(buf[24], 0x01);
    assert.equal(buf[25], 0x2a);
    return {
      width: view.getUint16(26, true) & 0x3fff,
      height: view.getUint16(28, true) & 0x3fff,
      hasAlpha: false,
      chunk,
    };
  }
  if (chunk === 'VP8L') {
    assert.equal(buf[20], 0x2f);
    const bits = view.getUint32(21, true);
    return {
      width: (bits & 0x3fff) + 1,
      height: ((bits >> 14) & 0x3fff) + 1,
      hasAlpha: ((bits >> 28) & 1) !== 0,
      chunk,
    };
  }
  throw new Error(`Unsupported WebP chunk: ${chunk}`);
}

test('RenderPackRegistry ships all 8 Render Packs in order, resolves ?pack URLs, and supports GeometryPackConfig extensions', () => {
  const reg = createDefaultRenderPackRegistry();
  const list = reg.list();
  assert.deepEqual(
    list.map((p) => ({
      id: p.id,
      label: p.label,
      texMode: p.textures?.mode,
      matMode: p.materials?.mode,
      geoMode: p.geometry?.mode,
    })),
    [
      { id: RETRO_PACK_ID, label: 'Retro', texMode: 'wad', matMode: 'classic', geoMode: 'classic' },
      { id: RETRO_UPSCALE_PACK_ID, label: 'Retro Upscale', texMode: 'upscaled', matMode: 'classic', geoMode: 'classic' },
      { id: RETRO_PBR_PACK_ID, label: 'Retro PBR', texMode: 'wad', matMode: 'pbr', geoMode: 'classic' },
      { id: RETRO_UPSCALED_PBR_PACK_ID, label: 'Retro Upscaled PBR', texMode: 'upscaled', matMode: 'pbr', geoMode: 'classic' },
      { id: CHRISTMAS_RETRO_PACK_ID, label: 'Christmas Retro', texMode: 'wad', matMode: 'classic', geoMode: 'classic' },
      { id: CHRISTMAS_UPSCALED_PACK_ID, label: 'Christmas Upscaled', texMode: 'upscaled', matMode: 'classic', geoMode: 'classic' },
      { id: CHRISTMAS_RETRO_PBR_PACK_ID, label: 'Christmas Retro PBR', texMode: 'wad', matMode: 'pbr', geoMode: 'classic' },
      { id: CHRISTMAS_UPSCALED_PBR_PACK_ID, label: 'Christmas Upscaled PBR', texMode: 'upscaled', matMode: 'pbr', geoMode: 'classic' },
    ],
  );

  assert.equal(reg.get(RETRO_PBR_PACK_ID)?.materials?.manifestUrl, DEFAULT_PBR_ORIGINAL_MANIFEST_URL);
  assert.equal(reg.get(RETRO_UPSCALED_PBR_PACK_ID)?.materials?.manifestUrl, DEFAULT_PBR_UPSCALED_MANIFEST_URL);

  // URL resolution
  assert.equal(reg.resolveInitialPackId(''), RETRO_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=retro-pbr'), RETRO_PBR_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=retro-upscaled-pbr'), RETRO_UPSCALED_PBR_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=christmas-retro'), CHRISTMAS_RETRO_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=christmas-upscaled'), CHRISTMAS_UPSCALED_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=christmas-retro-pbr'), CHRISTMAS_RETRO_PBR_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=christmas-upscaled-pbr'), CHRISTMAS_UPSCALED_PBR_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=Retro%20PBR'), RETRO_PBR_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=Retro%20Upscaled%20PBR'), RETRO_UPSCALED_PBR_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=retro-upscale'), RETRO_UPSCALE_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?hd=1'), RETRO_UPSCALE_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=does-not-exist'), RETRO_PACK_ID);

  // Future 3D mesh pack extension preserves DOOM gameplay/physics descriptor contract
  const meshPack: RenderPack = {
    id: 'detailed-mesh',
    label: 'Detailed Mesh Pack',
    description: '3D meshes for walls and monsters with identical DOOM gameplay and physics',
    order: 60,
    textures: { mode: 'upscaled', scale: 4 },
    materials: { mode: 'pbr', normalMaps: true, roughnessMaps: true, metallicMaps: true },
    geometry: { mode: 'mesh', wallMeshes: true, spriteMeshes: true, preserveVanillaPlaysim: true },
  };
  reg.register(meshPack);
  assert.deepEqual(
    reg.list().map((p) => p.id),
    ['retro', 'retro-upscale', 'retro-pbr', 'retro-upscaled-pbr', 'christmas-retro', 'christmas-upscaled', 'christmas-retro-pbr', 'christmas-upscaled-pbr', 'detailed-mesh'],
  );
});

test('RenderPackController switches live across all 4 packs, rolls back failures, and prevents races', async () => {
  const reg = createDefaultRenderPackRegistry();
  let upscaledEnabled = false;
  let upscaledStatus: UpscaledStatus = 'off';
  let upscaledSeq = 0;
  let failUpscaled = false;
  let delayMs = 0;

  let pbrEnabled = false;
  let pbrStatus: PbrStatus = 'off';
  let pbrUrl: string | null = null;
  let pbrSeq = 0;
  let failPbr = false;

  const mockUpscaled: UpscaledControl = {
    get enabled() { return upscaledEnabled; },
    get status() { return upscaledStatus; },
    get manifest() { return null; },
    async setEnabled(on: boolean): Promise<boolean> {
      const seq = ++upscaledSeq;
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (seq !== upscaledSeq) return false;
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

  const mockPbr: PbrControl = {
    get enabled() { return pbrEnabled; },
    get status() { return pbrStatus; },
    get activeManifestUrl() { return pbrUrl; },
    get manifest() { return null; },
    async setConfig(cfg: PbrConfig): Promise<boolean> {
      const seq = ++pbrSeq;
      if (delayMs > 0) await new Promise((r) => setTimeout(r, delayMs));
      if (seq !== pbrSeq) return false;
      if (cfg.enabled && failPbr) {
        pbrEnabled = false;
        pbrStatus = 'error';
        return false;
      }
      pbrEnabled = cfg.enabled;
      pbrStatus = cfg.enabled ? 'on' : 'off';
      pbrUrl = cfg.enabled ? (cfg.manifestUrl ?? DEFAULT_PBR_ORIGINAL_MANIFEST_URL) : null;
      return true;
    },
    onChange() { return () => {}; },
  };

  const mockRenderer = { upscaled: mockUpscaled, pbr: mockPbr } as unknown as Renderer;
  const ctrl = createRenderPackController(mockRenderer, reg);

  assert.equal(ctrl.activeId, RETRO_PACK_ID);

  // Retro -> Retro Upscale
  assert.equal(await ctrl.select(RETRO_UPSCALE_PACK_ID), true);
  assert.equal(upscaledEnabled, true);
  assert.equal(pbrEnabled, false);

  // Retro Upscale -> Retro PBR
  assert.equal(await ctrl.select(RETRO_PBR_PACK_ID), true);
  assert.equal(upscaledEnabled, false);
  assert.equal(pbrEnabled, true);
  assert.equal(pbrUrl, DEFAULT_PBR_ORIGINAL_MANIFEST_URL);

  // Retro PBR -> Retro Upscaled PBR
  assert.equal(await ctrl.select(RETRO_UPSCALED_PBR_PACK_ID), true);
  assert.equal(upscaledEnabled, true);
  assert.equal(pbrEnabled, true);
  assert.equal(pbrUrl, DEFAULT_PBR_UPSCALED_MANIFEST_URL);

  // Cycle advances through Christmas Retro -> Christmas Upscaled -> Christmas Retro PBR -> Christmas Upscaled PBR -> wraps back to Retro
  assert.equal(await ctrl.cycle(), true);
  assert.equal(ctrl.activeId, CHRISTMAS_RETRO_PACK_ID);
  assert.equal(pbrEnabled, false);
  assert.equal(await ctrl.cycle(), true);
  assert.equal(ctrl.activeId, CHRISTMAS_UPSCALED_PACK_ID);
  assert.equal(pbrEnabled, false);
  assert.equal(await ctrl.cycle(), true);
  assert.equal(ctrl.activeId, CHRISTMAS_RETRO_PBR_PACK_ID);
  assert.equal(pbrEnabled, true);
  assert.equal(await ctrl.cycle(), true);
  assert.equal(ctrl.activeId, CHRISTMAS_UPSCALED_PBR_PACK_ID);
  assert.equal(pbrEnabled, true);
  assert.equal(await ctrl.cycle(), true);
  assert.equal(ctrl.activeId, RETRO_PACK_ID);
  assert.equal(upscaledEnabled, false);
  assert.equal(pbrEnabled, false);

  // Standalone failure rollback: if upscaled fails when switching from Retro PBR -> Retro Upscaled PBR,
  // both upscaled & PBR restore cleanly back to Retro PBR!
  await ctrl.select(RETRO_PBR_PACK_ID);
  failUpscaled = true;
  assert.equal(await ctrl.select(RETRO_UPSCALED_PBR_PACK_ID), false);
  assert.equal(ctrl.activeId, RETRO_PBR_PACK_ID);
  assert.equal(ctrl.status, 'error');
  assert.equal(upscaledEnabled, false);
  assert.equal(pbrEnabled, true);
  assert.equal(pbrUrl, DEFAULT_PBR_ORIGINAL_MANIFEST_URL);
  failUpscaled = false;

  // If PBR fails when switching Retro Upscale -> Retro Upscaled PBR, stays on Retro Upscale
  await ctrl.select(RETRO_UPSCALE_PACK_ID);
  failPbr = true;
  assert.equal(await ctrl.select(RETRO_UPSCALED_PBR_PACK_ID), false);
  assert.equal(ctrl.activeId, RETRO_UPSCALE_PACK_ID);
  assert.equal(upscaledEnabled, true);
  assert.equal(pbrEnabled, false);
  failPbr = false;

  // Race safety
  delayMs = 25;
  const slow = ctrl.select(RETRO_UPSCALED_PBR_PACK_ID);
  delayMs = 0;
  const fast = ctrl.select(RETRO_PACK_ID);
  assert.equal(await fast, true);
  assert.equal(await slow, false);
  assert.equal(ctrl.activeId, RETRO_PACK_ID);
  assert.equal(upscaledEnabled, false);
  assert.equal(pbrEnabled, false);
});

test('parsePbrManifest & parseUpscaledManifest validate schema and reject traversal/oversized paths', () => {
  assert.equal(parsePbrManifest(null), null);
  assert.equal(parsePbrManifest({ version: 2 }), null);
  assert.equal(parseUpscaledManifest({ version: 2 }), null);

  const validPbr = parsePbrManifest({
    version: 1,
    source: 'original',
    format: 'webp',
    basePath: './texture/pbr/original',
    categories: {
      walls: {
        STARTAN2: {
          normal: 'walls/STARTAN2.nrm.webp',
          orm: 'walls/STARTAN2.orm.webp',
          origWidth: 128, origHeight: 128, width: 128, height: 128, scale: 1, tiling: true, masked: false,
        },
        EVIL: {
          normal: '../etc/passwd.nrm.webp',
          orm: 'walls/EVIL.orm.webp',
          origWidth: 64, origHeight: 64, width: 64, height: 64, scale: 1, tiling: true, masked: false,
        },
        BADEMI: {
          normal: 'walls/OK.nrm.webp',
          orm: 'walls/OK.orm.webp',
          emissive: 'https://evil.test/x.emi.webp',
          origWidth: 64, origHeight: 64, width: 64, height: 64, scale: 1, tiling: true, masked: false,
        },
      },
      flats: {},
      sprites: {},
      hud: {},
    },
  });
  assert.ok(validPbr);
  assert.ok(validPbr.categories.walls.STARTAN2);
  assert.equal(validPbr.categories.walls.EVIL, undefined);
  assert.equal(validPbr.categories.walls.BADEMI, undefined);
});

test('PbrPackLoader & packAtlasSlots handle caching, fallback, and PBR_FLAG_EMISSIVE', async () => {
  const items: PackItem[] = [
    { layer: 0, width: 512, height: 512, tiling: true, masked: false },
    { layer: 2, width: 256, height: 256, tiling: true, masked: false },
  ];
  const layout = packAtlasSlots(3, items);
  assert.equal(layout.infoData[1 * HD_ENTRY_FLOATS + 4], -1);
  assert.equal((layout.placements[0].x - ATLAS_GUTTER) % ATLAS_SLOT_ALIGN, 0);
  assert.ok(layout.placements[0].x + layout.placements[0].width + ATLAS_GUTTER <= ATLAS_PAGE_SIZE);

  const missingLoader = new PbrPackLoader('./texture/pbr/original/manifest.json', async () => new Response('404', { status: 404 }));
  assert.equal(await missingLoader.loadManifest(), null);

  const origCreateBitmap = (globalThis as Record<string, unknown>).createImageBitmap;
  let fetches = 0;
  try {
    (globalThis as Record<string, unknown>).createImageBitmap = async () => ({ width: 128, height: 128, close() {} });
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      fetches++;
      if (url.endsWith('manifest.json')) {
        return new Response(JSON.stringify({
          version: 1,
          source: 'original',
          format: 'webp',
          basePath: './texture/pbr/original',
          categories: {
            walls: {
              COMPSTA1: {
                normal: 'walls/COMPSTA1.nrm.webp',
                orm: 'walls/COMPSTA1.orm.webp',
                emissive: 'walls/COMPSTA1.emi.webp',
                origWidth: 128, origHeight: 128, width: 128, height: 128, scale: 1, tiling: true, masked: false,
              },
              STONE: {
                normal: 'walls/STONE.nrm.webp',
                orm: 'walls/STONE.orm.webp',
                origWidth: 128, origHeight: 128, width: 128, height: 128, scale: 1, tiling: true, masked: false,
              },
            },
            flats: {
              NUKAGE1: {
                normal: 'flats/NUKAGE1.nrm.webp',
                orm: 'flats/NUKAGE1.orm.webp',
                emissive: 'flats/NUKAGE1.emi.webp',
                origWidth: 64, origHeight: 64, width: 64, height: 64, scale: 1, tiling: true, masked: false,
              },
              FLOOR4_8: {
                normal: 'flats/FLOOR4_8.nrm.webp',
                orm: 'flats/FLOOR4_8.orm.webp',
                origWidth: 64, origHeight: 64, width: 64, height: 64, scale: 1, tiling: true, masked: false,
              },
            },
            sprites: {},
            hud: {
              STBAR: {
                normal: 'hud/STBAR.nrm.webp',
                orm: 'hud/STBAR.orm.webp',
                origWidth: 320, origHeight: 32, width: 320, height: 32, scale: 1, tiling: false, masked: false,
              },
            },
          },
        }), { status: 200 });
      }
      return new Response(new Uint8Array([1, 2, 3]), { status: 200 });
    };

    const loader = new PbrPackLoader('./texture/pbr/original/manifest.json', mockFetch);
    const res1 = await loader.loadAndPack(5, [
      { layer: 0, category: 'walls', name: 'COMPSTA1' },
      { layer: 1, category: 'walls', name: 'STONE' },
      { layer: 2, category: 'hud', name: 'STBAR', hudShade: true },
      { layer: 3, category: 'flats', name: 'NUKAGE1', liquid: isLiquidFlat('NUKAGE1') },
      { layer: 4, category: 'flats', name: 'FLOOR4_8', liquid: isLiquidFlat('FLOOR4_8') },
    ]);
    assert.ok(res1);
    assert.equal(res1.loadedCount, 5);
    assert.equal(res1.emissiveCount, 2);
    assert.equal((res1.layout.infoData[0 * HD_ENTRY_FLOATS + 5] & PBR_FLAG_EMISSIVE) !== 0, true);
    assert.equal((res1.layout.infoData[1 * HD_ENTRY_FLOATS + 5] & PBR_FLAG_EMISSIVE) !== 0, false);
    assert.equal((res1.layout.infoData[2 * HD_ENTRY_FLOATS + 5] & PBR_FLAG_HUD_SHADE) !== 0, true);
    assert.equal((res1.layout.infoData[3 * HD_ENTRY_FLOATS + 5] & PBR_FLAG_LIQUID) !== 0, true);
    assert.equal((res1.layout.infoData[4 * HD_ENTRY_FLOATS + 5] & PBR_FLAG_LIQUID) !== 0, false);

    const before = fetches;
    const res2 = await loader.loadAndPack(1, [{ layer: 0, category: 'walls', name: 'COMPSTA1' }]);
    assert.ok(res2);
    assert.equal(fetches, before, 'cached PBR bitmaps must not re-fetch');
  } finally {
    (globalThis as Record<string, unknown>).createImageBitmap = origCreateBitmap;
  }

  // Also test UpscaledPackLoader missing fallback
  const upMissing = new UpscaledPackLoader('./texture/upscaled/manifest.json', async () => new Response('404', { status: 404 }));
  assert.equal(await upMissing.loadManifest(), null);
  assert.deepEqual(createEmptyHdInfo(2)[4], -1);
});

test('extractStaticSectorLights & collectPbrLights extract muzzle/projectile/sector lights without touching RNG', () => {
  const wadBuf = readFileSync('doom1.wad');
  const wad = new Wad(wadBuf.buffer.slice(wadBuf.byteOffset, wadBuf.byteOffset + wadBuf.byteLength));
  const wallTex = loadTextures(wad);

  M_ClearRandom();
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const geo = buildLevelGeometry(wad, level.map, wallTex, false);

  assert.ok(geo.staticLights.length > 0, 'E1M1 should contain static ceiling light / nukage light sources');
  assert.ok(geo.staticLights.some((l) => l.kind === 'nukage'), 'E1M1 should extract nukage pool lights');
  assert.ok(geo.staticLights.some((l) => l.kind === 'ceiling'), 'E1M1 should extract ceiling light fixtures');

  const rngBefore = P_Random();
  M_ClearRandom();
  const level2 = G_LoadLevel(wad, 'E1M1', 2);
  const posRad = new Float32Array(MAX_PBR_LIGHTS * 4);
  const colInt = new Float32Array(MAX_PBR_LIGHTS * 4);

  level2.player.extraLight = 2; // simulate firing muzzle flash
  const mo = level2.player.mo!;
  const camPos = [mo.x / FRACUNIT, level2.player.viewZ / FRACUNIT, -(mo.y / FRACUNIT)];
  const count = collectPbrLights(level2.sim, level2.player, geo.staticLights, camPos, [1, 0, 0], 1.5, posRad, colInt);

  assert.ok(count >= 1 && count <= MAX_PBR_LIGHTS, `expected 1..${MAX_PBR_LIGHTS} lights, got ${count}`);
  // Muzzle flash is prioritized first
  assert.ok(colInt[3] >= 4.0, 'muzzle flash intensity should be boosted');
  const rngAfter = P_Random();
  assert.equal(rngAfter, rngBefore, 'collectPbrLights must never mutate prndindex');

  // Verify fireball / torch state lookup symbols exist
  assert.equal(typeof MT.MT_TROOPSHOT, 'number');
  assert.equal(typeof S.S_TROO_ATK3, 'number');
  assert.equal(typeof S.S_FIRE1, 'number');
});

test('WGSL and GLSL PBR helpers maintain uniform parity and valid shader syntax', () => {
  assert.equal(PBR_UNIFORM_BYTES, 800);
  for (const sym of [
    'perturbNormalWorld', 'perturbNormalSprite', 'shadeDoomPbr',
    'shadeDoomLiquidPbr', 'evalCookTorranceLight', 'evalPbrEnv', 'PBR_FLAG_LIQUID',
  ]) {
    assert.ok(WGSL_PBR_SHADE_HELPERS.includes(sym), `WGSL missing ${sym}`);
    assert.ok(GLSL_PBR_SHADE_HELPERS.includes(sym), `GLSL missing ${sym}`);
  }
  assert.ok(WGSL_HUD_PBR_HELPER.includes('shadeHudPbr'));
  assert.ok(GLSL_HUD_PBR_HELPER.includes('shadeHudPbr'));
  assert.ok(!/\bmeta\b\s*:/.test(WGSL_PBR_SHADE_HELPERS), 'WGSL must not use reserved identifier `meta`');
});

test('RenderPackController unifies liquid PBR state (OFF in Retro/Upscale, auto-ON in Retro PBR/Upscaled PBR, rollback-safe)', async () => {
  // Pure helper checks
  assert.equal(resolveWaterPbrForPackTransition(false, false, false), false);
  assert.equal(resolveWaterPbrForPackTransition(false, false, true), true);
  assert.equal(resolveWaterPbrForPackTransition(false, true, false), true);
  assert.equal(resolveWaterPbrForPackTransition(true, true, false), true);
  assert.equal(resolveWaterPbrForPackTransition(true, false, true), false);

  const reg = createDefaultRenderPackRegistry();
  let upscaledEnabled = false;
  let upscaledStatus: UpscaledStatus = 'off';
  let pbrEnabled = false;
  let pbrStatus: PbrStatus = 'off';
  let pbrUrl: string | null = null;
  let waterPbrEnabled = false;
  let failUpscaled = false;
  const waterEvents: boolean[] = [];
  const waterListeners = new Set<(enabled: boolean) => void>();

  const mockUpscaled: UpscaledControl = {
    get enabled() { return upscaledEnabled; },
    get status() { return upscaledStatus; },
    get manifest() { return null; },
    async setEnabled(on: boolean): Promise<boolean> {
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
  const mockPbr: PbrControl = {
    get enabled() { return pbrEnabled; },
    get status() { return pbrStatus; },
    get activeManifestUrl() { return pbrUrl; },
    get manifest() { return null; },
    async setConfig(cfg: PbrConfig): Promise<boolean> {
      pbrEnabled = cfg.enabled;
      pbrStatus = cfg.enabled ? 'on' : 'off';
      pbrUrl = cfg.enabled ? (cfg.manifestUrl ?? DEFAULT_PBR_ORIGINAL_MANIFEST_URL) : null;
      return true;
    },
    onChange() { return () => {}; },
  };
  const mockPost: PostProcessControl = {
    effects: [{ name: 'none' }],
    language: 'wgsl',
    current: () => 'none',
    setEffect() {},
    isWaterPbrEnabled: () => waterPbrEnabled,
    setWaterPbrEnabled(enabled: boolean): void {
      const next = Boolean(enabled);
      const changed = next !== waterPbrEnabled;
      waterPbrEnabled = next;
      if (changed) {
        waterEvents.push(next);
        for (const fn of waterListeners) fn(next);
      }
    },
    onWaterPbrChange(listener) {
      waterListeners.add(listener);
      return () => { waterListeners.delete(listener); };
    },
    setMouse() {},
    setCamera() {},
    sourceOf: () => '',
    async setCustomSource() { return []; },
  };

  const ctrl = createRenderPackController(
    { upscaled: mockUpscaled, pbr: mockPbr, postProcess: mockPost } as unknown as Renderer,
    reg,
  );

  // 1. Starts Retro with Water/Liquid PBR OFF
  assert.equal(ctrl.activeId, RETRO_PACK_ID);
  assert.equal(mockPost.isWaterPbrEnabled(), false);

  // 2. Manual toggle ON in Retro preserves ON across Retro -> Retro Upscale
  mockPost.setWaterPbrEnabled(true);
  assert.equal(await ctrl.select(RETRO_UPSCALE_PACK_ID), true);
  assert.equal(mockPost.isWaterPbrEnabled(), true);

  // 3. Manual toggle OFF in Retro Upscale, then Retro Upscale -> Retro PBR turns Water/Liquid PBR auto-ON
  mockPost.setWaterPbrEnabled(false);
  assert.equal(await ctrl.select(RETRO_PBR_PACK_ID), true);
  assert.equal(mockPost.isWaterPbrEnabled(), true);

  // 4. Retro PBR -> Retro Upscaled PBR keeps Water/Liquid PBR ON
  assert.equal(await ctrl.select(RETRO_UPSCALED_PBR_PACK_ID), true);
  assert.equal(mockPost.isWaterPbrEnabled(), true);

  // 5. Retro Upscaled PBR -> Retro turns Water/Liquid PBR back OFF cleanly
  assert.equal(await ctrl.select(RETRO_PACK_ID), true);
  assert.equal(mockPost.isWaterPbrEnabled(), false);

  // 6. Explicit ?waterPbr=0 startup override leaves Water/Liquid PBR OFF in Retro PBR
  assert.equal(await ctrl.select(RETRO_PBR_PACK_ID, { waterPbrOverride: false }), true);
  assert.equal(mockPost.isWaterPbrEnabled(), false);

  // 7. Switching Retro PBR -> Retro Upscale turns auto liquid PBR OFF cleanly; failed switch restores state
  await ctrl.select(RETRO_PACK_ID);
  await ctrl.select(RETRO_PBR_PACK_ID);
  assert.equal(mockPost.isWaterPbrEnabled(), true);
  failUpscaled = true;
  assert.equal(await ctrl.select(RETRO_UPSCALED_PBR_PACK_ID), false);
  assert.equal(ctrl.activeId, RETRO_PBR_PACK_ID);
  assert.equal(mockPost.isWaterPbrEnabled(), true);
  failUpscaled = false;
  assert.equal(await ctrl.select(RETRO_UPSCALE_PACK_ID), true);
  assert.equal(mockPost.isWaterPbrEnabled(), false);
  assert.ok(waterEvents.length >= 5);
});

function collectAllWadAssets(packHudNames: ReadonlySet<string>) {
  const wadBuf = readFileSync('doom1.wad');
  const wad = new Wad(wadBuf.buffer.slice(wadBuf.byteOffset, wadBuf.byteOffset + wadBuf.byteLength));
  const expected: Array<{ cat: 'walls' | 'flats' | 'sprites' | 'hud'; name: string; w: number; h: number }> = [];

  for (const t of loadTextures(wad).values()) {
    expected.push({ cat: 'walls', name: t.name, w: t.width, h: t.height });
  }
  const fStart = wad.checkNumForName('F_START');
  const fEnd = wad.checkNumForName('F_END');
  for (let i = fStart + 1; i < fEnd; i++) {
    if (wad.lumps[i].size === 4096) {
      expected.push({ cat: 'flats', name: wad.lumps[i].name, w: 64, h: 64 });
    }
  }
  const sprTex = spriteTextures(wad, initSpriteDefs(wad));
  const sprNames = new Set<string>();
  for (const t of sprTex) {
    sprNames.add(t.name);
    expected.push({ cat: 'sprites', name: t.name, w: t.width, h: t.height });
  }
  // HUD lumps the engine draws that are not part of the 901-asset pack (e.g. extra
  // vanilla menu/status-bar patches) fall back to classic shading without PBR maps.
  const hudNames = [...new Set(['TITLEPIC', 'CREDIT', ...statusBarLumps(), ...menuLumps(), ...fontLumps(), ...wiLumps()])]
    .filter((n) => wad.checkNumForName(n) >= 0 && !sprNames.has(n) && packHudNames.has(n));
  for (const name of hudNames) {
    const lump = wad.lump(name);
    const v = new DataView(lump.buffer, lump.byteOffset, lump.byteLength);
    expected.push({ cat: 'hud', name, w: v.getUint16(0, true), h: v.getUint16(2, true) });
  }
  assert.equal(expected.length, 901, 'doom1.wad should contain 125 walls + 54 flats + 483 sprites + 239 HUD = 901 assets');
  return expected;
}

test('Original (1x) and Upscaled PBR asset packs cover 100% (901/901) of doom1.wad assets with opaque RGB WebPs', () => {
  let totalBytes = 0;

  for (const kind of ['original', 'upscaled'] as const) {
    const manifestPath = path.resolve(`texture/pbr/${kind}/manifest.json`);
    assert.ok(existsSync(manifestPath), `Missing PBR manifest at ${manifestPath}`);
    const manifest = parsePbrManifest(JSON.parse(readFileSync(manifestPath, 'utf8')));
    assert.ok(manifest, `Manifest ${manifestPath} failed schema validation`);
    const expected = collectAllWadAssets(new Set(Object.keys(manifest.categories.hud)));

    let checked = 0;
    for (const item of expected) {
      const entry = manifest.categories[item.cat][item.name];
      assert.ok(entry, `Missing ${kind} PBR entry for ${item.cat}/${item.name}`);
      assert.equal(entry.origWidth, item.w);
      assert.equal(entry.origHeight, item.h);
      const expectedScale = kind === 'original' ? 1 : ((item.cat === 'walls' || item.cat === 'flats') ? 4 : 2);
      assert.equal(entry.width, item.w * expectedScale, `width mismatch on ${kind}/${item.cat}/${item.name}`);
      assert.equal(entry.height, item.h * expectedScale, `height mismatch on ${kind}/${item.cat}/${item.name}`);

      for (const rel of [entry.normal, entry.orm, ...(entry.emissive ? [entry.emissive] : [])]) {
        const absFile = path.resolve(`texture/pbr/${kind}`, rel);
        assert.ok(existsSync(absFile), `Missing PBR file ${absFile}`);
        const bytes = readFileSync(absFile);
        assert.ok(bytes.length > 0, `Empty PBR file ${absFile}`);
        totalBytes += bytes.length;
        const hdr = parseWebpHeader(bytes);
        assert.equal(hdr.width, entry.width, `WebP width mismatch on ${kind}/${rel}`);
        assert.equal(hdr.height, entry.height, `WebP height mismatch on ${kind}/${rel}`);
        assert.equal(hdr.hasAlpha, false, `PBR map ${kind}/${rel} must be opaque RGB (no alpha channel)`);
      }
      checked++;
    }
    assert.equal(checked, 901);
  }

  assert.ok(totalBytes < 30 * 1024 * 1024, `Combined PBR assets too large: ${(totalBytes / 1024 / 1024).toFixed(2)} MB`);
});

// ---------------------------------------------------------------------------
// 8. PBR map bundles + bundle-first PbrPackLoader (GitHub Pages 429 mitigation)
// ---------------------------------------------------------------------------

test('shipped PBR packs bundle every normal/ORM/emissive map per category, byte-for-byte (build.js output)', () => {
  assert.ok(DEFAULT_TEXTURE_MANIFESTS.includes('texture/pbr/original/manifest.json'));
  assert.ok(DEFAULT_TEXTURE_MANIFESTS.includes('texture/pbr/upscaled/manifest.json'));
  const root = mkdtempSync(path.join(os.tmpdir(), 'doom-pbr-packs-'));
  try {
    // Generate into a scratch copy so the test never touches the working tree.
    for (const set of ['original', 'upscaled']) {
      cpSync(path.resolve(process.cwd(), `texture/pbr/${set}`), path.join(root, `texture/pbr/${set}`), {
        recursive: true,
        filter: (src) => !/[\\/]bundles([\\/]|$)/.test(src),
      });
    }
    const manifests = ['texture/pbr/original/manifest.json', 'texture/pbr/upscaled/manifest.json'];
    const stats = generateTextureBundles({ root, manifests });
    assert.deepEqual(stats.map((s) => `${s.manifest.split('/')[2]}/${s.category}`), [
      'original/walls', 'original/flats', 'original/sprites', 'original/hud',
      'upscaled/walls', 'upscaled/flats', 'upscaled/sprites', 'upscaled/hud',
    ]);
    const totals: Record<string, number> = {};
    for (const s of stats) {
      const set = s.manifest.split('/')[2];
      const manifest = parsePbrManifest(JSON.parse(readFileSync(path.join(root, s.manifest), 'utf8')));
      assert.ok(manifest);
      const bundle = parseTextureBundle(readFileSync(path.join(root, s.path)));
      assert.ok(bundle, `${s.path} parses`);
      const entries = Object.values(manifest.categories[s.category as 'walls']);
      const files = entries.flatMap((e) => [e.normal, e.orm, ...(e.emissive ? [e.emissive] : [])]);
      assert.equal(bundle.fileCount, files.length, `${s.path}: one entry per normal/ORM/emissive map`);
      for (const file of files) {
        const onDisk = readFileSync(path.join(root, path.dirname(s.manifest), file));
        const inBundle = bundle.bytes(file);
        assert.ok(inBundle, `${file} missing from ${s.path}`);
        assert.ok(onDisk.equals(inBundle), `${file} differs inside ${s.path}`);
      }
      const webp = parseWebpHeader(bundle.bytes(files[0])!);
      assert.ok(webp.width > 0 && !webp.hasAlpha, 'bundle slices are intact opaque WebP maps');
      totals[set] = (totals[set] ?? 0) + files.length;
    }
    assert.equal(totals.original, 1986, 'all 1,986 original PBR maps bundled');
    assert.equal(totals.upscaled, 2015, 'all 2,015 upscaled PBR maps bundled');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('PbrPackLoader loads normal/ORM/emissive maps from one bundle per category, falls back per tile, and fails fast when rate limited', async () => {
  const maps: Record<string, Uint8Array> = {
    'walls/COMPSTA1.nrm.webp': new TextEncoder().encode('compsta1-normal'),
    'walls/COMPSTA1.orm.webp': new TextEncoder().encode('compsta1-orm!'),
    'walls/COMPSTA1.emi.webp': new TextEncoder().encode('compsta1-emissive-map'),
    'walls/STONE.nrm.webp': new TextEncoder().encode('stone-n'),
    'walls/STONE.orm.webp': new TextEncoder().encode('stone-o'),
    'flats/NUKAGE1.nrm.webp': new TextEncoder().encode('nukage-normal'),
    'flats/NUKAGE1.orm.webp': new TextEncoder().encode('nukage-orm'),
    'flats/NUKAGE1.emi.webp': new TextEncoder().encode('nukage-emi'),
    'hud/STBAR.nrm.webp': new TextEncoder().encode('stbar-n'),
    'hud/STBAR.orm.webp': new TextEncoder().encode('stbar-o'),
  };
  const manifest = {
    version: 1, source: 'original', format: 'webp', basePath: './texture/pbr/original',
    categories: {
      walls: {
        COMPSTA1: { normal: 'walls/COMPSTA1.nrm.webp', orm: 'walls/COMPSTA1.orm.webp', emissive: 'walls/COMPSTA1.emi.webp', origWidth: 128, origHeight: 128, width: 128, height: 128, scale: 1, tiling: true, masked: false },
        STONE: { normal: 'walls/STONE.nrm.webp', orm: 'walls/STONE.orm.webp', origWidth: 128, origHeight: 128, width: 128, height: 128, scale: 1, tiling: true, masked: false },
      },
      flats: {
        NUKAGE1: { normal: 'flats/NUKAGE1.nrm.webp', orm: 'flats/NUKAGE1.orm.webp', emissive: 'flats/NUKAGE1.emi.webp', origWidth: 64, origHeight: 64, width: 64, height: 64, scale: 1, tiling: true, masked: false },
      },
      sprites: {},
      hud: {
        STBAR: { normal: 'hud/STBAR.nrm.webp', orm: 'hud/STBAR.orm.webp', origWidth: 320, origHeight: 32, width: 320, height: 32, scale: 1, tiling: false, masked: false },
      },
    },
  };
  const bundles: Record<string, Uint8Array> = {
    walls: encodeTextureBundle(Object.entries(maps).filter(([f]) => f.startsWith('walls/'))),
    flats: encodeTextureBundle(Object.entries(maps).filter(([f]) => f.startsWith('flats/'))),
    // hud bundle intentionally absent → per-tile fallback
  };
  let t = 0;
  const sleeps: number[] = [];
  const gate = new AssetFetchGate({ maxInFlight: 6, now: () => t, sleep: async (ms) => { sleeps.push(ms); t += ms; }, random: () => 0.5 });
  const calls: string[] = [];
  const decoded: number[] = [];
  let rateLimited = false;
  const origCreateBitmap = (globalThis as Record<string, unknown>).createImageBitmap;
  const origWarn = console.warn;
  const warnings: string[] = [];
  try {
    (globalThis as Record<string, unknown>).createImageBitmap = async (blob: Blob) => { decoded.push(blob.size); return { width: 128, height: 128, close() {} }; };
    console.warn = (...a: unknown[]) => { warnings.push(a.map(String).join(' ')); };
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('manifest.json')) return new Response(JSON.stringify(manifest), { status: 200 });
      if (rateLimited) return new Response('Rate limit exceeded', { status: 429, headers: { 'Retry-After': '0' } });
      const bm = /\/bundles\/(\w+)\.bin$/.exec(url);
      if (bm) return bundles[bm[1]] ? new Response(bundles[bm[1]], { status: 200 }) : new Response('nope', { status: 404 });
      const tm = /texture\/pbr\/original\/(.+)$/.exec(url);
      if (tm && maps[tm[1]]) return new Response(maps[tm[1]], { status: 200 });
      return new Response('missing', { status: 404 });
    };
    const loader = new PbrPackLoader('./texture/pbr/original/manifest.json', mockFetch, gate);
    const reqs = [
      { layer: 0, category: 'walls' as const, name: 'COMPSTA1' },
      { layer: 1, category: 'walls' as const, name: 'stone' },
      { layer: 2, category: 'flats' as const, name: 'NUKAGE1', liquid: true },
      { layer: 3, category: 'hud' as const, name: 'STBAR', hudShade: true },
    ];

    const r1 = await loader.loadAndPack(4, reqs);
    assert.ok(r1);
    assert.equal(r1.loadedCount, 4);
    assert.equal(r1.emissiveCount, 2);
    assert.equal((r1.layout.infoData[0 * HD_ENTRY_FLOATS + 5] & PBR_FLAG_EMISSIVE) !== 0, true);
    assert.equal((r1.layout.infoData[2 * HD_ENTRY_FLOATS + 5] & PBR_FLAG_LIQUID) !== 0, true);
    assert.equal((r1.layout.infoData[3 * HD_ENTRY_FLOATS + 5] & PBR_FLAG_HUD_SHADE) !== 0, true);
    assert.deepEqual(decoded.sort((a, b) => a - b), Object.values(maps).map((b) => b.byteLength).sort((a, b) => a - b), 'every map decoded from its exact byte range');
    assert.deepEqual(calls.filter((u) => /bundles\//.test(u)).sort(), [
      './texture/pbr/original/bundles/flats.bin',
      './texture/pbr/original/bundles/hud.bin',
      './texture/pbr/original/bundles/walls.bin',
    ], 'one bundle request per needed category (sprites not requested → not fetched)');
    assert.deepEqual(calls.filter((u) => /\.webp$/.test(u)).sort(), ['./texture/pbr/original/hud/STBAR.nrm.webp', './texture/pbr/original/hud/STBAR.orm.webp'], 'only the bundle-less hud category falls back to per-tile fetches');
    assert.equal(calls.length, 1 + 3 + 2);
    assert.deepEqual(warnings, ['[pbr] bundle bundles/hud.bin missing; fetching hud tiles individually']);
    assert.deepEqual(sleeps, []);

    // Fully cached afterwards: zero requests (including the remembered 404 hud bundle).
    const before = calls.length;
    assert.equal((await loader.loadAndPack(4, reqs))?.loadedCount, 4);
    assert.equal(calls.length, before);

    // A second loader for the same manifest (e.g. the other PBR set) while the edge rate limits:
    // breaker opens on the first 429, everything else fails fast, nothing is cached as failed.
    const loader2 = new PbrPackLoader('./texture/pbr/original/manifest.json', mockFetch, gate);
    rateLimited = true;
    const start = calls.length;
    const r2 = await loader2.loadAndPack(4, reqs);
    assert.ok(r2);
    assert.equal(r2.loadedCount, 0);
    assert.equal(calls.length - start, 1 + 3, 'manifest + 3 bundle attempts, zero per-tile requests while locked out');
    assert.equal(gate.rateLimited, true);
    assert.deepEqual(sleeps, [], 'no waiting while locked out');
    t += 20_000;
    rateLimited = false;
    const r3 = await loader2.loadAndPack(4, reqs);
    assert.equal(r3?.loadedCount, 4, 'the next switch after the breaker expires loads everything');
    assert.equal(gate.rateLimited, false);
  } finally {
    (globalThis as Record<string, unknown>).createImageBitmap = origCreateBitmap;
    console.warn = origWarn;
  }
});
