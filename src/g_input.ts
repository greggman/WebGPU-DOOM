// Player input state, weapon switching, Alt/Option strafe, and ticcmd construction.
// Ported from linuxdoom-1.10/g_game.c (G_BuildTiccmd / G_Responder).
// Kept DOM-minimal so it can be unit-tested in Node alongside the playsim.
//
// Keys are tracked strictly by physical KeyboardEvent.code (never event.key) so
// macOS Option-key dead/composed characters and non-US layouts release cleanly.

import { BT_ATTACK, BT_CHANGE, BT_USE, BT_WEAPONSHIFT } from './p_user.js';
import type { PPlayer } from './p_local.js';

export type GameLoopMode = 'title' | 'play' | 'intermission' | 'finale' | 'attract';

export interface KeyEventTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
}

export interface KeyEventLike {
  code: string;
  key?: string;
  altKey?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  repeat?: boolean;
  target?: EventTarget | KeyEventTargetLike | null;
}

export interface GameplayInputState {
  mode: GameLoopMode;
  menuActive: boolean;
  consoleOpen: boolean;
  freeCamActive: boolean;
  playerDead: boolean;
}

const DIGIT_CODE_TO_SLOT: Record<string, number> = {
  Digit1: 0,
  Digit2: 1,
  Digit3: 2,
  Digit4: 3,
  Digit5: 4,
  Digit6: 5,
  Digit7: 6,
};

/**
 * True when a key event originates from an editable UI control (input,
 * textarea, select, or contenteditable such as the post-process shader editor
 * or a save-game text field) so gameplay bindings never hijack typing.
 */
export function isTextInputTarget(target: EventTarget | KeyEventTargetLike | null | undefined): boolean {
  if (!target || typeof target !== 'object') return false;
  const el = target as KeyEventTargetLike;
  const tag = typeof el.tagName === 'string' ? el.tagName.toUpperCase() : '';
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (el.isContentEditable) return true;
  if (typeof el.closest === 'function' && el.closest('[contenteditable=""], [contenteditable="true"]')) {
    return true;
  }
  return false;
}

/**
 * Map a keydown event for number keys `1`–`7` to DOOM weapon slot `0`–`6`, or
 * `null` if the event is not a weapon-switch press.
 *
 * Uses `event.code` (`Digit1`..`Digit7`) so switching works regardless of
 * keyboard layout (e.g. AZERTY) or held gameplay modifiers (`Shift`, `Alt`/
 * `Option` strafe, `ControlLeft` fire). Ignores `metaKey` (macOS `Cmd+1..7`
 * browser tab shortcuts) and `repeat` (prevents `1`/`3` toggle oscillation).
 */
export function weaponSlotFromKeyEvent(e: KeyEventLike): number | null {
  if (e.metaKey || e.repeat) return null;
  if (e.code) {
    return DIGIT_CODE_TO_SLOT[e.code] ?? null;
  }
  // Fallback for virtual/synthetic keyboards that leave `event.code` empty.
  if (e.key && e.key >= '1' && e.key <= '7' && e.key.length === 1) {
    return e.key.charCodeAt(0) - 49;
  }
  return null;
}

/**
 * Resolve a keydown event to a weapon slot (`0`–`6`) only when live gameplay
 * owns keyboard input (not typing in UI fields, console, menu, free-cam, dead,
 * or non-play screens).
 */
export function weaponSlotForGameplay(e: KeyEventLike, state: GameplayInputState): number | null {
  if (isTextInputTarget(e.target)) return null;
  if (state.mode !== 'play' || state.menuActive || state.consoleOpen || state.freeCamActive || state.playerDead) {
    return null;
  }
  return weaponSlotFromKeyEvent(e);
}

/** Encode weapon slot `0`–`6` into vanilla ticcmd `buttons` bits. */
export function encodeWeaponChangeButton(slot: number): number {
  if (!Number.isInteger(slot) || slot < 0 || slot > 6) return 0;
  return BT_CHANGE | (slot << BT_WEAPONSHIFT);
}

// In original DOOM the player walks by default (speed index 0) and holds Shift
// (key_speed) to run (speed index 1). An optional "Always Run" setting inverts
// that: run by default, hold Shift to walk.

