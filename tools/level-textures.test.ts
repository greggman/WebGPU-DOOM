// Automated parity tests for level geometry & world textures:
//   1. SW1*/SW2* switch partner pre-registration (no NaN/Layer-0 corruption on flip)
//   2. Separate flat vs wall texture namespaces (STEP1/STEP2 flat/wall collision)
//   3. North-South floor & ceiling flat UV orientation (v = -map_y / 64)
//   4. Linedef special 48 scrolling walls (+1 px/tic left at 35Hz)
//   5. Dynamic floorPic/ceilingPic sync & sub-unit sector heights (rising bridges/stairs)
//   6. Two-sided midtexture rowOffset clamping, skyBothSides lower pegging & fract clamp

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wad } from '../src/wad.js';
import { loadMap, ML_TWOSIDED, ML_DONTPEGBOTTOM, type DoomMap } from '../src/map.js';
import { loadTextures, type Texture } from '../src/textures.js';
import { buildLevelGeometry, syncMapSectors, vertexStride } from '../src/level.js';
import { G_LoadLevel } from '../src/g_level.js';
import { P_Ticker } from '../src/p_ticker.js';
import { P_InitSwitchList, P_ChangeSwitchTexture, P_UpdateButtons } from '../src/p_switch.js';
import { P_UseSpecialLine, P_ConsumeScrollDirty } from '../src/p_spec.js';
import { EV_BuildStairs, StairType } from '../src/p_floor.js';
import { initSpriteDefs } from '../src/sprites.js';
import { spriteTextures } from '../src/things.js';
import { SURF_WALL_MIDDLE, SURF_WALL_LOWER, SPC_SWITCH } from '../src/surfaceid.js';

const wadBuf = readFileSync('./doom1.wad');
const wad = new Wad(wadBuf.buffer.slice(wadBuf.byteOffset, wadBuf.byteOffset + wadBuf.byteLength) as ArrayBuffer);
const wallTex = loadTextures(wad);
const sprTex = spriteTextures(wad, initSpriteDefs(wad));

/** Unpack vertices from a LevelGeometry into easy-to-inspect records. */
function readVerts(geo: ReturnType<typeof buildLevelGeometry>, surfaceMeta = false) {
  const F = vertexStride(surfaceMeta) / 4;
  const out: { x: number; y: number; z: number; u: number; v: number; sector: number; layer: number; meta: number }[] = [];
  for (let i = 0; i < geo.count; i++) {
    const o = i * F;
    out.push({
      x: geo.vertices[o],
      y: geo.vertices[o + 1],
      z: geo.vertices[o + 2],
      u: geo.vertices[o + 3],
      v: geo.vertices[o + 4],
      sector: geo.vertices[o + 5],
      layer: geo.vertices[o + 6],
      meta: surfaceMeta ? geo.vertices[o + 8] : 0,
    });
  }
  return out;
}

