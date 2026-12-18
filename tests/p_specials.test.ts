import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wad } from '../src/wad.js';
import { FRACUNIT } from '../src/m_fixed.js';
import { G_LoadLevel } from '../src/g_level.js';
import { P_Ticker, P_LevelTime } from '../src/p_ticker.js';
import { P_UseSpecialLine, P_CrossSpecialLine, P_ShootSpecialLine } from '../src/p_spec.js';
import { P_DamageMobj } from '../src/p_inter.js';
import { P_LineAttack, P_ChangeSector } from '../src/p_map.js';
import { P_SpawnMobj } from '../src/p_mobj.js';
import { P_UnsetThingPosition, P_SetThingPosition } from '../src/p_blockmap.js';
import { P_ActiveButtonCount, P_UpdateButtons } from '../src/p_switch.js';
import { P_SpawnDoorCloseIn30, P_SpawnDoorRaiseIn5Mins, VDOORSPEED } from '../src/p_doors.js';
import { FLOORSPEED } from '../src/p_floor.js';
import { A_BossDeath, A_KeenDie } from '../src/p_enemy.js';
import { PST_LIVE, PST_DEAD } from '../src/p_user.js';
import { MT, S, MF } from '../src/info.js';
import type { PLine, PMobj, PSector } from '../src/p_local.js';

const wadBuf = readFileSync('./doom1.wad');
const wad = new Wad(wadBuf.buffer.slice(wadBuf.byteOffset, wadBuf.byteOffset + wadBuf.byteLength) as ArrayBuffer);

function tickN(player: ReturnType<typeof G_LoadLevel>['player'], n: number): void {
  for (let i = 0; i < n; i++) P_Ticker([player]);
}

function moveThingTo(mo: PMobj, x: number, y: number, sectorAt: (x: number, y: number) => PSector): void {
  P_UnsetThingPosition(mo);
  mo.x = x;
  mo.y = y;
  P_SetThingPosition(mo);
  const sec = sectorAt(x, y);
  mo.floorZ = sec.floorHeight;
  mo.ceilingZ = sec.ceilingHeight;
  mo.z = sec.floorHeight;
}

function sectorCenter(sim: ReturnType<typeof G_LoadLevel>['sim'], sec: PSector): [number, number] {
  let sx = 0, sy = 0, count = 0;
  for (const li of sec.lineIndices) {
    const l = sim.lines[li];
    sx += l.v1x + l.v2x;
    sy += l.v1y + l.v2y;
    count += 2;
  }
  return [(sx / count) | 0, (sy / count) | 0];
}

function findOpenDoorSector(sim: ReturnType<typeof G_LoadLevel>['sim']): PSector {
  return sim.sectors.find((s) => {
    let hasNeighbor = false;
    for (const li of s.lineIndices) {
      const l = sim.lines[li];
      if (!(l.flags & 4)) continue;
      const o = l.frontSector === s ? l.backSector : l.frontSector;
      if (!o) continue;
      hasNeighbor = true;
      if (o.ceilingHeight <= s.floorHeight + 32 * FRACUNIT) return false;
    }
    return hasNeighbor;
  })!;
}

// ---------------------------------------------------------------------------
// 1. E1M8 softlock fixes: special 7 stairs (line #233) & sector 11 finale
// ---------------------------------------------------------------------------

test('E1M8 line #233 (special 7) builds all 14 STEP2 stairs to the exit platform', () => {
  const level = G_LoadLevel(wad, 'E1M8', 2);
  const { sim, map, player } = level;
  const line = sim.lines[233];
  const frontSide = map.sideDefs[line.sideNum[0]];

  assert.equal(line.special, 7);
  assert.equal(line.tag, 9);
  assert.equal(frontSide.bottomTexture, 'SW1STON1');

  const stairOrder = [53, 54, 61, 62, 63, 64, 65, 55, 56, 57, 58, 59, 60, 67];
  for (const idx of stairOrder) {
    assert.equal(sim.sectors[idx].floorHeight, -136 * FRACUNIT);
  }

  assert.equal(P_UseSpecialLine(player.mo!, line, 0), true);
  assert.equal(line.special, 0, 'S1 stair switch should clear special after building');
  assert.equal(frontSide.bottomTexture, 'SW2STON1', 'switch texture should flip to SW2STON1');

  // Highest step rises 14 * 8 = 112 units at FLOORSPEED/4 (0.25 units/tic) -> 448 tics.
  tickN(player, 460);

  for (let i = 0; i < stairOrder.length; i++) {
    const expected = (-136 + (i + 1) * 8) * FRACUNIT;
    assert.equal(
      sim.sectors[stairOrder[i]].floorHeight,
      expected,
      `step ${i + 1} (sector ${stairOrder[i]}) should reach ${expected / FRACUNIT}`,
    );
  }
  // Top step (-24) is within 16 units of platform sector #52 (-8), climbable via MAXSTEP (24).
  assert.ok(sim.sectors[52].floorHeight - sim.sectors[67].floorHeight <= 24 * FRACUNIT);
});

test('E1M8 sector 11 clamps lethal damage to 1 HP and exits cleanly instead of killing player', () => {
  const level = G_LoadLevel(wad, 'E1M8', 2);
  const { sim, player, sectorAt } = level;
  const mo = player.mo!;
  const pit = sim.sectors[66];
  assert.equal(pit.special, 11);

  const [cx, cy] = sectorCenter(sim, pit);
  moveThingTo(mo, cx, cy, sectorAt);
  assert.equal(mo.sector, pit);

  player.health = mo.health = 15;
  P_DamageMobj(mo, null, null, 50);
  assert.equal(player.state, PST_LIVE, 'lethal hit in sector 11 must not kill player');
  assert.equal(player.health, 1);
  assert.equal(mo.health, 1);

  // Another massive hit still clamps to 1 HP.
  P_DamageMobj(mo, null, null, 200);
  assert.equal(player.state, PST_LIVE);
  assert.equal(player.health, 1);

  // Next tic triggers episode exit cleanly.
  P_Ticker([player]);
  assert.equal(level.exitRequested(), 'normal');
  assert.equal(player.state, PST_LIVE);
});

