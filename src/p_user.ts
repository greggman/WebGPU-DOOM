// Player movement. Ported from linuxdoom-1.10/p_user.c.

import { FixedMul, FRACUNIT } from './m_fixed.js';
import { finesine, finecosine, FINEANGLES, FINEMASK, ANGLETOFINESHIFT } from './tables.js';
import { VIEWHEIGHT, type PPlayer } from './p_local.js';
import { P_SetMobjState } from './p_mobj.js';
import { S, MF, WP, weaponInfo } from './info.js';
import { P_UseLines } from './p_map.js';
import { P_PlayerInSpecialSector } from './p_spec.js';
import { P_MovePsprites, P_HasWeaponAmmo, WP_NOCHANGE, ps_weapon } from './p_pspr.js';
import { R_PointToAngle2 } from './r_point.js';
import type { GameMode } from './wad.js';

/** tables.h — a BAM quarter turn. */
export const ANG90 = 0x40000000;
export const ANG180 = 0x80000000;
export const ANG45 = 0x20000000;
/** p_user.c P_DeathThink: ANG90/18, the per-tic turn toward the killer. */
const ANG5 = (ANG90 / 18) | 0;

/** p_user.c: 16 pixels of bob. */
const MAXBOB = 0x100000;

/** d_player.h playerstate_t. */
export const PST_LIVE = 0;
export const PST_DEAD = 1;
export const PST_REBORN = 2;


/** Set by P_MovePlayer, read by P_CalcHeight. Vanilla shares it as a global. */
let onGround = false;

/**
 * P_Thrust. angle is a BAM; >>ANGLETOFINESHIFT indexes the 8192-entry LUT.
 * Note momentum ACCUMULATES — this adds, it doesn't set. Friction in
 * P_XYMovement is the only thing that takes it away.
 */
export function P_Thrust(player: PPlayer, angle: number, move: number): void {
  const fine = (angle >>> ANGLETOFINESHIFT) & FINEMASK;
  const mo = player.mo!;
  mo.momx = (mo.momx + FixedMul(move, finecosine[fine])) | 0;
  mo.momy = (mo.momy + FixedMul(move, finesine[fine])) | 0;
}

/** P_MovePlayer. Turns a ticcmd into angle and thrust. */
export function P_MovePlayer(player: PPlayer): void {
  const cmd = player.cmd;
  const mo = player.mo!;

  // angleturn is stored as the high byte only, so <<16 restores the BAM.
  // >>> 0 keeps it unsigned: angles wrap, they don't go negative.
  mo.angle = (mo.angle + (cmd.angleTurn << 16)) >>> 0;

  onGround = mo.z <= mo.floorZ;

  // Airborne players get no control at all — no air-steering in DOOM.
  if (cmd.forwardMove !== 0 && onGround) {
    P_Thrust(player, mo.angle, cmd.forwardMove * 2048);
  }
  if (cmd.sideMove !== 0 && onGround) {
    P_Thrust(player, (mo.angle - ANG90) >>> 0, cmd.sideMove * 2048);
  }

  if ((cmd.forwardMove !== 0 || cmd.sideMove !== 0) && mo.state === S.S_PLAY) {
    P_SetMobjState(mo, S.S_PLAY_RUN1);
  }
}

/**
 * P_CalcHeight. View height, bob, and the landing dip. `leveltime` drives the
 * bob phase, so it must be the sim's tic counter, not a wall clock.
 */
export function P_CalcHeight(player: PPlayer, levelTime: number): void {
  const mo = player.mo!;

  // Bob is momentum SQUARED — it grows with speed, then clamps.
  player.bob = (FixedMul(mo.momx, mo.momx) + FixedMul(mo.momy, mo.momy)) | 0;
  player.bob >>= 2;
  if (player.bob > MAXBOB) player.bob = MAXBOB;

  if (!onGround) {
    player.viewZ = (mo.z + VIEWHEIGHT) | 0;
    if (player.viewZ > mo.ceilingZ - 4 * FRACUNIT) {
      player.viewZ = (mo.ceilingZ - 4 * FRACUNIT) | 0;
    }
    // Vanilla assigns viewz twice here; the second wins. Keep both so the
    // ceiling clamp above is (as in vanilla) dead — removing it would be a
    // behaviour change, not a cleanup.
    player.viewZ = (mo.z + player.viewHeight) | 0;
    return;
  }

  const angle = ((FINEANGLES / 20) * levelTime) & FINEMASK;
  const bob = FixedMul(player.bob / 2, finesine[angle]);

  if (player.state === PST_LIVE) {
    player.viewHeight = (player.viewHeight + player.deltaViewHeight) | 0;

    if (player.viewHeight > VIEWHEIGHT) {
      player.viewHeight = VIEWHEIGHT;
      player.deltaViewHeight = 0;
    }
    if (player.viewHeight < VIEWHEIGHT / 2) {
      player.viewHeight = VIEWHEIGHT / 2;
      if (player.deltaViewHeight <= 0) player.deltaViewHeight = 1;
    }
    if (player.deltaViewHeight !== 0) {
      player.deltaViewHeight = (player.deltaViewHeight + FRACUNIT / 4) | 0;
      if (player.deltaViewHeight === 0) player.deltaViewHeight = 1;
    }
  }

  player.viewZ = (mo.z + player.viewHeight + bob) | 0;
  if (player.viewZ > mo.ceilingZ - 4 * FRACUNIT) {
    player.viewZ = (mo.ceilingZ - 4 * FRACUNIT) | 0;
  }
}

