// Automated test suite for Christmas Render Packs (Step 24/24 + non-PBR follow-up):
//   1. Registry registration, ordering (40/45/50/55), URL ?pack= resolution, non-PBR zero-PBR-fetch & liquid PBR auto-OFF lifecycle
//   2. Full binary WebP + DTXB bundle integrity across all 4 Christmas delta packs (294 monster/prop/projectile sprites)
//   3. Layered overlay loaders (loadAndPackUpscaledLayered + loadAndPackPbrLayered) with base bundle reuse
//   4. Outdoor F_SKY1 sector snowflake emitter bounds (strictly zero indoor spawns across Episode 1 maps)
//   5. Procedural 3D wall Christmas light strand placement, twinkle curves & dynamic PBR point lights (zero RNG mutation)
//   6. Customizable ?greeting= query parameter parsing, sanitization, XSS safety, and Menu M_DOOM replacement

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync, mkdtempSync, rmSync, cpSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { Wad } from '../src/wad.js';
import { loadMap } from '../src/map.js';
import { buildSubsectorPolys } from '../src/geometry.js';
import { G_LoadLevel } from '../src/g_level.js';
import { buildLevelGeometry } from '../src/level.js';
import { loadTextures } from '../src/textures.js';
import { initSpriteDefs } from '../src/sprites.js';
import { spriteTextures } from '../src/things.js';
import { M_ClearRandom, P_Random } from '../src/m_random.js';
import { Menu } from '../src/m_menu.js';
import {
  CHRISTMAS_RETRO_PACK,
  CHRISTMAS_RETRO_PACK_ID,
  CHRISTMAS_UPSCALED_PACK,
  CHRISTMAS_UPSCALED_PACK_ID,
  CHRISTMAS_RETRO_PBR_PACK,
  CHRISTMAS_RETRO_PBR_PACK_ID,
  CHRISTMAS_UPSCALED_PBR_PACK,
  CHRISTMAS_UPSCALED_PBR_PACK_ID,
  RETRO_PACK_ID,
  RETRO_UPSCALE_PACK_ID,
  RETRO_PBR_PACK_ID,
  RETRO_UPSCALED_PBR_PACK_ID,
  createDefaultRenderPackRegistry,
  createRenderPackController,
  isChristmasRenderPack,
} from '../src/render-packs.js';
import {
  DEFAULT_MANIFEST_URL,
  UpscaledPackLoader,
  loadAndPackUpscaledLayered,
  parseUpscaledManifest,
  type UpscaledConfig,
  type UpscaledControl,
  type UpscaledStatus,
} from '../src/upscaled.js';
import {
  DEFAULT_PBR_ORIGINAL_MANIFEST_URL,
  DEFAULT_PBR_UPSCALED_MANIFEST_URL,
  MAX_PBR_LIGHTS,
  PBR_FLAG_EMISSIVE,
  PbrPackLoader,
  loadAndPackPbrLayered,
  parsePbrManifest,
  type PbrConfig,
  type PbrControl,
  type PbrStatus,
} from '../src/pbr.js';
import { collectPbrLights } from '../src/pbr-lights.js';
import {
  CHRISTMAS_HALO_FLOATS,
  CHRISTMAS_SNOW_FLOATS,
  CHRISTMAS_WIRE_FLOATS,
  DEFAULT_CHRISTMAS_PBR_ORIGINAL_MANIFEST_URL,
  DEFAULT_CHRISTMAS_PBR_UPSCALED_MANIFEST_URL,
  DEFAULT_CHRISTMAS_RETRO_MANIFEST_URL,
  DEFAULT_CHRISTMAS_UPSCALED_MANIFEST_URL,
  GLSL_CHRISTMAS_HALO_FS,
  GLSL_CHRISTMAS_SNOW_FS,
  GLSL_CHRISTMAS_WIRE_FS,
  GLSL_CHRISTMAS_WIRE_VS,
  GLSL_CHRISTMAS_HALO_VS,
  GLSL_CHRISTMAS_SNOW_VS,
  WGSL_CHRISTMAS_HALO_SHADER,
  WGSL_CHRISTMAS_SNOW_SHADER,
  WGSL_CHRISTMAS_WIRE_SHADER,
  evalBulbTwinkle,
  distanceToSegments,
  evalSnowflakePos,
  extractChristmasSnow,
  outdoorBoundarySegments,
  snowflakeMaxReach,
  extractChristmasWallLights,
  mapSectorAtPoint,
} from '../src/christmas.js';
import {
  DEFAULT_HOLIDAY_GREETING,
  HOLIDAY_BANNER_PATCH_NAME,
  HOLIDAY_BANNER_VIRT_H,
  HOLIDAY_BANNER_VIRT_W,
  MAX_HOLIDAY_GREETING_LENGTH,
  createHolidayBannerPlaceholderPatch,
  parseHolidayGreetingFromSearch,
  resolveHolidayBannerState,
  sanitizeHolidayGreeting,
  splitGraphemes,
  splitGreetingLines,
} from '../src/christmas-greeting.js';
import type { PostProcessControl, Renderer } from '../src/renderer.js';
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
    return {
      width: view.getUint16(26, true) & 0x3fff,
      height: view.getUint16(28, true) & 0x3fff,
      hasAlpha: false,
      chunk,
    };
  }
  if (chunk === 'VP8L') {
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

function loadWad(): Wad {
  const buf = readFileSync('doom1.wad');
  return new Wad(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
}

// ---------------------------------------------------------------------------
// 1. Registry, ordering, URL resolution, and controller overlay/rollback
// ---------------------------------------------------------------------------

test('All 4 Christmas Render Packs register at orders 40/45/50/55, disable PBR & liquid PBR on non-PBR packs, and sync overlay configs', async () => {
  const reg = createDefaultRenderPackRegistry();
  const ids = reg.list().map((p) => p.id);
  assert.deepEqual(ids, [
    RETRO_PACK_ID,
    RETRO_UPSCALE_PACK_ID,
    RETRO_PBR_PACK_ID,
    RETRO_UPSCALED_PBR_PACK_ID,
    CHRISTMAS_RETRO_PACK_ID,
    CHRISTMAS_UPSCALED_PACK_ID,
    CHRISTMAS_RETRO_PBR_PACK_ID,
    CHRISTMAS_UPSCALED_PBR_PACK_ID,
  ]);

  assert.equal(CHRISTMAS_RETRO_PACK.order, 40);
  assert.equal(CHRISTMAS_UPSCALED_PACK.order, 45);
  assert.equal(CHRISTMAS_RETRO_PBR_PACK.order, 50);
  assert.equal(CHRISTMAS_UPSCALED_PBR_PACK.order, 55);

  assert.equal(isChristmasRenderPack(CHRISTMAS_RETRO_PACK), true);
  assert.equal(isChristmasRenderPack(CHRISTMAS_UPSCALED_PACK), true);
  assert.equal(isChristmasRenderPack(CHRISTMAS_RETRO_PBR_PACK), true);
  assert.equal(isChristmasRenderPack(CHRISTMAS_UPSCALED_PBR_PACK), true);
  assert.equal(isChristmasRenderPack(reg.get(RETRO_PACK_ID)), false);
  assert.equal(isChristmasRenderPack(reg.get(RETRO_UPSCALE_PACK_ID)), false);
  assert.equal(isChristmasRenderPack(reg.get(RETRO_PBR_PACK_ID)), false);
  assert.equal(isChristmasRenderPack(reg.get(RETRO_UPSCALED_PBR_PACK_ID)), false);

  // Non-PBR Christmas Retro: classic WAD base + 1x Christmas sprite overlay, NO PBR, liquid PBR OFF, all festive effects ON
  assert.equal(CHRISTMAS_RETRO_PACK.textures?.mode, 'wad');
  assert.equal(CHRISTMAS_RETRO_PACK.textures?.manifestUrl, undefined);
  assert.equal(CHRISTMAS_RETRO_PACK.textures?.overlayManifestUrl, DEFAULT_CHRISTMAS_RETRO_MANIFEST_URL);
  assert.equal(CHRISTMAS_RETRO_PACK.textures?.nearestFilter, true);
  assert.equal(CHRISTMAS_RETRO_PACK.materials?.mode, 'classic');
  assert.equal(CHRISTMAS_RETRO_PACK.materials?.liquidPbr, false);
  assert.equal(CHRISTMAS_RETRO_PACK.materials?.manifestUrl, undefined);
  assert.equal(CHRISTMAS_RETRO_PACK.materials?.overlayManifestUrl, undefined);
  assert.deepEqual(CHRISTMAS_RETRO_PACK.holiday, {
    theme: 'christmas',
    wallLights: true,
    outdoorSnow: true,
    menuGreeting: true,
    retroStyle: true,
  });

  // Non-PBR Christmas Upscaled: 4x Retro Upscale base + 4x Christmas sprite overlay, NO PBR, liquid PBR OFF, all festive effects ON
  assert.equal(CHRISTMAS_UPSCALED_PACK.textures?.mode, 'upscaled');
  assert.equal(CHRISTMAS_UPSCALED_PACK.textures?.manifestUrl, DEFAULT_MANIFEST_URL);
  assert.equal(CHRISTMAS_UPSCALED_PACK.textures?.overlayManifestUrl, DEFAULT_CHRISTMAS_UPSCALED_MANIFEST_URL);
  assert.equal(CHRISTMAS_UPSCALED_PACK.textures?.nearestFilter, false);
  assert.equal(CHRISTMAS_UPSCALED_PACK.materials?.mode, 'classic');
  assert.equal(CHRISTMAS_UPSCALED_PACK.materials?.liquidPbr, false);
  assert.equal(CHRISTMAS_UPSCALED_PACK.materials?.manifestUrl, undefined);
  assert.equal(CHRISTMAS_UPSCALED_PACK.materials?.overlayManifestUrl, undefined);
  assert.deepEqual(CHRISTMAS_UPSCALED_PACK.holiday, {
    theme: 'christmas',
    wallLights: true,
    outdoorSnow: true,
    menuGreeting: true,
    retroStyle: false,
  });

  // PBR Christmas packs reuse the exact same albedo overlay manifests + add PBR overlay manifests
  assert.equal(CHRISTMAS_RETRO_PBR_PACK.textures?.overlayManifestUrl, DEFAULT_CHRISTMAS_RETRO_MANIFEST_URL);
  assert.equal(CHRISTMAS_RETRO_PBR_PACK.textures?.nearestFilter, true);
  assert.equal(CHRISTMAS_RETRO_PBR_PACK.materials?.mode, 'pbr');
  assert.equal(CHRISTMAS_RETRO_PBR_PACK.materials?.liquidPbr, true);
  assert.equal(CHRISTMAS_RETRO_PBR_PACK.materials?.manifestUrl, DEFAULT_PBR_ORIGINAL_MANIFEST_URL);
  assert.equal(CHRISTMAS_RETRO_PBR_PACK.materials?.overlayManifestUrl, DEFAULT_CHRISTMAS_PBR_ORIGINAL_MANIFEST_URL);

  assert.equal(CHRISTMAS_UPSCALED_PBR_PACK.textures?.manifestUrl, DEFAULT_MANIFEST_URL);
  assert.equal(CHRISTMAS_UPSCALED_PBR_PACK.textures?.overlayManifestUrl, DEFAULT_CHRISTMAS_UPSCALED_MANIFEST_URL);
  assert.equal(CHRISTMAS_UPSCALED_PBR_PACK.materials?.mode, 'pbr');
  assert.equal(CHRISTMAS_UPSCALED_PBR_PACK.materials?.liquidPbr, true);
  assert.equal(CHRISTMAS_UPSCALED_PBR_PACK.materials?.manifestUrl, DEFAULT_PBR_UPSCALED_MANIFEST_URL);
  assert.equal(CHRISTMAS_UPSCALED_PBR_PACK.materials?.overlayManifestUrl, DEFAULT_CHRISTMAS_PBR_UPSCALED_MANIFEST_URL);

  // URL ?pack= resolution (id & display label for all 4 Christmas packs)
  assert.equal(reg.resolveInitialPackId('?pack=christmas-retro'), CHRISTMAS_RETRO_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=christmas-upscaled'), CHRISTMAS_UPSCALED_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=Christmas%20Retro'), CHRISTMAS_RETRO_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=Christmas%20Upscaled'), CHRISTMAS_UPSCALED_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=christmas-retro-pbr'), CHRISTMAS_RETRO_PBR_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=christmas-upscaled-pbr'), CHRISTMAS_UPSCALED_PBR_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=Christmas%20Retro%20PBR'), CHRISTMAS_RETRO_PBR_PACK_ID);
  assert.equal(reg.resolveInitialPackId('?pack=Christmas%20Upscaled%20PBR'), CHRISTMAS_UPSCALED_PBR_PACK_ID);

  // Controller syncs overlay texture & PBR configs, never fetches PBR maps for non-PBR Christmas packs,
  // auto-toggles liquid PBR OFF when entering non-PBR packs, and rolls back cleanly on failure.
  let lastTexCfg: UpscaledConfig | null = null;
  let lastPbrCfg: PbrConfig | null = null;
  let pbrFetchAttempts = 0;
  let waterPbrEnabled = false;
  let failTex = false;

  const mockUpscaled: UpscaledControl = {
    get enabled() { return Boolean(lastTexCfg?.enabled); },
    get status(): UpscaledStatus { return lastTexCfg?.enabled ? 'on' : 'off'; },
    get manifest() { return null; },
    async setEnabled(on: boolean) { lastTexCfg = { enabled: on }; return on; },
    async setConfig(cfg: UpscaledConfig) {
      if (cfg.enabled && failTex) return false;
      lastTexCfg = cfg;
      return true;
    },
    async toggle() { return false; },
    onChange() { return () => {}; },
  };
  const mockPbr: PbrControl = {
    get enabled() { return Boolean(lastPbrCfg?.enabled); },
    get status(): PbrStatus { return lastPbrCfg?.enabled ? 'on' : 'off'; },
    get activeManifestUrl() { return lastPbrCfg?.enabled ? (lastPbrCfg.manifestUrl ?? null) : null; },
    get manifest() { return null; },
    async setConfig(cfg: PbrConfig) {
      lastPbrCfg = cfg;
      if (cfg.enabled) pbrFetchAttempts++;
      return true;
    },
    onChange() { return () => {}; },
  };
  const mockPost = {
    isWaterPbrEnabled: () => waterPbrEnabled,
    setWaterPbrEnabled(on: boolean) { waterPbrEnabled = on; },
  } as unknown as PostProcessControl;

  const ctrl = createRenderPackController(
    { upscaled: mockUpscaled, pbr: mockPbr, postProcess: mockPost } as unknown as Renderer,
    reg,
  );

  // 1. Retro -> Christmas Retro (NO PBR activation, ZERO PBR fetches, liquid PBR stays OFF)
  assert.equal(await ctrl.select(CHRISTMAS_RETRO_PACK_ID), true);
  assert.equal(ctrl.activeId, CHRISTMAS_RETRO_PACK_ID);
  assert.equal(lastTexCfg?.enabled, true);
  assert.equal(lastTexCfg?.manifestUrl, undefined);
  assert.equal(lastTexCfg?.overlayManifestUrl, DEFAULT_CHRISTMAS_RETRO_MANIFEST_URL);
  assert.equal(lastTexCfg?.nearestFilter, true);
  assert.equal(lastPbrCfg?.enabled, false);
  assert.equal(lastPbrCfg?.manifestUrl, undefined);
  assert.equal(lastPbrCfg?.overlayManifestUrl, undefined);
  assert.equal(pbrFetchAttempts, 0, 'Christmas Retro must trigger zero PBR loads');
  assert.equal(waterPbrEnabled, false, 'Christmas Retro keeps liquid PBR OFF');

  // 2. Christmas Retro -> Christmas Upscaled (still ZERO PBR loads, liquid PBR stays OFF)
  assert.equal(await ctrl.select(CHRISTMAS_UPSCALED_PACK_ID), true);
  assert.equal(ctrl.activeId, CHRISTMAS_UPSCALED_PACK_ID);
  assert.equal(lastTexCfg?.enabled, true);
  assert.equal(lastTexCfg?.manifestUrl, DEFAULT_MANIFEST_URL);
  assert.equal(lastTexCfg?.overlayManifestUrl, DEFAULT_CHRISTMAS_UPSCALED_MANIFEST_URL);
  assert.equal(lastTexCfg?.nearestFilter, false);
  assert.equal(lastPbrCfg?.enabled, false);
  assert.equal(pbrFetchAttempts, 0, 'Christmas Upscaled must trigger zero PBR loads');
  assert.equal(waterPbrEnabled, false, 'Christmas Upscaled keeps liquid PBR OFF');

  // 3. Christmas Upscaled -> Christmas Retro PBR (enables PBR + liquid PBR ON)
  assert.equal(await ctrl.select(CHRISTMAS_RETRO_PBR_PACK_ID), true);
  assert.equal(lastTexCfg?.enabled, true);
  assert.equal(lastTexCfg?.manifestUrl, undefined);
  assert.equal(lastTexCfg?.overlayManifestUrl, DEFAULT_CHRISTMAS_RETRO_MANIFEST_URL);
  assert.equal(lastTexCfg?.nearestFilter, true);
  assert.equal(lastPbrCfg?.enabled, true);
  assert.equal(lastPbrCfg?.manifestUrl, DEFAULT_PBR_ORIGINAL_MANIFEST_URL);
  assert.equal(lastPbrCfg?.overlayManifestUrl, DEFAULT_CHRISTMAS_PBR_ORIGINAL_MANIFEST_URL);
  assert.equal(pbrFetchAttempts, 1);
  assert.equal(waterPbrEnabled, true, 'Christmas Retro PBR activates liquid PBR');

  // 4. Christmas Retro PBR -> Christmas Retro (disables PBR + auto-turns liquid PBR OFF!)
  assert.equal(await ctrl.select(CHRISTMAS_RETRO_PACK_ID), true);
  assert.equal(lastPbrCfg?.enabled, false);
  assert.equal(pbrFetchAttempts, 1, 'downgrading to non-PBR must not fetch PBR');
  assert.equal(waterPbrEnabled, false, 'downgrading from Christmas Retro PBR -> Christmas Retro turns liquid PBR OFF');

  // 5. Christmas Retro -> Christmas Upscaled PBR -> Christmas Upscaled (disables PBR + liquid PBR OFF!)
  assert.equal(await ctrl.select(CHRISTMAS_UPSCALED_PBR_PACK_ID), true);
  assert.equal(lastTexCfg?.manifestUrl, DEFAULT_MANIFEST_URL);
  assert.equal(lastTexCfg?.overlayManifestUrl, DEFAULT_CHRISTMAS_UPSCALED_MANIFEST_URL);
  assert.equal(lastTexCfg?.nearestFilter, false);
  assert.equal(lastPbrCfg?.enabled, true);
  assert.equal(lastPbrCfg?.manifestUrl, DEFAULT_PBR_UPSCALED_MANIFEST_URL);
  assert.equal(lastPbrCfg?.overlayManifestUrl, DEFAULT_CHRISTMAS_PBR_UPSCALED_MANIFEST_URL);
  assert.equal(waterPbrEnabled, true);

  assert.equal(await ctrl.select(CHRISTMAS_UPSCALED_PACK_ID), true);
  assert.equal(lastPbrCfg?.enabled, false);
  assert.equal(waterPbrEnabled, false, 'downgrading from Christmas Upscaled PBR -> Christmas Upscaled turns liquid PBR OFF');

  // 6. Failure rollback restores previous Christmas PBR pack & liquid PBR state cleanly
  assert.equal(await ctrl.select(CHRISTMAS_UPSCALED_PBR_PACK_ID), true);
  assert.equal(waterPbrEnabled, true);
  failTex = true;
  assert.equal(await ctrl.select(CHRISTMAS_RETRO_PACK_ID), false);
  failTex = false;
  assert.equal(ctrl.activeId, CHRISTMAS_UPSCALED_PBR_PACK_ID);
  assert.equal(waterPbrEnabled, true, 'rollback restores previous liquid PBR state');

  // 7. Non-PBR Christmas packs work cleanly even on a renderer without PBR support
  const noPbrCtrl = createRenderPackController({ upscaled: mockUpscaled } as unknown as Renderer, reg);
  assert.equal(await noPbrCtrl.select(CHRISTMAS_RETRO_PACK_ID), true);
  assert.equal(noPbrCtrl.activeId, CHRISTMAS_RETRO_PACK_ID);
  assert.equal(await noPbrCtrl.select(CHRISTMAS_UPSCALED_PACK_ID), true);
  assert.equal(noPbrCtrl.activeId, CHRISTMAS_UPSCALED_PACK_ID);
  assert.equal(await noPbrCtrl.select(CHRISTMAS_RETRO_PBR_PACK_ID), false);
  assert.equal(noPbrCtrl.activeId, CHRISTMAS_UPSCALED_PACK_ID);

  // 8. Switch cleanly back to non-Christmas Retro
  assert.equal(await ctrl.select(RETRO_PACK_ID), true);
  assert.equal(lastTexCfg?.enabled, false);
  assert.equal(lastPbrCfg?.enabled, false);
  assert.equal(waterPbrEnabled, false);
});

