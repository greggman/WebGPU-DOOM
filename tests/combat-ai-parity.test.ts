// Automated unit & integration tests for vanilla DOOM (linuxdoom-1.10 / Doom 1.9)
// combat, weapon, powerup, and monster AI parity.

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { Wad } from '../src/wad.js';
import { G_LoadLevel } from '../src/g_level.js';
import { P_Ticker } from '../src/p_ticker.js';
import { P_DamageMobj, P_KillMobj, P_TouchSpecialThing } from '../src/p_inter.js';
import { P_PlayerThink, PST_DEAD, PST_LIVE, BT_ATTACK } from '../src/p_user.js';
import { P_SpawnMobj, P_RemoveMobj, P_XYMovement, P_ZMovement, P_MobjThinker, P_SetMobjState, FRICTION } from '../src/p_mobj.js';
import { P_CheckAmmo, P_FireWeapon, A_Saw, A_Punch, A_BFGSpray, P_SetPsprEnv, ps_weapon, ps_flash, WEAPONBOTTOM, WEAPONTOP } from '../src/p_pspr.js';
import { lineTarget, lastShootTarget } from '../src/p_map.js';
import {
  A_FaceTarget, A_PosAttack, P_CheckMissileRange, P_Move, P_SetEnemyEnv,
  A_VileChase, A_PainAttack, A_PainDie, DI_EAST,
} from '../src/p_enemy.js';
import { weaponSpriteLumps, pspriteLump } from '../src/st_stuff.js';
import { setSoundBackend, type SoundBackend } from '../src/s_sound.js';
import { M_ClearRandom, P_Random, pRandomCount } from '../src/m_random.js';
import { FRACUNIT, FixedMul } from '../src/m_fixed.js';
import { R_PointToAngle2, ANG90, ANG180 } from '../src/r_point.js';
import { finesine, finecosine } from '../src/tables.js';
import { MF, MT, S, WP, AM, mobjInfo, weaponInfo } from '../src/info.js';
import { FLOATSPEED, ONFLOORZ, type PMobj } from '../src/p_local.js';
import { RAISESPEED } from '../src/p_pspr.js';

const wadBytes = readFileSync('./doom1.wad');
const wad = new Wad(
  wadBytes.buffer.slice(wadBytes.byteOffset, wadBytes.byteOffset + wadBytes.byteLength) as ArrayBuffer,
);

function captureSounds(): { sounds: string[]; restore: () => void } {
  const sounds: string[] = [];
  const backend: SoundBackend = {
    startSound(_origin, name) { sounds.push(name); },
    changeMusic() {},
    stopMusic() {},
  };
  setSoundBackend(backend);
  return {
    sounds,
    restore() { setSoundBackend(null); },
  };
}

// ---------------------------------------------------------------------------
// 1. Chainsaw physics: zero knockback + MF_JUSTATTACKED forward pull
// ---------------------------------------------------------------------------

test('chainsaw suppresses knockback in P_DamageMobj while other weapons thrust targets', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const { player } = level;
  const pmo = player.mo!;

  // Spawn two identical enemies east of the player.
  const targetSaw = P_SpawnMobj((pmo.x + 48 * FRACUNIT) | 0, pmo.y, ONFLOORZ, MT.MT_TROOP);
  const targetPistol = P_SpawnMobj((pmo.x + 48 * FRACUNIT) | 0, (pmo.y + 64 * FRACUNIT) | 0, ONFLOORZ, MT.MT_TROOP);

  player.readyWeapon = WP.wp_chainsaw;
  const hpBeforeSaw = targetSaw.health;
  P_DamageMobj(targetSaw, pmo, pmo, 20);
  assert.equal(targetSaw.health, hpBeforeSaw - 20, 'chainsaw still deals damage');
  assert.equal(targetSaw.momx, 0, 'chainsaw inflicts zero X knockback');
  assert.equal(targetSaw.momy, 0, 'chainsaw inflicts zero Y knockback');

  player.readyWeapon = WP.wp_pistol;
  P_DamageMobj(targetPistol, pmo, pmo, 20);
  assert.ok(targetPistol.momx > 0, 'pistol inflicts positive X knockback');
});

test('P_PlayerThink overrides ticcmd and pulls player forward when MF_JUSTATTACKED is set', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const { player } = level;
  const mo = player.mo!;

  mo.angle = 0; // facing east
  mo.momx = 0;
  mo.momy = 0;
  mo.flags |= MF.MF_JUSTATTACKED;

  // Player attempts to backpedal, strafe, and turn — MF_JUSTATTACKED must override all three.
  player.cmd.forwardMove = -50;
  player.cmd.sideMove = 40;
  player.cmd.angleTurn = 640;
  player.cmd.buttons = 0;

  P_PlayerThink(player, 0);

  assert.equal(mo.flags & MF.MF_JUSTATTACKED, 0, 'MF_JUSTATTACKED cleared after pull');
  assert.equal(player.cmd.angleTurn, 0, 'angleTurn zeroed by chainsaw pull');
  assert.equal(player.cmd.forwardMove, (0xc800 / 512) | 0, 'forwardMove forced to 0xc800/512 (100)');
  assert.equal(player.cmd.sideMove, 0, 'sideMove zeroed by chainsaw pull');
  assert.equal(mo.angle, 0, 'player did not turn during pull tic');
  // P_Thrust(player, 0, 100 * 2048): exact vanilla LUT lookup (finesine[0] is 25, not 0).
  assert.equal(mo.momx, FixedMul(100 * 2048, finecosine[0]), 'player received exact forward thrust along angle 0');
  assert.equal(mo.momy, FixedMul(100 * 2048, finesine[0]), 'player received exact finesine[0] component (no sidemove)');
});

test('A_Saw hitting an enemy sets MF_JUSTATTACKED, avoids knockback, and pulls player in', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const { player } = level;
  const pmo = player.mo!;

  // Place an Imp right in front of the player (facing north in E1M1 spawn, angle = ANG90).
  pmo.angle = 0; // face east into clear room space
  const imp = P_SpawnMobj((pmo.x + 48 * FRACUNIT) | 0, pmo.y, ONFLOORZ, MT.MT_TROOP);
  player.weaponOwned[WP.wp_chainsaw] = true;
  player.readyWeapon = WP.wp_chainsaw;

  A_Saw(player, player.psprites[ps_weapon]);

  assert.ok(imp.health < mobjInfo[MT.MT_TROOP].spawnHealth, 'A_Saw damaged the Imp');
  assert.equal(imp.momx, 0, 'Imp was not knocked back by A_Saw');
  assert.equal(imp.momy, 0, 'Imp was not knocked sideways by A_Saw');
  assert.notEqual(pmo.flags & MF.MF_JUSTATTACKED, 0, 'A_Saw set MF_JUSTATTACKED on player');

  const xBefore = pmo.x;
  player.cmd.forwardMove = 0;
  player.cmd.sideMove = 0;
  player.cmd.angleTurn = 0;
  P_Ticker([player]);
  assert.equal(pmo.flags & MF.MF_JUSTATTACKED, 0, 'MF_JUSTATTACKED consumed on next tic');
  assert.ok(pmo.x > xBefore, 'player pulled forward into the Imp');
});

