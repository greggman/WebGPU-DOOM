import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  WATER_PBR_DEFAULT,
  WATER_PBR_INTERNAL_EFFECT,
  WATER_PBR_EFFECT,
  parseWaterPbrFlag,
  hasWaterPbrUrlParam,
  parseWaterPbrFromSearch,
  writeWaterPbrToParams,
  serializeWaterPbrToJson,
  parseWaterPbrFromJson,
  resolveInitialWaterPbr,
  planWaterPbrPasses,
} from '../src/water-pbr.js';
import {
  SURF_FLOOR,
  SURF_CEILING,
  SURF_WALL_SOLID,
  SPC_DAMAGE,
  SPC_DOOR,
  SURF_LIQUID_BIT,
  isLiquidFlat,
  packSurface,
} from '../src/surfaceid.js';
import { EFFECTS } from '../src/effects/index.js';
import { materials } from '../src/effects/materials.js';
import { parseChannels } from '../src/ppchannels.js';
import { Wad } from '../src/wad.js';
import { loadMap } from '../src/map.js';
import { loadTextures } from '../src/textures.js';
import { buildLevelGeometry, vertexStride } from '../src/level.js';

test('Water/Liquid Realtime PBR is OFF by default', () => {
  assert.equal(WATER_PBR_DEFAULT, false);
  assert.equal(resolveInitialWaterPbr('', null), false);
  assert.equal(resolveInitialWaterPbr('?pp=materials', null), false);
  assert.equal(resolveInitialWaterPbr('?dev&pp=crt', undefined), false);
  assert.equal(resolveInitialWaterPbr('?waterPbr=invalid', 'not-json'), false);
});

test('isLiquidFlat identifies all DOOM/DOOM II liquid flats and rejects non-liquids', () => {
  const liquids = [
    'NUKAGE1', 'NUKAGE2', 'NUKAGE3', 'nukage1',
    'FWATER1', 'FWATER2', 'FWATER3', 'FWATER4',
    'SWATER1', 'SWATER2', 'SWATER3', 'SWATER4',
    'LAVA1', 'LAVA2', 'LAVA3', 'LAVA4',
    'BLOOD1', 'BLOOD2', 'BLOOD3',
    'SLIME01', 'SLIME04', 'SLIME08', 'SLIME12',
  ];
  for (const flat of liquids) {
    assert.equal(isLiquidFlat(flat), true, `expected ${flat} to be a liquid flat`);
  }

  const nonLiquids = [
    'FLOOR4_8', 'CEIL5_1', 'FLAT14', 'F_SKY1', 'NUKAGE4', 'FWATER5',
    'SLIME00', 'SLIME13', 'BLOOD4', 'LAVA0', '', 'NUKAGE1 ',
  ];
  for (const flat of nonLiquids) {
    assert.equal(isLiquidFlat(flat), false, `expected ${flat} NOT to be a liquid flat`);
  }
});

test('packSurface places SURF_LIQUID_BIT at bit 3 without altering kind or SPC_* flags', () => {
  assert.equal(SURF_LIQUID_BIT, 8);
  const plainFloor = packSurface(SURF_FLOOR, SPC_DAMAGE, false);
  const liquidFloor = packSurface(SURF_FLOOR, SPC_DAMAGE, true);
  assert.equal(plainFloor & 7, SURF_FLOOR);
  assert.equal(plainFloor & SURF_LIQUID_BIT, 0);
  assert.equal((plainFloor >> 8) & 255, SPC_DAMAGE);

  assert.equal(liquidFloor & 7, SURF_FLOOR);
  assert.equal(liquidFloor & SURF_LIQUID_BIT, SURF_LIQUID_BIT);
  assert.equal((liquidFloor >> 8) & 255, SPC_DAMAGE);

  const ceilingDoor = packSurface(SURF_CEILING, SPC_DOOR, false);
  assert.equal(ceilingDoor & 7, SURF_CEILING);
  assert.equal(ceilingDoor & SURF_LIQUID_BIT, 0);
  assert.equal((ceilingDoor >> 8) & 255, SPC_DOOR);
});

