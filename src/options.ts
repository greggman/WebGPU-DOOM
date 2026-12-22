// Persistent in-game Options (the DOOM Options / Sound Volume menus and the
// F5 / F8 / F11 hotkeys) backed by localStorage under OPTIONS_STORAGE_KEY.
// Kept pure/injectable so unit tests can run without a browser DOM; storage
// access goes through the shared hardened core in preferences.ts.

import {
  OPTIONS_STORAGE_KEY,
  getDefaultPreferenceStorage,
  readPreferenceJson,
  writePreferenceJson,
  type PreferenceReader,
  type PreferenceStorage,
} from './preferences.js';

export { OPTIONS_STORAGE_KEY };

export interface DoomOptions {
  /** Sound effects volume, 0..15 (default 8). */
  sfxVol: number;
  /** Music volume, 0..15 (default 8). */
  musVol: number;
  /** Screen size slider 0..8, mapping to vanilla screenblocks 3..11 (default 7 = screenblocks 10). */
  screenSize: number;
  /** Head-up pickup messages on/off (default true). */
  messagesOn: boolean;
  /** Graphic detail: 0 = high, 1 = low (default 0). */
  detail: number;
  /** Gamma correction level 0..4 (default 0). */
  gamma: number;
}

export const DEFAULT_OPTIONS: Readonly<DoomOptions> = Object.freeze({
  sfxVol: 8,
  musVol: 8,
  screenSize: 7,
  messagesOn: true,
  detail: 0,
  gamma: 0,
});

const clampInt = (v: unknown, lo: number, hi: number, fallback: number): number => {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  const n = Math.round(v);
  return n < lo ? lo : n > hi ? hi : n;
};

export function sanitizeOptions(raw: unknown): DoomOptions {
  if (!raw || typeof raw !== 'object') return { ...DEFAULT_OPTIONS };
  const o = raw as Record<string, unknown>;
  return {
    sfxVol: clampInt(o.sfxVol, 0, 15, DEFAULT_OPTIONS.sfxVol),
    musVol: clampInt(o.musVol, 0, 15, DEFAULT_OPTIONS.musVol),
    screenSize: clampInt(o.screenSize, 0, 8, DEFAULT_OPTIONS.screenSize),
    messagesOn: typeof o.messagesOn === 'boolean' ? o.messagesOn : DEFAULT_OPTIONS.messagesOn,
    detail: clampInt(o.detail, 0, 1, DEFAULT_OPTIONS.detail),
    gamma: clampInt(o.gamma, 0, 4, DEFAULT_OPTIONS.gamma),
  };
}

/** The page's localStorage when usable (never Node's stub, never a blocked frame). */
export function getDefaultStorage(): PreferenceStorage | null {
  return getDefaultPreferenceStorage();
}

export function loadOptions(storage: PreferenceReader | null = getDefaultStorage()): DoomOptions {
  const raw = readPreferenceJson(OPTIONS_STORAGE_KEY, storage);
  return raw === null ? { ...DEFAULT_OPTIONS } : sanitizeOptions(raw);
}

export function saveOptions(
  opts: DoomOptions,
  storage: Pick<PreferenceStorage, 'setItem'> | null = getDefaultStorage(),
): void {
  // Storage quota / private-mode security errors are swallowed by the core.
  writePreferenceJson(OPTIONS_STORAGE_KEY, sanitizeOptions(opts), storage);
}
