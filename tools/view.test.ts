import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  computePaletteRow,
  computeViewportLayout,
  computeStatusBarSidePanels,
  computePspriteRenderParams,
  clipHudQuad,
  computeSkyTexelY,
  CRT_PIXEL_ASPECT,
  STBAR_Y,
  VIRT_W,
  VIRT_H,
} from '../src/view.js';
import { buildStatusBar } from '../src/st_stuff.js';
import {
  STBAR_SIDE_NAME,
  STBAR_SIDE_WIDTH,
  STBAR_SIDE_HEIGHT,
  decodeStbarSideIndices,
  createStbarSidePatch,
} from '../src/stbar_side.js';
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

test('computeStatusBarSidePanels covers [0, stbarLeft] and [stbarRight, width] with zero gaps across widescreen aspect ratios', () => {
  // 4:3 and narrow/portrait viewports emit zero side panels
  for (const [w, h] of [[800, 600], [1024, 768], [600, 800]] as const) {
    const lay = computeViewportLayout(w, h, true);
    assert.deepEqual(
      computeStatusBarSidePanels(lay.hudScaleX, true, STBAR_SIDE_WIDTH, STBAR_SIDE_HEIGHT),
      [],
      `${w}x${h} should emit 0 side panels`,
    );
  }

  // Hidden status bar suppresses all side panels even on widescreen
  const layWide = computeViewportLayout(1920, 1080, false);
  assert.deepEqual(
    computeStatusBarSidePanels(layWide.hudScaleX, false, STBAR_SIDE_WIDTH, STBAR_SIDE_HEIGHT),
    [],
  );

  // Widescreen & ultrawide & odd widths: 16:10, 16:9, 21:9, 32:9, odd/fractional
  for (const [w, h] of [
    [1440, 900],
    [1280, 720],
    [1920, 1080],
    [1680, 720],
    [2560, 1080],
    [3840, 1080],
    [801, 600],
    [1281, 721],
    [1366, 768],
  ] as const) {
    const lay = computeViewportLayout(w, h, true);
    const panels = computeStatusBarSidePanels(lay.hudScaleX, true, STBAR_SIDE_WIDTH, STBAR_SIDE_HEIGHT);
    const left = panels.filter((p) => p.side === 'left').sort((a, b) => a.x - b.x);
    const right = panels.filter((p) => p.side === 'right').sort((a, b) => a.x - b.x);
    assert.ok(left.length > 0 && right.length > 0, `${w}x${h} must emit left and right panels`);
    assert.equal(left.length, right.length);

    // Every panel sits flush on STBAR row (y = 168, h = 32)
    for (const p of panels) {
      assert.equal(p.y, STBAR_Y);
      assert.equal(p.w, STBAR_SIDE_WIDTH);
      assert.equal(p.h, STBAR_SIDE_HEIGHT);
    }

    // Left tiles connect contiguously and anchor flush at x = 0 (STBAR left edge)
    assert.equal(left[left.length - 1].x + left[left.length - 1].w, 0);
    for (let i = 1; i < left.length; i++) {
      assert.equal(left[i - 1].x + left[i - 1].w, left[i].x);
    }

    // Right tiles connect contiguously and anchor flush at x = 320 (STBAR right edge)
    assert.equal(right[0].x, VIRT_W);
    for (let i = 1; i < right.length; i++) {
      assert.equal(right[i - 1].x + right[i - 1].w, right[i].x);
    }

    // Outermost edges reach at or beyond NDC x = -1 and x = +1
    const toNdcX = (px: number) => (px / VIRT_W * 2 - 1) * lay.hudScaleX;
    assert.ok(toNdcX(left[0].x) <= -1.0, `${w}x${h}: left outer ndcX=${toNdcX(left[0].x)}`);
    assert.ok(toNdcX(right[right.length - 1].x + right[right.length - 1].w) >= 1.0,
      `${w}x${h}: right outer ndcX=${toNdcX(right[right.length - 1].x + right[right.length - 1].w)}`);
  }
});

