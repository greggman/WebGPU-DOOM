// Automated unit tests verifying vanilla DOOM (linuxdoom-1.10) lighting parity:
//   - scalelight (walls & 3D sprites) 16x48 hyperbolic 1/z table
//   - zlight (floors & ceilings) 16x128 distance table
//   - N/S (+1) vs E/W (-1) vs diagonal (0) wall fake contrast & vertex encoding
//   - muzzle flash extralight (0, 1, 2) = +extralight lightnum (4 rows per step)
//
// Run: npm run test:lighting

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { FixedDiv, FRACUNIT } from '../src/m_fixed.js';
import {
  DISTMAP,
  LIGHTLEVELS,
  LIGHTSCALESHIFT,
  LIGHTSEGSHIFT,
  LIGHTZSHIFT,
  LIGHT_MOD_DIAG,
  LIGHT_MOD_EW,
  LIGHT_MOD_FLAT,
  LIGHT_MOD_NS,
  MAXLIGHTSCALE,
  MAXLIGHTZ,
  NUMCOLORMAPS,
  scaleLightRow,
  spriteLightRow,
  wallFakeContrast,
  worldLightRow,
  zLightRow,
} from '../src/lighting.js';
import { Wad } from '../src/wad.js';
import { loadMap } from '../src/map.js';
import { loadTextures } from '../src/textures.js';
import { buildLevelGeometry, vertexStride } from '../src/level.js';

const SCREENWIDTH = 320;
const PROJECTION = (SCREENWIDTH / 2) * FRACUNIT; // 160 * FRACUNIT (90 deg FOV, full screen)

/** Verbatim linuxdoom-1.10/r_main.c R_ExecuteSetViewSize scalelight[16][48]. */
function buildVanillaScaleLight(): number[][] {
  const table: number[][] = [];
  for (let i = 0; i < LIGHTLEVELS; i++) {
    const startmap = Math.trunc(((LIGHTLEVELS - 1 - i) * 2 * NUMCOLORMAPS) / LIGHTLEVELS);
    const row: number[] = [];
    for (let j = 0; j < MAXLIGHTSCALE; j++) {
      let level = startmap - Math.trunc(Math.trunc((j * SCREENWIDTH) / SCREENWIDTH) / DISTMAP);
      if (level < 0) level = 0;
      if (level >= NUMCOLORMAPS) level = NUMCOLORMAPS - 1;
      row.push(level);
    }
    table.push(row);
  }
  return table;
}

/** Verbatim linuxdoom-1.10/r_main.c R_InitLightTables zlight[16][128]. */
function buildVanillaZLight(): number[][] {
  const table: number[][] = [];
  for (let i = 0; i < LIGHTLEVELS; i++) {
    const startmap = Math.trunc(((LIGHTLEVELS - 1 - i) * 2 * NUMCOLORMAPS) / LIGHTLEVELS);
    const row: number[] = [];
    for (let j = 0; j < MAXLIGHTZ; j++) {
      let scale = FixedDiv(PROJECTION, (j + 1) << LIGHTZSHIFT);
      scale >>= LIGHTSCALESHIFT;
      let level = startmap - Math.trunc(scale / DISTMAP);
      if (level < 0) level = 0;
      if (level >= NUMCOLORMAPS) level = NUMCOLORMAPS - 1;
      row.push(level);
    }
    table.push(row);
  }
  return table;
}

const vanillaScaleLight = buildVanillaScaleLight();
const vanillaZLight = buildVanillaZLight();

let checks = 0;

