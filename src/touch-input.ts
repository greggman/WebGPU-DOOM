// Pure, DOM-free touch-to-DOOM input mapping, virtual stick math, look
// accumulation, weapon cycling/slot lookup, centered 4:3 HUD coordinate
// conversion, and save-game name formatting.
//
// Feeds the exact same TicCmd / pitch / weapon-slot path as keyboard and mouse
// so the game simulation and DEMO1..DEMO3 playback stay byte-identical.

import { FORWARD_MOVE, MAX_PL_MOVE, SIDE_MOVE } from './g_input.js';
import { ANGLE_TURN_TO_RAD, mouseSensitivityFactor } from './mouse_controls.js';
import { WP } from './info.js';
import { P_HasWeaponAmmo, WP_NOCHANGE } from './p_pspr.js';
import { SAVE_DESC_MAX } from './p_saveg.js';
import { computeViewportLayout, VIRT_H, VIRT_W } from './view.js';
import type { PPlayer } from './p_local.js';

/** Radial inner deadzone fraction for the movement thumbstick. */
export const STICK_DEADZONE = 0.12;

/** Touch look horizontal multiplier relative to `mouseSensitivityFactor`.
 *  At default sensitivity (10 -> 40), 140 angleTurn/px yields ~0.77 deg/CSS px
 *  so a comfortable ~150 px thumb swipe turns ~115° and a ~235 px swipe turns 180°. */
export const TOUCH_LOOK_YAW_MULT = 3.5;

/** Vertical touch pitch is slightly gentler than yaw so horizontal swipes don't
 *  bob pitch excessively when Vertical Mouse Look is enabled. */
export const TOUCH_LOOK_PITCH_SCALE = 0.75;

/** Maximum single-event touch look delta (CSS px) accepted before spike reject. */
export const TOUCH_LOOK_SPIKE_PX = 500;

export interface StickAxes {
  /** Normalized forward/back axis in [-1, 1] (+1 = forward / stick up). */
  forward: number;
  /** Normalized strafe axis in [-1, 1] (+1 = strafe right / stick right). */
  strafe: number;
  /** Clamped visual knob offset in pixels (for rendering the thumb puck). */
  knobX: number;
  knobY: number;
  /** Post-deadzone deflection magnitude in [0, 1]. */
  magnitude: number;
}

/**
 * Map a thumb displacement `(dx, dy)` in CSS pixels (screen +Y down) relative
 * to the stick origin onto normalized DOOM forward/strafe axes with radial
 * deadzone and a smooth precision curve.
 */
export function computeStickAxes(
  dx: number,
  dy: number,
  radius: number,
  deadzone = STICK_DEADZONE,
): StickAxes {
  const safeR = Math.max(1, radius);
  const dist = Math.hypot(dx, dy);
  if (!Number.isFinite(dist) || dist <= 0) {
    return { forward: 0, strafe: 0, knobX: 0, knobY: 0, magnitude: 0 };
  }

  const clampedDist = Math.min(dist, safeR);
  const nx = dx / dist;
  const ny = dy / dist;
  const knobX = nx * clampedDist;
  const knobY = ny * clampedDist;

  const rawNorm = clampedDist / safeR;
  if (rawNorm <= deadzone) {
    return { forward: 0, strafe: 0, knobX, knobY, magnitude: 0 };
  }

  const linear = (rawNorm - deadzone) / (1 - deadzone);
  // Gentle precision blend: fine low-speed control on narrow walkways, full speed at rim.
  const curved = 0.35 * linear * linear + 0.65 * linear;
  return {
    forward: (-ny * curved) || 0, // screen up (dy < 0) -> forward (+1)
    strafe: (nx * curved) || 0,   // screen right (dx > 0) -> strafe right (+1)
    knobX: knobX || 0,
    knobY: knobY || 0,
    magnitude: curved,
  };
}

export interface TouchDrainOptions {
  alwaysRun: boolean;
  mouseSens: number;
  verticalLook: boolean;
  invertMouseY: boolean;
  maxForward?: number;
}

