// Automated unit tests for 3D sprite rendering & teleporter/Spectre fixes:
//   1. MT_TELEPORTMAN keeps MF_NOSECTOR and EV_Teleport scans thinkers in vanilla spawn order
//   2. buildSpriteList / isRenderableMobj skip S_NULL, MT_TELEPORTMAN, and MF_NOSECTOR
//   3. computeSpriteLift returns 0 for missiles, explosions, blood, puffs, airborne & ceiling things
//      and clamps grounded lift cleanly against mo.ceilingZ
//   4. MF_SHADOW (Spectre) sprites partition into the dedicated non-depth-writing fuzz pass
//      sorted back-to-front, with authentic 50-entry R_DrawFuzzColumn table
//   5. DEMO1-DEMO3 playsim parity preserved identically

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wad } from '../src/wad.js';
import { readDemo } from '../src/demo.js';
import { G_LoadLevel } from '../src/g_level.js';
import { P_Ticker } from '../src/p_ticker.js';
import { allThinkers } from '../src/p_tick.js';
import { P_SpawnMobj, P_ExplodeMissile, S_NULL } from '../src/p_mobj.js';
import { EV_Teleport } from '../src/p_telept.js';
import { randomIndices, pRandomCount } from '../src/m_random.js';
import { FRACUNIT } from '../src/m_fixed.js';
import { MF, MT, S, states } from '../src/info.js';
import {
  initSpriteDefs,
  isRenderableMobj,
  computeSpriteLift,
  buildSpriteList,
  FUZZ_SIGN,
  FUZZ_DY,
  FUZZ_DARKEN,
} from '../src/sprites.js';
import { SPRITE_FLOATS } from '../src/renderer.js';
import { createBillboardPass } from '../src/billboard.js';
import { ONFLOORZ, ONCEILINGZ, type PMobj } from '../src/p_local.js';

const wadBytes = readFileSync('./doom1.wad');
const wad = new Wad(
  wadBytes.buffer.slice(wadBytes.byteOffset, wadBytes.byteOffset + wadBytes.byteLength) as ArrayBuffer,
);
const spriteDefs = initSpriteDefs(wad);

// Build a deterministic sprite-name -> atlas-layer map matching the real backends.
const layerByName = new Map<string, number>();
{
  let nextLayer = 100;
  for (const def of spriteDefs.values()) {
    for (const f of def.frames) {
      for (const lump of f.lump) {
        if (lump < 0) continue;
        const name = wad.lumps[lump].name;
        if (!layerByName.has(name)) layerByName.set(name, nextLayer++);
      }
    }
  }
}

test('MT_TELEPORTMAN keeps MF_NOSECTOR and is never linked into sector thingLists', () => {
  for (const mapName of ['E1M5', 'E1M8', 'E1M9']) {
    const level = G_LoadLevel(wad, mapName, 2);

    const teleThinkers = allThinkers()
      .filter((t) => !t.removed && t.mobj && t.mobj.type === MT.MT_TELEPORTMAN)
      .map((t) => t.mobj!);
    assert.ok(teleThinkers.length > 0, `${mapName} should have at least one MT_TELEPORTMAN thinker`);

    for (const tm of teleThinkers) {
      assert.notEqual(tm.flags & MF.MF_NOSECTOR, 0, `${mapName} MT_TELEPORTMAN must retain MF_NOSECTOR`);
      assert.equal(tm.state, S_NULL, `${mapName} MT_TELEPORTMAN must be in S_NULL`);
      assert.equal(tm.sector, null, `${mapName} MT_TELEPORTMAN must not be linked to a sector`);
    }

    for (const sec of level.sim.sectors) {
      for (let m = sec.thingList; m; m = m.snext) {
        assert.notEqual(
          m.type,
          MT.MT_TELEPORTMAN,
          `${mapName} sector ${sec.index} thingList must not contain MT_TELEPORTMAN`,
        );
      }
    }
  }
});