test('A_Saw and A_Punch in thin air never snap to stale lineTarget when autoAim is OFF', () => {
  const { sounds, restore } = captureSounds();
  try {
    // Case A: prior auto-aim chainsaw hit leaves global lineTarget set, then player turns
    // away into thin air with autoAim=false and saws/punches again.
    {
      const level = G_LoadLevel(wad, 'E1M1', 2);
      const { player } = level;
      const pmo = player.mo!;
      pmo.angle = 0; // face east
      const imp = P_SpawnMobj((pmo.x + 48 * FRACUNIT) | 0, pmo.y, ONFLOORZ, MT.MT_TROOP);
      player.weaponOwned[WP.wp_chainsaw] = true;
      player.readyWeapon = WP.wp_chainsaw;
      player.autoAim = true;

      A_Saw(player, player.psprites[ps_weapon]);
      assert.equal(lineTarget, imp, 'autoAim hit populated global lineTarget');
      pmo.flags &= ~MF.MF_JUSTATTACKED;

      // Turn 180° away into thin air and disable auto-aim.
      player.autoAim = false;
      const awayAngle = ANG180;
      pmo.angle = awayAngle;
      sounds.length = 0;

      A_Saw(player, player.psprites[ps_weapon]);
      assert.equal(pmo.angle, awayAngle, 'A_Saw thin-air swing must NOT snap toward stale enemy lineTarget');
      assert.equal(pmo.flags & MF.MF_JUSTATTACKED, 0, 'A_Saw thin-air swing must NOT set MF_JUSTATTACKED');
      assert.deepEqual(sounds, ['sfx_sawful'], 'A_Saw thin-air swing plays sfx_sawful, not sfx_sawhit');

      // Same check for A_Punch in thin air with autoAim=false while lineTarget is still stale.
      sounds.length = 0;
      A_Punch(player, player.psprites[ps_weapon]);
      assert.equal(pmo.angle, awayAngle, 'A_Punch thin-air swing must NOT snap toward stale enemy lineTarget');
      assert.equal(sounds.length, 0, 'A_Punch thin-air swing must stay silent');
    }

    // Case B: enemy hitscanner calls P_AimLineAttack (setting global lineTarget = player.mo!)
    // while player has autoAim=false; sawing thin air must NOT snap to angle 0 (East).
    {
      const level = G_LoadLevel(wad, 'E1M1', 2);
      const { player } = level;
      const pmo = player.mo!;
      player.autoAim = false;
      player.weaponOwned[WP.wp_chainsaw] = true;
      player.readyWeapon = WP.wp_chainsaw;

      const zombie = P_SpawnMobj((pmo.x + 128 * FRACUNIT) | 0, pmo.y, ONFLOORZ, MT.MT_POSSESSED);
      zombie.target = pmo;
      A_PosAttack(zombie);
      assert.equal(lineTarget, pmo, 'enemy A_PosAttack left global lineTarget pointing at player.mo');

      const facingWest = 0xb82539cf;
      pmo.angle = facingWest;
      pmo.flags &= ~MF.MF_JUSTATTACKED;
      sounds.length = 0;

      A_Saw(player, player.psprites[ps_weapon]);
      assert.equal(pmo.angle, facingWest, 'A_Saw must NOT snap to East (angle 0) from player.mo in lineTarget');
      assert.equal(pmo.flags & MF.MF_JUSTATTACKED, 0, 'A_Saw miss must NOT set MF_JUSTATTACKED');
      assert.deepEqual(sounds, ['sfx_sawful']);

      sounds.length = 0;
      A_Punch(player, player.psprites[ps_weapon]);
      assert.equal(pmo.angle, facingWest, 'A_Punch must NOT snap to East from player.mo in lineTarget');
      assert.equal(sounds.length, 0);
    }

    // Case C: with autoAim=false, a genuine chainsaw hit DOES turn toward target and set MF_JUSTATTACKED,
    // and turning away afterwards stops snapping immediately.
    {
      const level = G_LoadLevel(wad, 'E1M1', 2);
      const { player } = level;
      const pmo = player.mo!;
      player.autoAim = false;
      player.weaponOwned[WP.wp_chainsaw] = true;
      player.readyWeapon = WP.wp_chainsaw;
      pmo.angle = 0;
      const imp = P_SpawnMobj((pmo.x + 48 * FRACUNIT) | 0, pmo.y, ONFLOORZ, MT.MT_TROOP);
      const hpBefore = imp.health;
      sounds.length = 0;

      A_Saw(player, player.psprites[ps_weapon]);
      assert.ok(imp.health < hpBefore, 'autoAim=false chainsaw still damages target directly ahead');
      assert.notEqual(pmo.flags & MF.MF_JUSTATTACKED, 0, 'autoAim=false chainsaw hit sets MF_JUSTATTACKED');
      assert.deepEqual(sounds, ['sfx_sawhit']);

      pmo.flags &= ~MF.MF_JUSTATTACKED;
      const awayAngle = 0x80000000;
      pmo.angle = awayAngle;
      sounds.length = 0;
      A_Saw(player, player.psprites[ps_weapon]);
      assert.equal(pmo.angle, awayAngle, 'turning away after autoAim=false hit does not snap back');
      assert.equal(pmo.flags & MF.MF_JUSTATTACKED, 0);
      assert.deepEqual(sounds, ['sfx_sawful']);
    }
  } finally {
    restore();
  }
});

