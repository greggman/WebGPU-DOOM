// Unit tests verifying that playsim validCount is shared monotonically across
// physics (p_map.ts), path-tracing (p_maputl.ts), sight (p_sight.ts), and
// sound propagation (p_enemy.ts), resets cleanly on level load, and is
// completely isolated from display-only AM_Reveal (automap.ts).

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import { Wad } from '../src/wad.js';
import { readDemo } from '../src/demo.js';
import { G_LoadLevel } from '../src/g_level.js';
import { P_Ticker } from '../src/p_ticker.js';
import { FRACUNIT } from '../src/m_fixed.js';
import { AM_Reveal } from '../src/automap.js';
import {
  P_CheckPosition, P_TryMove, P_SlideMove, P_TeleportMove,
  P_AimLineAttack, P_LineAttack, P_UseLines, lineTarget,
} from '../src/p_map.js';
import {
  P_PathTraverse, PT_ADDLINES, PT_AUTOMAP,
  P_GetValidCount, trace,
} from '../src/p_maputl.js';
import { P_CheckSight } from '../src/p_sight.js';
import { P_NoiseAlert } from '../src/p_enemy.js';
import { P_SetThingPosition, P_UnsetThingPosition } from '../src/p_blockmap.js';
import { BT_ATTACK } from '../src/p_user.js';
import { randomIndices } from '../src/m_random.js';
import { MF } from '../src/info.js';
import type { PLine, PMobj } from '../src/p_local.js';

const wadBuf = readFileSync('./doom1.wad');
const wad = new Wad(
  wadBuf.buffer.slice(wadBuf.byteOffset, wadBuf.byteOffset + wadBuf.byteLength) as ArrayBuffer,
);

function moveThingTo(mo: PMobj, x: number, y: number): void {
  P_UnsetThingPosition(mo);
  mo.x = x;
  mo.y = y;
  P_SetThingPosition(mo);
  if (mo.sector) {
    mo.z = mo.floorZ = mo.sector.floorHeight;
    mo.ceilingZ = mo.sector.ceilingHeight;
  }
}

function findNearestOneSidedWall(lines: PLine[], x: number, y: number): PLine {
  let best: PLine | null = null;
  let bestDist = Infinity;
  for (const ld of lines) {
    if (ld.backSector) continue;
    const mx = (ld.v1x + ld.v2x) / 2;
    const my = (ld.v1y + ld.v2y) / 2;
    const d = Math.hypot((mx - x) / FRACUNIT, (my - y) / FRACUNIT);
    if (d < bestDist) {
      bestDist = d;
      best = ld;
    }
  }
  assert.ok(best, 'expected at least one 1-sided wall');
  return best;
}

function findFirstMonster(level: ReturnType<typeof G_LoadLevel>): PMobj {
  for (const sec of level.sim.sectors) {
    for (let m = sec.thingList; m; m = m.snext) {
      if (!m.player && m.health > 0 && (m.flags & MF.MF_SHOOTABLE) && (m.flags & MF.MF_COUNTKILL)) {
        return m;
      }
    }
  }
  throw new Error('no shootable monster found');
}