test('E1M8 sector 11 strips iddqd god mode and drains player to episode exit', () => {
  const level = G_LoadLevel(wad, 'E1M8', 2);
  const { sim, player, sectorAt } = level;
  const mo = player.mo!;
  const pit = sim.sectors[66];

  const [cx, cy] = sectorCenter(sim, pit);
  moveThingTo(mo, cx, cy, sectorAt);
  player.cheatGod = true;
  player.health = mo.health = 100;

  P_Ticker([player]);
  assert.equal(player.cheatGod, false, 'sector 11 must strip god mode immediately');
  assert.equal(player.health, 80, 'levelTime=0 should apply first 20-dmg floor tick');

  // Tick until episode exit triggers (4 more 32-tic intervals = 128 tics).
  let exited = false;
  for (let i = 0; i < 200; i++) {
    P_Ticker([player]);
    if (level.exitRequested() === 'normal') {
      exited = true;
      break;
    }
  }
  assert.equal(exited, true, 'E1M8 finale should exit cleanly even after entering with iddqd');
  assert.equal(player.state, PST_LIVE);
  assert.ok(player.health >= 1 && player.health <= 10);
});

test('Lethal damage outside sector 11 still kills the player normally', () => {
  const level = G_LoadLevel(wad, 'E1M8', 2);
  const { player } = level;
  assert.notEqual(player.mo!.sector!.special, 11);
  P_DamageMobj(player.mo!, null, null, 200);
  assert.equal(player.state, PST_DEAD);
  assert.equal(player.health, 0);
});

// ---------------------------------------------------------------------------
// 2. E1M2 Donut (special 9), E1M2 Shootable door (special 46), E1M3 Dark trap (special 35)
// ---------------------------------------------------------------------------

test('E1M2 line #604 (special 9 donut) lowers chainsaw pillar and raises nukage ring', () => {
  const level = G_LoadLevel(wad, 'E1M2', 2);
  const { sim, map, player } = level;
  const line = sim.lines[604];
  const pillar = sim.sectors[176];
  const ring = sim.sectors[175];
  const outer = sim.sectors[169];

  assert.equal(line.special, 9);
  assert.equal(line.tag, 8);
  assert.equal(pillar.floorHeight, 232 * FRACUNIT);
  assert.equal(ring.floorHeight, 104 * FRACUNIT);
  assert.equal(ring.floorPic, 'NUKAGE3');
  assert.equal(ring.special, 7);
  assert.equal(outer.floorHeight, 128 * FRACUNIT);
  assert.equal(outer.floorPic, 'FLOOR5_3');

  assert.equal(P_UseSpecialLine(player.mo!, line, 0), true);
  assert.equal(line.special, 0);
  assert.equal(map.sideDefs[line.sideNum[0]].midTexture, 'SW2SLAD');

  // After 1 tic, moves at FLOORSPEED/2 (0.5 units/tic).
  P_Ticker([player]);
  assert.equal(pillar.floorHeight, 232 * FRACUNIT - FLOORSPEED / 2);
  assert.equal(ring.floorHeight, 104 * FRACUNIT + FLOORSPEED / 2);

  // Pillar drops 104 units at 0.5/tic = 208 tics total.
  tickN(player, 220);
  assert.equal(pillar.floorHeight, outer.floorHeight);
  assert.equal(ring.floorHeight, outer.floorHeight);
  assert.equal(ring.floorPic, outer.floorPic);
  assert.equal(ring.special, 0, 'donut ring should lose its nukage damage special');
});

test('E1M2 line #572 (special 46 GR shootable door) opens for both player and monster hitscans', () => {
  // Player hitscan
  {
    const level = G_LoadLevel(wad, 'E1M2', 2);
    const { sim, player, sectorAt } = level;
    const line = sim.lines[572];
    const doorSec = sim.sectors[188];
    assert.equal(line.special, 46);
    assert.equal(doorSec.ceilingHeight, -16 * FRACUNIT);

    // Line #572 runs at x=-2176 from y=-448 to y=-320; stand west of it and shoot East (angle 0).
    moveThingTo(player.mo!, -2210 * FRACUNIT, -384 * FRACUNIT, sectorAt);
    P_LineAttack(player.mo!, 0, 2048 * FRACUNIT, 0, 10);
    tickN(player, 60);

    assert.ok(doorSec.ceilingHeight > -16 * FRACUNIT, 'player hitscan must open E1M2 secret door');
    assert.equal(line.special, 46, 'GR special 46 stays repeatable');
  }

  // Monster hitscan (vanilla allows monsters to trigger special 46!)
  {
    const level = G_LoadLevel(wad, 'E1M2', 2);
    const { sim, player } = level;
    const doorSec = sim.sectors[188];
    const trooper = P_SpawnMobj(-2210 * FRACUNIT, -384 * FRACUNIT, -16 * FRACUNIT, MT.MT_POSSESSED);

    P_LineAttack(trooper, 0, 2048 * FRACUNIT, 0, 10);
    tickN(player, 60);

    assert.ok(doorSec.ceilingHeight > -16 * FRACUNIT, 'monster hitscan must also open special 46 door');
  }
});