// ---------------------------------------------------------------------------
// 2. Full binary WebP & DTXB bundle integrity across all 4 Christmas delta packs
// ---------------------------------------------------------------------------

test('Christmas delta packs cover every monster species, projectile, barrel & lamp in doom1.wad with valid WebPs & DTXB bundles', () => {
  const wad = loadWad();
  const sprTex = spriteTextures(wad, initSpriteDefs(wad));
  const holidayPrefixes = ['POSS', 'SPOS', 'TROO', 'SARG', 'BOSS', 'BAR1', 'BAL1', 'BAL7', 'CAND', 'CBRA', 'COLU', 'TRED', 'ELEC'];
  const expectedSprites = sprTex.filter((t) => holidayPrefixes.some((p) => t.name.startsWith(p)));
  assert.equal(expectedSprites.length, 294, 'doom1.wad has 268 monster + 16 projectile + 10 festive prop sprites');

  const manifestPaths = [
    'texture/christmas/retro/manifest.json',
    'texture/christmas/upscaled/manifest.json',
    'texture/christmas/pbr/original/manifest.json',
    'texture/christmas/pbr/upscaled/manifest.json',
  ];
  for (const rel of manifestPaths) {
    assert.ok(DEFAULT_TEXTURE_MANIFESTS.includes(rel), `${rel} must be registered in DEFAULT_TEXTURE_MANIFESTS`);
    assert.ok(existsSync(path.resolve(rel)), `missing manifest ${rel}`);
  }

  const retroM = parseUpscaledManifest(JSON.parse(readFileSync('texture/christmas/retro/manifest.json', 'utf8')));
  const upscM = parseUpscaledManifest(JSON.parse(readFileSync('texture/christmas/upscaled/manifest.json', 'utf8')));
  const pbrOrigM = parsePbrManifest(JSON.parse(readFileSync('texture/christmas/pbr/original/manifest.json', 'utf8')));
  const pbrUpscM = parsePbrManifest(JSON.parse(readFileSync('texture/christmas/pbr/upscaled/manifest.json', 'utf8')));
  assert.ok(retroM && upscM && pbrOrigM && pbrUpscM, 'all 4 Christmas manifests must pass strict schema validation');

  let emissiveCount = 0;
  for (const spr of expectedSprites) {
    const r = retroM.categories.sprites[spr.name];
    const u = upscM.categories.sprites[spr.name];
    const po = pbrOrigM.categories.sprites[spr.name];
    const pu = pbrUpscM.categories.sprites[spr.name];
    assert.ok(r && u && po && pu, `missing Christmas entries for ${spr.name}`);

    // Exact width scaling and proportional height headroom across all 4 sets
    assert.equal(r.width, spr.width);
    assert.equal(u.width, spr.width * 4);
    assert.equal(u.height, r.height * 4);
    assert.ok(r.height >= spr.height, `${spr.name} height must be >= original`);
    assert.equal(po.width, r.width);
    assert.equal(po.height, r.height);
    assert.equal(pu.width, r.width * 2);
    assert.equal(pu.height, r.height * 2);

    // Binary WebP header & alpha integrity
    const rHdr = parseWebpHeader(readFileSync(path.join('texture/christmas/retro', r.file)));
    assert.equal(rHdr.width, r.width);
    assert.equal(rHdr.height, r.height);
    assert.equal(rHdr.hasAlpha, true, `retro ${spr.name} must preserve transparency`);

    const uHdr = parseWebpHeader(readFileSync(path.join('texture/christmas/upscaled', u.file)));
    assert.equal(uHdr.width, u.width);
    assert.equal(uHdr.height, u.height);
    assert.equal(uHdr.hasAlpha, true, `upscaled ${spr.name} must preserve transparency`);

    for (const [baseDir, entry] of [['texture/christmas/pbr/original', po], ['texture/christmas/pbr/upscaled', pu]] as const) {
      for (const rel of [entry.normal, entry.orm, ...(entry.emissive ? [entry.emissive] : [])]) {
        const hdr = parseWebpHeader(readFileSync(path.join(baseDir, rel)));
        assert.equal(hdr.width, entry.width);
        assert.equal(hdr.height, entry.height);
        assert.equal(hdr.hasAlpha, false, `PBR map ${baseDir}/${rel} must be opaque RGB`);
      }
    }
    if (po.emissive) emissiveCount++;
  }
  // Imps (53) + Pinkies (52) + Barons (59) + Barrels (2) + Fireballs/Plasma (16) + Lamps/Candles/Torches >= 150 emissive maps
  assert.ok(emissiveCount >= 150, `expected glowing holiday emissive maps, found ${emissiveCount}`);

  // Verify DTXB bundle generation into a scratch copy matches every tile byte-for-byte
  const root = mkdtempSync(path.join(os.tmpdir(), 'doom-christmas-bundles-'));
  try {
    cpSync(path.resolve('texture/christmas'), path.join(root, 'texture/christmas'), {
      recursive: true,
      filter: (src) => !/[\\/]bundles([\\/]|$)/.test(src),
    });
    const stats = generateTextureBundles({ root, manifests: manifestPaths });
    assert.equal(stats.length, 4, 'exactly 4 compact sprites.bin bundles (no empty wall/flat/hud bundles)');
    for (const st of stats) {
      assert.equal(st.category, 'sprites');
      const bundle = parseTextureBundle(readFileSync(path.join(root, st.path)));
      assert.ok(bundle && bundle.fileCount === st.files);
      assert.ok(st.bytes < 6 * 1024 * 1024, `compact delta bundle ${st.path} should stay small`);
    }
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. Layered overlay loaders (base bundle reuse + delta override priority)
// ---------------------------------------------------------------------------

test('loadAndPackUpscaledLayered and loadAndPackPbrLayered override only holiday tiles while reusing base bundles', async () => {
  const baseSprBytes = new TextEncoder().encode('base-sprite-play');
  const basePossBytes = new TextEncoder().encode('base-sprite-poss');
  const xmasPossBytes = new TextEncoder().encode('xmas-sprite-santa-poss!!');

  const baseManifest = {
    version: 1, scale: 4, format: 'webp', basePath: './base',
    categories: {
      walls: {}, flats: {}, hud: {},
      sprites: {
        PLAYA1: { file: 'sprites/PLAYA1.webp', origWidth: 32, origHeight: 56, width: 128, height: 224, scale: 4, masked: true, tiling: false },
        POSSA1: { file: 'sprites/POSSA1.webp', origWidth: 41, origHeight: 55, width: 164, height: 220, scale: 4, masked: true, tiling: false },
      },
    },
  };
  const xmasManifest = {
    version: 1, scale: 4, format: 'webp', basePath: './xmas',
    categories: {
      walls: {}, flats: {}, hud: {},
      sprites: {
        POSSA1: { file: 'sprites/POSSA1.webp', origWidth: 41, origHeight: 55, width: 164, height: 272, scale: 4, masked: true, tiling: false },
      },
    },
  };
  const baseBundle = encodeTextureBundle([['sprites/PLAYA1.webp', baseSprBytes], ['sprites/POSSA1.webp', basePossBytes]]);
  const xmasBundle = encodeTextureBundle([['sprites/POSSA1.webp', xmasPossBytes]]);

  const calls: string[] = [];
  const origBitmap = (globalThis as Record<string, unknown>).createImageBitmap;
  try {
    (globalThis as Record<string, unknown>).createImageBitmap = async (blob: Blob) => ({
      width: blob.size === xmasPossBytes.byteLength ? 164 : 128,
      height: blob.size === xmasPossBytes.byteLength ? 272 : 224,
      close() {},
    });
    const mockFetch: typeof fetch = async (input) => {
      const u = String(input);
      calls.push(u);
      if (u === './base/manifest.json') return new Response(JSON.stringify(baseManifest), { status: 200 });
      if (u === './xmas/manifest.json') return new Response(JSON.stringify(xmasManifest), { status: 200 });
      if (u === './base/bundles/sprites.bin') return new Response(baseBundle, { status: 200 });
      if (u === './xmas/bundles/sprites.bin') return new Response(xmasBundle, { status: 200 });
      return new Response('missing', { status: 404 });
    };
    const gate = new AssetFetchGate({ maxInFlight: 6 });
    const baseLoader = new UpscaledPackLoader('./base/manifest.json', mockFetch, gate);
    const xmasLoader = new UpscaledPackLoader('./xmas/manifest.json', mockFetch, gate);

    const packed = await loadAndPackUpscaledLayered(2, [
      { layer: 0, category: 'sprites', name: 'PLAYA1' },
      { layer: 1, category: 'sprites', name: 'POSSA1' },
    ], baseLoader, xmasLoader);

    assert.ok(packed);
    assert.equal(packed.loadedCount, 2);
    assert.equal(packed.overlayCount, 1);
    assert.equal(packed.bitmaps.get(0)?.height, 224, 'unchanged sprite comes from base bundle');
    assert.equal(packed.bitmaps.get(1)?.height, 272, 'holiday sprite comes from Christmas overlay bundle');
    assert.equal(calls.filter((u) => u.endsWith('.webp')).length, 0, 'zero per-tile WebP fetches');

    // Retro overlay mode (baseLoader = null): only holiday sprites get page >= 0, unchanged stay page = -1 (WAD fallback!)
    const retroPacked = await loadAndPackUpscaledLayered(2, [
      { layer: 0, category: 'sprites', name: 'PLAYA1' },
      { layer: 1, category: 'sprites', name: 'POSSA1' },
    ], null, xmasLoader);
    assert.ok(retroPacked);
    assert.equal(retroPacked.loadedCount, 1);
    assert.equal(retroPacked.layout.infoData[0 * 8 + 4], -1, 'non-holiday sprite falls back to 1x WAD');
    assert.equal(retroPacked.layout.infoData[1 * 8 + 4], 0, 'holiday sprite uses Christmas overlay atlas');

    // PBR layered overlay preserves emissive flag from Christmas override
    const pbrBaseM = {
      version: 1, source: 'original', format: 'webp', basePath: './pbr-base',
      categories: {
        walls: {}, flats: {}, hud: {},
        sprites: {
          TROOA1: { normal: 'sprites/TROOA1.nrm.webp', orm: 'sprites/TROOA1.orm.webp', origWidth: 41, origHeight: 57, width: 41, height: 57, scale: 1, tiling: false, masked: true },
        },
      },
    };
    const pbrXmasM = {
      version: 1, source: 'christmas-original', format: 'webp', basePath: './pbr-xmas',
      categories: {
        walls: {}, flats: {}, hud: {},
        sprites: {
          TROOA1: { normal: 'sprites/TROOA1.nrm.webp', orm: 'sprites/TROOA1.orm.webp', emissive: 'sprites/TROOA1.emi.webp', origWidth: 41, origHeight: 57, width: 41, height: 69, scale: 1, tiling: false, masked: true },
        },
      },
    };
    const pbrBaseBun = encodeTextureBundle([['sprites/TROOA1.nrm.webp', new Uint8Array([1, 2])], ['sprites/TROOA1.orm.webp', new Uint8Array([3, 4])]]);
    const pbrXmasBun = encodeTextureBundle([['sprites/TROOA1.nrm.webp', new Uint8Array([5, 6])], ['sprites/TROOA1.orm.webp', new Uint8Array([7, 8])], ['sprites/TROOA1.emi.webp', new Uint8Array([9, 10])]]);
    const pbrFetch: typeof fetch = async (input) => {
      const u = String(input);
      if (u === './pbr-base/manifest.json') return new Response(JSON.stringify(pbrBaseM), { status: 200 });
      if (u === './pbr-xmas/manifest.json') return new Response(JSON.stringify(pbrXmasM), { status: 200 });
      if (u === './pbr-base/bundles/sprites.bin') return new Response(pbrBaseBun, { status: 200 });
      if (u === './pbr-xmas/bundles/sprites.bin') return new Response(pbrXmasBun, { status: 200 });
      return new Response('missing', { status: 404 });
    };
    const pbrPacked = await loadAndPackPbrLayered(1, [{ layer: 0, category: 'sprites', name: 'TROOA1' }],
      new PbrPackLoader('./pbr-base/manifest.json', pbrFetch, gate),
      new PbrPackLoader('./pbr-xmas/manifest.json', pbrFetch, gate),
    );
    assert.ok(pbrPacked);
    assert.equal(pbrPacked.emissiveCount, 1);
    assert.equal((pbrPacked.layout.infoData[5] & PBR_FLAG_EMISSIVE) !== 0, true);
  } finally {
    (globalThis as Record<string, unknown>).createImageBitmap = origBitmap;
  }
});

test('loadAndPackUpscaledLayered falls back to the base bundle when an overlay tile fails to decode', async () => {
  const baseBytes = new TextEncoder().encode('base-poss');
  const badXmasBytes = new TextEncoder().encode('corrupt-xmas-poss-tile');
  const manifest = (basePath: string, height: number) => ({
    version: 1, scale: 4, format: 'webp', basePath,
    categories: {
      walls: {}, flats: {}, hud: {},
      sprites: { POSSA1: { file: 'sprites/POSSA1.webp', origWidth: 41, origHeight: 55, width: 164, height, scale: 4, masked: true, tiling: false } },
    },
  });
  const calls: string[] = [];
  const origBitmap = (globalThis as Record<string, unknown>).createImageBitmap;
  try {
    (globalThis as Record<string, unknown>).createImageBitmap = async (blob: Blob) => {
      if (blob.size === badXmasBytes.byteLength) throw new Error('decode failed');
      return { width: 164, height: 220, close() {} };
    };
    const mockFetch: typeof fetch = async (input) => {
      const u = String(input);
      calls.push(u);
      if (u === './fb-base/manifest.json') return new Response(JSON.stringify(manifest('./fb-base', 220)), { status: 200 });
      if (u === './fb-xmas/manifest.json') return new Response(JSON.stringify(manifest('./fb-xmas', 272)), { status: 200 });
      if (u === './fb-base/bundles/sprites.bin') return new Response(encodeTextureBundle([['sprites/POSSA1.webp', baseBytes]]), { status: 200 });
      if (u === './fb-xmas/bundles/sprites.bin') return new Response(encodeTextureBundle([['sprites/POSSA1.webp', badXmasBytes]]), { status: 200 });
      return new Response('missing', { status: 404 });
    };
    const gate = new AssetFetchGate({ maxInFlight: 6 });
    // The overlay covers every requested sprite, so the base sprites bundle is not prefetched.
    const packed = await loadAndPackUpscaledLayered(1, [{ layer: 0, category: 'sprites', name: 'POSSA1' }],
      new UpscaledPackLoader('./fb-base/manifest.json', mockFetch, gate),
      new UpscaledPackLoader('./fb-xmas/manifest.json', mockFetch, gate));
    assert.ok(packed);
    assert.equal(packed.loadedCount, 1, 'failed overlay tile falls back to the base tile');
    assert.equal(packed.overlayCount, 0);
    assert.equal(packed.bitmaps.get(0)?.height, 220);
    assert.ok(calls.includes('./fb-base/bundles/sprites.bin'), 'fallback reads the base bundle');
    assert.equal(calls.filter((u) => u.endsWith('.webp')).length, 0, 'zero per-tile WebP fetches');
  } finally {
    (globalThis as Record<string, unknown>).createImageBitmap = origBitmap;
  }
});

test('loadAndPackPbrLayered never pairs base material maps with an overlay sprite whose maps failed', async () => {
  const badNrm = new Uint8Array([0xde, 0xad, 0xbe, 0xef, 0x00, 0x01, 0x02]);
  const m = (basePath: string, height: number) => ({
    version: 1, source: 'x', format: 'webp', basePath,
    categories: {
      walls: {}, flats: {}, hud: {},
      sprites: { TROOA1: { normal: 'sprites/TROOA1.nrm.webp', orm: 'sprites/TROOA1.orm.webp', origWidth: 41, origHeight: 57, width: 41, height, scale: 1, tiling: false, masked: true } },
    },
  });
  const origBitmap = (globalThis as Record<string, unknown>).createImageBitmap;
  try {
    (globalThis as Record<string, unknown>).createImageBitmap = async (blob: Blob) => {
      if (blob.size === badNrm.byteLength) throw new Error('decode failed');
      return { width: 41, height: 57, close() {} };
    };
    const fetchFn: typeof fetch = async (input) => {
      const u = String(input);
      if (u === './nb-base/manifest.json') return new Response(JSON.stringify(m('./nb-base', 57)), { status: 200 });
      if (u === './nb-xmas/manifest.json') return new Response(JSON.stringify(m('./nb-xmas', 69)), { status: 200 });
      if (u === './nb-base/bundles/sprites.bin') return new Response(encodeTextureBundle([['sprites/TROOA1.nrm.webp', new Uint8Array([1, 2])], ['sprites/TROOA1.orm.webp', new Uint8Array([3, 4])]]), { status: 200 });
      if (u === './nb-xmas/bundles/sprites.bin') return new Response(encodeTextureBundle([['sprites/TROOA1.nrm.webp', badNrm], ['sprites/TROOA1.orm.webp', new Uint8Array([7, 8, 9])]]), { status: 200 });
      return new Response('missing', { status: 404 });
    };
    const gate = new AssetFetchGate({ maxInFlight: 6 });
    const packed = await loadAndPackPbrLayered(1, [{ layer: 0, category: 'sprites', name: 'TROOA1' }],
      new PbrPackLoader('./nb-base/manifest.json', fetchFn, gate),
      new PbrPackLoader('./nb-xmas/manifest.json', fetchFn, gate));
    assert.ok(packed);
    assert.equal(packed.loadedCount, 0, 'no maps installed for the holiday sprite');
    assert.ok(packed.layout.infoData[4] < 0, 'layer left unmapped -> neutral materials, not the base sprite maps');
  } finally {
    (globalThis as Record<string, unknown>).createImageBitmap = origBitmap;
  }
});

// ---------------------------------------------------------------------------
// 4. Outdoor F_SKY1 sector snowflake emitter bounds (zero indoor spawns!)
// ---------------------------------------------------------------------------

test('extractChristmasSnow confines 100% of snowflakes and their full sway envelopes strictly to F_SKY1 outdoor sectors', () => {
  const wad = loadWad();
  M_ClearRandom();
  const rngBefore = P_Random();
  M_ClearRandom();

  for (const mapName of ['E1M1', 'E1M2', 'E1M3', 'E1M5', 'E1M8']) {
    const map = loadMap(wad, mapName);
    const cells = buildSubsectorPolys(map);
    const snow = extractChristmasSnow(map, cells);
    const boundary = outdoorBoundarySegments(map);

    assert.ok(snow.outdoorSectorCount > 0, `${mapName} has outdoor F_SKY1 sectors`);
    assert.ok(snow.count >= 360 && snow.count <= 2200, `${mapName} snowflake count (${snow.count}) in expected range`);
    assert.equal(snow.instances.length, snow.count * CHRISTMAS_SNOW_FLOATS);

    // Verify EVERY SINGLE snowflake & its entire sway path stays inside an F_SKY1 sector!
    for (let i = 0; i < snow.count; i++) {
      const o = i * CHRISTMAS_SNOW_FLOATS;
      const mx = snow.instances[o + 0];
      const floorY = snow.instances[o + 1];
      const wz = snow.instances[o + 2];
      const spanH = snow.instances[o + 3];
      const phase = snow.instances[o + 4];
      const speed = snow.instances[o + 5];
      const size = snow.instances[o + 6];
      const sway = snow.instances[o + 7];
      const my = -wz; // inverse of mapYToWorldZ

      assert.ok(spanH >= 12 && speed > 0 && size > 0);
      const baseSec = mapSectorAtPoint(map, mx, my);
      assert.equal(map.sectors[baseSec]?.ceilingPic, 'F_SKY1', `${mapName} flake #${i} base must be in F_SKY1`);

      // Exact: the flake's whole reach (diagonal sway + billboard extent) clears every
      // outdoor/indoor boundary line, so no animated position can cross indoors.
      const clearance = distanceToSegments(boundary, mx, my);
      assert.ok(clearance + 1e-6 >= snowflakeMaxReach(sway, size),
        `${mapName} flake #${i} reach ${snowflakeMaxReach(sway, size).toFixed(2)} exceeds boundary clearance ${clearance.toFixed(2)}`);

      // Animated: sample the real sway path (x and z move together, reaching the diagonals)
      // and the billboard's corners at each sample.
      for (let k = 0; k < 64; k++) {
        const pos = evalSnowflakePos(mx, floorY, wz, spanH, phase, speed, sway, k * 0.37);
        for (const [ox, oz] of [[0, 0], [size, size], [size, -size], [-size, size], [-size, -size]]) {
          const s = mapSectorAtPoint(map, pos.x + ox, -(pos.z + oz));
          if (map.sectors[s]?.ceilingPic !== 'F_SKY1') {
            assert.fail(`${mapName} flake #${i} at t=${(k * 0.37).toFixed(2)} reaches indoor sector ${s}`);
          }
        }
      }

      // Check vertical & fade bounds across multiple animation timestamps
      for (const t of [0, 0.75, 4.2, 19.9]) {
        const pos = evalSnowflakePos(mx, floorY, wz, spanH, phase, speed, sway, t);
        assert.ok(pos.y >= floorY - 1e-4 && pos.y <= floorY + spanH + 1e-4, 'snowflake Y bounded by floor..ceiling');
        assert.ok(pos.alpha >= 0 && pos.alpha <= 1, 'snowflake alpha in [0, 1]');
      }
    }
  }

  // Zero DOOM playsim RNG mutation
  assert.equal(P_Random(), rngBefore, 'extractChristmasSnow must never touch DOOM P_Random');
});

// ---------------------------------------------------------------------------
// 5. Wall Christmas string-light placement, twinkle animation & dynamic PBR lights
// ---------------------------------------------------------------------------

test('extractChristmasWallLights builds hanging catenary strands, skips doors/switches, and feeds PBR lights cleanly', () => {
  const wad = loadWad();
  const wallTex = loadTextures(wad);

  for (const mapName of ['E1M1', 'E1M2', 'E1M3']) {
    const map = loadMap(wad, mapName);
    const wl = extractChristmasWallLights(map);
    assert.ok(wl.strandCount >= 10, `${mapName} should place festive strands on suitable walls`);
    assert.ok(wl.bulbCount >= wl.strandCount * 3, `${mapName} strands should carry multiple glowing bulbs`);
    assert.equal(wl.wireVertices.length, wl.wireVertexCount * CHRISTMAS_WIRE_FLOATS);
    assert.equal(wl.haloInstances.length, wl.haloCount * CHRISTMAS_HALO_FLOATS);
    assert.equal(wl.haloCount, wl.bulbCount);
    assert.equal(wl.strandLights.length, wl.strandCount);
    for (const sl of wl.strandLights) {
      assert.ok(Number.isFinite(sl.x) && Number.isFinite(sl.y) && Number.isFinite(sl.z));
      assert.ok(sl.radius > 0 && sl.intensity > 0);
    }
  }

  // Twinkle animation curve stays strictly bounded and animates smoothly over time
  const samples = [0, 0.3, 0.6, 1.1, 2.4, 5.0].map((t) => evalBulbTwinkle(t, 0.25));
  for (const s of samples) assert.ok(s >= 0.35 && s <= 1.0);
  assert.ok(Math.max(...samples) - Math.min(...samples) > 0.2, 'bulbs must visibly twinkle over time');

  // Dynamic PBR lights incorporate Christmas wall strands without mutating playsim RNG
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const geo = buildLevelGeometry(wad, level.map, wallTex, false);
  // Christmas data is built on first access and cached per map: door/lift rebuilds and
  // live pack switches reuse the same object instead of regenerating it.
  assert.strictEqual(geo.christmas, geo.christmas, 'christmas data is cached after first access');
  assert.strictEqual(buildLevelGeometry(wad, level.map, wallTex, false).christmas, geo.christmas,
    'geometry rebuilds share the per-map christmas data');
  assert.ok(geo.christmas.wallLights.haloCount > 0 && geo.christmas.snow.count > 0);
  const posRad = new Float32Array(MAX_PBR_LIGHTS * 4);
  const colInt = new Float32Array(MAX_PBR_LIGHTS * 4);
  const mo = level.player.mo!;
  const eye = [mo.x / 65536, level.player.viewZ / 65536, -(mo.y / 65536)];

  M_ClearRandom();
  const expectedRng = P_Random();
  M_ClearRandom();

  const baseCount = collectPbrLights(level.sim, level.player, geo.staticLights, eye, [0, 0, -1], 1.5, posRad, colInt);
  const xmasCount = collectPbrLights(
    level.sim, level.player, geo.staticLights, eye, [0, 0, -1], 1.5, posRad, colInt, undefined, -1,
    { strandLights: geo.christmas.wallLights.strandLights, holidayMonsters: true },
  );
  assert.ok(xmasCount >= baseCount && xmasCount > 0 && xmasCount <= MAX_PBR_LIGHTS);
  assert.equal(P_Random(), expectedRng, 'collectPbrLights with Christmas strands must never touch DOOM P_Random');

  // Dual WGSL/GLSL shader sanity
  for (const gb of [false, true]) {
    assert.ok(WGSL_CHRISTMAS_WIRE_SHADER(gb).includes('@fragment'));
    assert.ok(WGSL_CHRISTMAS_HALO_SHADER(gb).includes('@fragment'));
    assert.ok(WGSL_CHRISTMAS_SNOW_SHADER(gb).includes('smoothstep'));
    assert.ok(GLSL_CHRISTMAS_WIRE_FS(gb).includes('void main'));
    assert.ok(GLSL_CHRISTMAS_HALO_FS(gb).includes('void main'));
    assert.ok(GLSL_CHRISTMAS_SNOW_FS(gb).includes('void main'));
    // smoothstep(e0, e1, x) is undefined when e0 >= e1 in both GLSL ES and WGSL.
    const shaders = [
      WGSL_CHRISTMAS_WIRE_SHADER(gb), WGSL_CHRISTMAS_HALO_SHADER(gb), WGSL_CHRISTMAS_SNOW_SHADER(gb),
      GLSL_CHRISTMAS_WIRE_VS, GLSL_CHRISTMAS_HALO_VS, GLSL_CHRISTMAS_SNOW_VS,
      GLSL_CHRISTMAS_WIRE_FS(gb), GLSL_CHRISTMAS_HALO_FS(gb), GLSL_CHRISTMAS_SNOW_FS(gb),
    ];
    for (const src of shaders) {
      for (const m of src.matchAll(/smoothstep\(\s*([^,()]+?)\s*,\s*([^,()]+?)\s*,/g)) {
        const [e0, e1] = [m[1], m[2]];
        const lit = (v: string): number | null => (/^[0-9.]+$/.test(v) ? Number(v) : null);
        assert.ok(!(lit(e0) !== null && lit(e1) !== null && lit(e0)! >= lit(e1)!), `descending smoothstep edges: ${m[0]}`);
        assert.ok(!(e1 === `${e0} * 0.35` || e1.startsWith(`${e0} *`)), `descending smoothstep edges: ${m[0]}`);
      }
    }
  }
});

// ---------------------------------------------------------------------------
// 6. Customizable ?greeting= parsing, sanitization, XSS safety & Menu swap
// ---------------------------------------------------------------------------

test('Holiday greeting query params sanitize safely, cap length, default to Happy Holidays!, and swap M_DOOM in main menu', () => {
  assert.equal(DEFAULT_HOLIDAY_GREETING, 'Happy Holidays!');

  // Query param parsing + aliases
  assert.deepEqual(parseHolidayGreetingFromSearch(''), { greeting: null, explicit: false });
  assert.deepEqual(parseHolidayGreetingFromSearch('?pack=christmas-upscaled-pbr'), { greeting: null, explicit: false });
  assert.deepEqual(parseHolidayGreetingFromSearch('?greeting=Merry+Christmas!'), { greeting: 'Merry Christmas!', explicit: true });
  assert.deepEqual(parseHolidayGreetingFromSearch('?holidayGreeting=Season%27s+Greetings'), { greeting: "Season's Greetings", explicit: true });
  assert.deepEqual(parseHolidayGreetingFromSearch('?message=Ho+Ho+DOOM!'), { greeting: 'Ho Ho DOOM!', explicit: true });
  assert.deepEqual(parseHolidayGreetingFromSearch('?GREETING=Joy+to+Phobos'), { greeting: 'Joy to Phobos', explicit: true });

  // Sanitization: strip control chars, bidi spoofing chars, collapse whitespace, enforce 64-char cap
  assert.equal(sanitizeHolidayGreeting('   \t\r\n  '), null);
  assert.equal(sanitizeHolidayGreeting('Merry\u0000\u001b\u202E   Christmas!\uFEFF'), 'Merry Christmas!');
  const longText = 'A'.repeat(120);
  const capped = sanitizeHolidayGreeting(longText)!;
  assert.equal(capped.length, MAX_HOLIDAY_GREETING_LENGTH);

  // XSS payloads remain inert plain text (Canvas 2D fillText only — zero DOM/HTML interpretation)
  const xss = sanitizeHolidayGreeting('<script>alert(1)</script>');
  assert.equal(xss, '<script>alert(1)</script>');

  // Visibility matrix: active in Christmas packs OR whenever ?greeting= is explicitly passed
  assert.deepEqual(resolveHolidayBannerState(false, null), { visible: false, text: 'Happy Holidays!' });
  assert.deepEqual(resolveHolidayBannerState(true, null), { visible: true, text: 'Happy Holidays!' });
  assert.deepEqual(resolveHolidayBannerState(true, 'Merry Christmas!'), { visible: true, text: 'Merry Christmas!' });
  assert.deepEqual(resolveHolidayBannerState(false, 'Merry Christmas!'), { visible: true, text: 'Merry Christmas!' });

  // Auto-wrapping & placeholder patch geometry
  assert.deepEqual(splitGreetingLines('Happy Holidays!'), ['HAPPY HOLIDAYS!']);
  assert.deepEqual(splitGreetingLines('Merry Christmas From Mars Base!'), ['MERRY CHRISTMAS', 'FROM MARS BASE!']);
  const placeholder = createHolidayBannerPlaceholderPatch();
  assert.equal(placeholder.width, HOLIDAY_BANNER_VIRT_W);
  assert.equal(placeholder.height, HOLIDAY_BANNER_VIRT_H);

  // Menu.build() swaps M_DOOM for HOLIDAY_BANNER_PATCH_NAME iff useHolidayBanner() returns true
  let holidayOn = false;
  const menu = new Menu({
    newGame() {},
    useHolidayBanner: () => holidayOn,
  });
  menu.open();
  const normalQuads = menu.build();
  assert.ok(normalQuads.some((q) => q.name === 'M_DOOM'), 'normal packs draw vanilla M_DOOM');
  assert.ok(!normalQuads.some((q) => q.name === HOLIDAY_BANNER_PATCH_NAME));

  holidayOn = true;
  const holidayQuads = menu.build();
  assert.ok(!holidayQuads.some((q) => q.name === 'M_DOOM'), 'Christmas mode replaces M_DOOM');
  const bannerQuad = holidayQuads.find((q) => q.name === HOLIDAY_BANNER_PATCH_NAME);
  assert.ok(bannerQuad && bannerQuad.w === HOLIDAY_BANNER_VIRT_W && bannerQuad.h === HOLIDAY_BANNER_VIRT_H);
});

test('Holiday greeting caps and splits by user-perceived character, never mid-emoji or mid-mark', () => {
  const isWellFormed = (s: string): boolean => !/[\uD800-\uDBFF](?![\uDC00-\uDFFF])|(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/.test(s);

  // 63 ASCII letters + an astral emoji straddling the old UTF-16 cut at 64.
  const atLimit = sanitizeHolidayGreeting(`${'A'.repeat(63)}🎄🎅`)!;
  assert.ok(isWellFormed(atLimit), 'cap must not split a surrogate pair');
  assert.equal(splitGraphemes(atLimit).length, MAX_HOLIDAY_GREETING_LENGTH);
  assert.ok(atLimit.endsWith('🎄'));

  // All-emoji greeting: 64 emoji survive whole (128 UTF-16 units).
  const emoji = sanitizeHolidayGreeting('🎄'.repeat(80))!;
  assert.equal(splitGraphemes(emoji).length, MAX_HOLIDAY_GREETING_LENGTH);
  assert.ok(isWellFormed(emoji));

  // A long unspaced greeting splits into two well-formed lines.
  const lines = splitGreetingLines('🎄🎅⛄'.repeat(7));
  assert.equal(lines.length, 2);
  for (const l of lines) assert.ok(isWellFormed(l), `line "${l}" must be well-formed`);
  assert.equal(lines.join(''), '🎄🎅⛄'.repeat(7));

  // Combining marks stay attached to their base letter at the cap.
  const marked = sanitizeHolidayGreeting(`${'B'.repeat(63)}e\u0301x`)!;
  assert.ok(marked.endsWith('e\u0301'), 'combining acute stays with its base letter');
});
