import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  computePaletteRow,
  computeViewportLayout,
  computePspriteRenderParams,
  clipHudQuad,
  computeSkyTexelY,
  CRT_PIXEL_ASPECT,
  STBAR_Y,
  VIRT_H,
} from '../src/view.js';
import { perspective, perspectiveGL, perspectiveTan, perspectiveTanGL } from '../src/mat4.js';
import { skyTextureName, buildLevelGeometry } from '../src/level.js';
import { Wad } from '../src/wad.js';
import { loadMap } from '../src/map.js';
import { loadTextures } from '../src/textures.js';
import { S, states } from '../src/info.js';
import { FRACUNIT } from '../src/m_fixed.js';

function transformClip(m: Float32Array, x: number, y: number, z: number): [number, number, number, number] {
  const cx = m[0] * x + m[4] * y + m[8] * z + m[12];
  const cy = m[1] * x + m[5] * y + m[9] * z + m[13];
  const cz = m[2] * x + m[6] * y + m[10] * z + m[14];
  const cw = m[3] * x + m[7] * y + m[11] * z + m[15];
  return [cx, cy, cz, cw];
}

test('computePaletteRow matches vanilla ST_doPaletteStuff pain/bonus/berserk/radsuit', () => {
  const mk = (damageCount = 0, bonusCount = 0, powers = [0, 0, 0, 0, 0, 0]) =>
    computePaletteRow({ damageCount, bonusCount, powers });

  // Normal state
  assert.equal(mk(), 0);

  // Pain rows: STARTREDPALS = 1 -> rows 2..8 (row 1 unused in vanilla)
  assert.equal(mk(1), 2);
  assert.equal(mk(8), 2);
  assert.equal(mk(9), 3);
  assert.equal(mk(16), 3);
  assert.equal(mk(56), 8);
  assert.equal(mk(100), 8);

  // Bonus pickup rows: STARTBONUSPALS = 9 -> rows 10..12 (row 9 unused in vanilla)
  assert.equal(mk(0, 1), 10);
  assert.equal(mk(0, 6), 10);
  assert.equal(mk(0, 9), 11);
  assert.equal(mk(0, 17), 12);
  assert.equal(mk(0, 50), 12);

  // Berserk red tint & ~22s fade: bzc = 12 - (powers[1] >> 6)
  assert.equal(mk(0, 0, [0, 1, 0, 0, 0, 0]), 3);     // bzc = 12 -> (19>>3)+1 = 3
  assert.equal(mk(0, 0, [0, 64, 0, 0, 0, 0]), 3);    // bzc = 11 -> 3
  assert.equal(mk(0, 0, [0, 256, 0, 0, 0, 0]), 2);   // bzc = 8  -> 2
  assert.equal(mk(0, 0, [0, 704, 0, 0, 0, 0]), 2);   // bzc = 1  -> 2
  assert.equal(mk(0, 0, [0, 768, 0, 0, 0, 0]), 0);   // bzc = 0  -> faded out (~21.9s)
  assert.equal(mk(0, 0, [0, 2000, 0, 0, 0, 0]), 0);  // stays faded out
  // Higher pain overrides Berserk
  assert.equal(mk(40, 0, [0, 1, 0, 0, 0, 0]), 6);    // cnt = 40 -> (47>>3)+1 = 6

  // Radsuit green (row 13) + 128-tic expiry flicker
  assert.equal(mk(0, 0, [0, 0, 0, 2100, 0, 0]), 13);
  assert.equal(mk(0, 0, [0, 0, 0, 129, 0, 0]), 13);
  assert.equal(mk(0, 0, [0, 0, 0, 128, 0, 0]), 0);   // bit 3 = 0 -> blink off
  assert.equal(mk(0, 0, [0, 0, 0, 120, 0, 0]), 13);  // bit 3 = 1 -> blink on
  assert.equal(mk(0, 0, [0, 0, 0, 16, 0, 0]), 0);
  assert.equal(mk(0, 0, [0, 0, 0, 8, 0, 0]), 13);
  assert.equal(mk(0, 0, [0, 0, 0, 7, 0, 0]), 0);
  assert.equal(mk(0, 0, [0, 0, 0, 0, 0, 0]), 0);

  // Precedence: pain/berserk > bonus > radsuit
  assert.equal(mk(10, 6, [0, 0, 0, 500, 0, 0]), 3);
  assert.equal(mk(0, 6, [0, 0, 0, 500, 0, 0]), 10);
});