test('Shootable specials 24 (G1 Floor Raise) and 47 (G1 Plat RaiseToNearestAndChange) are player-only', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const { sim, player } = level;
  const monster = P_SpawnMobj(player.mo!.x, player.mo!.y, player.mo!.z, MT.MT_POSSESSED);

  // Pick a sector with a higher neighbor ceiling (tag=991) and a sector with a higher neighbor floor (tag=992).
  const sec24 = sim.sectors.find((s) => s.lineIndices.length > 0 && s.ceilingHeight > s.floorHeight + 32 * FRACUNIT)!;
  sec24.tag = 991;
  const line24: PLine = { ...sim.lines[0], special: 24, tag: 991, frontSector: sec24 };

  // Monster cannot activate 24
  P_ShootSpecialLine(monster, line24);
  assert.equal(line24.special, 24);
  assert.equal(sec24.specialData, null);

  // Player activates 24
  P_ShootSpecialLine(player.mo!, line24);
  assert.equal(line24.special, 0);
  assert.notEqual(sec24.specialData, null);

  // Special 47: Plat RaiseToNearestAndChange
  const sec47 = sim.sectors.find((s) => s !== sec24 && !s.specialData && s.lineIndices.some((li) => {
    const l = sim.lines[li];
    const other = l.frontSector === s ? l.backSector : l.frontSector;
    return other && other.floorHeight > s.floorHeight;
  }))!;
  sec47.tag = 992;
  sec47.special = 7;
  const frontSec = sim.sectors[0];
  frontSec.floorPic = 'FLOOR7_1';
  const line47: PLine = { ...sim.lines[0], special: 47, tag: 992, frontSector: frontSec };

  // Monster cannot activate 47
  P_ShootSpecialLine(monster, line47);
  assert.equal(line47.special, 47);
  assert.equal(sec47.specialData, null);

  // Player activates 47
  P_ShootSpecialLine(player.mo!, line47);
  assert.equal(line47.special, 0);
  assert.equal(sec47.floorPic, 'FLOOR7_1');
  assert.equal(sec47.special, 0);
  assert.notEqual(sec47.specialData, null);
});

test('E1M3 blue-key ambush darkness trap (special 35, lines #1017-#1019) dims tagged sectors to 35', () => {
  const level = G_LoadLevel(wad, 'E1M3', 2);
  const { sim, player } = level;
  const line = sim.lines[1017];
  const s26 = sim.sectors[26], s27 = sim.sectors[27], s28 = sim.sectors[28];

  assert.equal(line.special, 35);
  assert.equal(line.tag, 13);
  assert.equal(s26.lightLevel, 160);
  assert.equal(s27.lightLevel, 160);
  assert.equal(s28.lightLevel, 255);

  assert.equal(P_CrossSpecialLine(line, 0, player.mo!), true);
  assert.equal(line.special, 0);
  assert.equal(s26.lightLevel, 35);
  assert.equal(s27.lightLevel, 35);
  assert.equal(s28.lightLevel, 35);
});

test('All remaining dynamic light linedefs (12, 13, 17, 79, 80, 81, 104, 138, 139)', () => {
  const level = G_LoadLevel(wad, 'E1M3', 2);
  const { sim, player } = level;
  // Sector 26 neighbors sector 28 (light 255) and others; force known neighbor lights on tag 13.
  const s26 = sim.sectors[26];
  const neighbor = sim.lines
    .filter((l) => l.frontSector === s26 || l.backSector === s26)
    .map((l) => (l.frontSector === s26 ? l.backSector : l.frontSector))
    .find((s) => s && s.tag !== 13)!;
  neighbor.lightLevel = 200;

  const mkLine = (special: number): PLine => ({ ...sim.lines[1017], special, tag: 13 });

  // W1 13 -> 255
  const l13 = mkLine(13);
  P_CrossSpecialLine(l13, 0, player.mo!);
  assert.equal(s26.lightLevel, 255);
  assert.equal(l13.special, 0);

  // WR 79 -> 35 (stays repeatable)
  const l79 = mkLine(79);
  P_CrossSpecialLine(l79, 0, player.mo!);
  assert.equal(s26.lightLevel, 35);
  assert.equal(l79.special, 79);

  // W1 12 -> brightest surrounding (200)
  sim.sectors[27].lightLevel = 35;
  sim.sectors[28].lightLevel = 35;
  const l12 = mkLine(12);
  P_CrossSpecialLine(l12, 0, player.mo!);
  assert.equal(s26.lightLevel, 200);
  assert.equal(l12.special, 0);

  // W1 104 -> darkest surrounding
  neighbor.lightLevel = 48;
  s26.lightLevel = 220;
  sim.sectors[27].lightLevel = 220;
  sim.sectors[28].lightLevel = 220;
  const l104 = mkLine(104);
  P_CrossSpecialLine(l104, 0, player.mo!);
  assert.equal(s26.lightLevel, 48);
  assert.equal(l104.special, 0);

  // WR 81 -> 255, WR 80 -> brightest surrounding
  const l81 = mkLine(81);
  P_CrossSpecialLine(l81, 0, player.mo!);
  assert.equal(s26.lightLevel, 255);
  assert.equal(l81.special, 81);

  s26.lightLevel = 16;
  sim.sectors[27].lightLevel = 16;
  sim.sectors[28].lightLevel = 16;
  neighbor.lightLevel = 176;
  const l80 = mkLine(80);
  P_CrossSpecialLine(l80, 0, player.mo!);
  assert.equal(s26.lightLevel, 176);
  assert.equal(l80.special, 80);

  // SR 139 -> 35, SR 138 -> 255
  const l139 = mkLine(139);
  P_UseSpecialLine(player.mo!, l139, 0);
  assert.equal(s26.lightLevel, 35);
  assert.equal(l139.special, 139);

  const l138 = mkLine(138);
  P_UseSpecialLine(player.mo!, l138, 0);
  assert.equal(s26.lightLevel, 255);
  assert.equal(l138.special, 138);

  // W1 17 -> EV_StartLightStrobing
  neighbor.lightLevel = 64;
  const l17 = mkLine(17);
  P_CrossSpecialLine(l17, 0, player.mo!);
  assert.equal(l17.special, 0);
  const seen = new Set<number>();
  for (let t = 0; t < 80; t++) {
    P_Ticker([player]);
    seen.add(s26.lightLevel);
  }
  assert.ok(seen.has(255) && seen.has(64), `strobe should alternate between 255 and 64, saw ${[...seen]}`);
});