test('A_Saw uses exact C integer ANG90/20 and ANG90/21 unsigned BAM arithmetic across all 4 branches', () => {
  const SAW_TURN = (ANG90 / 20) | 0; // 53687091
  const SAW_SNAP = (ANG90 / 21) | 0; // 51130563
  assert.equal(SAW_TURN, 53687091);
  assert.equal(SAW_SNAP, 51130563);

  const runCase = (startAngle: number, targetX: number, targetY: number): { actual: number; expected: number } => {
    const mo = { x: 0, y: 0, z: 0, angle: startAngle >>> 0, flags: 0 } as PMobj;
    const target = { x: targetX, y: targetY, z: 0 } as PMobj;
    const player = { mo, pitch: 0, autoAim: true, readyWeapon: WP.wp_chainsaw } as unknown as Parameters<typeof A_Saw>[0];
    P_SetPsprEnv({
      aimLineAttack: () => 0,
      lineAttack: () => {},
      lineTarget: () => target,
      lastShootTarget: () => target,
      spawnPlayerMissile: () => null as never,
      spawnMobj: () => null as never,
      damageMobj: () => {},
      noiseAlert: () => {},
    });
    A_Saw(player, { state: 0, tics: 0, sx: 0, sy: 0 });
    const targetAngle = R_PointToAngle2(0, 0, targetX, targetY);
    const delta = (targetAngle - (startAngle >>> 0)) >>> 0;
    let expected: number;
    if (delta > ANG180) {
      if ((delta | 0) < -SAW_TURN) expected = (targetAngle + SAW_SNAP) >>> 0;
      else expected = ((startAngle >>> 0) - SAW_TURN) >>> 0;
    } else {
      if (delta > SAW_TURN) expected = (targetAngle - SAW_SNAP) >>> 0;
      else expected = ((startAngle >>> 0) + SAW_TURN) >>> 0;
    }
    return { actual: mo.angle, expected };
  };

  // Target due North (ANG90 = 0x40000000):
  // 1. Target > 4.5° to the LEFT -> targetAngle - SAW_SNAP (previously off-by-1 due to float ANG90/21!)
  {
    const { actual, expected } = runCase(0x30000000, 0, 48 * FRACUNIT);
    assert.equal(actual, expected, 'left snap branch must match C integer ANG90/21 exactly');
  }
  // 2. Target 0°..4.5° to the LEFT -> mo.angle + SAW_TURN
  {
    const { actual, expected } = runCase(0x3e000000, 0, 48 * FRACUNIT);
    assert.equal(actual, expected, 'left wobble branch must match C integer ANG90/20 exactly');
  }
  // 3. Target > 4.5° to the RIGHT -> targetAngle + SAW_SNAP
  {
    const { actual, expected } = runCase(0x50000000, 0, 48 * FRACUNIT);
    assert.equal(actual, expected, 'right snap branch must match C integer ANG90/21 exactly');
  }
  // 4. Target 0°..4.5° to the RIGHT -> mo.angle - SAW_TURN (previously off-by-1 due to float ANG90/20!)
  {
    const { actual, expected } = runCase(0x42000000, 0, 48 * FRACUNIT);
    assert.equal(actual, expected, 'right wobble branch must match C integer ANG90/20 exactly');
  }
  // 5. Wraparound across 0° (target due East = 0):
  {
    const { actual, expected } = runCase(0x01000000, 48 * FRACUNIT, 0);
    assert.equal(actual, expected, 'wraparound right wobble across 0° must wrap mod 2^32 identically to C');
  }
  // 6. Wraparound across 2^32 (target slightly south of East, player facing North-East):
  {
    const { actual, expected } = runCase(0x20000000, 48 * FRACUNIT, -1 * FRACUNIT);
    assert.equal(actual, expected, 'wraparound right snap across 2^32 must wrap mod 2^32 identically to C');
  }
});

test('A_BFGSpray uses exact C integer ANG90/40 ray spacing', () => {
  const BFG_STEP = (ANG90 / 40) | 0; // 26843545
  const seenAngles: number[] = [];
  const source = { x: 0, y: 0, z: 0, angle: 0, player: { autoAim: true, pitch: 0 } } as unknown as PMobj;
  const ball = { x: 0, y: 0, z: 0, angle: 0x40000000, target: source } as unknown as PMobj;
  P_SetPsprEnv({
    aimLineAttack: (_t1, an) => { seenAngles.push(an); return 0; },
    lineAttack: () => {},
    lineTarget: () => null,
    spawnPlayerMissile: () => null as never,
    spawnMobj: () => null as never,
    damageMobj: () => {},
    noiseAlert: () => {},
  });
  A_BFGSpray(ball);
  assert.equal(seenAngles.length, 40);
  for (let i = 0; i < 40; i++) {
    assert.equal(seenAngles[i], ((ball.angle - (ANG90 / 2) + BFG_STEP * i) >>> 0), `BFG tracer #${i}`);
  }
});

test('G_LoadLevel resets global lineTarget and lastShootTarget so targets never leak across levels', () => {
  const level1 = G_LoadLevel(wad, 'E1M1', 2);
  const mo1 = level1.player.mo!;
  mo1.angle = 0;
  const imp = P_SpawnMobj((mo1.x + 48 * FRACUNIT) | 0, mo1.y, ONFLOORZ, MT.MT_TROOP);
  level1.player.weaponOwned[WP.wp_chainsaw] = true;
  level1.player.readyWeapon = WP.wp_chainsaw;
  A_Saw(level1.player, level1.player.psprites[ps_weapon]);
  assert.equal(lineTarget, imp);
  assert.equal(lastShootTarget, imp);

  // Loading a new level must clear both globals immediately.
  G_LoadLevel(wad, 'E1M1', 2);
  assert.equal(lineTarget, null, 'lineTarget cleared on fresh G_LoadLevel');
  assert.equal(lastShootTarget, null, 'lastShootTarget cleared on fresh G_LoadLevel');
});

// ---------------------------------------------------------------------------
// 2. Partial Invisibility / Spectre (MF_SHADOW) aim scatter
// ---------------------------------------------------------------------------

test('A_FaceTarget applies (P_Random() - P_Random()) << 21 wobble only for MF_SHADOW targets', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const pmo = level.player.mo!;
  const zombie = P_SpawnMobj((pmo.x + 128 * FRACUNIT) | 0, pmo.y, ONFLOORZ, MT.MT_POSSESSED);
  zombie.target = pmo;

  // Normal visible target: exact angle, zero RNG draws.
  M_ClearRandom();
  const drawsBeforeVisible = pRandomCount();
  A_FaceTarget(zombie);
  const exactAngle = R_PointToAngle2(zombie.x, zombie.y, pmo.x, pmo.y);
  assert.equal(zombie.angle, exactAngle);
  assert.equal(pRandomCount(), drawsBeforeVisible, 'visible target consumes no P_Random');

  // MF_SHADOW target (Blur Sphere / Spectre): exact two P_Random draws and << 21 wobble.
  M_ClearRandom();
  const expectedR1 = P_Random();
  const expectedR2 = P_Random();
  const expectedAngle = (exactAngle + ((expectedR1 - expectedR2) << 21)) >>> 0;

  M_ClearRandom();
  pmo.flags |= MF.MF_SHADOW;
  const drawsBeforeShadow = pRandomCount();
  A_FaceTarget(zombie);
  assert.equal(pRandomCount(), drawsBeforeShadow + 2, 'MF_SHADOW target draws P_Random twice');
  assert.equal(zombie.angle, expectedAngle, 'MF_SHADOW wobble matches (P_Random()-P_Random())<<21');

  // Verify A_PosAttack uses the wobbled angle from A_FaceTarget.
  M_ClearRandom();
  const hpBefore = level.player.health;
  // Advance RNG to a non-zero difference so wobble definitely kicks in.
  A_PosAttack(zombie);
  assert.notEqual(zombie.angle, exactAngle, 'hitscanner aim angle is scattered by Blur Sphere');
  assert.ok(level.player.health <= hpBefore);
});

// ---------------------------------------------------------------------------
// 3. Sky-hitting projectiles vanish cleanly instead of exploding
// ---------------------------------------------------------------------------

