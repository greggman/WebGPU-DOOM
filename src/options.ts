// Persistent user options backed by localStorage.
// Kept pure/injectable so unit tests can run without a browser DOM.

export const OPTIONS_STORAGE_KEY = 'webgpu-doom:options:v1';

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

export function getDefaultStorage(): Storage | null {
  try {
    return typeof globalThis !== 'undefined' && 'localStorage' in globalThis
      ? globalThis.localStorage
      : null;
  } catch {
    return null;
  }
}

export function loadOptions(storage: Pick<Storage, 'getItem'> | null = getDefaultStorage()): DoomOptions {
  if (!storage) return { ...DEFAULT_OPTIONS };
  try {
    const raw = storage.getItem(OPTIONS_STORAGE_KEY);
    if (!raw) return { ...DEFAULT_OPTIONS };
    return sanitizeOptions(JSON.parse(raw));
  } catch {
    return { ...DEFAULT_OPTIONS };
  }
}

export function saveOptions(
  opts: DoomOptions,
  storage: Pick<Storage, 'setItem'> | null = getDefaultStorage(),
): void {
  if (!storage) return;
  try {
    storage.setItem(OPTIONS_STORAGE_KEY, JSON.stringify(sanitizeOptions(opts)));
  } catch {
    // Ignore storage quota or private-mode security errors.
  }
}