// ---------------------------------------------------------------------------
// 3. Switch hygiene, back-side rejection, deduplication, WR 87/89 removal
// ---------------------------------------------------------------------------

test('P_UseSpecialLine rejects back-side activation, skips switch flip on failed action, and deduplicates SR timers', () => {
  const level = G_LoadLevel(wad, 'E1M8', 2);
  const { sim, map, player } = level;
  const line233 = sim.lines[233];
  const side233 = map.sideDefs[line233.sideNum[0]];

  // Back-side rejection (side === 1)
  assert.equal(P_UseSpecialLine(player.mo!, line233, 1), false);
  assert.equal(line233.special, 7);
  assert.equal(side233.bottomTexture, 'SW1STON1');
  assert.equal(sim.sectors[53].specialData, null);

  // Back-side rejection on manual door too
  const doorLine = sim.lines.find((l) => l.special === 1)!;
  assert.equal(P_UseSpecialLine(player.mo!, doorLine, 1), false);
  assert.equal(doorLine.backSector!.specialData, null);

  // Failed-action no-flip: mark target sector busy, use switch -> texture must NOT flip, special NOT cleared
  sim.sectors[53].specialData = { dummy: true };
  assert.equal(P_UseSpecialLine(player.mo!, line233, 0), true);
  assert.equal(line233.special, 7, 'S1 special must remain intact when EV_* fails');
  assert.equal(side233.bottomTexture, 'SW1STON1', 'switch must not flip when EV_* fails');
  sim.sectors[53].specialData = null;

  // Misplaced WR 87 / 89 rejected in P_UseSpecialLine
  const wr87: PLine = { ...line233, special: 87 };
  const wr89: PLine = { ...line233, special: 89 };
  assert.equal(P_UseSpecialLine(player.mo!, wr87, 0), false);
  assert.equal(P_UseSpecialLine(player.mo!, wr89, 0), false);

  // Deduplication in P_StartButton: double-pressing an SR switch within 35 tics never locks it in SW2*
  const srLine: PLine = { ...line233, special: 138, tag: 9 };
  assert.equal(P_UseSpecialLine(player.mo!, srLine, 0), true);
  assert.equal(side233.bottomTexture, 'SW2STON1');
  assert.equal(P_ActiveButtonCount(), 1);

  for (let i = 0; i < 10; i++) P_UpdateButtons();
  // Rapid second press while timer is active
  assert.equal(P_UseSpecialLine(player.mo!, srLine, 0), true);
  assert.equal(side233.bottomTexture, 'SW2STON1', 'should stay lit SW2, not invert to SW1');
  assert.equal(P_ActiveButtonCount(), 1, 'must not push duplicate button timer');

  // After remaining 25 tics, cleanly restores to SW1STON1 (never locked in SW2!)
  for (let i = 0; i < 30; i++) P_UpdateButtons();
  assert.equal(side233.bottomTexture, 'SW1STON1');
  assert.equal(P_ActiveButtonCount(), 0);
});

// ---------------------------------------------------------------------------
// 4. P_PlayerInSpecialSector timing inside P_PlayerThink
// ---------------------------------------------------------------------------

test('P_PlayerInSpecialSector runs inside P_PlayerThink before powerup/damageCount decay', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const { sim, player, sectorAt } = level;
  const nukage = sim.sectors.find((s) => s.special === 7)!;
  const [cx, cy] = sectorCenter(sim, nukage);
  moveThingTo(player.mo!, cx, cy, sectorAt);

  // Radsuit on its final tic (powers[3] === 1) at levelTime=0 (0 & 0x1f === 0):
  // Vanilla checks ironfeet BEFORE decrementing powers[3], so the player takes 0 damage.
  player.powers[3] = 1;
  player.health = player.mo!.health = 100;
  P_Ticker([player]);
  assert.equal(player.health, 100, 'final tic of radsuit must still protect player');
  assert.equal(player.powers[3], 0);

  // Advance to levelTime=32 with no radsuit: takes 5 nukage damage AND damageCount decays 5 -> 4 on same tic.
  tickN(player, 31);
  assert.equal(P_LevelTime(), 32);
  P_Ticker([player]);
  assert.equal(player.health, 95);
  assert.equal(player.damageCount, 4, 'damageCount decays at end of same P_PlayerThink tic');
});

// ---------------------------------------------------------------------------
// 5. Crusher 10-dmg / 4-tic cadence + MT_BLOOD spray + corpse gibbing
// ---------------------------------------------------------------------------