test('doom1.wad E1M1 and E1M8 geometry tag liquid flats accurately without misclassifying dry damage floors', () => {
  const wadPath = path.resolve(process.cwd(), 'doom1.wad');
  const buf = fs.readFileSync(wadPath);
  const wad = new Wad(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength));
  const wallTex = loadTextures(wad);

  // E1M1: NUKAGE3 poison pit floors must carry SURF_LIQUID_BIT; ceilings and walls must not.
  const e1m1 = loadMap(wad, 'E1M1');
  const geo1 = buildLevelGeometry(wad, e1m1, wallTex, true);
  // Vertex layout: pos.xyz, uv.xy, sector, layer, lightMod, surface meta (vertexStride() bytes).
  const strideF = vertexStride(true) / 4;
  let liquidVerts1 = 0;
  let wallOrCeilLiquid = 0;
  let dryFloorLiquid = 0;
  for (let i = 0; i < geo1.count; i++) {
    const meta = geo1.vertices[i * strideF + 8];
    const kind = meta & 7;
    const isLiq = (meta & SURF_LIQUID_BIT) !== 0;
    const flags = (meta >> 8) & 255;
    if (isLiq) {
      liquidVerts1++;
      if (kind !== SURF_FLOOR) wallOrCeilLiquid++;
      if ((flags & SPC_DAMAGE) === 0) dryFloorLiquid++;
    }
    if (kind >= SURF_WALL_SOLID && isLiq) wallOrCeilLiquid++;
  }
  assert.ok(liquidVerts1 > 0, 'E1M1 should have liquid floor vertices');
  assert.equal(wallOrCeilLiquid, 0);
  assert.equal(dryFloorLiquid, 0);

  // E1M8: has both NUKAGE3 (sp=7, liquid) AND CEIL5_1 (sp=11, dry damage exit floor).
  const e1m8 = loadMap(wad, 'E1M8');
  const geo8 = buildLevelGeometry(wad, e1m8, wallTex, true);
  let damageWithLiquid = 0;
  let damageWithoutLiquid = 0;
  for (let i = 0; i < geo8.count; i++) {
    const meta = geo8.vertices[i * strideF + 8];
    const kind = meta & 7;
    if (kind !== SURF_FLOOR) continue;
    const isLiq = (meta & SURF_LIQUID_BIT) !== 0;
    const hasDmg = ((meta >> 8) & SPC_DAMAGE) !== 0;
    if (hasDmg && isLiq) damageWithLiquid++;
    if (hasDmg && !isLiq) damageWithoutLiquid++;
  }
  assert.ok(damageWithLiquid > 0, 'E1M8 NUKAGE3 floor should carry SURF_LIQUID_BIT');
  assert.ok(damageWithoutLiquid > 0, 'E1M8 CEIL5_1 damage floor should NOT carry SURF_LIQUID_BIT');
});

test('URL & JSON serialization/parsing enforce allow-lists and preserve unrelated params', () => {
  assert.equal(parseWaterPbrFlag('1'), true);
  assert.equal(parseWaterPbrFlag(' TRUE '), true);
  assert.equal(parseWaterPbrFlag('on'), true);
  assert.equal(parseWaterPbrFlag('0'), false);
  assert.equal(parseWaterPbrFlag('false'), false);
  assert.equal(parseWaterPbrFlag('OFF'), false);
  assert.equal(parseWaterPbrFlag('<script>alert(1)</script>'), null);
  assert.equal(parseWaterPbrFlag(null), null);

  assert.equal(hasWaterPbrUrlParam('?pp=crt'), false);
  assert.equal(hasWaterPbrUrlParam('?pp=crt&waterPbr=1'), true);
  assert.equal(parseWaterPbrFromSearch('?waterPbr=1'), true);
  assert.equal(parseWaterPbrFromSearch('?waterPbr=0'), false);

  const p1 = writeWaterPbrToParams(new URLSearchParams('?dev&pp=crt'), true);
  assert.equal(p1.get('dev'), '');
  assert.equal(p1.get('pp'), 'crt');
  assert.equal(p1.get('waterPbr'), '1');

  const p2 = writeWaterPbrToParams(p1, false);
  assert.equal(p2.has('waterPbr'), false);
  assert.equal(p2.get('pp'), 'crt');

  const json = serializeWaterPbrToJson(true);
  assert.equal(parseWaterPbrFromJson(json), true);
  assert.equal(parseWaterPbrFromJson(serializeWaterPbrToJson(false)), false);

  // Untrusted / malformed JSON rejection
  assert.equal(parseWaterPbrFromJson('null'), null);
  assert.equal(parseWaterPbrFromJson('[]'), null);
  assert.equal(parseWaterPbrFromJson('{"enabled":"yes"}'), null);
  assert.equal(parseWaterPbrFromJson('{"__proto__":{"polluted":true}}'), null);

  // Precedence: URL param > saved JSON > default (false)
  assert.equal(resolveInitialWaterPbr('?waterPbr=0', serializeWaterPbrToJson(true)), false);
  assert.equal(resolveInitialWaterPbr('?waterPbr=1', serializeWaterPbrToJson(false)), true);
  assert.equal(resolveInitialWaterPbr('?pp=materials', serializeWaterPbrToJson(true)), true);
});