/** d_event.h buttoncode_t. */
export const BT_ATTACK = 1;
export const BT_USE = 2;
/** Flag: weapon change pending; bits 3..5 hold the weapon slot (0..6). */
export const BT_CHANGE = 4;
export const BT_WEAPONMASK = 8 + 16 + 32;
export const BT_WEAPONSHIFT = 3;
/** Flag: game events (pause/save), not regular player buttons. */
export const BT_SPECIAL = 128;

export interface UserEnv {
  gameMode: () => GameMode;
}
let userEnv: UserEnv = { gameMode: () => 'registered' };
export function P_SetUserEnv(e: UserEnv): void {
  userEnv = e;
}

/**
 * Resolve a weapon-slot request (0..6 from keys `1`..`7`) into
 * `player.pendingWeapon`, following p_user.c P_PlayerThink plus ammo checks:
 *  - `1` (slot 0): Fist / Chainsaw (toggles when chainsaw is owned)
 *  - `2` (slot 1): Pistol
 *  - `3` (slot 2): Shotgun / Super Shotgun (toggles in DOOM II when SSG is owned)
 *  - `4` (slot 3): Chaingun
 *  - `5` (slot 4): Rocket Launcher
 *  - `6` (slot 5): Plasma Rifle (unavailable in shareware)
 *  - `7` (slot 6): BFG 9000 (unavailable in shareware)
 * Returns true if a weapon change was scheduled.
 */
export function P_SelectWeapon(
  player: PPlayer,
  slot: number,
  gameMode: GameMode = userEnv.gameMode(),
): boolean {
  if (player.state === PST_DEAD || player.health <= 0) return false;

  const currentWeapon = player.pendingWeapon !== WP_NOCHANGE ? player.pendingWeapon : player.readyWeapon;
  let newWeapon = slot;

  if (newWeapon === WP.wp_fist && player.weaponOwned[WP.wp_chainsaw] && currentWeapon !== WP.wp_chainsaw) {
    newWeapon = WP.wp_chainsaw;
  }

  if (
    gameMode === 'commercial' &&
    newWeapon === WP.wp_shotgun &&
    player.weaponOwned[WP.wp_supershotgun] &&
    currentWeapon !== WP.wp_supershotgun &&
    P_HasWeaponAmmo(player, WP.wp_supershotgun)
  ) {
    newWeapon = WP.wp_supershotgun;
  }

  return P_SetPendingWeapon(player, newWeapon, gameMode);
}

/**
 * Schedule a switch to one exact weapon (already resolved from a slot, or picked
 * by Next/Previous weapon cycling), applying the same ownership, ammo, shareware
 * and lowering rules as P_SelectWeapon. Returns true if a change was scheduled.
 */
export function P_SetPendingWeapon(
  player: PPlayer,
  newWeapon: number,
  gameMode: GameMode = userEnv.gameMode(),
): boolean {
  if (player.state === PST_DEAD || player.health <= 0) return false;

  const currentWeapon = player.pendingWeapon !== WP_NOCHANGE ? player.pendingWeapon : player.readyWeapon;

  // Do not go to plasma or BFG in shareware, even if cheated (p_user.c).
  if (gameMode === 'shareware' && (newWeapon === WP.wp_plasma || newWeapon === WP.wp_bfg)) {
    return false;
  }

  if (!player.weaponOwned[newWeapon] || !P_HasWeaponAmmo(player, newWeapon)) {
    return false;
  }

  if (newWeapon === currentWeapon) {
    return false;
  }

  // If reversing a pending switch back to readyWeapon before lowering began,
  // simply cancel it; if already lowering, keep pendingWeapon valid so A_Lower
  // can cleanly re-raise readyWeapon once it reaches WEAPONBOTTOM.
  const readyInfo = weaponInfo[player.readyWeapon];
  const isLowering = readyInfo !== undefined && player.psprites[ps_weapon].state === readyInfo.downState;
  if (newWeapon === player.readyWeapon && !isLowering) {
    player.pendingWeapon = WP_NOCHANGE;
  } else {
    player.pendingWeapon = newWeapon;
  }
  return true;
}