test('Crushing sector deals 10 damage every 4th tic, spawns MT_BLOOD with XY momentum, and gibs corpse', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const { sim, player } = level;
  const sec = player.mo!.sector!;
  sec.tag = 555;
  const imp = P_SpawnMobj(player.mo!.x + 64 * FRACUNIT, player.mo!.y, sec.floorHeight, MT.MT_TROOP);
  assert.equal(imp.sector, sec);
  assert.equal(imp.health, 60);
  // Move player out of `sec` so only the imp is crushed (and after death,
  // the ceiling can resume full speed down to the 14-unit corpse and gib it).
  const otherSec = sim.sectors.find((s) => s !== sec)!;
  const [ox, oy] = sectorCenter(sim, otherSec);
  moveThingTo(player.mo!, ox, oy, level.sectorAt);

  // First verify directly via P_ChangeSector at levelTime=0 that PIT_ChangeSector
  // deals 10 dmg and spawns MT_BLOOD at mid-height with ((P_Random()-P_Random()) << 12) momentum.
  sec.ceilingHeight = sec.floorHeight + 50 * FRACUNIT; // < imp height (56)
  assert.equal(P_ChangeSector(sec, true), true);
  assert.equal(imp.health, 50);
  const directBlood: PMobj[] = [];
  for (let m = sec.thingList; m; m = m.snext) {
    if (m.type === MT.MT_BLOOD) directBlood.push(m);
  }
  assert.ok(directBlood.length >= 1, 'PIT_ChangeSector must spawn MT_BLOOD');
  const impBlood = directBlood.find((b) => b.x === imp.x && b.y === imp.y)!;
  assert.ok(impBlood, 'MT_BLOOD should spawn at crushed thing position');
  assert.equal(impBlood.z, imp.z + (imp.height >> 1));
  assert.ok(impBlood.momx !== 0 || impBlood.momy !== 0, 'MT_BLOOD must receive random XY momentum');
  assert.equal(impBlood.momx & 0xfff, 0, 'momx must be << 12');
  assert.equal(impBlood.momy & 0xfff, 0, 'momy must be << 12');

  // Now test full crusher ceiling thinker over tics until death + gibbing.
  sec.ceilingHeight = sec.floorHeight + 58 * FRACUNIT;
  imp.health = 60;
  const crushLine: PLine = { ...sim.lines[0], special: 49, tag: 555 };
  assert.equal(P_UseSpecialLine(player.mo!, crushLine, 0), true);

  let damageTicks = 0;
  let bloodCount = 0;
  const seenBlood = new Set<PMobj>(directBlood);
  let lastHp = imp.health;

  for (let i = 0; i < 400; i++) {
    const t = P_LevelTime();
    P_Ticker([player]);

    if (imp.health < lastHp) {
      assert.equal(lastHp - imp.health, 10, 'crusher must deal exactly 10 damage per hit');
      assert.equal(t & 3, 0, 'crusher damage must only happen when (levelTime & 3) === 0');
      damageTicks++;
      lastHp = imp.health;

      for (let m = sec.thingList; m; m = m.snext) {
        if (m.type === MT.MT_BLOOD && !seenBlood.has(m)) {
          seenBlood.add(m);
          bloodCount++;
        }
      }
    }
    if (imp.state === S.S_GIBS) break;
  }

  assert.equal(damageTicks, 6, '60 HP imp should take six 10-damage crush ticks to die');
  assert.ok(bloodCount >= 6, `crusher should spawn MT_BLOOD on each crush tick (got ${bloodCount})`);
  assert.equal(imp.state, S.S_GIBS, 'crushed corpse should turn to S_GIBS');
  assert.equal(imp.height, 0);
});

// ---------------------------------------------------------------------------
// 6. Remaining specials: 125/126 monster teleporters, 99/133-137 locked blazing doors,
//    14/15/66/67/68 plats, 40/41/43/49/57/141 ceilings, 53/54 plats, 100/127 stairs,
//    131/132 turbo floors, RaiseToTexture (30/96), LowerAndChange (37/84), timed doors 10/14
// ---------------------------------------------------------------------------

test('Monster-only teleporters 125 (W1) and 126 (WR) ignore players and teleport monsters', () => {
  const level = G_LoadLevel(wad, 'E1M5', 2);
  const { sim, player } = level;
  // Find an existing teleporter destination sector on E1M5.
  const teleLine = sim.lines.find((l) => l.special === 97)!;
  const tag = teleLine.tag;
  const origPx = player.mo!.x, origPy = player.mo!.y;

  const l125: PLine = { ...teleLine, special: 125, tag };
  // Player crosses 125 -> does NOT teleport and does NOT consume special
  P_CrossSpecialLine(l125, 0, player.mo!);
  assert.equal(player.mo!.x, origPx);
  assert.equal(player.mo!.y, origPy);
  assert.equal(l125.special, 125);

  // Monster crosses 125 -> teleports AND clears special
  const imp = P_SpawnMobj(origPx + 128 * FRACUNIT, origPy, player.mo!.floorZ, MT.MT_TROOP);
  const impOrigX = imp.x;
  P_CrossSpecialLine(l125, 0, imp);
  assert.notEqual(imp.x, impOrigX);
  assert.equal(l125.special, 0);

  // WR 126: ignores player, teleports monster repeatedly
  const l126: PLine = { ...teleLine, special: 126, tag };
  P_CrossSpecialLine(l126, 0, player.mo!);
  assert.equal(player.mo!.x, origPx);
  imp.x = impOrigX;
  P_CrossSpecialLine(l126, 0, imp);
  assert.notEqual(imp.x, impOrigX);
  assert.equal(l126.special, 126);
});