test('shared playsim validCount advances monotonically across all subsystems and resets on level load', () => {
  const level1 = G_LoadLevel(wad, 'E1M1', 2);
  const mo = level1.player.mo!;
  const monster = findFirstMonster(level1);

  assert.equal(P_GetValidCount(), 0, 'validCount must start at 0 after level load');
  assert.ok(level1.sim.lines.every((l) => l.validCount === 0 && l.amValidCount === 0));
  assert.ok(level1.sim.sectors.every((s) => s.validCount === 0));

  // Each playsim traversal bumps the SAME monotonic counter.
  const v0 = P_GetValidCount();
  P_CheckPosition(mo, mo.x, mo.y);
  const v1 = P_GetValidCount();
  assert.equal(v1, v0 + 1, 'P_CheckPosition must advance shared validCount');

  P_PathTraverse(mo.x, mo.y, (mo.x + 256 * FRACUNIT) | 0, mo.y, PT_ADDLINES, () => true);
  const v2 = P_GetValidCount();
  assert.equal(v2, v1 + 1, 'P_PathTraverse must advance shared validCount');

  // Move monster into same open room so REJECT does not short-circuit P_CheckSight.
  moveThingTo(monster, (mo.x + 64 * FRACUNIT) | 0, mo.y);
  P_CheckSight(monster, mo);
  const v3 = P_GetValidCount();
  assert.equal(v3, v2 + 1, 'P_CheckSight must advance shared validCount');

  P_NoiseAlert(mo, mo);
  const v4 = P_GetValidCount();
  assert.equal(v4, v3 + 1, 'P_NoiseAlert must advance shared validCount');

  P_TeleportMove(mo, mo.x, mo.y);
  const v5 = P_GetValidCount();
  assert.equal(v5, v4 + 1, 'P_TeleportMove must advance shared validCount');

  // Loading another level resets validCount cleanly to 0 (no stale sightValidCount carryover).
  const level2 = G_LoadLevel(wad, 'E1M2', 2);
  assert.equal(P_GetValidCount(), 0, 'validCount must reset to 0 on next G_LoadLevel');
  assert.ok(level2.sim.lines.every((l) => l.validCount === 0 && l.amValidCount === 0));
  assert.ok(level2.sim.sectors.every((s) => s.validCount === 0));
});

test('P_PathTraverse followed by P_CheckPosition never skips a solid wall on counter=1', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const mo = level.player.mo!;
  const wall = findNearestOneSidedWall(level.sim.lines, mo.x, mo.y);
  const midX = ((wall.v1x + wall.v2x) / 2) | 0;
  const midY = ((wall.v1y + wall.v2y) / 2) | 0;
  const beyondX = (midX + (midX - mo.x)) | 0;
  const beyondY = (midY + (midY - mo.y)) | 0;

  // Step 1: P_PathTraverse crosses the wall and stamps wall.validCount = 1.
  let crossed = false;
  P_PathTraverse(mo.x, mo.y, beyondX, beyondY, PT_ADDLINES, (ic) => {
    if (ic.line === wall) {
      crossed = true;
      return false;
    }
    return true;
  });
  assert.equal(crossed, true, 'ray must intersect nearest solid wall');
  assert.equal(wall.validCount, 1);

  // Step 2: P_CheckPosition directly on the solid wall MUST fail (validCount = 2 != 1).
  // Previously p_map's separate validCount stepped 0 -> 1, skipped the wall, and returned true!
  assert.equal(P_CheckPosition(mo, midX, midY), false, 'solid wall must block P_CheckPosition');
  assert.equal(P_CheckPosition(mo, midX, midY), false, 'repeat check must remain blocked');
});

test('P_CheckPosition followed immediately by P_SlideMove / P_PathTraverse never skips the blocking wall', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const mo = level.player.mo!;

  // Line #4 on E1M1 is the solid 1-sided south wall (1024,-3648)->(960,-3648).
  // Position player just north of it with southwest momentum so the move crosses line #4.
  const wallLine = level.sim.lines[4];
  assert.ok(wallLine && !wallLine.backSector, 'expected solid 1-sided line #4');
  const startX = 992 * FRACUNIT;
  const startY = -3628 * FRACUNIT;
  moveThingTo(mo, startX, startY);
  mo.momx = -8 * FRACUNIT;
  mo.momy = -16 * FRACUNIT;

  // P_CheckPosition rejects the move and stamps wallLine with validCount=1.
  const targetX = (mo.x + mo.momx) | 0;
  const targetY = (mo.y + mo.momy) | 0;
  const canStepDirectly = P_CheckPosition(mo, targetX, targetY);
  assert.equal(canStepDirectly, false, 'moving into solid south wall #4 must be blocked');
  assert.equal(wallLine.validCount, 1, 'P_CheckPosition must stamp wall line #4 with validCount=1');

  // Immediately trace a ray from the leading corner across wallLine —
  // previously traceValidCount stepped 0 -> 1 and skipped wallLine completely!
  const leadX = (mo.x - mo.radius) | 0;
  const leadY = (mo.y - mo.radius) | 0;
  let hitWallLine = false;
  P_PathTraverse(leadX, leadY, (leadX + mo.momx) | 0, (leadY + mo.momy) | 0, PT_ADDLINES, (ic) => {
    if (ic.line === wallLine) hitWallLine = true;
    return true;
  });
  assert.equal(
    hitWallLine,
    true,
    'P_PathTraverse right after P_CheckPosition must hit line #4 (not skip on validCount=1)',
  );

  // Now test full P_SlideMove right after fresh load + blocked P_TryMove.
  const level2 = G_LoadLevel(wad, 'E1M1', 2);
  const mo2 = level2.player.mo!;
  moveThingTo(mo2, startX, startY);
  mo2.momx = -8 * FRACUNIT;
  mo2.momy = -16 * FRACUNIT;
  assert.equal(P_TryMove(mo2, (mo2.x + mo2.momx) | 0, (mo2.y + mo2.momy) | 0), false);
  P_SlideMove(mo2);
  // Player must slide west along line #4 without clipping south of y=-3648 + radius (-3632).
  assert.ok(mo2.y >= -3632 * FRACUNIT, `player clipped past solid wall: y=${mo2.y / FRACUNIT}`);
  assert.ok(mo2.x < startX, 'player should slide west along the wall');
});