test('MF_MISSILE hitting a sky border (F_SKY1 backSector) is removed without exploding', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const { sounds, restore } = captureSounds();
  try {
    // E1M1 courtyard line 250 spans (2736,-3648)->(2240,-3648) with front ceil=216, back ceil=24 (F_SKY1).
    // Launch a rocket heading due south from inside the courtyard at z=32 (above back ceil=24).
    const rocket = P_SpawnMobj(2400 * FRACUNIT, -3580 * FRACUNIT, 32 * FRACUNIT, MT.MT_ROCKET);
    rocket.target = level.player.mo;
    rocket.momx = 0;
    rocket.momy = -20 * FRACUNIT;
    rocket.momz = 0;

    // Also place a nearby Imp to verify no splash damage occurs on sky vanish.
    const bystander = P_SpawnMobj(2400 * FRACUNIT, -3610 * FRACUNIT, ONFLOORZ, MT.MT_TROOP);
    const impHp = bystander.health;

    for (let i = 0; i < 10 && !rocket.removed; i++) {
      P_MobjThinker(rocket);
    }

    assert.equal(rocket.removed, true, 'sky-hitting rocket was removed via P_RemoveMobj');
    assert.notEqual(rocket.state, mobjInfo[MT.MT_ROCKET].deathState, 'rocket did not enter explosion state');
    assert.ok(!sounds.includes('sfx_barexp'), 'no explosion sound played on sky hit');
    assert.equal(bystander.health, impHp, 'no splash damage dealt on sky hit');

    // Control: a rocket hitting a normal non-sky solid wall DOES explode.
    const wallRocket = P_SpawnMobj(level.player.mo!.x, level.player.mo!.y, 32 * FRACUNIT, MT.MT_ROCKET);
    wallRocket.target = level.player.mo;
    wallRocket.momx = 0;
    wallRocket.momy = -20 * FRACUNIT; // south wall behind E1M1 start
    wallRocket.momz = 0;

    for (let i = 0; i < 30 && (wallRocket.flags & MF.MF_MISSILE); i++) {
      P_MobjThinker(wallRocket);
    }

    assert.equal(wallRocket.removed, false, 'wall-hitting rocket explodes rather than vanishing immediately');
    assert.equal(wallRocket.flags & MF.MF_MISSILE, 0, 'MF_MISSILE cleared on explosion');
    assert.ok(sounds.includes('sfx_barexp'), 'explosion sound played on solid wall hit');
  } finally {
    restore();
  }
});

// ---------------------------------------------------------------------------
// 4. P_DropWeapon on player death
// ---------------------------------------------------------------------------

test('P_KillMobj calls P_DropWeapon so dying mid-attack lowers the gun instead of firing from corpse', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const { player } = level;
  const pmo = player.mo!;

  // Give player Rocket Launcher and raise it to ready state.
  player.weaponOwned[WP.wp_missile] = true;
  player.ammo[AM.am_misl] = 10;
  player.readyWeapon = WP.wp_missile;
  player.psprites[ps_weapon].state = weaponInfo[WP.wp_missile].readyState;
  player.psprites[ps_weapon].sy = WEAPONTOP;
  player.psprites[ps_weapon].tics = 1;

  // Begin firing Rocket Launcher (enters S_MISSILE1 windup, 8 tics before A_FireMissile).
  P_FireWeapon(player);
  assert.equal(player.psprites[ps_weapon].state, weaponInfo[WP.wp_missile].atkState);
  const rocketsBefore = player.ammo[AM.am_misl];

  // Kill the player mid-windup!
  P_KillMobj(null, pmo);
  assert.equal(player.state, PST_DEAD);
  assert.equal(
    player.psprites[ps_weapon].state,
    weaponInfo[WP.wp_missile].downState,
    'P_DropWeapon immediately transitioned ps_weapon to downState',
  );

  // Tick 30 tics while dead with attack button held — weapon must lower to bottom and NEVER fire.
  player.cmd.buttons = BT_ATTACK;
  for (let i = 0; i < 30; i++) P_Ticker([player]);

  assert.equal(player.ammo[AM.am_misl], rocketsBefore, 'corpse did not fire a rocket after death');
  assert.equal(player.psprites[ps_weapon].sy, WEAPONBOTTOM, 'weapon lowered completely off-screen');
});

// ---------------------------------------------------------------------------
// 5. Level transition weapon carry, cheats preservation & death-exit pistol-start
// ---------------------------------------------------------------------------

test('G_LoadLevel carries weapon psprites, plays sfx_sawup for chainsaw, preserves cheats, and pistol-starts death-exits', () => {
  const { sounds, restore } = captureSounds();
  try {
    // (a) Carrying Shotgun from E1M1 -> E1M2 raises S_SGUNUP directly (never S_PISTOLUP).
    const e1m1 = G_LoadLevel(wad, 'E1M1', 2);
    const p1 = e1m1.player;
    p1.health = 73;
    p1.armorPoints = 85;
    p1.armorType = 1;
    p1.weaponOwned[WP.wp_shotgun] = true;
    p1.ammo[AM.am_shell] = 24;
    p1.readyWeapon = WP.wp_shotgun;
    p1.backpack = true;
    p1.maxAmmo = p1.maxAmmo.map((m) => m * 2);
    p1.cards[0] = true;
    p1.powers[0] = 500;
    p1.cheatGod = true;
    p1.cheatNoClip = true;

    const e1m2 = G_LoadLevel(wad, 'E1M2', 2, p1);
    const p2 = e1m2.player;
    assert.equal(p2.readyWeapon, WP.wp_shotgun);
    assert.equal(
      p2.psprites[ps_weapon].state,
      weaponInfo[WP.wp_shotgun].upState,
      'carried Shotgun raises S_SGUNUP instead of phantom Pistol',
    );
    // P_BringUpWeapon sets sy = WEAPONBOTTOM and enters upState, whose entry A_Raise steps sy up by RAISESPEED.
    assert.equal(p2.psprites[ps_weapon].sy, WEAPONBOTTOM - RAISESPEED);
    assert.equal(p2.health, 73);
    assert.equal(p2.mo!.health, 73);
    assert.equal(p2.armorPoints, 85);
    assert.equal(p2.armorType, 1);
    assert.equal(p2.ammo[AM.am_shell], 24);
    assert.equal(p2.backpack, true);
    assert.equal(p2.cards[0], false, 'keys reset between levels');
    assert.equal(p2.powers[0], 0, 'timed powerups reset between levels');
    assert.equal(p2.cheatGod, true, 'cheatGod preserved across normal transition');
    assert.equal(p2.cheatNoClip, true, 'cheatNoClip preserved across normal transition');
    assert.notEqual(p2.mo!.flags & MF.MF_NOCLIP, 0, 'MF_NOCLIP re-applied to new player mobj');

    // (b) Carrying Chainsaw plays sfx_sawup and raises S_SAWUP.
    sounds.length = 0;
    p2.weaponOwned[WP.wp_chainsaw] = true;
    p2.readyWeapon = WP.wp_chainsaw;
    const e1m3 = G_LoadLevel(wad, 'E1M3', 2, p2);
    assert.equal(e1m3.player.psprites[ps_weapon].state, weaponInfo[WP.wp_chainsaw].upState);
    assert.ok(sounds.includes('sfx_sawup'), 'carrying Chainsaw plays sfx_sawup on new level');

    // (c) Death-exit (PST_DEAD or health <= 0) performs fresh pistol-start (G_PlayerReborn).
    const deadCarry = e1m3.player;
    deadCarry.state = PST_DEAD;
    deadCarry.health = 0;
    deadCarry.cheatGod = true;
    deadCarry.cheatNoClip = true;
    const e1m4 = G_LoadLevel(wad, 'E1M4', 2, deadCarry);
    const p4 = e1m4.player;
    assert.equal(p4.state, PST_LIVE);
    assert.equal(p4.health, 100, 'death-exit resets health to 100');
    assert.equal(p4.mo!.health, 100);
    assert.equal(p4.armorPoints, 0);
    assert.equal(p4.readyWeapon, WP.wp_pistol);
    assert.equal(p4.weaponOwned[WP.wp_shotgun], false, 'death-exit clears carried weapons');
    assert.equal(p4.weaponOwned[WP.wp_chainsaw], false);
    assert.equal(p4.ammo[AM.am_clip], 50, 'death-exit gives fresh 50 bullets');
    assert.equal(p4.ammo[AM.am_shell], 0);
    assert.equal(p4.backpack, false);
    assert.equal(p4.cheatGod, false, 'death-exit resets cheats');
    assert.equal(p4.cheatNoClip, false);
    assert.equal(p4.mo!.flags & MF.MF_NOCLIP, 0);
    assert.equal(p4.psprites[ps_weapon].state, weaponInfo[WP.wp_pistol].upState);

    // Also verify health <= 0 even if state wasn't marked PST_DEAD yet.
    const zeroHpCarry = e1m2.player;
    zeroHpCarry.state = PST_LIVE;
    zeroHpCarry.health = 0;
    const e1m5 = G_LoadLevel(wad, 'E1M5', 2, zeroHpCarry);
    assert.equal(e1m5.player.health, 100);
    assert.equal(e1m5.player.readyWeapon, WP.wp_pistol);
  } finally {
    restore();
  }
});