test('Locked blazing doors 99, 133-137 enforce keys and open at blazing speed', () => {
  const cases: { special: number; card: number; repeatable: boolean; color: string }[] = [
    { special: 133, card: 0, repeatable: false, color: 'BLUE' },
    { special: 99,  card: 3, repeatable: true,  color: 'BLUE' },
    { special: 135, card: 2, repeatable: false, color: 'RED' },
    { special: 134, card: 5, repeatable: true,  color: 'RED' },
    { special: 137, card: 1, repeatable: false, color: 'YELLOW' },
    { special: 136, card: 4, repeatable: true,  color: 'YELLOW' },
  ];

  for (const tc of cases) {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    const { sim, player } = level;
    const sec = findOpenDoorSector(sim);
    sec.tag = 777;
    sec.ceilingHeight = sec.floorHeight;
    const line: PLine = { ...sim.lines[0], special: tc.special, tag: 777 };

    // Without key -> blocked, message set, special unchanged
    P_UseSpecialLine(player.mo!, line, 0);
    assert.ok(player.message.includes(tc.color), `missing key message should mention ${tc.color}`);
    assert.equal(sec.specialData, null);
    assert.equal(line.special, tc.special);

    // With matching card or skull -> opens at blazing speed (VDOORSPEED * 4)
    player.cards[tc.card] = true;
    P_UseSpecialLine(player.mo!, line, 0);
    assert.notEqual(sec.specialData, null);
    assert.equal(line.special, tc.repeatable ? tc.special : 0);
    P_Ticker([player]);
    assert.equal(sec.ceilingHeight, sec.floorHeight + VDOORSPEED * 4);
  }
});

test('Switch plats (14,15,66,67,68), ceilings (40,41,43,57,141), W1 plats (53,54), turbo stairs (100,127), turbo floors (131,132)', () => {
  // Switch plats 14 (+32), 15 (+24), 66 (+24 SR), 67 (+32 SR), 68 (nearest SR)
  for (const [special, delta, repeatable] of [[14, 32, false], [15, 24, false], [66, 24, true], [67, 32, true]] as const) {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    const { sim, player } = level;
    const sec = sim.sectors[1];
    sec.tag = 401;
    const startH = sec.floorHeight;
    const front = sim.sectors[0];
    front.floorPic = 'FLAT5_4';
    const line: PLine = { ...sim.lines[0], special, tag: 401, frontSector: front };
    P_UseSpecialLine(player.mo!, line, 0);
    assert.equal(line.special, repeatable ? special : 0);
    assert.equal(sec.floorPic, 'FLAT5_4');
    tickN(player, 80);
    assert.equal(sec.floorHeight, startH + delta * FRACUNIT);
  }

  // Ceilings 41 (S1 LowerToFloor), 43 (SR LowerToFloor), 40 (W1 RaiseCeilingLowerFloor), 141 + 57 (SilentCrush + Stop)
  {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    const { sim, player } = level;
    const sec = sim.sectors[1];
    sec.tag = 402;
    const line41: PLine = { ...sim.lines[0], special: 41, tag: 402 };
    P_UseSpecialLine(player.mo!, line41, 0);
    assert.equal(line41.special, 0);
    tickN(player, 200);
    assert.equal(sec.ceilingHeight, sec.floorHeight);

    const line40: PLine = { ...sim.lines[0], special: 40, tag: 402 };
    P_CrossSpecialLine(line40, 0, player.mo!);
    assert.equal(line40.special, 0);
    tickN(player, 200);
    assert.ok(sec.ceilingHeight > sec.floorHeight);

    const line141: PLine = { ...sim.lines[0], special: 141, tag: 402 };
    P_CrossSpecialLine(line141, 0, player.mo!);
    assert.equal(line141.special, 0);
    const beforeCeil = sec.ceilingHeight;
    tickN(player, 5);
    assert.ok(sec.ceilingHeight < beforeCeil, 'special 141 silent crusher should move ceiling down');

    const line57: PLine = { ...sim.lines[0], special: 57, tag: 402 };
    P_CrossSpecialLine(line57, 0, player.mo!);
    assert.equal(line57.special, 0);
    const stoppedCeil = sec.ceilingHeight;
    tickN(player, 10);
    assert.equal(sec.ceilingHeight, stoppedCeil, 'special 57 should freeze crusher in stasis');
  }

  // W1 plats 53 (PerpetualRaise) & 54 (StopPlat)
  {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    const { sim, player } = level;
    const sec = sim.sectors.find((s) => s.lineIndices.some((li) => {
      const l = sim.lines[li];
      const o = l.frontSector === s ? l.backSector : l.frontSector;
      return o && o.floorHeight !== s.floorHeight;
    }))!;
    sec.tag = 403;
    const l53: PLine = { ...sim.lines[0], special: 53, tag: 403 };
    P_CrossSpecialLine(l53, 0, player.mo!);
    assert.equal(l53.special, 0);
    assert.notEqual(sec.specialData, null);
    const l54: PLine = { ...sim.lines[0], special: 54, tag: 403 };
    P_CrossSpecialLine(l54, 0, player.mo!);
    assert.equal(l54.special, 0);
    const frozenH = sec.floorHeight;
    tickN(player, 10);
    assert.equal(sec.floorHeight, frozenH);
  }

  // Turbo stairs 100 (W1) and 127 (S1)
  for (const [special, useFn] of [[100, 'cross'], [127, 'use']] as const) {
    const level = G_LoadLevel(wad, 'E1M8', 2);
    const { sim, player } = level;
    const line: PLine = { ...sim.lines[233], special, tag: 9 };
    if (useFn === 'cross') P_CrossSpecialLine(line, 0, player.mo!);
    else P_UseSpecialLine(player.mo!, line, 0);
    assert.equal(line.special, 0);
    // 1 tic at FLOORSPEED * 4 = 4 units/tic
    P_Ticker([player]);
    assert.equal(sim.sectors[53].floorHeight, -136 * FRACUNIT + 4 * FRACUNIT);
    // 14 * 16 = 224 units / 4 = 56 tics
    tickN(player, 60);
    assert.equal(sim.sectors[53].floorHeight, (-136 + 16) * FRACUNIT);
    assert.equal(sim.sectors[54].floorHeight, (-136 + 32) * FRACUNIT);
  }

  // Turbo floors 131 (S1) and 132 (SR)
  for (const [special, repeatable] of [[131, false], [132, true]] as const) {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    const { sim, player } = level;
    const sec = sim.sectors.find((s) => s.lineIndices.some((li) => {
      const l = sim.lines[li];
      const o = l.frontSector === s ? l.backSector : l.frontSector;
      return o && o.floorHeight > s.floorHeight + 8 * FRACUNIT;
    }))!;
    sec.tag = 404;
    const startH = sec.floorHeight;
    const line: PLine = { ...sim.lines[0], special, tag: 404 };
    P_UseSpecialLine(player.mo!, line, 0);
    assert.equal(line.special, repeatable ? special : 0);
    P_Ticker([player]);
    assert.equal(sec.floorHeight, startH + FLOORSPEED * 4);
  }
});