describe('Level textures & world geometry parity', () => {
  it('1. pre-registers all SW1*/SW2* switch partners across E1M1-E1M9 and preserves valid layers on flip', () => {
    const names = new Set(wallTex.keys());
    for (let m = 1; m <= 9; m++) {
      const mapName = `E1M${m}`;
      for (const surfaceMeta of [false, true]) {
        const level = G_LoadLevel(wad, mapName);
        const geo0 = buildLevelGeometry(wad, level.map, wallTex, surfaceMeta);
        P_InitSwitchList(names, level.map.sideDefs);

        // Total layers (world + sprites) stay within WebGPU backend's 600-layer budget.
        assert.ok(
          geo0.textures.length + sprTex.length <= 600,
          `${mapName}: layer count ${geo0.textures.length + sprTex.length} exceeds 600`,
        );

        // Find every switch sidedef on this map and flip it.
        const expectedPartner = new Map<number, string>(); // sideNum -> partner name
        for (const line of level.sim.lines) {
          const s0 = level.map.sideDefs[line.sideNum[0]];
          if (!s0) continue;
          for (const slot of ['topTexture', 'midTexture', 'bottomTexture'] as const) {
            const cur = s0[slot];
            const partner = cur.startsWith('SW1') ? 'SW2' + cur.slice(3)
              : cur.startsWith('SW2') ? 'SW1' + cur.slice(3)
              : null;
            if (partner && wallTex.has(partner)) {
              expectedPartner.set(line.sideNum[0], partner);
              P_ChangeSwitchTexture(line, false, line.special);
              break;
            }
          }
        }
        assert.ok(expectedPartner.size > 0, `${mapName} should have at least one switch`);

        const geo1 = buildLevelGeometry(wad, level.map, wallTex, surfaceMeta);
        assert.equal(geo1.textures.length, geo0.textures.length, `${mapName}: atlas layer table must stay stable`);

        const verts = readVerts(geo1, surfaceMeta);
        const usedTexNames = new Set<string>();
        for (const v of verts) {
          assert.ok(Number.isInteger(v.layer) && v.layer >= 0 && v.layer < geo1.textures.length,
            `${mapName}: invalid layer ${v.layer}`);
          usedTexNames.add(geo1.textures[v.layer].name);
        }

        // Every flipped partner texture must be present in geo1.textures and referenced by geometry
        // (and when surfaceMeta is enabled, still carry SPC_SWITCH).
        for (const partner of expectedPartner.values()) {
          const idx = geo1.textures.findIndex((t) => t.name === partner && (t.width !== 64 || t.height !== 64 || wallTex.has(t.name)));
          assert.ok(idx > 0, `${mapName}: switch partner ${partner} missing or collided with layer 0`);
          assert.ok(usedTexNames.has(partner), `${mapName}: flipped switch ${partner} not emitted in rebuilt geometry`);
          if (surfaceMeta) {
            const swVerts = verts.filter((v) => geo1.textures[v.layer].name === partner);
            assert.ok(swVerts.length > 0 && swVerts.every((v) => (((v.meta >>> 8) & SPC_SWITCH) !== 0)),
              `${mapName}: flipped switch ${partner} lost SPC_SWITCH meta flag`);
          }
        }
      }
    }

    // Also check repeatable switch restoration via P_UpdateButtons after 35 tics (E1M3 L#434 SW1STONE).
    const e1m3 = G_LoadLevel(wad, 'E1M3');
    buildLevelGeometry(wad, e1m3.map, wallTex);
    P_InitSwitchList(names, e1m3.map.sideDefs);
    const l434 = e1m3.sim.lines[434];
    const side434 = e1m3.map.sideDefs[l434.sideNum[0]];
    assert.equal(side434.bottomTexture, 'SW1STONE');
    P_ChangeSwitchTexture(l434, true, l434.special);
    assert.equal(side434.bottomTexture, 'SW2STONE');
    for (let t = 0; t < 35; t++) P_UpdateButtons();
    assert.equal(side434.bottomTexture, 'SW1STONE');
  });

  it('2. separates flat vs wall texture namespaces for STEP1/STEP2 on E1M2, E1M3, E1M4, E1M6, E1M8, E1M9', () => {
    for (const [mapName, collidingNames] of [
      ['E1M2', ['STEP1']],
      ['E1M3', ['STEP2']],
      ['E1M4', ['STEP1', 'STEP2']],
      ['E1M6', ['STEP2']],
      ['E1M8', ['STEP2']],
      ['E1M9', ['STEP2']],
    ] as const) {
      const map = loadMap(wad, mapName);
      const geo = buildLevelGeometry(wad, map, wallTex, true);

      for (const name of collidingNames) {
        const flatLayer = geo.textures.findIndex((t) => t.name === name && t.width === 64 && t.height === 64);
        const wallLayer = geo.textures.findIndex((t) => t.name === name && t.width === 32 && t.height === 8);
        assert.ok(flatLayer >= 0, `${mapName}: missing 64x64 flat layer for ${name}`);
        assert.ok(wallLayer >= 0, `${mapName}: missing 32x8 wall layer for ${name}`);
        assert.notEqual(flatLayer, wallLayer, `${mapName}: flat and wall ${name} must have distinct layers`);

        // Every vertex using the wall layer must be a wall surface, and every vertex using
        // the flat layer must be a floor/ceiling surface.
        const verts = readVerts(geo, true);
        const wallVerts = verts.filter((v) => v.layer === wallLayer);
        const flatVerts = verts.filter((v) => v.layer === flatLayer);
        assert.ok(wallVerts.length > 0, `${mapName}: no wall vertices emitted for ${name}`);
        assert.ok(flatVerts.length > 0, `${mapName}: no flat vertices emitted for ${name}`);
        for (const v of wallVerts) {
          const kind = v.meta & 7;
          assert.ok(kind >= 3 && kind <= 6, `${mapName}: wall layer for ${name} used on non-wall kind ${kind}`);
        }
        for (const v of flatVerts) {
          const kind = v.meta & 7;
          assert.ok(kind === 1 || kind === 2, `${mapName}: flat layer for ${name} used on non-flat kind ${kind}`);
        }
      }
    }
  });

  it('3. emits North-South floor and ceiling flat UVs as (x / 64, -y / 64) matching r_plane.c', () => {
    for (const mapName of ['E1M1', 'E1M2']) {
      const map = loadMap(wad, mapName);
      const geo = buildLevelGeometry(wad, map, wallTex, true);
      const verts = readVerts(geo, true);
      let checked = 0;
      for (const v of verts) {
        const kind = v.meta & 7;
        if (kind !== 1 && kind !== 2) continue; // SURF_FLOOR | SURF_CEILING
        assert.ok(Math.abs(v.u - v.x / 64) < 1e-4, `${mapName}: flat U mismatch (${v.u} vs ${v.x / 64})`);
        // world z = -map_y, so v = -map_y / 64 = z / 64
        assert.ok(Math.abs(v.v - v.z / 64) < 1e-4, `${mapName}: flat V mismatch (${v.v} vs ${v.z / 64})`);
        checked++;
      }
      assert.ok(checked > 500, `${mapName}: expected many flat vertices`);
    }
  });

  it('4. scrolls linedef special 48 walls left at 1 px/tic on E1M1 and E1M7 without touching other maps', () => {
    // E1M1 octagonal TEKWALL1 column (L#352-359)
    const e1m1 = G_LoadLevel(wad, 'E1M1');
    const scrollLines = [352, 353, 354, 355, 356, 357, 358, 359];
    const initOffsets = scrollLines.map((li) => e1m1.map.sideDefs[e1m1.map.lineDefs[li].sideNum[0]].textureOffset);
    const nonScrollSide = e1m1.map.sideDefs[e1m1.map.lineDefs[0].sideNum[0]];
    const initNonScroll = nonScrollSide.textureOffset;
    const geo0 = buildLevelGeometry(wad, e1m1.map, wallTex);
    const tekLayer = geo0.textures.findIndex((t) => t.name === 'TEKWALL1');
    assert.ok(tekLayer >= 0);
    // Snapshot UVs before rebuilding (buildLevelGeometry reuses its scratch buffer).
    const u0 = readVerts(geo0).filter((v) => v.layer === tekLayer && v.sector === 29).map((v) => v.u);

    assert.equal(P_ConsumeScrollDirty(), false);
    for (let t = 0; t < 10; t++) P_Ticker([e1m1.player]);
    assert.equal(P_ConsumeScrollDirty(), true);
    assert.equal(P_ConsumeScrollDirty(), false);

    scrollLines.forEach((li, idx) => {
      const side = e1m1.map.sideDefs[e1m1.map.lineDefs[li].sideNum[0]];
      assert.equal(side.textureOffset, initOffsets[idx] + 10, `E1M1 L#${li} should advance +10px`);
    });
    assert.equal(nonScrollSide.textureOffset, initNonScroll, 'non-scrolling line offset must not change');

    // Rebuilt geometry UVs for TEKWALL1 on S29 shift by +10 / width.
    const geo1 = buildLevelGeometry(wad, e1m1.map, wallTex);
    const u1 = readVerts(geo1).filter((v) => v.layer === tekLayer && v.sector === 29).map((v) => v.u);
    assert.equal(u0.length, u1.length);
    assert.ok(u0.length > 0);
    const tekW = wallTex.get('TEKWALL1')!.width;
    for (let i = 0; i < u0.length; i++) {
      assert.ok(Math.abs((u1[i] - u0[i]) - 10 / tekW) < 1e-4, `TEKWALL1 UV delta mismatch at ${i}`);
    }

    // E1M7 BROWN96 scrolling lines (L#925-928)
    const e1m7 = G_LoadLevel(wad, 'E1M7');
    for (let t = 0; t < 5; t++) P_Ticker([e1m7.player]);
    assert.equal(P_ConsumeScrollDirty(), true);
    for (const li of [925, 926, 927, 928]) {
      const side = e1m7.map.sideDefs[e1m7.map.lineDefs[li].sideNum[0]];
      assert.equal(side.textureOffset, 5, `E1M7 L#${li} should advance +5px`);
    }

    // E1M2 has no special-48 lines: scrollDirty must stay false.
    const e1m2 = G_LoadLevel(wad, 'E1M2');
    P_Ticker([e1m2.player]);
    assert.equal(P_ConsumeScrollDirty(), false);
  });

  it('5. syncs dynamic floorPic/ceilingPic changes and sub-unit sector heights on E1M3 rising bridges and stairs', () => {
    const e1m3 = G_LoadLevel(wad, 'E1M3');
    const geo0 = buildLevelGeometry(wad, e1m3.map, wallTex, true);
    assert.equal(syncMapSectors(e1m3.sim.sectors, e1m3.map.sectors), false, 'idle sync should report false');

    // Trigger BOTH E1M3 rising nukage bridges: L#360 (S66: NUKAGE3->FLOOR7_1) & L#1020 (S48: NUKAGE3->FLOOR0_1)
    assert.equal(e1m3.map.sectors[66].floorPic, 'NUKAGE3');
    assert.equal(e1m3.map.sectors[48].floorPic, 'NUKAGE3');
    assert.equal(P_UseSpecialLine(e1m3.player.mo!, e1m3.sim.lines[360], 0), true);
    assert.equal(P_UseSpecialLine(e1m3.player.mo!, e1m3.sim.lines[1020], 0), true);

    // Advance 1 tic: RaiseToNearestAndChange moves at PLATSPEED/2 = 0.5 map units/tic!
    P_Ticker([e1m3.player]);
    assert.equal(syncMapSectors(e1m3.sim.sectors, e1m3.map.sectors), true);
    assert.equal(e1m3.map.sectors[66].floorPic, 'FLOOR7_1');
    assert.equal(e1m3.map.sectors[66].floorHeight, 0.5);
    assert.equal(e1m3.map.sectors[48].floorPic, 'FLOOR0_1');
    assert.equal(e1m3.map.sectors[48].floorHeight, -31.5);

    // Rebuild geometry and verify S66 and S48 floors use the new flat layers and fractional Y!
    const geo1 = buildLevelGeometry(wad, e1m3.map, wallTex, true);
    assert.equal(geo1.textures.length, geo0.textures.length);
    const verts1 = readVerts(geo1, true);
    const s66Floors = verts1.filter((v) => v.sector === 66 && (v.meta & 7) === 1);
    const s48Floors = verts1.filter((v) => v.sector === 48 && (v.meta & 7) === 1);
    assert.ok(s66Floors.length > 0 && s48Floors.length > 0);
    for (const v of s66Floors) {
      assert.equal(geo1.textures[v.layer].name, 'FLOOR7_1');
      assert.equal(v.y, 0.5);
    }
    for (const v of s48Floors) {
      assert.equal(geo1.textures[v.layer].name, 'FLOOR0_1');
      assert.equal(v.y, -31.5);
    }

    // Dynamic ceilingPic-only change without height movement must still trigger syncMapSectors.
    e1m3.sim.sectors[0].ceilingPic = e1m3.sim.sectors[1].ceilingPic !== e1m3.sim.sectors[0].ceilingPic
      ? e1m3.sim.sectors[1].ceilingPic
      : 'FLOOR7_1';
    assert.equal(syncMapSectors(e1m3.sim.sectors, e1m3.map.sectors), true);
    assert.equal(e1m3.map.sectors[0].ceilingPic, e1m3.sim.sectors[0].ceilingPic);
    assert.equal(syncMapSectors(e1m3.sim.sectors, e1m3.map.sectors), false);

    // Sub-unit stair speed (Build8 = FLOORSPEED/4 = 0.25 units/tic) preserves exact 0.25 step.
    const e1m8 = G_LoadLevel(wad, 'E1M8');
    const stairLine = e1m8.sim.lines.find((l) => l.special === 7 || l.special === 8) ?? { tag: e1m8.sim.sectors[0].tag } as any;
    const targetSec = e1m8.sim.sectors.find((s) => s.tag === stairLine.tag);
    assert.ok(targetSec);
    const startH = targetSec.floorHeight / 65536;
    assert.equal(EV_BuildStairs(stairLine, StairType.Build8), true);
    P_Ticker([e1m8.player]);
    assert.equal(syncMapSectors(e1m8.sim.sectors, e1m8.map.sectors), true);
    assert.equal(e1m8.map.sectors[targetSec.index].floorHeight, startH + 0.25);
  });

  it('6. clamps two-sided midtexture rowOffset, pegs skyBothSides lower ML_DONTPEGBOTTOM, and clamps shader texels', () => {
    const midName = 'MIDGRATE'; // 128x128 masked midtex (or pick first 128-tall wall texture)
    const tex = wallTex.get(midName) ?? [...wallTex.values()].find((t) => t.height === 128)!;
    const lowerTex = wallTex.get('BROWN144') ?? tex;

    const makeTwoSectorMap = (opts: {
      flags: number;
      rowOffset: number;
      midTexture: string;
      bottomTexture: string;
      frontFloor?: number;
      frontCeil?: number;
      backFloor?: number;
      backCeil?: number;
      frontCeilPic?: string;
      backCeilPic?: string;
    }): DoomMap => ({
      name: 'E1M1',
      vertexes: [{ x: 0, y: 0 }, { x: 128, y: 0 }],
      sectors: [
        {
          floorHeight: opts.frontFloor ?? 0,
          ceilingHeight: opts.frontCeil ?? 128,
          floorPic: 'FLOOR4_8',
          ceilingPic: opts.frontCeilPic ?? 'CEIL3_5',
          lightLevel: 160, special: 0, tag: 0, lines: [0],
        },
        {
          floorHeight: opts.backFloor ?? 0,
          ceilingHeight: opts.backCeil ?? 128,
          floorPic: 'FLOOR4_8',
          ceilingPic: opts.backCeilPic ?? 'CEIL3_5',
          lightLevel: 160, special: 0, tag: 0, lines: [0],
        },
      ],
      sideDefs: [
        { textureOffset: 0, rowOffset: opts.rowOffset, topTexture: '-', bottomTexture: opts.bottomTexture, midTexture: opts.midTexture, sector: 0 },
        { textureOffset: 0, rowOffset: 0, topTexture: '-', bottomTexture: '-', midTexture: '-', sector: 1 },
      ],
      lineDefs: [{ v1: 0, v2: 1, flags: ML_TWOSIDED | opts.flags, special: 0, tag: 0, sideNum: [0, 1] }],
      segs: [{ v1: 0, v2: 1, angle: 0, lineDef: 0, side: 0, offset: 0 }],
      subSectors: [{ numSegs: 1, firstSeg: 0 }],
      nodes: [],
      blockMap: { originX: 0, originY: 0, width: 1, height: 1, data: new Int16Array([0, 0, 1, 1, 5, 0, -1]) },
      reject: new Uint8Array(1),
    });

    // 6a. Two-sided midtexture rowOffset = -32 (top-pegged in 0..128 opening):
    // Quad spans [0, 96] (empty gap 96..128), v spans [0, 96/128 = 0.75] — no vertical wrap!
    {
      const m = makeTwoSectorMap({ flags: 0, rowOffset: -32, midTexture: tex.name, bottomTexture: '-' });
      const geo = buildLevelGeometry(wad, m, wallTex, true);
      const midVerts = readVerts(geo, true).filter((v) => (v.meta & 7) === SURF_WALL_MIDDLE);
      assert.equal(midVerts.length, 6);
      assert.equal(Math.max(...midVerts.map((v) => v.y)), 96);
      assert.equal(Math.min(...midVerts.map((v) => v.y)), 0);
      assert.equal(Math.min(...midVerts.map((v) => v.v)), 0);
      assert.equal(Math.max(...midVerts.map((v) => v.v)), 96 / tex.height);
    }

    // 6b. Two-sided midtexture rowOffset = +32 (top-pegged in 0..128 opening):
    // Quad spans [32, 128] (empty gap 0..32), v spans [32/128 = 0.25, 1.0].
    {
      const m = makeTwoSectorMap({ flags: 0, rowOffset: 32, midTexture: tex.name, bottomTexture: '-' });
      const geo = buildLevelGeometry(wad, m, wallTex, true);
      const midVerts = readVerts(geo, true).filter((v) => (v.meta & 7) === SURF_WALL_MIDDLE);
      assert.equal(midVerts.length, 6);
      assert.equal(Math.max(...midVerts.map((v) => v.y)), 128);
      assert.equal(Math.min(...midVerts.map((v) => v.y)), 32);
      assert.equal(Math.min(...midVerts.map((v) => v.v)), 32 / tex.height);
      assert.equal(Math.max(...midVerts.map((v) => v.v)), 1);
    }

    // 6c. Two-sided midtexture shifted completely below opening (rowOffset = -200): emits 0 verts.
    {
      const m = makeTwoSectorMap({ flags: 0, rowOffset: -200, midTexture: tex.name, bottomTexture: '-' });
      const geo = buildLevelGeometry(wad, m, wallTex, true);
      const midVerts = readVerts(geo, true).filter((v) => (v.meta & 7) === SURF_WALL_MIDDLE);
      assert.equal(midVerts.length, 0);
    }

    // 6d. Two-sided midtexture ML_DONTPEGBOTTOM with rowOffset = +16 in 0..256 opening:
    // texTop = 0 + tex.height + 16, quad spans [16, tex.height + 16], v spans [0, 1].
    {
      const m = makeTwoSectorMap({
        flags: ML_DONTPEGBOTTOM, rowOffset: 16, midTexture: tex.name, bottomTexture: '-', frontCeil: 256, backCeil: 256,
      });
      const geo = buildLevelGeometry(wad, m, wallTex, true);
      const midVerts = readVerts(geo, true).filter((v) => (v.meta & 7) === SURF_WALL_MIDDLE);
      assert.equal(midVerts.length, 6);
      assert.equal(Math.max(...midVerts.map((v) => v.y)), tex.height + 16);
      assert.equal(Math.min(...midVerts.map((v) => v.y)), 16);
      assert.equal(Math.min(...midVerts.map((v) => v.v)), 0);
      assert.equal(Math.max(...midVerts.map((v) => v.v)), 1);
    }

    // 6e. skyBothSides lower ML_DONTPEGBOTTOM uses backSec.ceilingHeight (worldtop = worldhigh).
    {
      const m = makeTwoSectorMap({
        flags: ML_DONTPEGBOTTOM,
        rowOffset: 0,
        midTexture: '-',
        bottomTexture: lowerTex.name,
        frontFloor: 0,
        frontCeil: 376,
        backFloor: 64,
        backCeil: 240,
        frontCeilPic: 'F_SKY1',
        backCeilPic: 'F_SKY1',
      });
      const geo = buildLevelGeometry(wad, m, wallTex, true);
      const lowerVerts = readVerts(geo, true).filter((v) => (v.meta & 7) === SURF_WALL_LOWER);
      assert.equal(lowerVerts.length, 6);
      const expectedVT = (240 - 64) / lowerTex.height;
      const expectedVB = (240 - 0) / lowerTex.height;
      assert.ok(Math.abs(Math.min(...lowerVerts.map((v) => v.v)) - expectedVT) < 1e-4);
      assert.ok(Math.abs(Math.max(...lowerVerts.map((v) => v.v)) - expectedVB) < 1e-4);
    }

    // 6f. Both WebGPU (render.ts) and WebGL2 (webgl2/backend.ts) clamp wrapped texels to size - 1.
    const wgslSrc = readFileSync('./src/render.ts', 'utf8');
    const glslSrc = readFileSync('./src/webgl2/backend.ts', 'utf8');
    assert.match(wgslSrc, /clamp\(vec2i\(fract\(in\.uv\) \* size\), vec2i\(0\), vec2i\(size\) - vec2i\(1\)\)/);
    assert.match(glslSrc, /clamp\(ivec2\(fract\(v_uv\)\*sz\),ivec2\(0\),ivec2\(sz\)-ivec2\(1\)\)/);
  });
});