/** g_game.c forwardmove[2] — walk (0x19 = 25), run (0x32 = 50). */
export const FORWARD_MOVE = [25, 50] as const;
/** g_game.c sidemove[2] — walk (0x18 = 24), run (0x28 = 40). */
export const SIDE_MOVE = [24, 40] as const;
/** g_game.c angleturn[3] — walk (640), run (1280), slow turn (320). */
export const ANGLE_TURN = [640, 1280, 320] as const;
/** g_game.c SLOWTURNTICS — tics of slow turn before full turn speed. */
export const SLOW_TURN_TICS = 6;
/** g_game.c MAXPLMOVE — maximum forward/side magnitude per tic. */
export const MAX_PL_MOVE = FORWARD_MOVE[1];
/** Pointer-lock movementX spike threshold in pixels (cursor warp, not a hand). */
export const MOUSE_SPIKE_PX = 200;

/** Physical key codes that activate DOOM's strafe-on modifier (Alt / macOS Option). */
export const STRAFE_MODIFIER_CODES: ReadonlySet<string> = new Set(['AltLeft', 'AltRight']);

/** Gameplay keys whose browser defaults (menu focus, Back/Forward, scroll) are suppressed. */
const PREVENT_DEFAULT_CODES: ReadonlySet<string> = new Set([
  'AltLeft', 'AltRight',
  'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight',
  'Space',
]);

/** Letter movement/use keys whose Alt/Option combos trigger browser chrome (Alt+D/E) or macOS dead keys. */
const ALT_COMBO_GAME_CODES: ReadonlySet<string> = new Set([
  'KeyW', 'KeyA', 'KeyS', 'KeyD', 'KeyE',
]);

/**
 * Returns true if the browser's default action for this gameplay key event
 * should be prevented (Windows/Linux Alt menu focus, Alt+Arrow Back/Forward,
 * Alt+D/E browser chrome shortcuts, macOS Option dead keys, Space scroll).
 * Leaves Meta (Cmd) and Ctrl+letter browser shortcuts intact.
 */
export function shouldPreventGameKeyDefault(
  e: KeyEventLike,
  type: 'keydown' | 'keyup' = 'keydown',
): boolean {
  if (e.metaKey) return false;
  if (type === 'keyup') return STRAFE_MODIFIER_CODES.has(e.code);
  if (PREVENT_DEFAULT_CODES.has(e.code)) return true;
  if (!e.ctrlKey && e.altKey && ALT_COMBO_GAME_CODES.has(e.code)) return true;
  return false;
}

export type TicCmd = PPlayer['cmd'];

/** Returns true if either physical Shift key is currently held. */
export function isShiftHeld(keys: ReadonlySet<string>): boolean {
  return keys.has('ShiftLeft') || keys.has('ShiftRight');
}

/**
 * DOOM speed index: 0 = walk, 1 = run.
 * Matches original DOOM when `alwaysRun` is false (default): walk unless Shift
 * is held. When `alwaysRun` is true, run unless Shift is held (standard DOOM
 * autorun inversion).
 */
export function speedIndex(keys: ReadonlySet<string>, alwaysRun = false): 0 | 1 {
  return isShiftHeld(keys) !== alwaysRun ? 1 : 0;
}

const clamp = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

export class InputState {
  readonly keys = new Set<string>();
  mouseFire = false;
  mouseUse = false;
  mouseTurn = 0;
  mouseRawX = 0;
  /** Consecutive tics with a keyboard turn key held (g_game.c turnheld). */
  turnHeld = 0;
  /** Optional autorun toggle; OFF by default to match original DOOM. */
  alwaysRun = false;

  keyDown(code: string): void {
    if (!code) return;
    this.keys.add(code);
  }

  keyUp(code: string): void {
    this.keys.delete(code);
  }

  isStrafeHeld(): boolean {
    return this.keys.has('AltLeft') || this.keys.has('AltRight');
  }

  setMouseButton(button: number, down: boolean): void {
    if (button === 0) this.mouseFire = down;
    if (button === 2) this.mouseUse = down;
  }