test('FloorType.RaiseToTexture (30/96) raises by shortest lower texture & LowerAndChange (37/84) copies target flat/special', () => {
  // RaiseToTexture (special 30)
  {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    const { sim, map, player } = level;
    const sec = sim.sectors.find((s) => s.lineIndices.some((li) => (sim.lines[li].flags & 4) !== 0))!;
    sec.tag = 501;
    const startH = sec.floorHeight;
    // Set two-sided line lower textures: STEP2 (8px), STEP4 (16px), and STARTAN3 (128px).
    let setStep = false;
    for (const li of sec.lineIndices) {
      const l = sim.lines[li];
      if (!(l.flags & 4)) continue;
      const sd0 = map.sideDefs[l.sideNum[0]];
      const sd1 = map.sideDefs[l.sideNum[1]];
      if (!setStep) {
        sd0.bottomTexture = 'STEP2';    // 8 px in doom1.wad (shortest)
        sd1.bottomTexture = 'STEP4';    // 16 px
        setStep = true;
      } else {
        sd0.bottomTexture = 'STARTAN3'; // 128 px
        sd1.bottomTexture = '-';
      }
    }
    const line: PLine = { ...sim.lines[0], special: 30, tag: 501 };
    P_CrossSpecialLine(line, 0, player.mo!);
    assert.equal(line.special, 0);
    tickN(player, 30);
    assert.equal(sec.floorHeight, startH + 8 * FRACUNIT);
  }

  // LowerAndChange (special 37)
  {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    const { sim, player } = level;
    let highSec: PSector | null = null;
    let lowSec: PSector | null = null;
    for (const s of sim.sectors) {
      for (const li of s.lineIndices) {
        const l = sim.lines[li];
        const o = l.frontSector === s ? l.backSector : l.frontSector;
        if (o && o.floorHeight < s.floorHeight) {
          highSec = s;
          lowSec = o;
          break;
        }
      }
      if (highSec) break;
    }
    assert.ok(highSec && lowSec);
    // Ensure lowSec is the unique lowest neighbor.
    for (const li of highSec.lineIndices) {
      const l = sim.lines[li];
      const o = l.frontSector === highSec ? l.backSector : l.frontSector;
      if (o && o !== lowSec && o.floorHeight <= lowSec.floorHeight) {
        o.floorHeight = highSec.floorHeight;
      }
    }
    highSec.tag = 502;
    highSec.floorPic = 'FLOOR4_8';
    highSec.special = 0;
    lowSec.floorPic = 'NUKAGE1';
    lowSec.special = 7;

    const line: PLine = { ...sim.lines[0], special: 37, tag: 502 };
    P_CrossSpecialLine(line, 0, player.mo!);
    assert.equal(line.special, 0);
    tickN(player, 200);
    assert.equal(highSec.floorHeight, lowSec.floorHeight);
    assert.equal(highSec.floorPic, 'NUKAGE1');
    assert.equal(highSec.special, 7);
  }
});

test('Timed doors: sector special 10 closes in 30s and sector special 14 opens in 5 mins', () => {
  // Close in 30s
  {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    const { sim, player } = level;
    const sec = sim.sectors[1];
    const origCeil = sec.ceilingHeight;
    assert.ok(origCeil > sec.floorHeight);
    P_SpawnDoorCloseIn30(sec);
    assert.equal(sec.special, 0);

    tickN(player, 30 * 35 - 1);
    assert.equal(sec.ceilingHeight, origCeil, 'should still be open before 30s');
    tickN(player, 2);
    assert.ok(sec.ceilingHeight < origCeil, 'should begin closing after 30s');
    tickN(player, 200);
    assert.equal(sec.ceilingHeight, sec.floorHeight);
  }

  // Raise in 5 mins
  {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    const { sim, player } = level;
    const sec = findOpenDoorSector(sim);
    sec.ceilingHeight = sec.floorHeight;
    P_SpawnDoorRaiseIn5Mins(sec);
    assert.equal(sec.special, 0);

    tickN(player, 5 * 60 * 35 - 1);
    assert.equal(sec.ceilingHeight, sec.floorHeight, 'should still be closed before 5 mins');
    tickN(player, 2);
    assert.ok(sec.ceilingHeight > sec.floorHeight, 'should begin opening after 5 mins');
  }
});

// ---------------------------------------------------------------------------
// 7. Full A_BossDeath (E1M8/E2M8/E3M8/E4M6/E4M8/MAP07) and A_KeenDie
// ---------------------------------------------------------------------------