// ---------------------------------------------------------------------------
// 6. Missing Chaingun (CHGFB0) & Plasma (PLSFB0) second muzzle-flash sprites
// ---------------------------------------------------------------------------

test('weaponSpriteLumps includes CHGFB0 and PLSFB0 and continuous Chaingun alternates CHGFA0/CHGFB0', () => {
  const lumps = new Set(weaponSpriteLumps());
  assert.ok(lumps.has('CHGFA0'), 'CHGFA0 included');
  assert.ok(lumps.has('CHGFB0'), 'CHGFB0 included');
  assert.ok(lumps.has('PLSFA0'), 'PLSFA0 included');
  assert.ok(lumps.has('PLSFB0'), 'PLSFB0 included');
  assert.ok(wad.checkNumForName('CHGFB0') >= 0, 'CHGFB0 exists in doom1.wad');

  // Fire Chaingun continuously and observe flash lumps on both S_CHAIN1 and S_CHAIN2 shots.
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const { player } = level;
  player.weaponOwned[WP.wp_chaingun] = true;
  player.ammo[AM.am_clip] = 50;
  player.readyWeapon = WP.wp_chaingun;
  player.psprites[ps_weapon].state = weaponInfo[WP.wp_chaingun].readyState;
  player.psprites[ps_weapon].sy = WEAPONTOP;
  player.psprites[ps_weapon].tics = 1;

  const seenFlashes = new Set<string>();
  player.cmd.buttons = BT_ATTACK;
  for (let i = 0; i < 16; i++) {
    P_Ticker([player]);
    const flashLump = pspriteLump(player.psprites[ps_flash].state);
    if (flashLump === 'CHGFA0' || flashLump === 'CHGFB0') {
      seenFlashes.add(flashLump);
      assert.ok(lumps.has(flashLump), `${flashLump} must be loaded into HUD atlas`);
    }
  }
  assert.deepEqual(seenFlashes, new Set(['CHGFA0', 'CHGFB0']), 'both Chaingun flash frames fire');
});

// ---------------------------------------------------------------------------
// 7. Megasphere (SPR_MEGA) pickup & SSG auto-switch priority
// ---------------------------------------------------------------------------

test('P_TouchSpecialThing handles SPR_MEGA (200 health, blue armor 200, sfx_getpow, message)', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const { player } = level;
  const pmo = player.mo!;
  const { sounds, restore } = captureSounds();
  try {
    player.health = 45;
    pmo.health = 45;
    player.armorPoints = 50;
    player.armorType = 1;

    const mega = P_SpawnMobj(pmo.x, pmo.y, ONFLOORZ, MT.MT_MEGA);
    P_TouchSpecialThing(mega, pmo);

    assert.equal(mega.removed, true, 'Megasphere consumed on pickup');
    assert.equal(player.health, 200, 'Megasphere sets health to 200');
    assert.equal(pmo.health, 200, 'player mobj health synced to 200');
    assert.equal(player.armorPoints, 200, 'Megasphere grants 200 armor');
    assert.equal(player.armorType, 2, 'Megasphere grants Blue Armor (type 2)');
    assert.ok(player.message.length > 0, 'Megasphere sets pickup message');
    assert.ok(sounds.includes('sfx_getpow'), 'Megasphere plays sfx_getpow');
  } finally {
    restore();
  }
});

test('P_CheckAmmo prioritizes Super Shotgun after Plasma when shells > 2', () => {
  // Simulate a commercial DOOM II WAD so the shareware weapon guard permits SSG & Plasma.
  const commercialWad = Object.assign(Object.create(Object.getPrototypeOf(wad)), wad, {
    checkNumForName(name: string): number {
      if (name === 'PLSGA0' || name === 'SHT2A0' || name === 'BFGGA0') return 0;
      return wad.checkNumForName(name);
    },
  });
  const level = G_LoadLevel(commercialWad, 'E1M1', 2);
  const { player } = level;

  // Out of rockets; own SSG, chaingun, shotgun; 3 shells (> 2) + clips -> picks SSG.
  player.weaponOwned[WP.wp_missile] = true;
  player.weaponOwned[WP.wp_supershotgun] = true;
  player.weaponOwned[WP.wp_chaingun] = true;
  player.weaponOwned[WP.wp_shotgun] = true;
  player.readyWeapon = WP.wp_missile;
  player.psprites[ps_weapon].sy = WEAPONTOP;
  player.ammo = [50, 3, 0, 0];

  assert.equal(P_CheckAmmo(player), false);
  assert.equal(player.pendingWeapon, WP.wp_supershotgun, 'SSG beats Chaingun when shells > 2');

  // With exactly 2 shells (vanilla checks `ammo[am_shell] > 2`): falls through to Chaingun!
  player.pendingWeapon = -1;
  player.psprites[ps_weapon].sy = WEAPONTOP;
  player.ammo = [50, 2, 0, 0];
  assert.equal(P_CheckAmmo(player), false);
  assert.equal(player.pendingWeapon, WP.wp_chaingun, 'vanilla > 2 rule skips SSG at 2 shells');

  // With Plasma + cells: Plasma still beats SSG.
  player.weaponOwned[WP.wp_plasma] = true;
  player.pendingWeapon = -1;
  player.psprites[ps_weapon].sy = WEAPONTOP;
  player.ammo = [50, 10, 20, 0];
  assert.equal(P_CheckAmmo(player), false);
  assert.equal(player.pendingWeapon, WP.wp_plasma, 'Plasma beats SSG when cells > 0');
});