  addMouseTurn(delta: number): void {
    this.mouseTurn += delta;
  }

  addMouseMove(movementX: number): void {
    if (!Number.isFinite(movementX) || Math.abs(movementX) > MOUSE_SPIKE_PX) return;
    this.mouseRawX += movementX;
  }

  setAlwaysRun(on: boolean): void {
    this.alwaysRun = on;
  }

  /** Effective speed index (0 = walk, 1 = run) for the current held keys. */
  speed(): 0 | 1 {
    return speedIndex(this.keys, this.alwaysRun);
  }

  /** Clear mouse buttons and accumulated mouse motion (e.g. on pointer-lock exit). */
  clearMouse(): void {
    this.mouseFire = false;
    this.mouseUse = false;
    this.mouseTurn = 0;
    this.mouseRawX = 0;
  }

  /**
   * Release all held keys, mouse buttons, and accumulated turn state — called
   * on window blur / visibility loss so Shift, Alt, or movement keys never stick.
   * Preserves user preferences like `alwaysRun`.
   */
  clearHeld(): void {
    this.keys.clear();
    this.clearMouse();
    this.turnHeld = 0;
  }

  /**
   * g_game.c G_BuildTiccmd (walk/Shift-run + Alt/Option strafe-on modifier).
   * When strafe is held, Left/Right turn keys strafe at `SIDE_MOVE[speed]` and
   * raw mouse movementX strafes at `mouseFactor / 4` (matching vanilla `mousex * 2`
   * at default sensitivity).
   */
  buildTicCmd(cmd: TicCmd, freeCamActive = false, mouseFactor = 8): void {
    cmd.forwardMove = 0;
    cmd.sideMove = 0;
    cmd.angleTurn = 0;
    cmd.buttons = 0;
    if (freeCamActive) {
      this.clearMouse();
      this.turnHeld = 0;
      return; // player idles while the free camera flies
    }

    const speed = this.speed();
    const strafe = this.isStrafeHeld();

    // Two-stage accelerative keyboard turning (g_game.c SLOWTURNTICS) when not strafing.
    const turnLeft = !strafe && this.keys.has('ArrowLeft');
    const turnRight = !strafe && this.keys.has('ArrowRight');
    if (turnLeft || turnRight) this.turnHeld++;
    else this.turnHeld = 0;
    const tspeed = this.turnHeld < SLOW_TURN_TICS ? 2 : speed;

    let forward = 0;
    let side = 0;
    if (this.keys.has('KeyW') || this.keys.has('ArrowUp')) forward += FORWARD_MOVE[speed];
    if (this.keys.has('KeyS') || this.keys.has('ArrowDown')) forward -= FORWARD_MOVE[speed];
    if (this.keys.has('KeyD')) side += SIDE_MOVE[speed];
    if (this.keys.has('KeyA')) side -= SIDE_MOVE[speed];

    if (strafe) {
      if (this.keys.has('ArrowRight')) side += SIDE_MOVE[speed];
      if (this.keys.has('ArrowLeft')) side -= SIDE_MOVE[speed];
    } else {
      if (turnLeft) cmd.angleTurn += ANGLE_TURN[tspeed];
      if (turnRight) cmd.angleTurn -= ANGLE_TURN[tspeed];
    }

    if (this.keys.has('Space') || this.keys.has('KeyE') || this.mouseUse) cmd.buttons |= BT_USE;
    if (this.keys.has('ControlLeft') || this.mouseFire) cmd.buttons |= BT_ATTACK;

    if (strafe) {
      side += Math.round(this.mouseRawX * (mouseFactor / 4));
      this.mouseTurn = 0;
    } else {
      const turn = this.mouseTurn - this.mouseRawX * mouseFactor;
      const t = clamp(Math.round(turn), -32768, 32767);
      cmd.angleTurn = clamp(cmd.angleTurn + t, -32768, 32767);
      this.mouseTurn = 0;
    }
    this.mouseRawX = 0;

    cmd.forwardMove = clamp(forward, -MAX_PL_MOVE, MAX_PL_MOVE) || 0;
    cmd.sideMove = clamp(side, -MAX_PL_MOVE, MAX_PL_MOVE) || 0;
  }
}