test('WebGPU [0,1] vs WebGL2 [-1,1] perspective clip-Z and 1.2x CRT aspect', () => {
  const near = 8;
  const far = 20000;
  const gpuP = perspective(Math.PI / 2, 4 / 3, near, far);
  const glP = perspectiveGL(Math.PI / 2, 4 / 3, near, far);

  // Near plane maps to 0 in WebGPU and -1 in WebGL2
  const [, , gzNear, gwNear] = transformClip(gpuP, 0, 0, -near);
  const [, , lzNear, lwNear] = transformClip(glP, 0, 0, -near);
  assert.ok(Math.abs(gzNear / gwNear - 0) < 1e-6);
  assert.ok(Math.abs(lzNear / lwNear - (-1)) < 1e-6);

  // Far plane maps to 1 in both
  const [, , gzFar, gwFar] = transformClip(gpuP, 0, 0, -far);
  const [, , lzFar, lwFar] = transformClip(glP, 0, 0, -far);
  assert.ok(Math.abs(gzFar / gwFar - 1) < 1e-6);
  assert.ok(Math.abs(lzFar / lwFar - 1) < 1e-6);

  // Depth d=4 (closer than near=8) must be clipped (< -1) in WebGL2, not accepted at -1
  const [, , lz4, lw4] = transformClip(glP, 0, 0, -4);
  assert.ok(lz4 / lw4 < -1.0, `expected d=4 to clip in WebGL2, got ${lz4 / lw4}`);

  // 1.2x CRT pixel aspect ratio: 64x64 world square projects 1.2x taller in screen pixels than wide
  for (const [w, h] of [[800, 600], [1280, 720], [600, 800]] as const) {
    for (const statusBar of [true, false]) {
      const lay = computeViewportLayout(w, h, statusBar);
      for (const p of [
        perspectiveTan(lay.tanHalfX, lay.tanHalfY, near, far),
        perspectiveTanGL(lay.tanHalfX, lay.tanHalfY, near, far),
      ]) {
        const [cx, cy, , cw] = transformClip(p, 64, 64, -256);
        const pxW = (cx / cw) * (lay.vpW * 0.5);
        const pxH = (cy / cw) * (lay.vpH * 0.5);
        assert.ok(Math.abs(pxH / pxW - CRT_PIXEL_ASPECT) < 1e-5,
          `${w}x${h} sb=${statusBar}: expected ratio 1.2, got ${pxH / pxW}`);
      }
    }
  }
});

test('computeViewportLayout frames 0..168 viewport and centered 4:3 HUD without stretch', () => {
  // 4:3 with status bar
  const lay43 = computeViewportLayout(800, 600, true);
  assert.equal(lay43.vpX, 0);
  assert.equal(lay43.vpY, 0);
  assert.equal(lay43.vpW, 800);
  assert.equal(lay43.vpH, 504); // 600 * 168/200
  assert.ok(Math.abs(lay43.tanHalfY - 0.525) < 1e-6);
  assert.ok(Math.abs(lay43.tanHalfX - 1.0) < 1e-6); // exact 90 deg HFOV
  assert.ok(Math.abs(lay43.hudScaleX - 1.0) < 1e-6);
  assert.ok(Math.abs(lay43.hudScaleY - 1.0) < 1e-6);

  // 16:9 widescreen with status bar: Hor+ 3D + centered 4:3 HUD (960/1280 = 0.75)
  const lay169 = computeViewportLayout(1280, 720, true);
  assert.equal(lay169.vpW, 1280);
  assert.equal(lay169.vpH, Math.round(720 * 168 / 200));
  assert.ok(Math.abs(lay169.hudScaleX - 0.75) < 1e-6);
  assert.ok(Math.abs(lay169.hudScaleY - 1.0) < 1e-6);
  assert.ok(Math.abs(lay169.tanHalfY - 0.525) < 1e-6);
  assert.ok(lay169.tanHalfX > 1.32 && lay169.tanHalfX < 1.34);

  // Fullscreen (statusBarVisible = false)
  const layFull = computeViewportLayout(800, 600, false);
  assert.equal(layFull.vpH, 600);
  assert.ok(Math.abs(layFull.tanHalfY - 0.625) < 1e-6);
  assert.ok(Math.abs(layFull.tanHalfX - 1.0) < 1e-6);

  // Narrow portrait window stays within canvas bounds and keeps 90 deg HFOV
  const layPort = computeViewportLayout(600, 800, true);
  assert.ok(layPort.vpY >= 0 && layPort.vpY + layPort.vpH <= 800);
  assert.ok(Math.abs(layPort.hudScaleX - 1.0) < 1e-6);
  assert.ok(Math.abs(layPort.hudScaleY - 450 / 800) < 1e-6);
  assert.ok(Math.abs(layPort.tanHalfX - 1.0) < 1e-3);
});