test('planWaterPbrPasses routes classic rendering when OFF and activates PBR water when ON', () => {
  // OFF -> single pass with uniform=0 regardless of effect
  assert.deepEqual(planWaterPbrPasses('none', false), [
    { effect: 'none', source: 'scene', target: 'output', waterPbrUniform: 0 },
  ]);
  assert.deepEqual(planWaterPbrPasses('materials', false), [
    { effect: 'materials', source: 'scene', target: 'output', waterPbrUniform: 0 },
  ]);
  assert.deepEqual(planWaterPbrPasses('crt', false), [
    { effect: 'crt', source: 'scene', target: 'output', waterPbrUniform: 0 },
  ]);

  // ON + 'none' -> direct single-pass Water PBR overlay
  assert.deepEqual(planWaterPbrPasses('none', true), [
    { effect: WATER_PBR_INTERNAL_EFFECT, source: 'scene', target: 'output', waterPbrUniform: 1 },
  ]);

  // ON + 'materials' -> single pass using materials (avoids double-shading liquids)
  assert.deepEqual(planWaterPbrPasses('materials', true), [
    { effect: 'materials', source: 'scene', target: 'output', waterPbrUniform: 1 },
  ]);
  assert.deepEqual(planWaterPbrPasses('custom', true, 'materials'), [
    { effect: 'custom', source: 'scene', target: 'output', waterPbrUniform: 1 },
  ]);

  // ON + other effect -> 2-stage composition via scratch buffer
  assert.deepEqual(planWaterPbrPasses('crt', true), [
    { effect: WATER_PBR_INTERNAL_EFFECT, source: 'scene', target: 'scratch', waterPbrUniform: 1 },
    { effect: 'crt', source: 'scratch', target: 'output', waterPbrUniform: 1 },
  ]);
  assert.deepEqual(planWaterPbrPasses('custom', true, 'crt'), [
    { effect: WATER_PBR_INTERNAL_EFFECT, source: 'scene', target: 'scratch', waterPbrUniform: 1 },
    { effect: 'custom', source: 'scratch', target: 'output', waterPbrUniform: 1 },
  ]);

  // Live toggle sequence OFF -> ON -> OFF
  let enabled = WATER_PBR_DEFAULT;
  assert.equal(planWaterPbrPasses('none', enabled)[0].waterPbrUniform, 0);
  enabled = true;
  assert.equal(planWaterPbrPasses('none', enabled)[0].effect, WATER_PBR_INTERNAL_EFFECT);
  assert.equal(planWaterPbrPasses('none', enabled)[0].waterPbrUniform, 1);
  enabled = false;
  assert.equal(planWaterPbrPasses('none', enabled)[0].effect, 'none');
  assert.equal(planWaterPbrPasses('none', enabled)[0].waterPbrUniform, 0);
});

test('WATER_PBR_EFFECT and materials shaders maintain WGSL/GLSL parity and safe channel parsing', () => {
  assert.equal(EFFECTS.some((e) => e.name === WATER_PBR_INTERNAL_EFFECT), false);

  for (const [label, eff] of [['WATER_PBR_EFFECT', WATER_PBR_EFFECT], ['materials', materials]] as const) {
    assert.ok(eff.wgsl.includes('iWaterPbrEnabled()'), `${label} WGSL must gate on iWaterPbrEnabled()`);
    assert.ok(eff.wgsl.includes('iSurfaceIsLiquid(uv)'), `${label} WGSL must check iSurfaceIsLiquid(uv)`);
    assert.ok(eff.glsl?.includes('iWaterPbrEnabled()'), `${label} GLSL must gate on iWaterPbrEnabled()`);
    assert.ok(eff.glsl?.includes('iSurfaceIsLiquid(uv)'), `${label} GLSL must check iSurfaceIsLiquid(uv)`);

    const wgslCh = parseChannels(eff.wgsl);
    assert.equal(wgslCh.errors.length, 0, `${label} WGSL channel errors: ${JSON.stringify(wgslCh.errors)}`);
    assert.equal(wgslCh.specs.length, 1);
    assert.equal(wgslCh.specs[0].kind, 'cube');

    const glslCh = parseChannels(eff.glsl!);
    assert.equal(glslCh.errors.length, 0, `${label} GLSL channel errors: ${JSON.stringify(glslCh.errors)}`);
    assert.equal(glslCh.specs.length, 1);
    assert.equal(glslCh.specs[0].kind, 'cube');
  }

  // Standalone Water PBR pass must leave sky untouched (only materials replaces sky).
  assert.equal(WATER_PBR_EFFECT.wgsl.includes('iSpriteCategory'), false);
  assert.equal(WATER_PBR_EFFECT.glsl.includes('iSpriteCategory'), false);
});