test('buildStatusBar emits STBAR_SIDE quads inheriting paletteRow and SID_HUD only when wider than 4:3', () => {
  const mockPlayer = {
    readyWeapon: 1,
    ammo: [50, 0, 0, 0],
    maxAmmo: [200, 50, 50, 300],
    health: 100,
    armorPoints: 0,
    weaponOwned: [true, true, false, false, false, false, false, false, false],
    cards: [false, false, false, false, false, false],
    powers: [0, 0, 0, 0, 0, 0],
  } as Parameters<typeof buildStatusBar>[0];

  const quads43 = buildStatusBar(mockPlayer, 1);
  assert.equal(quads43.filter((q) => q.name === STBAR_SIDE_NAME).length, 0);
  assert.equal(quads43[0].name, 'STBAR');

  const lay169 = computeViewportLayout(1280, 720, true);
  const quads169 = buildStatusBar(mockPlayer, lay169.hudScaleX);
  const sideQuads = quads169.filter((q) => q.name === STBAR_SIDE_NAME);
  assert.equal(sideQuads.length, 2);
  const stbarIdx = quads169.findIndex((q) => q.name === 'STBAR');
  assert.ok(stbarIdx >= 2, 'side panels are emitted before STBAR');
  for (const sq of sideQuads) {
    assert.equal(sq.y, STBAR_Y);
    assert.equal(sq.cmapRow, undefined); // uses direct PLAYPAL paletteRow just like STBAR
    assert.equal(sq.fuzz, undefined);
    assert.equal(sq.sid, undefined);     // defaults to SID_HUD just like STBAR
  }
});

test('STBAR_SIDE 128x32 asset has valid PLAYPAL pure-grey indices, bevels, and seamless horizontal wrap', () => {
  assert.equal(STBAR_SIDE_WIDTH, 128);
  assert.equal(STBAR_SIDE_HEIGHT, 32);
  const indices = decodeStbarSideIndices();
  assert.equal(indices.length, STBAR_SIDE_WIDTH * STBAR_SIDE_HEIGHT);

  const patch = createStbarSidePatch();
  assert.equal(patch.width, 128);
  assert.equal(patch.height, 32);
  assert.equal(patch.leftOffset, 0);
  assert.equal(patch.topOffset, 0);
  assert.equal(patch.data.length, 128 * 32 * 2);
  for (let i = 0; i < indices.length; i++) {
    assert.equal(patch.data[i * 2], indices[i]);
    assert.equal(patch.data[i * 2 + 1], 255); // 100% opaque
  }

  // Verify against real doom1.wad PLAYPAL: pure greyscale ramp, bright top bevel, dark bottom bevel, seamless wrap
  const wadBytes = fs.readFileSync('doom1.wad');
  const wad = new Wad(wadBytes.buffer.slice(wadBytes.byteOffset, wadBytes.byteOffset + wadBytes.byteLength));
  const playpal = wad.lump('PLAYPAL');
  const lum = (p: number) => 0.299 * playpal[p * 3] + 0.587 * playpal[p * 3 + 1] + 0.114 * playpal[p * 3 + 2];

  const unique = new Set<number>();
  for (let i = 0; i < indices.length; i++) {
    const p = indices[i];
    unique.add(p);
    assert.equal(playpal[p * 3], playpal[p * 3 + 1], `palette index ${p} must be pure grey`);
    assert.equal(playpal[p * 3 + 1], playpal[p * 3 + 2], `palette index ${p} must be pure grey`);
  }
  assert.ok(unique.size >= 10, `expected rich stone palette variation, got ${unique.size} indices`);

  const rowMean = (y: number) => {
    let s = 0;
    for (let x = 0; x < STBAR_SIDE_WIDTH; x++) s += lum(indices[y * STBAR_SIDE_WIDTH + x]);
    return s / STBAR_SIDE_WIDTH;
  };
  const topMean = rowMean(0);
  const midMean = rowMean(15);
  const botMean = rowMean(31);
  assert.ok(topMean > midMean + 15, `expected bright top bevel (top=${topMean}, mid=${midMean})`);
  assert.ok(botMean < midMean - 20, `expected dark bottom bevel (bot=${botMean}, mid=${midMean})`);

  let wrapDeltaSum = 0;
  for (let y = 0; y < STBAR_SIDE_HEIGHT; y++) {
    const lLeft = lum(indices[y * STBAR_SIDE_WIDTH]);
    const lRight = lum(indices[y * STBAR_SIDE_WIDTH + STBAR_SIDE_WIDTH - 1]);
    wrapDeltaSum += Math.abs(lRight - lLeft);
  }
  const meanWrapDelta = wrapDeltaSum / STBAR_SIDE_HEIGHT;
  assert.ok(meanWrapDelta <= 14, `expected seamless wrap delta <= 14, got ${meanWrapDelta.toFixed(2)}`);
});