// 1. Exhaustive scalelight parity across lightLevel 0..255, depths 16..2048 (+ edges),
//    fakeContrast {-1, 0, +1}, extralight {0, 1, 2}.
{
  const depths = [
    1, 8, 16, 24, 32, 48, 54, 55, 64, 80, 96, 100, 128, 160, 192,
    256, 320, 384, 512, 640, 768, 1024, 1280, 1536, 2048, 2560, 2561, 4096,
  ];
  for (let lightLevel = 0; lightLevel <= 255; lightLevel++) {
    for (const extralight of [0, 1, 2]) {
      for (const contrast of [LIGHT_MOD_EW, LIGHT_MOD_DIAG, LIGHT_MOD_NS]) {
        // r_segs.c R_StoreWallRange lightnum calculation & clamping
        let lightnum = (lightLevel >> LIGHTSEGSHIFT) + extralight + contrast;
        if (lightnum < 0) lightnum = 0;
        else if (lightnum >= LIGHTLEVELS) lightnum = LIGHTLEVELS - 1;

        for (const depth of depths) {
          const xscale = FixedDiv(PROJECTION, depth * FRACUNIT);
          let j = xscale >> LIGHTSCALESHIFT;
          if (j < 0) j = 0;
          if (j >= MAXLIGHTSCALE) j = MAXLIGHTSCALE - 1;
          const expected = vanillaScaleLight[lightnum][j];

          assert.equal(
            scaleLightRow(lightLevel, depth, extralight, contrast),
            expected,
            `scalelight mismatch L=${lightLevel} d=${depth} extra=${extralight} fc=${contrast}`,
          );
          assert.equal(
            worldLightRow(lightLevel, depth, contrast, extralight),
            expected,
            `worldLightRow(wall) mismatch L=${lightLevel} d=${depth} extra=${extralight} fc=${contrast}`,
          );
          checks++;
        }
      }
    }
  }
}

// 2. Exhaustive zlight parity across lightLevel 0..255, all 128 depth buckets (0..2048 + 4096),
//    and extralight {0, 1, 2}.
{
  const depths = [0, 1, 8, 15];
  for (let bucket = 1; bucket <= 128; bucket++) depths.push(bucket * 16);
  depths.push(2047, 2048, 4096);

  for (let lightLevel = 0; lightLevel <= 255; lightLevel++) {
    for (const extralight of [0, 1, 2]) {
      // r_plane.c R_DrawPlanes lightnum calculation & clamping
      let lightnum = (lightLevel >> LIGHTSEGSHIFT) + extralight;
      if (lightnum < 0) lightnum = 0;
      else if (lightnum >= LIGHTLEVELS) lightnum = LIGHTLEVELS - 1;

      for (const depth of depths) {
        let j = (depth * FRACUNIT) >> LIGHTZSHIFT;
        if (j < 0) j = 0;
        if (j >= MAXLIGHTZ) j = MAXLIGHTZ - 1;
        const expected = vanillaZLight[lightnum][j];

        assert.equal(
          zLightRow(lightLevel, depth, extralight),
          expected,
          `zlight mismatch L=${lightLevel} d=${depth} extra=${extralight}`,
        );
        assert.equal(
          worldLightRow(lightLevel, depth, LIGHT_MOD_FLAT, extralight),
          expected,
          `worldLightRow(flat) mismatch L=${lightLevel} d=${depth} extra=${extralight}`,
        );
        checks++;
      }
    }
  }
}

// 3. Dark-room close-range headlamp & steep falloff checks (fixes pitch-black E1M2 dark rooms)
{
  // Sector lightLevel 64 (lightnum = 4, startMap = 44):
  // Old linear approx gave 44 - 12 = 32 -> 31 (pitch black even at point blank!).
  // Vanilla brightens walls by 23 rows close-up -> row 21, receding to 31 by depth ~100.
  assert.equal(scaleLightRow(64, 32, 0, 0), 21);
  assert.equal(scaleLightRow(64, 54, 0, 0), 21);
  assert.equal(scaleLightRow(64, 80, 0, 0), 28);
  assert.equal(scaleLightRow(64, 128, 0, 0), 31);
  // Floors brighten cleanly right at the player's feet via zlight (even at lightLevel 0!):
  assert.equal(zLightRow(64, 8, 0), 0);
  assert.equal(zLightRow(64, 16, 0), 4);
  assert.equal(zLightRow(64, 32, 0), 18);
  assert.equal(zLightRow(64, 128, 0), 31);
  assert.equal(zLightRow(0, 8, 0), 0);
  assert.equal(zLightRow(0, 16, 0), 20);
  assert.equal(scaleLightRow(0, 16, 0, 0), 31);
  checks += 11;
}