test('computePspriteRenderParams & clipHudQuad enforce -16 offset, STBAR clip, lighting, invuln & fuzz', () => {
  const mkPlayer = (lightLevel: number, extraLight = 0, invis = 0) => ({
    extraLight,
    powers: [0, 0, invis, 0, 0, 0],
    mo: { sector: { lightLevel } },
  });

  // Status bar visible: -16 offset, clipBottom = 168
  const pspReady = { state: S.S_PISTOL, sx: FRACUNIT, sy: 32 * FRACUNIT };
  const prBar = computePspriteRenderParams(mkPlayer(144), pspReady, true, -1);
  assert.equal(prBar.y, 16); // 32 - 16
  assert.equal(prBar.clipBottom, STBAR_Y);
  assert.equal(prBar.cmapRow, 1); // E1M1 start (light=144 -> lightNum=9 -> (15-9)*4 - 23 = 1)
  assert.equal(prBar.fuzz, false);

  // Verify PISGA0 (h=62, topOffset=-106) and PUNGA0 (h=42, topOffset=-126) clip cleanly at y=168
  const pistolClip = clipHudQuad(1 - (-126), prBar.y - (-106), 57, 62, prBar.clipBottom);
  assert.ok(pistolClip);
  assert.equal(pistolClip.y, 122);
  assert.equal(pistolClip.h, 46); // 122..168 cleanly above STBAR
  assert.ok(Math.abs(pistolClip.vMax - 46 / 62) < 1e-6);

  // PUNGA0 even at max running bob (sy = 32 + 16 = 48) stays visible above STBAR!
  const pspBob = { state: S.S_PUNCH, sx: FRACUNIT, sy: 48 * FRACUNIT };
  const prBob = computePspriteRenderParams(mkPlayer(144), pspBob, true, -1);
  const fistClip = clipHudQuad(1 - (-151), prBob.y - (-126), 113, 42, prBob.clipBottom);
  assert.ok(fistClip);
  assert.equal(fistClip.y, 158);
  assert.equal(fistClip.h, 10); // 158..168 visible instead of buried behind STBAR!

  // Status bar hidden: offset = 0, clipBottom = 200
  const prFull = computePspriteRenderParams(mkPlayer(144), pspReady, false, -1);
  assert.equal(prFull.y, 32);
  assert.equal(prFull.clipBottom, VIRT_H);

  // Sector shading + extraLight
  assert.equal(computePspriteRenderParams(mkPlayer(255), pspReady, true, -1).cmapRow, 0);
  assert.equal(computePspriteRenderParams(mkPlayer(112), pspReady, true, -1).cmapRow, 9);
  assert.equal(computePspriteRenderParams(mkPlayer(96), pspReady, true, -1).cmapRow, 13);
  assert.equal(computePspriteRenderParams(mkPlayer(0), pspReady, true, -1).cmapRow, 31);
  assert.equal(computePspriteRenderParams(mkPlayer(112, 2), pspReady, true, -1).cmapRow, 1);

  // Fullbright muzzle flash -> row 0 even in pitch black sector
  assert.equal(states[S.S_PISTOLFLASH].fullbright, true);
  const pspFlash = { state: S.S_PISTOLFLASH, sx: FRACUNIT, sy: 32 * FRACUNIT };
  assert.equal(computePspriteRenderParams(mkPlayer(0), pspFlash, true, -1).cmapRow, 0);

  // fixedMap overrides both sector light and fullbright (Invuln = 32, Light-Amp = 1)
  assert.equal(computePspriteRenderParams(mkPlayer(255), pspReady, true, 32).cmapRow, 32);
  assert.equal(computePspriteRenderParams(mkPlayer(0), pspFlash, true, 32).cmapRow, 32);
  assert.equal(computePspriteRenderParams(mkPlayer(0), pspReady, true, 1).cmapRow, 1);

  // Partial Invisibility fuzz + 128-tic expiry flicker warning
  assert.equal(computePspriteRenderParams(mkPlayer(144, 0, 500), pspReady, true, -1).fuzz, true);
  assert.equal(computePspriteRenderParams(mkPlayer(144, 0, 129), pspReady, true, -1).fuzz, true);
  assert.equal(computePspriteRenderParams(mkPlayer(144, 0, 128), pspReady, true, -1).fuzz, false);
  assert.equal(computePspriteRenderParams(mkPlayer(144, 0, 120), pspReady, true, -1).fuzz, true);
  assert.equal(computePspriteRenderParams(mkPlayer(144, 0, 8), pspReady, true, -1).fuzz, true);
  assert.equal(computePspriteRenderParams(mkPlayer(144, 0, 7), pspReady, true, -1).fuzz, false);
  assert.equal(computePspriteRenderParams(mkPlayer(144, 0, 0), pspReady, true, -1).fuzz, false);
});