test('EV_Teleport locates MT_TELEPORTMAN via thinkers and preserves vanilla spawn order', () => {
  const level = G_LoadLevel(wad, 'E1M5', 2);
  const playerMo = level.player.mo!;

  // Find E1M5's teleport destination and its tagged sector.
  const teleMan = allThinkers()
    .find((t) => !t.removed && t.mobj?.type === MT.MT_TELEPORTMAN)?.mobj;
  assert.ok(teleMan, 'E1M5 must have MT_TELEPORTMAN');
  const destSec = level.sectorAt(teleMan.x, teleMan.y);
  const teleLine = level.sim.lines.find((l) => l.tag === destSec.tag && l.tag !== 0);
  assert.ok(teleLine, 'E1M5 must have a linedef targeting the teleport sector');

  // Back side does nothing.
  assert.equal(EV_Teleport(teleLine, 1, playerMo), false);

  // Missiles never teleport.
  const rocket = P_SpawnMobj(playerMo.x, playerMo.y, playerMo.z + 32 * FRACUNIT, MT.MT_ROCKET);
  assert.equal(EV_Teleport(teleLine, 0, rocket), false);

  // Front side teleports player onto MT_TELEPORTMAN.
  assert.equal(EV_Teleport(teleLine, 0, playerMo), true);
  assert.equal(playerMo.x, teleMan.x);
  assert.equal(playerMo.y, teleMan.y);
  assert.equal(playerMo.angle, teleMan.angle);
  assert.equal(playerMo.reactionTime, 18);

  // Spawn order tie-break: if a second MT_TELEPORTMAN exists in the same sector,
  // EV_Teleport must still pick the FIRST spawned one (vanilla thinkercap order).
  const secondDest = P_SpawnMobj(teleMan.x + 16 * FRACUNIT, teleMan.y, ONFLOORZ, MT.MT_TELEPORTMAN);
  assert.notEqual(secondDest.flags & MF.MF_NOSECTOR, 0);
  playerMo.x = teleMan.x - 128 * FRACUNIT;
  assert.equal(EV_Teleport(teleLine, 0, playerMo), true);
  assert.equal(playerMo.x, teleMan.x, 'must pick first MT_TELEPORTMAN in thinker spawn order');
  assert.equal(playerMo.y, teleMan.y);
});

test('buildSpriteList and isRenderableMobj skip S_NULL, MT_TELEPORTMAN, and MF_NOSECTOR', () => {
  for (const mapName of ['E1M5', 'E1M8', 'E1M9']) {
    const level = G_LoadLevel(wad, mapName, 2);
    const mo = level.player.mo!;
    const out = new Float32Array(1024 * SPRITE_FLOATS);
    const { opaqueCount, fuzzCount } = buildSpriteList(
      level.sim.sectors,
      spriteDefs,
      wad,
      (name) => layerByName.get(name),
      mo.x,
      mo.y,
      out,
      1024,
    );
    const total = opaqueCount + fuzzCount;
    assert.ok(total > 0);
    for (let i = 0; i < total; i++) {
      const flags = out[i * SPRITE_FLOATS + 4] | 0;
      const mobjType = (flags >> 8) & 255;
      assert.notEqual(mobjType, MT.MT_TELEPORTMAN, `${mapName} must never emit MT_TELEPORTMAN sprite`);
    }
  }

  // Even if an S_NULL or MF_NOSECTOR mobj were ever present in a sector thingList,
  // isRenderableMobj and buildSpriteList must skip it defensively.
  const level = G_LoadLevel(wad, 'E1M5', 2);
  const mo = level.player.mo!;
  const phantom: PMobj = {
    ...mo,
    player: null,
    removed: false,
    type: MT.MT_TELEPORTMAN,
    state: S_NULL,
    flags: MF.MF_NOBLOCKMAP, // even without MF_NOSECTOR, state === S_NULL must be skipped
    snext: null,
    sprev: null,
  };
  assert.equal(isRenderableMobj(phantom), false);
  assert.equal(isRenderableMobj({ ...phantom, state: S.S_TROO_STND, flags: MF.MF_NOSECTOR }), false);
  assert.equal(isRenderableMobj({ ...phantom, state: S.S_TROO_STND, flags: 0, removed: true }), false);
  assert.equal(isRenderableMobj(mo), false); // player itself is skipped
  assert.equal(isRenderableMobj({ ...phantom, state: S.S_TROO_STND, flags: 0 }), true);

  const syntheticSector = { ...level.sim.sectors[0], thingList: phantom };
  const out = new Float32Array(16 * SPRITE_FLOATS);
  const res = buildSpriteList([syntheticSector], spriteDefs, wad, (n) => layerByName.get(n), mo.x, mo.y, out, 16);
  assert.equal(res.opaqueCount, 0);
  assert.equal(res.fuzzCount, 0);
});

