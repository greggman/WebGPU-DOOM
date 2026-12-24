// Attract loop sequence (linuxdoom-1.10/d_main.c D_DoAdvanceDemo) and
// browser shortcut / modifier-key guards.

export type AttractStep =
  | { kind: 'page'; name: string; tics: number }
  | { kind: 'demo'; num: number };

/**
 * Compute step `seq` of the Doom 1 attract loop (d_main.c D_DoAdvanceDemo):
 *   0: TITLEPIC (170 tics) -> 1: DEMO1 -> 2: CREDIT (200 tics)
 *   3: DEMO2 -> 4: HELP2 (200 tics, or CREDIT if retail/missing) -> 5: DEMO3
 *   [6: DEMO4 when `hasDemo4` is true (Ultimate DOOM retail / Freedoom Phase 1)]
 */
export function attractStep(seq: number, hasHelp2 = true, hasDemo4 = false): AttractStep {
  const period = hasDemo4 ? 7 : 6;
  const s = ((seq % period) + period) % period;
  switch (s) {
    case 0: return { kind: 'page', name: 'TITLEPIC', tics: 170 };
    case 1: return { kind: 'demo', num: 1 };
    case 2: return { kind: 'page', name: 'CREDIT', tics: 200 };
    case 3: return { kind: 'demo', num: 2 };
    case 4: return { kind: 'page', name: hasHelp2 ? 'HELP2' : 'CREDIT', tics: 200 };
    case 5: return { kind: 'demo', num: 3 };
    default: return { kind: 'demo', num: 4 };
  }
}

export interface KeyLike {
  code: string;
  key?: string;
  metaKey?: boolean;
  ctrlKey?: boolean;
  altKey?: boolean;
}

const MODIFIER_CODES = new Set([
  'ShiftLeft', 'ShiftRight',
  'ControlLeft', 'ControlRight',
  'AltLeft', 'AltRight',
  'MetaLeft', 'MetaRight',
  'OSLeft', 'OSRight',
  'CapsLock', 'NumLock', 'ScrollLock',
  'ContextMenu',
]);

/** True for standalone modifier/lock keys that shouldn't open the menu on title/attract. */
export function isModifierOnlyKey(code: string): boolean {
  return MODIFIER_CODES.has(code);
}

/**
 * True for browser/OS chords (F12 DevTools, Cmd+R / Cmd+..., Ctrl+letter, Alt+Tab/F4/arrows)
 * that the game must never intercept or preventDefault().
 * Note: bare ControlLeft (e.key === 'Control') is NOT a browser chord — it's DOOM's fire key.
 */
export function isBrowserChord(e: KeyLike): boolean {
  if (e.code === 'F12') return true;
  if (e.metaKey) return true;
  const k = e.key ?? '';
  if (e.ctrlKey && k.length === 1) return true;
  if (e.altKey && (e.code === 'Tab' || e.code === 'F4' || e.code === 'ArrowLeft' || e.code === 'ArrowRight')) {
    return true;
  }
  return false;
}