// ---------------------------------------------------------------------------
// 8. Flying monsters (MF_FLOAT), Lost Souls (MF_SKULLFLY), P_CheckMissileRange, Doom 2 AI
// ---------------------------------------------------------------------------

test('MF_FLOAT vertical tracking in P_ZMovement and obstacle climb in P_Move', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const pmo = level.player.mo!;

  // Cacodemon hovering 80 units above the player at close horizontal range (< 3 * delta) floats DOWN.
  const caco = P_SpawnMobj((pmo.x + 64 * FRACUNIT) | 0, pmo.y, (pmo.z + 100 * FRACUNIT) | 0, MT.MT_HEAD);
  caco.target = pmo;
  caco.ceilingZ = (pmo.z + 300 * FRACUNIT) | 0;

  const zStart = caco.z;
  P_ZMovement(caco);
  assert.equal(caco.z, zStart - FLOATSPEED, 'Cacodemon floats down by FLOATSPEED toward lower target');

  // When below target, floats UP by FLOATSPEED.
  caco.z = (pmo.z - 60 * FRACUNIT) | 0;
  caco.floorZ = (pmo.z - 100 * FRACUNIT) | 0;
  const zLow = caco.z;
  P_ZMovement(caco);
  assert.equal(caco.z, zLow + FLOATSPEED, 'Cacodemon floats up by FLOATSPEED toward higher target');

  // When MF_INFLOAT is set, P_ZMovement must NOT override obstacle climb.
  caco.flags |= MF.MF_INFLOAT;
  const zInFloat = caco.z;
  P_ZMovement(caco);
  assert.equal(caco.z, zInFloat, 'MF_INFLOAT suppresses target vertical tracking');
  caco.flags &= ~MF.MF_INFLOAT;

  // Test P_Move obstacle climb with floatOk = true and tmFloorZ > actor.z.
  let mockFloatOk = true;
  let mockTmFloorZ = (caco.z + 64 * FRACUNIT) | 0;
  let mockTryMoveOk = false;
  P_SetEnemyEnv({
    players: () => [level.player, null, null, null],
    tryMove: () => mockTryMoveOk,
    takeSpecHits: () => [],
    useSpecialLine: () => false,
    aimLineAttack: () => 0,
    lineAttack: () => {},
    damageMobj: () => {},
    spawnMissile: () => caco,
    spawnMobj: P_SpawnMobj,
    spawnPuff: () => {},
    radiusAttack: () => {},
    setThingPosition: () => {},
    unsetThingPosition: () => {},
    gameTic: () => 0,
    lines: () => level.sim.lines,
    floatOk: () => mockFloatOk,
    tmFloorZ: () => mockTmFloorZ,
  });

  caco.moveDir = DI_EAST;
  const zBeforeClimb = caco.z;
  assert.equal(P_Move(caco), true, 'MF_FLOAT P_Move returns true while climbing');
  assert.equal(caco.z, zBeforeClimb + FLOATSPEED, 'MF_FLOAT climbs up toward higher tmFloorZ');
  assert.notEqual(caco.flags & MF.MF_INFLOAT, 0, 'MF_INFLOAT set while climbing');

  // When actor.z >= tmFloorZ (blocked by overhang), descends by FLOATSPEED.
  mockTmFloorZ = (caco.z - 32 * FRACUNIT) | 0;
  const zBeforeDuck = caco.z;
  assert.equal(P_Move(caco), true);
  assert.equal(caco.z, zBeforeDuck - FLOATSPEED, 'MF_FLOAT descends to clear ceiling overhang');

  // Once move succeeds, MF_INFLOAT clears.
  mockTryMoveOk = true;
  assert.equal(P_Move(caco), true);
  assert.equal(caco.flags & MF.MF_INFLOAT, 0, 'MF_INFLOAT cleared once obstacle is cleared');
});

test('MF_SKULLFLY wall-hit recovery, floor/ceiling bounce, and ground friction', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const pmo = level.player.mo!;

  // (a) Lost Soul hitting a wall stops (momx=momy=0) and recovers on the next thinker tic.
  // Kill/hide player so spawnState's entry A_Look doesn't immediately re-wake the skull into seeState.
  level.player.health = 0;
  const skull = P_SpawnMobj(pmo.x, (pmo.y - 32 * FRACUNIT) | 0, (pmo.z + 32 * FRACUNIT) | 0, MT.MT_SKULL);
  skull.flags |= MF.MF_SKULLFLY;
  P_SetMobjState(skull, mobjInfo[MT.MT_SKULL].missileState);
  skull.momx = 0;
  skull.momy = -20 * FRACUNIT; // toward solid south wall behind E1M1 spawn
  skull.momz = 4 * FRACUNIT;

  let recovered = false;
  for (let i = 0; i < 20; i++) {
    P_MobjThinker(skull);
    if (!(skull.flags & MF.MF_SKULLFLY)) {
      recovered = true;
      break;
    }
  }
  assert.equal(recovered, true, 'charging Lost Soul cleared MF_SKULLFLY after hitting wall');
  assert.equal(skull.state, mobjInfo[MT.MT_SKULL].spawnState, 'Lost Soul restored spawnState');
  assert.equal(skull.momx, 0);
  assert.equal(skull.momy, 0);
  assert.equal(skull.momz, 0);

  // (b) Floor bounce in P_ZMovement: charging skull with negative momz bounces upward.
  skull.flags |= MF.MF_SKULLFLY;
  skull.floorZ = 0;
  skull.ceilingZ = 200 * FRACUNIT;
  skull.z = 2 * FRACUNIT;
  skull.momz = -5 * FRACUNIT;
  P_ZMovement(skull);
  assert.equal(skull.z, 0);
  assert.equal(skull.momz, 5 * FRACUNIT, 'MF_SKULLFLY bounces upward off floor');

  // Ceiling hit clamps z and zeroes positive momz (matching vanilla p_mobj.c order).
  skull.z = skull.ceilingZ - skull.height + FRACUNIT;
  skull.momz = 6 * FRACUNIT;
  P_ZMovement(skull);
  assert.equal(skull.z, skull.ceilingZ - skull.height);
  assert.equal(skull.momz, 0);

  // (c) Ground friction: resting MF_NOGRAVITY Cacodemon on floor DOES slow down; MF_SKULLFLY does NOT.
  // Place in open E1M1 courtyard so P_TryMove succeeds unobstructed.
  const caco = P_SpawnMobj(2100 * FRACUNIT, -3300 * FRACUNIT, ONFLOORZ, MT.MT_HEAD);
  caco.z = caco.floorZ;
  caco.momx = 4 * FRACUNIT;
  caco.momy = 0;
  P_XYMovement(caco);
  assert.equal(caco.momx, FixedMul(4 * FRACUNIT, FRICTION), 'grounded Cacodemon (MF_NOGRAVITY) experiences friction');

  const flyingSkull = P_SpawnMobj(2250 * FRACUNIT, -3300 * FRACUNIT, ONFLOORZ, MT.MT_SKULL);
  flyingSkull.flags |= MF.MF_SKULLFLY;
  flyingSkull.z = flyingSkull.floorZ;
  flyingSkull.momx = 4 * FRACUNIT;
  flyingSkull.momy = 0;
  P_XYMovement(flyingSkull);
  assert.equal(flyingSkull.momx, 4 * FRACUNIT, 'charging MF_SKULLFLY skips ground friction');
});