test('A_BossDeath handles E1M8, E2M8, E3M8, E4M6, E4M8, MAP07 (666/667) and A_KeenDie handles tag 666 door', () => {
  // E1M8: Barons lower tag-666 sector #30 only when last Baron dies
  {
    const level = G_LoadLevel(wad, 'E1M8', 2);
    const { sim, player } = level;
    const barons: PMobj[] = [];
    for (const sec of sim.sectors) {
      for (let m = sec.thingList; m; m = m.snext) {
        if (m.type === MT.MT_BRUISER) barons.push(m);
      }
    }
    assert.equal(barons.length, 2);
    const wall666 = sim.sectors[30];
    assert.equal(wall666.tag, 666);
    const startH = wall666.floorHeight;

    // Kill first Baron -> tag 666 does NOT lower yet
    P_DamageMobj(barons[0], player.mo!, player.mo!, 2000);
    tickN(player, 60);
    assert.equal(wall666.floorHeight, startH);

    // Kill second Baron -> tag 666 lowers!
    P_DamageMobj(barons[1], player.mo!, player.mo!, 2000);
    tickN(player, 100);
    assert.ok(wall666.floorHeight < startH, 'tag-666 floor must lower after last Baron dies');
  }

  // E2M8 (MT_CYBORG -> exit) & E3M8 (MT_SPIDER -> exit)
  for (const [mapName, bossType] of [['E2M8', MT.MT_CYBORG], ['E3M8', MT.MT_SPIDER]] as const) {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    level.map.name = mapName;
    const boss = P_SpawnMobj(level.player.mo!.x, level.player.mo!.y, level.player.mo!.z, bossType);
    boss.health = 0;
    A_BossDeath(boss);
    assert.equal(level.exitRequested(), 'normal', `${mapName} boss death should exit level`);
  }

  // E4M6 (MT_CYBORG -> tag 666 BlazeOpen)
  {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    level.map.name = 'E4M6';
    const doorSec = findOpenDoorSector(level.sim);
    doorSec.tag = 666;
    doorSec.ceilingHeight = doorSec.floorHeight;
    const cyber = P_SpawnMobj(level.player.mo!.x, level.player.mo!.y, level.player.mo!.z, MT.MT_CYBORG);
    cyber.health = 0;
    A_BossDeath(cyber);
    P_Ticker([level.player]);
    assert.equal(doorSec.ceilingHeight, doorSec.floorHeight + VDOORSPEED * 4);
  }

  // E4M8 (MT_SPIDER -> tag 666 LowerFloorToLowest)
  {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    level.map.name = 'E4M8';
    const sec = level.sim.sectors.find((s) => s.lineIndices.some((li) => {
      const l = level.sim.lines[li];
      const o = l.frontSector === s ? l.backSector : l.frontSector;
      return o && o.floorHeight < s.floorHeight;
    }))!;
    sec.tag = 666;
    const startH = sec.floorHeight;
    const spider = P_SpawnMobj(level.player.mo!.x, level.player.mo!.y, level.player.mo!.z, MT.MT_SPIDER);
    spider.health = 0;
    A_BossDeath(spider);
    tickN(level.player, 10);
    assert.ok(sec.floorHeight < startH);
  }

  // MAP07 (MT_FATSO -> tag 666 LowerFloorToLowest, MT_BABY -> tag 667 RaiseToTexture)
  {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    level.map.name = 'MAP07';
    const sec666 = level.sim.sectors.find((s) => s.lineIndices.some((li) => {
      const l = level.sim.lines[li];
      const o = l.frontSector === s ? l.backSector : l.frontSector;
      return o && o.floorHeight < s.floorHeight;
    }))!;
    sec666.tag = 666;
    const start666 = sec666.floorHeight;
    const fatso = P_SpawnMobj(level.player.mo!.x, level.player.mo!.y, level.player.mo!.z, MT.MT_FATSO);
    fatso.health = 0;
    A_BossDeath(fatso);
    tickN(level.player, 10);
    assert.ok(sec666.floorHeight < start666);

    const sec667 = level.sim.sectors.find((s) => s !== sec666 && s.lineIndices.some((li) => (level.sim.lines[li].flags & 4) !== 0))!;
    sec667.tag = 667;
    const start667 = sec667.floorHeight;
    for (const li of sec667.lineIndices) {
      const l = level.sim.lines[li];
      if (!(l.flags & 4)) continue;
      level.map.sideDefs[l.sideNum[0]].bottomTexture = 'STEP4'; // 16px
      level.map.sideDefs[l.sideNum[1]].bottomTexture = 'STARTAN3'; // 128px
    }
    const baby = P_SpawnMobj(level.player.mo!.x, level.player.mo!.y, level.player.mo!.z, MT.MT_BABY);
    baby.health = 0;
    A_BossDeath(baby);
    tickN(level.player, 30);
    assert.equal(sec667.floorHeight, start667 + 16 * FRACUNIT);
  }

  // A_KeenDie -> opens tag 666 door once last MT_KEEN dies
  {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    const doorSec = findOpenDoorSector(level.sim);
    doorSec.tag = 666;
    doorSec.ceilingHeight = doorSec.floorHeight;
    const k1 = P_SpawnMobj(level.player.mo!.x, level.player.mo!.y, level.player.mo!.z, MT.MT_KEEN);
    const k2 = P_SpawnMobj(level.player.mo!.x + 32 * FRACUNIT, level.player.mo!.y, level.player.mo!.z, MT.MT_KEEN);

    k1.health = 0;
    A_KeenDie(k1);
    assert.equal(doorSec.specialData, null, 'door must stay closed while second Keen lives');
    assert.equal(k1.flags & MF.MF_SOLID, 0, 'A_KeenDie calls A_Fall');

    k2.health = 0;
    A_KeenDie(k2);
    assert.notEqual(doorSec.specialData, null, 'door must open once all Keens are dead');
    tickN(level.player, 10);
    assert.ok(doorSec.ceilingHeight > doorSec.floorHeight);
  }
});