/**
 * P_DeathThink. While dead the weapon lowers, the camera sinks to 6 units off
 * the floor, and the view turns to face whoever killed you — fading the damage
 * flash once it's looking at them. Respawn (USE) is handled by the game loop.
 */
export function P_DeathThink(player: PPlayer, levelTime: number): void {
  const mo = player.mo!;
  P_MovePsprites(player); // the weapon lowers off-screen (A_WeaponReady sees no health)

  // Fall to the ground.
  if (player.viewHeight > 6 * FRACUNIT) player.viewHeight = (player.viewHeight - FRACUNIT) | 0;
  if (player.viewHeight < 6 * FRACUNIT) player.viewHeight = 6 * FRACUNIT;
  player.deltaViewHeight = 0;
  if (player.pitch !== 0) {
    player.pitch *= 0.85;
    if (Math.abs(player.pitch) < 0.005) player.pitch = 0;
  }
  onGround = mo.z <= mo.floorZ;
  P_CalcHeight(player, levelTime);

  // Turn to face the attacker, ANG5 per tic, snapping when nearly aligned.
  if (player.attacker && player.attacker !== mo) {
    const angle = R_PointToAngle2(mo.x, mo.y, player.attacker.x, player.attacker.y);
    const delta = (angle - mo.angle) >>> 0;
    if (delta < ANG5 || delta > ((-ANG5) >>> 0)) {
      mo.angle = angle;
      if (player.damageCount) player.damageCount--;
    } else if (delta < ANG180) {
      mo.angle = (mo.angle + ANG5) >>> 0;
    } else {
      mo.angle = (mo.angle - ANG5) >>> 0;
    }
  } else if (player.damageCount) {
    player.damageCount--;
  }
}

/** P_PlayerThink. */
export function P_PlayerThink(player: PPlayer, levelTime: number): void {
  const mo = player.mo!;
  // Chainsaw hit pulls the player forward into the victim (p_user.c).
  if (mo.flags & MF.MF_JUSTATTACKED) {
    player.cmd.angleTurn = 0;
    player.cmd.forwardMove = (0xc800 / 512) | 0;
    player.cmd.sideMove = 0;
    mo.flags &= ~MF.MF_JUSTATTACKED;
  }

  if (player.state === PST_DEAD) { P_DeathThink(player, levelTime); return; }

  // reactiontime freezes the player briefly after a teleport — they arrive
  // stunned. Without this you can walk straight back into the teleporter.
  if (mo.reactionTime) mo.reactionTime--;
  else P_MovePlayer(player);

  P_CalcHeight(player, levelTime);

  // Damage floors, secrets, and E1M8's finale run right after P_CalcHeight
  // (matching linuxdoom-1.10/p_user.c), before use/weapons/powerup decay.
  if (player.mo!.sector?.special) {
    P_PlayerInSpecialSector(player, levelTime);
  }

  // Special commands (pause/save) carry no regular button bits (p_user.c).
  if (player.cmd.buttons & BT_SPECIAL) {
    player.cmd.buttons = 0;
  }

  // Weapon change (p_user.c): sets pendingWeapon; A_WeaponReady in
  // P_MovePsprites below starts lowering the active weapon when idle.
  if (player.cmd.buttons & BT_CHANGE) {
    const slot = (player.cmd.buttons & BT_WEAPONMASK) >> BT_WEAPONSHIFT;
    P_SelectWeapon(player, slot);
  }

  // Use is EDGE-triggered: holding the key does nothing after the first tic.
  // That's what `usedown` is for — without it, a held key would re-open a door
  // every tic and doors would never close.
  if (player.cmd.buttons & BT_USE) {
    if (!player.useDown) {
      P_UseLines(player);
      player.useDown = true;
    }
  } else {
    player.useDown = false;
  }

  // The weapon overlay ticks AFTER movement — it reads player.bob, which
  // P_CalcHeight just computed.
  P_MovePsprites(player);

  // Time-dependent powerups (p_user.c). Strength counts UP to drive the berserk
  // fade; the timed ones count down, and invisibility drops MF_SHADOW when it
  // runs out. Allmap is a permanent flag and is left alone.
  const pw = player.powers;
  if (pw[1 /* strength */]) pw[1]++;
  if (pw[0 /* invulnerability */]) pw[0]--;
  if (pw[2 /* invisibility */] && !--pw[2]) player.mo!.flags &= ~MF.MF_SHADOW;
  if (pw[5 /* infrared */]) pw[5]--;
  if (pw[3 /* ironfeet */]) pw[3]--;

  // Screen-flash counters decay every tic.
  if (player.damageCount) player.damageCount--;
  if (player.bonusCount) player.bonusCount--;
}

export function isOnGround(): boolean {
  return onGround;
}