// 4. Fake contrast orientation, clamping order, and 8-row perpendicular delta
{
  assert.equal(wallFakeContrast(0, 100, 256, 100), LIGHT_MOD_EW);   // East-West -> -1
  assert.equal(wallFakeContrast(100, 0, 100, 256), LIGHT_MOD_NS);   // North-South -> +1
  assert.equal(wallFakeContrast(0, 0, 128, 128), LIGHT_MOD_DIAG);   // Diagonal -> 0

  // At lightLevel 144 (lightnum 9), depth 256 (j=10, brighten=5):
  //   diag: (15 - 9)*4 - 5 = 19
  //   E-W:  (15 - 8)*4 - 5 = 23 (+4 darker)
  //   N-S:  (15 - 10)*4 - 5 = 15 (-4 brighter)
  assert.equal(scaleLightRow(144, 256, 0, LIGHT_MOD_DIAG), 19);
  assert.equal(scaleLightRow(144, 256, 0, LIGHT_MOD_EW), 23);
  assert.equal(scaleLightRow(144, 256, 0, LIGHT_MOD_NS), 15);
  assert.equal(scaleLightRow(144, 256, 0, LIGHT_MOD_EW) - scaleLightRow(144, 256, 0, LIGHT_MOD_NS), 8);

  // Clamping order matches r_segs.c: lightnum = clamp((L >> 4) + extralight + contrast, 0, 15).
  // L=255 (15), E-W (-1), extralight=1 -> 15 - 1 + 1 = 15 (NOT clamp(15+1)-1 = 14!)
  assert.equal(scaleLightRow(255, 512, 1, LIGHT_MOD_EW), 0);
  // L=255 (15), E-W (-1), extralight=0 -> lightnum=14, startMap=4, depth=512 (j=5, brighten=2) -> row 2
  assert.equal(scaleLightRow(255, 512, 0, LIGHT_MOD_EW), 2);
  // L=0 (0), E-W (-1), extralight=1 -> 0 - 1 + 1 = 0 -> startMap=60
  assert.equal(scaleLightRow(0, 32, 1, LIGHT_MOD_EW), 31);
  // L=0 (0), N-S (+1), extralight=0 -> lightnum=1, startMap=56, depth=32 (brighten=23) -> 33 -> 31
  assert.equal(scaleLightRow(0, 32, 0, LIGHT_MOD_NS), 31);
  // L=32 (2), N-S (+1), extralight=0 -> lightnum=3, startMap=48, depth=32 (brighten=23) -> 25
  assert.equal(scaleLightRow(32, 32, 0, LIGHT_MOD_NS), 25);
  checks += 12;
}

// 5. Muzzle flash extralight calibration (4 colormap rows per extralight step, NOT 8!)
{
  // Walls: lightLevel=128 (lightnum=8, startMap=28), depth=256 (j=10, brighten=5)
  assert.equal(scaleLightRow(128, 256, 0, 0), 23);
  assert.equal(scaleLightRow(128, 256, 1, 0), 19); // -4 rows (A_Light1)
  assert.equal(scaleLightRow(128, 256, 2, 0), 15); // -8 rows (A_Light2)

  // Flats: lightLevel=128 (lightnum=8, startMap=28), depth=256 (j=16, brighten=floor(80/17)=4)
  assert.equal(zLightRow(128, 256, 0), 24);
  assert.equal(zLightRow(128, 256, 1), 20); // -4 rows
  assert.equal(zLightRow(128, 256, 2), 16); // -8 rows

  // Sprites: lightIdx=8, depth=256 (j=10, brighten=5)
  assert.equal(spriteLightRow(8, 256, 0), 23);
  assert.equal(spriteLightRow(8, 256, 1), 19); // -4 rows
  assert.equal(spriteLightRow(8, 256, 2), 15); // -8 rows
  // Fullbright sprite & fixedMap overrides (invuln 32, light-amp 1)
  assert.equal(spriteLightRow(-1, 512, 0, -1), 0);
  assert.equal(spriteLightRow(-1, 512, 0, 32), 32);
  assert.equal(spriteLightRow(8, 256, 2, 1), 1);
  assert.equal(worldLightRow(64, 512, LIGHT_MOD_EW, 0, 32), 32);
  assert.equal(worldLightRow(64, 512, LIGHT_MOD_FLAT, 0, 1), 1);
  checks += 14;
}