test('P_CheckMissileRange applies vanilla per-monster rules for Vile, Revenant, Cyborg, Spider, Skull', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const pmo = level.player.mo!;

  // Helper placing actor with clear sight on E1M1 open room, then testing P_CheckMissileRange
  // using mocked positions in an open sector.
  const makeActor = (type: number, dxUnits: number): PMobj => {
    const a = P_SpawnMobj(pmo.x, pmo.y, ONFLOORZ, type);
    a.target = pmo;
    a.reactionTime = 0;
    a.flags &= ~MF.MF_JUSTHIT;
    // Place on same sector so P_CheckSight passes; we test distance math directly at valid coords
    // or use real sight line in E1M1 start room (open east-west ~200 units, north-south ~300 units).
    a.x = (pmo.x + dxUnits * FRACUNIT) | 0;
    return a;
  };

  // Arch-vile: never fires when dist > 14*64 (896).
  // Note: dist = ((aproxDist - 64 - 128) >> 16), so dx = 1200 -> dist = 1008 > 896.
  // Keep both in line of sight by testing on E1M1 courtyard (open span > 1200 units).
  pmo.x = 2400 * FRACUNIT;
  pmo.y = -3400 * FRACUNIT;
  const vileFar = makeActor(MT.MT_VILE, -1200); // (1200, -3400) -> verify sight or move in courtyard
  // Actually place both inside E1M1 courtyard east-west span (1400..2700, y=-3400):
  pmo.x = 2700 * FRACUNIT;
  pmo.y = -3500 * FRACUNIT;
  vileFar.x = 1400 * FRACUNIT; // dx = 1300 -> dist = 1300 - 192 = 1108 > 896
  vileFar.y = -3500 * FRACUNIT;
  M_ClearRandom();
  // Even if P_Random() would return 255, MT_VILE must return false before drawing P_Random!
  const drawsBeforeVile = pRandomCount();
  assert.equal(P_CheckMissileRange(vileFar), false, 'MT_VILE refuses attack beyond 14*64 units');
  assert.equal(pRandomCount(), drawsBeforeVile, 'MT_VILE bails before P_Random when too far');

  // Revenant (MT_UNDEAD): refuses missile attack when dist < 196 (prefers melee fist).
  // MT_UNDEAD has a meleeState, so only -64 applies: dx = 200 -> dist = 136 < 196.
  const revClose = P_SpawnMobj((pmo.x - 200 * FRACUNIT) | 0, pmo.y, ONFLOORZ, MT.MT_UNDEAD);
  revClose.target = pmo;
  revClose.reactionTime = 0;
  const drawsBeforeRev = pRandomCount();
  assert.equal(P_CheckMissileRange(revClose), false, 'MT_UNDEAD refuses missile when dist < 196');
  assert.equal(pRandomCount(), drawsBeforeRev, 'MT_UNDEAD bails before P_Random when close');

  // Cyberdemon (MT_CYBORG): dist halved AND capped at 160 (not 200).
  // Check with a P_Random value between 160 and 199: standard cap 200 would return false,
  // but Cyberdemon cap 160 MUST return true!
  const cyb = P_SpawnMobj((pmo.x - 1000 * FRACUNIT) | 0, pmo.y, ONFLOORZ, MT.MT_CYBORG);
  cyb.target = pmo;
  cyb.reactionTime = 0;
  // Find an RNG position where next P_Random() is in [160, 199].
  M_ClearRandom();
  let steps = 0;
  while (steps < 256) {
    const val = P_Random();
    if (val >= 160 && val < 200) break;
    steps++;
  }
  // Replay to just before that draw.
  M_ClearRandom();
  for (let i = 0; i < steps; i++) P_Random();
  assert.equal(P_CheckMissileRange(cyb), true, 'MT_CYBORG fires when P_Random is in [160, 199] due to 160 cap');

  // Lost Soul (MT_SKULL) and Spider Mastermind (MT_SPIDER): dist halved.
  // At dx = 384 (no meleeState -> 384 - 192 = 192 -> halved = 96).
  // With a P_Random in [96, 191], unhalved would fail, halved succeeds!
  for (const type of [MT.MT_SKULL, MT.MT_SPIDER]) {
    const m = P_SpawnMobj((pmo.x - 384 * FRACUNIT) | 0, pmo.y, ONFLOORZ, type);
    m.target = pmo;
    m.reactionTime = 0;
    M_ClearRandom();
    let s = 0;
    while (s < 256) {
      const val = P_Random();
      if (val >= 96 && val < 192) break;
      s++;
    }
    M_ClearRandom();
    for (let i = 0; i < s; i++) P_Random();
    assert.equal(P_CheckMissileRange(m), true, `type ${type} halves dist in P_CheckMissileRange`);
  }

  // Revenant (MT_UNDEAD) beyond 196: dx = 450 -> dist = 450 - 64 = 386 >= 196 -> halved = 193.
  // With P_Random in [193, 199], unhalved (clamped 200) would fail, halved (193) succeeds!
  const revFar = P_SpawnMobj((pmo.x - 450 * FRACUNIT) | 0, pmo.y, ONFLOORZ, MT.MT_UNDEAD);
  revFar.target = pmo;
  revFar.reactionTime = 0;
  M_ClearRandom();
  let revSteps = 0;
  while (revSteps < 256) {
    const val = P_Random();
    if (val >= 193 && val < 200) break;
    revSteps++;
  }
  M_ClearRandom();
  for (let i = 0; i < revSteps; i++) P_Random();
  assert.equal(P_CheckMissileRange(revFar), true, 'MT_UNDEAD halves dist when dist >= 196');
});