export interface TouchTicOutput {
  forwardMove: number;
  sideMove: number;
  angleTurn: number;
  pitchDelta: number;
  fire: boolean;
  use: boolean;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/**
 * Accumulates live multi-touch gameplay state between 35Hz playsim tics and
 * drains it into vanilla TicCmd fields alongside keyboard/mouse input.
 */
export class TouchInputState {
  private stickForward = 0;
  private stickStrafe = 0;
  private lookTurnAccum = 0;
  private lookPitchAccum = 0;
  private fireHeld = false;
  private useHeld = false;
  /** 1-tic latches so taps shorter than 28.6 ms (1 tic) are never dropped. */
  private pendingFire = false;
  private pendingUse = false;
  /** User-toggled run invert (parallels Shift key relative to Always Run). */
  private runToggle = false;

  get forward(): number { return this.stickForward; }
  get strafe(): number { return this.stickStrafe; }
  get isFiring(): boolean { return this.fireHeld; }
  get isUsing(): boolean { return this.useHeld; }
  get runToggled(): boolean { return this.runToggle; }

  /** Effective run state: mirrors `isShiftHeld !== alwaysRun`. */
  isRunning(alwaysRun: boolean): boolean {
    return this.runToggle !== alwaysRun;
  }

  toggleRun(): void {
    this.runToggle = !this.runToggle;
  }

  setRunToggle(on: boolean): void {
    this.runToggle = Boolean(on);
  }

  setStick(forward: number, strafe: number): void {
    this.stickForward = Number.isFinite(forward) ? clamp(forward, -1, 1) : 0;
    this.stickStrafe = Number.isFinite(strafe) ? clamp(strafe, -1, 1) : 0;
  }

  releaseStick(): void {
    this.stickForward = 0;
    this.stickStrafe = 0;
  }

  setFire(down: boolean): void {
    this.fireHeld = down;
    if (down) this.pendingFire = true;
  }

  setUse(down: boolean): void {
    this.useHeld = down;
    if (down) this.pendingUse = true;
  }

  /**
   * Accumulate relative look drag `(dx, dy)` in CSS pixels.
   * Horizontal drag always turns; vertical drag pitches ONLY when `verticalLook`
   * is enabled (never walks — movement belongs strictly to the thumbstick).
   */
  addLookDelta(
    dx: number,
    dy: number,
    mouseSens: number,
    verticalLook: boolean,
    invertMouseY: boolean,
  ): void {
    if (!Number.isFinite(dx) || !Number.isFinite(dy)) return;
    if (Math.abs(dx) > TOUCH_LOOK_SPIKE_PX || Math.abs(dy) > TOUCH_LOOK_SPIKE_PX) return;

    const factor = mouseSensitivityFactor(mouseSens) * TOUCH_LOOK_YAW_MULT;
    this.lookTurnAccum -= dx * factor;

    if (verticalLook) {
      // Non-inverted: swiping finger UP (dy < 0) looks UP (+pitch).
      const sign = invertMouseY ? 1 : -1;
      this.lookPitchAccum += dy * sign * factor * TOUCH_LOOK_PITCH_SCALE * ANGLE_TURN_TO_RAD;
    }
  }

  /** Release all active touches (menu open, blur, visibility loss, mode switch).
   *  Preserves `runToggle` so toggling Run persists across pausing/menus. */
  clearHeld(): void {
    this.stickForward = 0;
    this.stickStrafe = 0;
    this.lookTurnAccum = 0;
    this.lookPitchAccum = 0;
    this.fireHeld = false;
    this.useHeld = false;
    this.pendingFire = false;
    this.pendingUse = false;
  }