test('computeSpriteLift is 0 for projectiles, explosions, puffs, blood, airborne & ceiling sprites, and clamps grounded lift to ceilingZ', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const p = level.player.mo!;

  // 1. Rocket in flight (MISLA1) and exploding (MISLB0/C0/D0 after P_ExplodeMissile clears MF_MISSILE)
  const rocket = P_SpawnMobj(p.x, p.y, p.floorZ, MT.MT_ROCKET);
  assert.equal(computeSpriteLift(rocket, 14, 13), 0, 'in-flight rocket lift must be 0');
  P_ExplodeMissile(rocket);
  assert.equal(rocket.flags & MF.MF_MISSILE, 0, 'P_ExplodeMissile clears MF_MISSILE');
  assert.notEqual(rocket.flags & MF.MF_NOGRAVITY, 0, 'exploded rocket retains MF_NOGRAVITY');
  assert.equal(computeSpriteLift(rocket, 60, 29), 0, 'MISLB0 explosion must not jump +31 units');
  assert.equal(computeSpriteLift(rocket, 72, 34), 0, 'MISLC0 explosion must not jump +38 units');
  assert.equal(computeSpriteLift(rocket, 86, 43), 0, 'MISLD0 explosion must not jump +43 units');

  // 2. Baron & Imp fireballs (on impact too)
  const bruiserShot = P_SpawnMobj(p.x, p.y, p.floorZ, MT.MT_BRUISERSHOT);
  P_ExplodeMissile(bruiserShot);
  assert.equal(computeSpriteLift(bruiserShot, 40, 8), 0, 'BAL7E0 Baron fireball impact must not jump +32');

  const impShot = P_SpawnMobj(p.x, p.y, p.floorZ, MT.MT_TROOPSHOT);
  P_ExplodeMissile(impShot);
  assert.equal(computeSpriteLift(impShot, 44, 24), 0, 'BAL1E0 Imp fireball impact must not jump +20');

  // 3. Bullet puff, teleport fog, and blood (even when z == floorZ)
  const puff = P_SpawnMobj(p.x, p.y, p.floorZ, MT.MT_PUFF);
  assert.equal(computeSpriteLift(puff, 15, 7), 0, 'MT_PUFF must not lift');

  const fog = P_SpawnMobj(p.x, p.y, p.floorZ, MT.MT_TFOG);
  assert.equal(computeSpriteLift(fog, 37, 33), 0, 'MT_TFOG must not lift');

  const blood = P_SpawnMobj(p.x, p.y, p.floorZ, MT.MT_BLOOD);
  assert.equal(computeSpriteLift(blood, 11, 6), 0, 'MT_BLOOD must not lift');

  // 4. Ceiling-hanging decoration (MF_SPAWNCEILING)
  const hanger = P_SpawnMobj(p.x, p.y, ONCEILINGZ, MT.MT_MISC51);
  assert.equal(computeSpriteLift(hanger, 68, 60), 0, 'MF_SPAWNCEILING must not lift');

  // 5. Airborne grounded-type actor (mo.z > mo.floorZ)
  const airborneImp = {
    flags: MF.MF_SOLID | MF.MF_SHOOTABLE | MF.MF_COUNTKILL,
    type: MT.MT_TROOP,
    z: 32 * FRACUNIT,
    floorZ: 0,
    ceilingZ: 128 * FRACUNIT,
  };
  assert.equal(computeSpriteLift(airborneImp, 57, 52), 0, 'airborne monster must not lift');

  // 6. Grounded monster & flat corpse get clean 1..5 unit lift so floor depth never slices them
  const groundedImp = { ...airborneImp, z: 0 };
  assert.equal(computeSpriteLift(groundedImp, 57, 52), 5);
  const corpse = { flags: MF.MF_CORPSE, type: MT.MT_MISC71, z: 0, floorZ: 0, ceilingZ: 128 * FRACUNIT };
  assert.equal(computeSpriteLift(corpse, 10, 5), 5);

  // 7. Tall pillar (ELECA0: h=128, top=123) clamped so top never penetrates mo.ceilingZ
  const pillarLow = { flags: MF.MF_SOLID, type: MT.MT_MISC48, z: 0, floorZ: 0, ceilingZ: 125 * FRACUNIT };
  assert.equal(computeSpriteLift(pillarLow, 128, 123), 2, 'lift must clamp to ceiling headroom');
  const pillarVeryLow = { flags: MF.MF_SOLID, type: MT.MT_MISC48, z: 0, floorZ: 0, ceilingZ: 120 * FRACUNIT };
  assert.equal(computeSpriteLift(pillarVeryLow, 128, 123), 0, 'must not push sprite deeper into low ceiling');
});