// 6. Verify buildLevelGeometry encodes vertexStride and lightMod consistently on real WAD levels
{
  const buf = readFileSync('./doom1.wad');
  const wad = new Wad(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
  const wallTex = loadTextures(wad);

  assert.equal(vertexStride(false), 32);
  assert.equal(vertexStride(true), 36);

  for (const mapName of ['E1M1', 'E1M2']) {
    for (const surfaceMeta of [false, true]) {
      const map = loadMap(wad, mapName);
      const geo = buildLevelGeometry(wad, map, wallTex, surfaceMeta);
      const F = vertexStride(surfaceMeta) / 4;
      assert.equal(geo.vertices.length, geo.count * F);
      assert.equal(geo.count % 3, 0);

      let flats = 0, ew = 0, ns = 0, diag = 0;
      for (let i = 0; i < geo.count; i += 3) {
        const m0 = geo.vertices[i * F + 7];
        const m1 = geo.vertices[(i + 1) * F + 7];
        const m2 = geo.vertices[(i + 2) * F + 7];
        // Every triangle has uniform lightMod across its 3 vertices
        assert.equal(m0, m1);
        assert.equal(m1, m2);

        const x0 = geo.vertices[i * F + 0], y0 = geo.vertices[i * F + 1], z0 = geo.vertices[i * F + 2];
        const x1 = geo.vertices[(i + 1) * F + 0], y1 = geo.vertices[(i + 1) * F + 1], z1 = geo.vertices[(i + 1) * F + 2];
        const x2 = geo.vertices[(i + 2) * F + 0], y2 = geo.vertices[(i + 2) * F + 1], z2 = geo.vertices[(i + 2) * F + 2];

        if (m0 === LIGHT_MOD_FLAT) {
          // Flats are horizontal (all 3 vertices share world Y = height)
          assert.equal(y0, y1);
          assert.equal(y1, y2);
          flats++;
        } else if (m0 === LIGHT_MOD_EW) {
          // E-W wall: constant map Y => constant world Z
          assert.equal(z0, z1);
          assert.equal(z1, z2);
          ew++;
        } else if (m0 === LIGHT_MOD_NS) {
          // N-S wall: constant map X => constant world X
          assert.equal(x0, x1);
          assert.equal(x1, x2);
          ns++;
        } else if (m0 === LIGHT_MOD_DIAG) {
          // Diagonal wall: neither constant X nor constant Z
          assert.ok(!(x0 === x1 && x1 === x2), 'diagonal wall should not have constant X');
          assert.ok(!(z0 === z1 && z1 === z2), 'diagonal wall should not have constant Z');
          diag++;
        } else {
          assert.fail(`unexpected lightMod value: ${m0}`);
        }
      }
      assert.ok(flats > 100 && ew > 50 && ns > 50 && diag > 10,
        `${mapName} (meta=${surfaceMeta}): expected all 4 surface lightMod kinds, got flats=${flats} ew=${ew} ns=${ns} diag=${diag}`);
      checks++;
    }
  }
}

console.log(`PASS: all ${checks.toLocaleString()} vanilla DOOM lighting parity assertions succeeded.`);