test('P_AimLineAttack, P_LineAttack, and P_UseLines remain blocked by walls stamped by P_CheckPosition', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const player = level.player;
  const mo = player.mo!;
  const monster = findFirstMonster(level);

  // First E1M1 closed door: line #151 at x=1536, y=-2432..-2560 (front x<1536, back door sector x=1536..1552).
  const doorLine = level.sim.lines[151];
  assert.ok(doorLine && doorLine.special === 1, 'expected E1M1 door line #151');

  // Place player just west of closed door facing East (angle 0), and monster east of the closed door.
  const playerX = 1510 * FRACUNIT;
  const playerY = -2496 * FRACUNIT;
  const monsterX = 1640 * FRACUNIT;
  const monsterY = -2496 * FRACUNIT;
  moveThingTo(mo, playerX, playerY);
  mo.angle = 0; // East (+X)
  moveThingTo(monster, monsterX, monsterY);

  // Stamp doorLine with validCount=1 via P_CheckPosition touching the closed door.
  assert.equal(P_CheckPosition(mo, 1528 * FRACUNIT, playerY), true);
  assert.equal(doorLine.validCount, 1, 'P_CheckPosition must stamp closed door line #151');

  // Immediately run P_AimLineAttack through the closed door (previously skipped door #151 on vc=1!).
  const slope = P_AimLineAttack(mo, 0, 2048 * FRACUNIT);
  assert.equal(lineTarget, null, 'P_AimLineAttack must not lock through closed door');
  assert.equal(slope, 0);

  // Fresh level so P_LineAttack itself runs directly after P_CheckPosition on vc=1
  // (previously P_LineAttack skipped door #151 and killed the monster through the closed door!).
  const levelShot = G_LoadLevel(wad, 'E1M1', 2);
  const moShot = levelShot.player.mo!;
  const monsterShot = findFirstMonster(levelShot);
  moveThingTo(moShot, playerX, playerY);
  moShot.angle = 0;
  moveThingTo(monsterShot, monsterX, monsterY);
  const hpBefore = monsterShot.health;
  assert.equal(P_CheckPosition(moShot, 1528 * FRACUNIT, playerY), true);
  assert.equal(levelShot.sim.lines[151].validCount, 1);
  P_LineAttack(moShot, 0, 2048 * FRACUNIT, 0, 100);
  assert.equal(monsterShot.health, hpBefore, 'P_LineAttack must not damage monster through closed door');

  // Test P_UseLines right after P_CheckPosition stamps door line #151 with validCount=1:
  // previously P_UseLines skipped door #151 and failed to open it.
  const level2 = G_LoadLevel(wad, 'E1M1', 2);
  const p2 = level2.player;
  const mo2 = p2.mo!;
  moveThingTo(mo2, 1510 * FRACUNIT, playerY);
  mo2.angle = 0;
  // Stamp door line #151 with validCount=1 via P_CheckPosition, then immediately Use the door.
  P_CheckPosition(mo2, 1528 * FRACUNIT, playerY);
  assert.equal(level2.sim.lines[151].validCount, 1);
  const doorSec = level2.sim.lines[151].backSector!;
  assert.equal(doorSec.specialData, null, 'door should start idle');
  // P_UseLines MUST still see door line #151 and trigger it (not skip it on validCount collision!).
  P_UseLines(p2);
  assert.notEqual(doorSec.specialData, null, 'P_UseLines must hit and open door line #151 right after P_CheckPosition');
});