test('MF_SHADOW sprites partition into back-to-front fuzz slice and WebGPU fuzz pipeline disables depth writes', () => {
  const level = G_LoadLevel(wad, 'E1M5', 2);
  const mo = level.player.mo!;
  const out = new Float32Array(1024 * SPRITE_FLOATS);
  const { opaqueCount, fuzzCount } = buildSpriteList(
    level.sim.sectors,
    spriteDefs,
    wad,
    (name) => layerByName.get(name),
    mo.x,
    mo.y,
    out,
    1024,
  );
  assert.ok(opaqueCount > 0, 'E1M5 has opaque sprites');
  assert.equal(fuzzCount, 9, 'E1M5 skill 2 has 9 Spectres in fuzz slice');

  // Verify zero MF_SHADOW sprites in opaque slice.
  for (let i = 0; i < opaqueCount; i++) {
    const flags = out[i * SPRITE_FLOATS + 4] | 0;
    assert.equal(flags & 2, 0, `opaque sprite ${i} must not have MF_SHADOW bit`);
  }

  // Verify every sprite in fuzz slice has MF_SHADOW and is sorted back-to-front (descending distSq).
  const vx = mo.x / FRACUNIT;
  const vz = -(mo.y / FRACUNIT);
  let prevDistSq = Infinity;
  for (let i = 0; i < fuzzCount; i++) {
    const o = (opaqueCount + i) * SPRITE_FLOATS;
    const flags = out[o + 4] | 0;
    assert.notEqual(flags & 2, 0, `fuzz sprite ${i} must have MF_SHADOW bit`);
    const dx = out[o + 0] - vx;
    const dz = out[o + 2] - vz;
    const distSq = dx * dx + dz * dz;
    assert.ok(distSq <= prevDistSq + 1e-3, 'fuzz sprites must be sorted back-to-front');
    prevDistSq = distSq;
  }

  // Verify vanilla 50-entry fuzz table invariants.
  assert.equal(FUZZ_SIGN.length, 50);
  assert.equal(FUZZ_DY.length, 50);
  assert.equal(FUZZ_DARKEN.length, 50);
  for (let i = 0; i < 50; i++) {
    assert.ok(FUZZ_DY[i] >= -3 && FUZZ_DY[i] <= 1);
    assert.ok(FUZZ_DARKEN[i] > 0.3 && FUZZ_DARKEN[i] < 0.85);
  }

  // Verify WebGPU createBillboardPass builds opaque (depthWriteEnabled: true) and
  // fuzz (depthWriteEnabled: false, no blend, @group(1) fuzzBg) pipelines cleanly.
  const g = globalThis as Record<string, unknown>;
  if (!g.GPUShaderStage) g.GPUShaderStage = { VERTEX: 1, FRAGMENT: 2, COMPUTE: 4 };
  if (!g.GPUBufferUsage) g.GPUBufferUsage = { UNIFORM: 64, COPY_DST: 8 };
  const pipelines: GPURenderPipelineDescriptor[] = [];
  const shaderCodes: string[] = [];
  const mockDevice = {
    createShaderModule(desc: GPUShaderModuleDescriptor) {
      shaderCodes.push(desc.code);
      return desc as unknown as GPUShaderModule;
    },
    createBindGroupLayout(desc: GPUBindGroupLayoutDescriptor) {
      return desc as unknown as GPUBindGroupLayout;
    },
    createPipelineLayout(desc: GPUPipelineLayoutDescriptor) {
      return desc as unknown as GPUPipelineLayout;
    },
    createRenderPipeline(desc: GPURenderPipelineDescriptor) {
      pipelines.push(desc);
      return desc as unknown as GPURenderPipeline;
    },
    createBuffer(desc: GPUBufferDescriptor) {
      return desc as unknown as GPUBuffer;
    },
  } as unknown as GPUDevice;

  createBillboardPass(mockDevice, 'bgra8unorm');
  assert.equal(pipelines.length, 2, 'must build both opaque and fuzz pipelines');
  const [opaqueDesc, fuzzDesc] = pipelines;
  assert.equal(opaqueDesc.depthStencil?.depthWriteEnabled, true);
  assert.equal(opaqueDesc.depthStencil?.depthCompare, 'less');
  assert.equal(fuzzDesc.depthStencil?.depthWriteEnabled, false, 'fuzz pass must disable depth writes');
  assert.equal(fuzzDesc.depthStencil?.depthCompare, 'less', 'fuzz pass must still depth-test against walls/actors in front');
  // Neither pipeline needs alpha blending (refraction writes directly from fuzzBg snapshot).
  const opaqueTargets = Array.from(opaqueDesc.fragment!.targets);
  const fuzzTargets = Array.from(fuzzDesc.fragment!.targets);
  assert.equal(opaqueTargets[0]?.blend, undefined);
  assert.equal(fuzzTargets[0]?.blend, undefined);
  // Shaders must not apply unconditional floor lift.
  for (const code of shaderCodes) {
    assert.ok(!code.includes('max(0.0, size.y - topOffset)'), 'vertex shader must not apply unconditional sprite lift');
  }
  assert.ok(shaderCodes[1].includes('fuzzBg'), 'fuzz shader must sample scene snapshot fuzzBg');
});

