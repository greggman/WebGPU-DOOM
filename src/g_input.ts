// Keyboard input helpers for gameplay weapon switching (g_game.c G_BuildTiccmd).
// Kept DOM-minimal so it can be unit-tested in Node alongside the playsim.

import { BT_CHANGE, BT_WEAPONSHIFT } from './p_user.js';

export type GameLoopMode = 'title' | 'play' | 'intermission' | 'finale' | 'attract';

export interface KeyEventTargetLike {
  tagName?: string;
  isContentEditable?: boolean;
  closest?: (selector: string) => unknown;
}

export interface KeyEventLike {
  code: string;
  key: string;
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
  if (e.key >= '1' && e.key <= '7' && e.key.length === 1) {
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