test('A_VileChase resurrects resting raisable corpses and ignores animating/unraisable corpses', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const pmo = level.player.mo!;
  const { sounds, restore } = captureSounds();
  try {
    // Spawn an Imp in open E1M1 room, kill it, and advance to resting corpse state (tics === -1).
    const impX = 2100 * FRACUNIT;
    const impY = -3300 * FRACUNIT;
    const imp = P_SpawnMobj(impX, impY, ONFLOORZ, MT.MT_TROOP);
    const origHeight = imp.height;
    P_KillMobj(pmo, imp);
    for (let i = 0; i < 200 && imp.tics !== -1; i++) P_MobjThinker(imp);
    assert.equal(imp.tics, -1, 'Imp corpse is lying still');
    assert.equal(imp.height, origHeight >> 2);

    // If the Arch-vile is standing ON TOP of the corpse (dist 20 < 40), P_CheckPosition fails — must NOT raise.
    const blockingVile = P_SpawnMobj((impX - 20 * FRACUNIT) | 0, impY, ONFLOORZ, MT.MT_VILE);
    blockingVile.target = pmo;
    blockingVile.moveDir = DI_EAST;
    P_SetMobjState(blockingVile, mobjInfo[MT.MT_VILE].seeState);
    A_VileChase(blockingVile);
    assert.notEqual(blockingVile.state, S.S_VILE_HEAL1, 'Arch-vile does not resurrect corpse blocked by its own body');

    // Remove blockingVile cleanly so corpse has room, then spawn Arch-vile 50 units west.
    P_RemoveMobj(blockingVile);
    const vile = P_SpawnMobj((impX - 50 * FRACUNIT) | 0, impY, ONFLOORZ, MT.MT_VILE);
    vile.target = pmo;
    vile.moveDir = DI_EAST;

    A_VileChase(vile);

    assert.equal(vile.state, S.S_VILE_HEAL1, 'Arch-vile entered S_VILE_HEAL1');
    assert.equal(vile.target, pmo, 'Arch-vile preserved its combat target after facing corpse');
    assert.equal(imp.state, mobjInfo[MT.MT_TROOP].raiseState, 'corpse entered raiseState');
    assert.equal(imp.height, origHeight, 'corpse height restored');
    assert.equal(imp.health, mobjInfo[MT.MT_TROOP].spawnHealth, 'corpse health restored');
    assert.equal(imp.flags, mobjInfo[MT.MT_TROOP].flags, 'corpse flags restored (shootable/solid)');
    assert.equal(imp.target, null, 'resurrected monster target cleared');
    assert.ok(sounds.includes('sfx_slop'), 'resurrection played sfx_slop');

    // Unraisable corpse (Cyberdemon has raiseState === 0) must NOT be resurrected.
    const cyb = P_SpawnMobj(2300 * FRACUNIT, -3300 * FRACUNIT, ONFLOORZ, MT.MT_CYBORG);
    P_KillMobj(pmo, cyb);
    cyb.tics = -1;
    const vile2 = P_SpawnMobj((cyb.x - 65 * FRACUNIT) | 0, cyb.y, ONFLOORZ, MT.MT_VILE);
    vile2.target = pmo;
    vile2.moveDir = DI_EAST;
    P_SetMobjState(vile2, mobjInfo[MT.MT_VILE].seeState);
    A_VileChase(vile2);
    assert.notEqual(vile2.state, S.S_VILE_HEAL1, 'Arch-vile does not resurrect corpse with raiseState === 0');
  } finally {
    restore();
  }
});

test('A_PainAttack and A_PainDie spawn charging Lost Souls and respect the 20-skull cap', () => {
  const level = G_LoadLevel(wad, 'E1M1', 2);
  const pmo = level.player.mo!;

  const countSkulls = (): number => {
    let n = 0;
    for (const sec of level.sim.sectors) {
      for (let m = sec.thingList; m; m = m.snext) {
        if (m.type === MT.MT_SKULL) n++;
      }
    }
    return n;
  };

  // Place Pain Elemental in open E1M1 courtyard so spawned skulls have clear room.
  const pain = P_SpawnMobj(2100 * FRACUNIT, -3300 * FRACUNIT, (level.sectorAt(2100 * FRACUNIT, -3300 * FRACUNIT).floorHeight + 32 * FRACUNIT) | 0, MT.MT_PAIN);
  pmo.x = 2400 * FRACUNIT;
  pmo.y = -3300 * FRACUNIT;
  pain.target = pmo;

  assert.equal(countSkulls(), 0);
  A_PainAttack(pain);
  assert.equal(countSkulls(), 1, 'A_PainAttack spawned 1 Lost Soul');

  // Verify the spawned skull is charging (MF_SKULLFLY) and targeting the player.
  let spawned: PMobj | null = null;
  for (const sec of level.sim.sectors) {
    for (let m = sec.thingList; m; m = m.snext) {
      if (m.type === MT.MT_SKULL) spawned = m;
    }
  }
  assert.ok(spawned);
  assert.notEqual(spawned.flags & MF.MF_SKULLFLY, 0, 'spawned Lost Soul is charging');
  assert.equal(spawned.target, pmo, 'spawned Lost Soul inherited Pain Elemental target');

  // A_PainDie drops MF_SOLID and spawns 3 more Lost Souls.
  A_PainDie(pain);
  assert.equal(pain.flags & MF.MF_SOLID, 0, 'A_PainDie called A_Fall to clear MF_SOLID');
  assert.equal(countSkulls(), 4, 'A_PainDie spawned 3 Lost Souls (+90, +180, +270)');

  // Fill level up to 21 Lost Souls (count > 20 cap) and verify A_PainAttack spawns no more.
  while (countSkulls() <= 20) {
    P_SpawnMobj(2100 * FRACUNIT, -3100 * FRACUNIT, ONFLOORZ, MT.MT_SKULL);
  }
  const cappedCount = countSkulls();
  assert.equal(cappedCount, 21);
  A_PainAttack(pain);
  assert.equal(countSkulls(), cappedCount, 'Pain Elemental respects vanilla > 20 Lost Soul cap');

  // If a Pain Elemental spawns a skull obstructed by a solid thing/wall, it kills the skull immediately (10000 damage).
  const level2 = G_LoadLevel(wad, 'E1M1', 2);
  const p2 = level2.player.mo!;
  // Place Pain Elemental ~74 units west of player (matching prestep = 74.5), targeting player.
  const blockedPain = P_SpawnMobj((p2.x - 74 * FRACUNIT) | 0, p2.y, ONFLOORZ, MT.MT_PAIN);
  blockedPain.target = p2;
  A_PainAttack(blockedPain);
  let deadSkullFound = false;
  for (const sec of level2.sim.sectors) {
    for (let m = sec.thingList; m; m = m.snext) {
      if (m.type === MT.MT_SKULL && m.health <= 0) deadSkullFound = true;
    }
  }
  assert.equal(deadSkullFound, true, 'obstructed Pain Elemental skull is killed immediately');
});