test('P_CheckSight stays blocked by closed doors after P_CheckPosition, P_PathTraverse, AM_Reveal, and level reload', () => {
  // Case A: Closed door stamped with validCount=1 by P_PathTraverse before first P_CheckSight.
  {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    const mo = level.player.mo!;
    const monster = findFirstMonster(level);

    // Opposite sides of closed E1M1 door (x=1536..1552, y=-2432..-2560).
    moveThingTo(mo, 1480 * FRACUNIT, -2496 * FRACUNIT);
    moveThingTo(monster, 1660 * FRACUNIT, -2496 * FRACUNIT);

    const doorFront = level.sim.lines[151];
    const doorBack = level.sim.lines[152];

    // Stamp both door lines with validCount=1 via P_PathTraverse.
    P_PathTraverse(mo.x, mo.y, monster.x, monster.y, PT_ADDLINES, () => true);
    assert.equal(doorFront.validCount, 1);
    assert.equal(doorBack.validCount, 1);

    // Previously sightValidCount stepped 0 -> 1, skipped BOTH closed door lines, and returned TRUE!
    assert.equal(
      P_CheckSight(monster, mo),
      false,
      'monster must NOT see through closed door after P_PathTraverse stamps validCount=1',
    );
  }

  // Case B: Closed door after 60-ray AM_Reveal AND cross-level reload (sightValidCount carryover bug).
  {
    const level1 = G_LoadLevel(wad, 'E1M1', 2);
    const mo1 = level1.player.mo!;
    const m1 = findFirstMonster(level1);
    moveThingTo(m1, (mo1.x + 64 * FRACUNIT) | 0, mo1.y);
    for (let i = 0; i < 25; i++) P_CheckSight(m1, mo1);

    // Reload fresh level — previously sightValidCount stayed at 25!
    const level2 = G_LoadLevel(wad, 'E1M1', 2);
    const mo2 = level2.player.mo!;
    const m2 = findFirstMonster(level2);
    moveThingTo(mo2, 1480 * FRACUNIT, -2496 * FRACUNIT);
    mo2.angle = 0; // facing closed door
    moveThingTo(m2, 1660 * FRACUNIT, -2496 * FRACUNIT);

    // Run AM_Reveal facing the closed door, then advance playsim traversals across counter=26.
    AM_Reveal(mo2);
    for (let i = 0; i < 30; i++) {
      P_PathTraverse(mo2.x, mo2.y, m2.x, m2.y, PT_ADDLINES, () => true);
      assert.equal(
        P_CheckSight(m2, mo2),
        false,
        `monster saw through closed door on iteration ${i}`,
      );
    }
  }
});