test('DEMO1, DEMO2, and DEMO3 playsim traces match vanilla reference parity identically', () => {
  const expected: Record<string, { tic: number; prnd: number; draws: number; x: number; y: number; ang: number; health: number }> = {
    DEMO1: { tic: 5025, prnd: 181, draws: 25013, x: 87385351, y: 84364146, ang: 2514731840, health: 0 },
    DEMO2: { tic: 3835, prnd: 75, draws: 15691, x: -9362093, y: -84944896, ang: 2688383391, health: 0 },
    DEMO3: { tic: 2133, prnd: 207, draws: 22991, x: -91417116, y: -164628508, ang: 2593932736, health: 0 },
  };

  for (const [name, exp] of Object.entries(expected)) {
    const startDraws = pRandomCount();
    const demo = readDemo(wad, name);
    const level = G_LoadLevel(wad, `E${demo.episode}M${demo.map}`);
    const { player } = level;
    const mo = player.mo!;
    for (let t = 0; t < demo.cmds.length; t++) {
      const c = demo.cmds[t];
      player.cmd.forwardMove = c.forwardMove;
      player.cmd.sideMove = c.sideMove;
      player.cmd.angleTurn = c.angleTurn;
      player.cmd.buttons = c.buttons;
      P_Ticker([player]);
    }
    const { prndIndex } = randomIndices();
    assert.equal(demo.cmds.length - 1, exp.tic, `${name} tic count`);
    assert.equal(prndIndex, exp.prnd, `${name} prndIndex`);
    assert.equal(pRandomCount() - startDraws, exp.draws, `${name} P_Random draws`);
    assert.equal(mo.x, exp.x, `${name} final x`);
    assert.equal(mo.y, exp.y, `${name} final y`);
    assert.equal(mo.angle >>> 0, exp.ang, `${name} final angle`);
    assert.equal(player.health, exp.health, `${name} final health`);
  }
});