test('sky vertical row mapping, texel.y clamping, Doom II sky names & E1M1 sky occlusion polygons', () => {
  // Flat linear mapping: horizon -> row 100, fullscreen top -> row 0, status-bar top -> row 16
  assert.equal(computeSkyTexelY(0, 0.525, 0, 128), 100);
  assert.equal(computeSkyTexelY(0, 0.625, 0, 128), 100);
  assert.equal(computeSkyTexelY(1, 0.625, 0, 128), 0);
  assert.equal(computeSkyTexelY(1, 0.525, 0, 128), 16);
  // v = 1.0 / below horizon MUST clamp to size.y - 1 (127), never 128!
  assert.equal(computeSkyTexelY(-1, 0.625, 0, 128), 127);
  assert.equal(computeSkyTexelY(-1, 0.525, 0, 128), 127);
  assert.equal(computeSkyTexelY(-0.5, 0.625, -0.5, 128), 127);
  // Upward freecam pitch clamps at 0
  assert.equal(computeSkyTexelY(1, 0.625, 0.8, 128), 0);

  // Doom 1 & Doom II sky texture selection
  assert.equal(skyTextureName('E1M1'), 'SKY1');
  assert.equal(skyTextureName('E2M8'), 'SKY2');
  assert.equal(skyTextureName('E3M9'), 'SKY3');
  assert.equal(skyTextureName('E4M1'), 'SKY4');
  assert.equal(skyTextureName('MAP01'), 'SKY1');
  assert.equal(skyTextureName('MAP11'), 'SKY1');
  assert.equal(skyTextureName('MAP12'), 'SKY2');
  assert.equal(skyTextureName('MAP20'), 'SKY2');
  assert.equal(skyTextureName('MAP21'), 'SKY3');
  assert.equal(skyTextureName('MAP32'), 'SKY3');

  // Real doom1.wad E1M1 geometry emits depth-tested sky occlusion polygons
  const wadBytes = fs.readFileSync('doom1.wad');
  const wad = new Wad(wadBytes.buffer.slice(wadBytes.byteOffset, wadBytes.byteOffset + wadBytes.byteLength));
  const map = loadMap(wad, 'E1M1');
  const wallTex = loadTextures(wad);
  const geo = buildLevelGeometry(wad, map, wallTex, false);
  assert.ok(geo.skyCount > 0, 'E1M1 must emit sky occlusion polygons');
  assert.equal(geo.skyCount % 3, 0);
  // Check horizontal sky ceiling triangles have downward CCW normals (0, -1, 0)
  // (ignoring near-collinear T-junction slivers with |ny| < 1 sq unit from float32 welding).
  let ceilTris = 0;
  for (let i = 0; i < geo.skyCount; i += 3) {
    const o = i * 3;
    const ax = geo.skyVertices[o], ay = geo.skyVertices[o + 1], az = geo.skyVertices[o + 2];
    const bx = geo.skyVertices[o + 3], by = geo.skyVertices[o + 4], bz = geo.skyVertices[o + 5];
    const cx = geo.skyVertices[o + 6], cy = geo.skyVertices[o + 7], cz = geo.skyVertices[o + 8];
    if (ay === by && by === cy) {
      const e1x = bx - ax, e1z = bz - az;
      const e2x = cx - ax, e2z = cz - az;
      const ny = e1z * e2x - e1x * e2z;
      if (Math.abs(ny) < 1) continue;
      assert.ok(ny < 0, `expected horizontal sky ceiling normal Y < 0, got ${ny}`);
      ceilTris++;
    }
  }
  assert.ok(ceilTris > 50, `expected horizontal F_SKY1 ceiling triangles in E1M1, got ${ceilTris}`);
});