test('60-ray AM_Reveal never mutates playsim validCount, PLine.validCount, PSector.validCount, or trace', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const mo = level.player.mo!;

  // Run a couple of playsim traversals first so state is non-zero.
  P_CheckPosition(mo, mo.x, mo.y);
  P_PathTraverse(mo.x, mo.y, (mo.x + 512 * FRACUNIT) | 0, mo.y, PT_ADDLINES, () => true);

  const vcBefore = P_GetValidCount();
  const lineVCBefore = level.sim.lines.map((l) => l.validCount);
  const secVCBefore = level.sim.sectors.map((s) => s.validCount);
  const traceBefore = { ...trace };

  // Rotate 360 degrees running 60-ray AM_Reveal at 8 angles (480 rays total).
  for (let step = 0; step < 8; step++) {
    mo.angle = ((step * 0x20000000) >>> 0);
    AM_Reveal(mo);
  }

  // Automap reveal must actually work and reveal lines via amValidCount.
  const seenCount = level.sim.lines.filter((l) => l.seen).length;
  const amStampedCount = level.sim.lines.filter((l) => l.amValidCount > 0).length;
  assert.ok(seenCount > 20, `expected AM_Reveal to mark visible lines as seen, got ${seenCount}`);
  assert.ok(amStampedCount >= seenCount, 'expected AM_Reveal to stamp amValidCount');

  // Zero mutation of ANY playsim state!
  assert.equal(P_GetValidCount(), vcBefore, 'AM_Reveal must not advance playsim validCount');
  assert.deepEqual(
    level.sim.lines.map((l) => l.validCount),
    lineVCBefore,
    'AM_Reveal must not touch any PLine.validCount',
  );
  assert.deepEqual(
    level.sim.sectors.map((s) => s.validCount),
    secVCBefore,
    'AM_Reveal must not touch any PSector.validCount',
  );
  assert.deepEqual({ ...trace }, traceBefore, 'AM_Reveal must not clobber playsim trace global');

  // Verify PT_AUTOMAP direct call also isolates playsim validCount.
  P_PathTraverse(mo.x, mo.y, (mo.x + 512 * FRACUNIT) | 0, mo.y, PT_ADDLINES | PT_AUTOMAP, () => true);
  assert.equal(P_GetValidCount(), vcBefore);
  assert.deepEqual({ ...trace }, traceBefore);
});

test('interleaved gameplay with 60-ray AM_Reveal every tic is bit-exact deterministic vs headless sim', () => {
  // Reproduces the exact E1M1 wall-slide + firing sequence that previously diverged at tic 181!
  function runE1M1Sequence(withAM: boolean): string[] {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    const { player } = level;
    const mo = player.mo!;
    const out: string[] = [];
    for (let t = 0; t < 300; t++) {
      player.cmd.forwardMove = 50;
      player.cmd.sideMove = 0;
      player.cmd.angleTurn = t > 20 && t < 50 ? 640 : 0;
      player.cmd.buttons = t % 15 === 0 ? BT_ATTACK : 0;
      P_Ticker([player]);
      if (withAM && player.mo) AM_Reveal(player.mo);
      const { prndIndex } = randomIndices();
      out.push(`${t}:${mo.x},${mo.y},${mo.angle >>> 0},${player.health},${player.ammo[0]},${prndIndex},${P_GetValidCount()}`);
    }
    return out;
  }

  const headless = runE1M1Sequence(false);
  const withAutomap = runE1M1Sequence(true);
  assert.deepEqual(withAutomap, headless, 'AM_Reveal must produce bit-identical playsim state and validCount');

  // Also verify DEMO1 determinism with AM_Reveal running every tic!
  function runDemo1(withAM: boolean): string[] {
    const demo = readDemo(wad, 'DEMO1');
    const level = G_LoadLevel(wad, `E${demo.episode}M${demo.map}`, demo.skill);
    const { player } = level;
    const mo = player.mo!;
    const out: string[] = [];
    for (let t = 0; t < 400; t++) {
      const c = demo.cmds[t];
      player.cmd.forwardMove = c.forwardMove;
      player.cmd.sideMove = c.sideMove;
      player.cmd.angleTurn = c.angleTurn;
      player.cmd.buttons = c.buttons;
      P_Ticker([player]);
      if (withAM && player.mo) AM_Reveal(player.mo);
      const { prndIndex } = randomIndices();
      out.push(`${t}:${mo.x},${mo.y},${mo.angle >>> 0},${player.health},${prndIndex},${P_GetValidCount()}`);
    }
    return out;
  }

  assert.deepEqual(
    runDemo1(true),
    runDemo1(false),
    'DEMO1 with AM_Reveal every tic must match headless DEMO1 bit-for-bit',
  );
});