  /** Drain accumulated touch state for one 35Hz playsim tic. */
  drainTic(opts: TouchDrainOptions): TouchTicOutput {
    const maxFwd = opts.maxForward ?? MAX_PL_MOVE;
    const speed: 0 | 1 = this.isRunning(opts.alwaysRun) ? 1 : 0;

    const forwardMove = clamp(Math.round(this.stickForward * FORWARD_MOVE[speed]), -maxFwd, maxFwd) || 0;
    const sideMove = clamp(Math.round(this.stickStrafe * SIDE_MOVE[speed]), -maxFwd, maxFwd) || 0;

    const rawTurn = Math.round(this.lookTurnAccum) || 0;
    const angleTurn = clamp(rawTurn, -32768, 32767) || 0;
    this.lookTurnAccum = rawTurn === angleTurn ? this.lookTurnAccum - angleTurn : 0;

    const pitchDelta = opts.verticalLook ? this.lookPitchAccum : 0;
    this.lookPitchAccum = 0;

    const fire = this.fireHeld || this.pendingFire;
    const use = this.useHeld || this.pendingUse;
    this.pendingFire = false;
    this.pendingUse = false;

    return { forwardMove, sideMove, angleTurn, pitchDelta, fire, use };
  }
}

// ---- Weapon cycling & direct slot inspection -------------------------------

/** Canonical weapon order for Next/Previous cycling. */
const WEAPON_CYCLE_ORDER: readonly number[] = [
  WP.wp_fist,
  WP.wp_chainsaw,
  WP.wp_pistol,
  WP.wp_shotgun,
  WP.wp_supershotgun,
  WP.wp_chaingun,
  WP.wp_missile,
  WP.wp_plasma,
  WP.wp_bfg,
];

/** Map a DOOM weapon enum (`WP.*`) to its vanilla `1`–`7` slot index (`0`–`6`). */
export function weaponToSlot(wp: number): number {
  if (wp === WP.wp_chainsaw) return 0;
  if (wp === WP.wp_supershotgun) return 2;
  return clamp(wp, 0, 6);
}

/** Short label for the active weapon badge in the touch HUD. */
export function weaponShortLabel(wp: number): string {
  switch (wp) {
    case WP.wp_fist: return '1 FIST';
    case WP.wp_chainsaw: return '1 SAW';
    case WP.wp_pistol: return '2 PSTL';
    case WP.wp_shotgun: return '3 SHTG';
    case WP.wp_supershotgun: return '3 SSG';
    case WP.wp_chaingun: return '4 CHGN';
    case WP.wp_missile: return '5 RCKT';
    case WP.wp_plasma: return '6 PLSM';
    case WP.wp_bfg: return '7 BFG';
    default: return 'WEAP';
  }
}

export interface WeaponPlayerSnapshot {
  readyWeapon: number;
  pendingWeapon: number;
  weaponOwned: readonly boolean[];
  ammo: readonly number[];
}

/**
 * Find the next (`dir = 1`) or previous (`dir = -1`) usable weapon, without
 * touching the playsim.
 *
 * Returns the exact weapon (`WP.*`), not a `1`–`7` slot: slots 1 (Fist /
 * Chainsaw) and 3 (Shotgun / Super Shotgun) are resolved by P_SelectWeapon
 * relative to the current weapon, so a slot can't reliably name the paired
 * weapon cycling picked. Apply the result with P_SetPendingWeapon.
 *
 * Returns `null` if no other usable weapon exists.
 */
export function findAdjacentWeapon(
  player: WeaponPlayerSnapshot,
  dir: -1 | 1,
  weaponAvailable: (wp: number) => boolean,
  isShareware: boolean,
): number | null {
  const usable: number[] = [];
  for (const wp of WEAPON_CYCLE_ORDER) {
    if (isShareware && (wp === WP.wp_plasma || wp === WP.wp_bfg)) continue;
    if (!weaponAvailable(wp)) continue;
    if (!player.weaponOwned[wp]) continue;
    if (!P_HasWeaponAmmo(player as unknown as PPlayer, wp)) continue;
    usable.push(wp);
  }
  if (usable.length === 0) return null;

  const current = player.pendingWeapon !== WP_NOCHANGE ? player.pendingWeapon : player.readyWeapon;
  const idx = usable.indexOf(current);
  const targetIdx = idx >= 0
    ? (idx + dir + usable.length) % usable.length
    : (dir > 0 ? 0 : usable.length - 1);
  const targetWp = usable[targetIdx];
  if (targetWp === current) return null;
  return targetWp;
}

export interface WeaponSlotInfo {
  slot: number;      // 0..6 (keys 1..7)
  keyLabel: string;  // '1'..'7'
  owned: boolean;
  hasAmmo: boolean;
  active: boolean;
}

/** Build the 7 direct weapon slot descriptors (`1`–`7`) for the touch weapon drawer. */
export function getWeaponSlotStates(
  player: WeaponPlayerSnapshot,
  weaponAvailable: (wp: number) => boolean,
  isShareware: boolean,
  isDoom2: boolean,
): WeaponSlotInfo[] {
  const current = player.pendingWeapon !== WP_NOCHANGE ? player.pendingWeapon : player.readyWeapon;
  const out: WeaponSlotInfo[] = [];

  for (let slot = 0; slot <= 6; slot++) {
    const candidates: number[] =
      slot === 0 ? [WP.wp_fist, WP.wp_chainsaw]
        : slot === 2 && isDoom2 ? [WP.wp_shotgun, WP.wp_supershotgun]
        : [slot];

    let owned = false;
    let hasAmmo = false;
    let active = false;
    for (const wp of candidates) {
      if (isShareware && (wp === WP.wp_plasma || wp === WP.wp_bfg)) continue;
      if (!weaponAvailable(wp)) continue;
      if (player.weaponOwned[wp]) {
        owned = true;
        if (P_HasWeaponAmmo(player as unknown as PPlayer, wp)) hasAmmo = true;
      }
      if (current === wp) active = true;
    }

    out.push({
      slot,
      keyLabel: String(slot + 1),
      owned,
      hasAmmo,
      active,
    });
  }
  return out;
}

// ---- Centered 4:3 HUD coordinate mapping -----------------------------------

export interface RectLike {
  left: number;
  top: number;
  width: number;
  height: number;
}

/**
 * Convert viewport client coordinates `(clientX, clientY)` on the game canvas
 * into DOOM's centered 4:3 virtual HUD coordinates `[0..320, 0..200]`, accounting
 * for both widescreen pillarboxing (landscape) and tall letterboxing (portrait).
 */
export function clientToVirtualHud(
  clientX: number,
  clientY: number,
  rect: RectLike,
  statusBarVisible = true,
): [number, number] {
  if (rect.width <= 0 || rect.height <= 0) return [0, 0];
  const layout = computeViewportLayout(rect.width, rect.height, statusBarVisible);
  const hudW = rect.width * layout.hudScaleX;
  const hudH = rect.height * layout.hudScaleY;
  const hudLeft = rect.left + (rect.width - hudW) * 0.5;
  const hudTop = rect.top + (rect.height - hudH) * 0.5;
  const vx = hudW > 0 ? ((clientX - hudLeft) / hudW) * VIRT_W : 0;
  const vy = hudH > 0 ? ((clientY - hudTop) / hudH) * VIRT_H : 0;
  return [vx, vy];
}

// ---- Touch Save-Game name helpers ------------------------------------------

/** Restrict a save-game description to DOOM's printable uppercase STCFN range (ASCII 32..95). */
export function sanitizeSaveName(raw: string): string {
  let out = '';
  for (const ch of raw.toUpperCase()) {
    const cc = ch.charCodeAt(0);
    if (cc === 32 || (cc >= 33 && cc <= 95)) {
      out += ch;
      if (out.length >= SAVE_DESC_MAX) break;
    }
  }
  return out.trim();
}

/** Generate a clean default save name (e.g. "E1M1 SLOT 1") for one-tap mobile saving. */
export function defaultSaveName(mapName: string, slot: number): string {
  const cleanMap = sanitizeSaveName(mapName || 'DOOM') || 'DOOM';
  const slotNum = Number.isInteger(slot) ? slot + 1 : 1;
  return sanitizeSaveName(`${cleanMap} SLOT ${slotNum}`);
}
