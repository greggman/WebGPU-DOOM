// Unified, validated localStorage persistence for every user preference.
//
// One module owns the storage core and the registry of every preference key so
// the unified entry page (index.html) and every subsystem share one source of
// truth with zero conflicting keys. Each preference family keeps its own key so
// a write in one family (or a corrupt value in one key) can never clobber
// another:
//
//   webgpu-doom:options:v1        in-game Options: SFX/Music volume, Screen Size,
//                                 Messages (F8), Detail (F5), Gamma (F11)   (options.ts)
//   webgpu-doom:controls:v1       Controls panel + Options mouse slider: Mouse
//                                 Sensitivity, Mouse Forward/Back, Vertical Mouse
//                                 Look, Invert Mouse Y, Auto-Aim, Visual Crosshair,
//                                 Always Run                                 (this file)
//   webgpu-doom:render-pack:v1    selected Render Pack id (#render-pack)    (this file)
//   webgpu-doom:filter-config:v1  Screen Effect + per-object/surface filters
//                                 (#pp-screen, #pp, #filter-panel)     (filter-config.ts)
//   webgpu-doom:water-pbr:v1      Water / Liquid Realtime PBR (#fx-water-pbr) (water-pbr.ts)
//   webgpu-doom:automap:v1        automap Follow Mode (F) and Grid (G)       (this file)
//   webgpu-doom:touch:v1          touch controls mode (Auto/On/Off), opacity
//                                 and left-handed layout                     (this file)
//   webgpu-doom:renderer:v1       GPU renderer backend mode: auto | webgpu |
//                                 webgl (#renderer-select)                   (this file)
//
// Precedence on page load is always: explicit URL query parameter (?renderer=,
// ?pack=, ?pp=, ?screen=, ?obj=, ?waterPbr=, ?touch=) > saved preference > built-in
// default, and a URL parameter is never written back to storage — only an
// explicit user interaction with a control persists its family.
//
// Pure and DOM-free: storage is injectable so unit tests run under Node, and
// every read/write is wrapped so Safari private mode, disabled/blocked storage,
// sandboxed iframes (SecurityError), QuotaExceededError, or corrupt JSON can
// never throw into the game loop. Nothing here touches the playsim, so demo
// playback stays bit-identical.

import { MOUSE_SENS_DEFAULT, clampMouseSens } from './mouse_controls.js';

// ---- Key registry ----------------------------------------------------------

export const OPTIONS_STORAGE_KEY = 'webgpu-doom:options:v1';
export const CONTROLS_STORAGE_KEY = 'webgpu-doom:controls:v1';
export const RENDER_PACK_STORAGE_KEY = 'webgpu-doom:render-pack:v1';
export const FILTER_STORAGE_KEY = 'webgpu-doom:filter-config:v1';
export const WATER_PBR_STORAGE_KEY = 'webgpu-doom:water-pbr:v1';
export const AUTOMAP_STORAGE_KEY = 'webgpu-doom:automap:v1';
export const TOUCH_STORAGE_KEY = 'webgpu-doom:touch:v1';
export const RENDERER_STORAGE_KEY = 'webgpu-doom:renderer:v1';

/** Every localStorage key a user preference lives under (one per family). */
export const PREFERENCE_KEYS = Object.freeze({
  options: OPTIONS_STORAGE_KEY,
  controls: CONTROLS_STORAGE_KEY,
  renderPack: RENDER_PACK_STORAGE_KEY,
  filters: FILTER_STORAGE_KEY,
  waterPbr: WATER_PBR_STORAGE_KEY,
  automap: AUTOMAP_STORAGE_KEY,
  touch: TOUCH_STORAGE_KEY,
  renderer: RENDERER_STORAGE_KEY,
} as const);

export const ALL_PREFERENCE_KEYS: readonly string[] = Object.freeze(Object.values(PREFERENCE_KEYS));

// ---- Storage core ----------------------------------------------------------

/** The subset of the Web Storage API preferences need (so tests can pass a Map-backed stub). */
export interface PreferenceStorage {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

export type PreferenceReader = Pick<PreferenceStorage, 'getItem'>;
export type PreferenceWriter = Pick<PreferenceStorage, 'setItem' | 'removeItem'>;

function isPreferenceStorage(value: unknown): value is PreferenceStorage {
  if (!value || (typeof value !== 'object' && typeof value !== 'function')) return false;
  const s = value as Record<string, unknown>;
  return typeof s.getItem === 'function' && typeof s.setItem === 'function' && typeof s.removeItem === 'function';
}

/**
 * The page's localStorage, or null when there is none we may use: Node (whose
 * experimental globalThis.localStorage is a non-functional stub that warns on
 * access, so it is never touched outside a document), sandboxed iframes and
 * blocked third-party storage (SecurityError on access), or a shimmed object
 * missing the API.
 */
export function getDefaultPreferenceStorage(): PreferenceStorage | null {
  try {
    const g = globalThis as { document?: unknown; localStorage?: unknown };
    if (typeof g.document === 'undefined') return null;
    const storage = g.localStorage;
    return isPreferenceStorage(storage) ? storage : null;
  } catch {
    return null;
  }
}

/** Raw string read that never throws (missing key, blocked storage -> null). */
export function readPreferenceItem(
  key: string,
  storage: PreferenceReader | null = getDefaultPreferenceStorage(),
): string | null {
  if (!storage) return null;
  try {
    const raw = storage.getItem(key);
    return typeof raw === 'string' ? raw : null;
  } catch {
    return null;
  }
}

/** JSON read that never throws: missing, corrupt, or non-JSON values -> null. */
export function readPreferenceJson(
  key: string,
  storage: PreferenceReader | null = getDefaultPreferenceStorage(),
): unknown {
  const raw = readPreferenceItem(key, storage);
  if (raw === null) return null;
  try {
    return JSON.parse(raw) as unknown;
  } catch {
    return null;
  }
}

/** JSON write that never throws (private mode / QuotaExceededError -> false). */
export function writePreferenceJson(
  key: string,
  value: unknown,
  storage: Pick<PreferenceStorage, 'setItem'> | null = getDefaultPreferenceStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.setItem(key, JSON.stringify(value));
    return true;
  } catch {
    return false;
  }
}

/** Remove that never throws. */
export function removePreference(
  key: string,
  storage: Pick<PreferenceStorage, 'removeItem'> | null = getDefaultPreferenceStorage(),
): boolean {
  if (!storage) return false;
  try {
    storage.removeItem(key);
    return true;
  } catch {
    return false;
  }
}

/** Forget every persisted preference (all families). Used by tests and tooling. */
export function clearAllPreferences(
  storage: Pick<PreferenceStorage, 'removeItem'> | null = getDefaultPreferenceStorage(),
): void {
  for (const key of ALL_PREFERENCE_KEYS) removePreference(key, storage);
}

// ---- Shared validators -----------------------------------------------------

const asRecord = (raw: unknown): Record<string, unknown> | null =>
  raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : null;

const asBool = (v: unknown, fallback: boolean): boolean => (typeof v === 'boolean' ? v : fallback);

// ---- Controls (#controls-panel + Options mouse sensitivity) ----------------

export interface ControlsPrefs {
  /** Run by default (Shift walks) instead of DOOM's walk-by-default. */
  alwaysRun: boolean;
  /** Mouse sensitivity slider position 0..20 (10 = 1.0x). Single source of truth
   *  for both the Controls panel slider and the in-game Options slider. */
  mouseSens: number;
  /** Original DOOM mouse forward/back movement. Mutually exclusive with verticalLook. */
  mouseMove: boolean;
  /** Vertical mouselook (pitch). Mutually exclusive with mouseMove. */
  verticalLook: boolean;
  /** Invert the mouse Y axis while vertical mouselook is on. */
  invertMouseY: boolean;
  /** Vertical aim assist. */
  autoAim: boolean;
  /** Centered aiming reticle during first-person play. */
  crosshair: boolean;
}

export const DEFAULT_CONTROLS_PREFS: Readonly<ControlsPrefs> = Object.freeze({
  alwaysRun: false,
  mouseSens: MOUSE_SENS_DEFAULT,
  mouseMove: true,
  verticalLook: false,
  invertMouseY: false,
  autoAim: true,
  crosshair: false,
});

/** Validate/clamp a stored controls object; anything malformed falls back per field. */
export function sanitizeControlsPrefs(raw: unknown): ControlsPrefs {
  const d = DEFAULT_CONTROLS_PREFS;
  const o = asRecord(raw);
  if (!o) return { ...d };
  const mouseSensRaw = o.mouseSens;
  const mouseSens = typeof mouseSensRaw === 'number' && Number.isFinite(mouseSensRaw)
    ? clampMouseSens(mouseSensRaw)
    : d.mouseSens;
  const verticalLook = asBool(o.verticalLook, d.verticalLook);
  // Vertical mouselook and mouse forward/back are mutually exclusive
  // (MouseControls enforces it live); a corrupt record claiming both resolves in
  // favour of the explicit opt-in, vertical look.
  const mouseMove = verticalLook ? false : asBool(o.mouseMove, d.mouseMove);
  return {
    alwaysRun: asBool(o.alwaysRun, d.alwaysRun),
    mouseSens,
    mouseMove,
    verticalLook,
    invertMouseY: asBool(o.invertMouseY, d.invertMouseY),
    autoAim: asBool(o.autoAim, d.autoAim),
    crosshair: asBool(o.crosshair, d.crosshair),
  };
}

export function isDefaultControlsPrefs(p: ControlsPrefs): boolean {
  const d = DEFAULT_CONTROLS_PREFS;
  return (
    p.alwaysRun === d.alwaysRun &&
    p.mouseSens === d.mouseSens &&
    p.mouseMove === d.mouseMove &&
    p.verticalLook === d.verticalLook &&
    p.invertMouseY === d.invertMouseY &&
    p.autoAim === d.autoAim &&
    p.crosshair === d.crosshair
  );
}

export function loadControlsPrefs(
  storage: PreferenceReader | null = getDefaultPreferenceStorage(),
): ControlsPrefs {
  return sanitizeControlsPrefs(readPreferenceJson(CONTROLS_STORAGE_KEY, storage));
}

export function saveControlsPrefs(
  prefs: ControlsPrefs,
  storage: Pick<PreferenceStorage, 'setItem'> | null = getDefaultPreferenceStorage(),
): boolean {
  return writePreferenceJson(CONTROLS_STORAGE_KEY, { v: 1, ...sanitizeControlsPrefs(prefs) }, storage);
}

// ---- Render Pack (#render-pack) --------------------------------------------

/** Render Pack ids are stable kebab-case tokens (shared with render-packs.ts' registry). */
export const RENDER_PACK_ID_PATTERN = /^[a-z0-9][a-z0-9_-]*$/;

/** A well-formed pack id string, or null. Registration against the live
 *  registry (an id from a newer/older build may be missing) is the caller's job
 *  via RenderPackRegistry.resolveInitialPackId, which falls back to "retro". */
export function sanitizeRenderPackId(raw: unknown): string | null {
  const o = asRecord(raw);
  const id = o ? o.id : raw;
  if (typeof id !== 'string') return null;
  const trimmed = id.trim();
  return trimmed.length > 0 && trimmed.length <= 64 && RENDER_PACK_ID_PATTERN.test(trimmed) ? trimmed : null;
}

export function loadRenderPackPref(
  storage: PreferenceReader | null = getDefaultPreferenceStorage(),
): string | null {
  return sanitizeRenderPackId(readPreferenceJson(RENDER_PACK_STORAGE_KEY, storage));
}

export function saveRenderPackPref(
  id: string,
  storage: Pick<PreferenceStorage, 'setItem'> | null = getDefaultPreferenceStorage(),
): boolean {
  const clean = sanitizeRenderPackId(id);
  if (clean === null) return false;
  return writePreferenceJson(RENDER_PACK_STORAGE_KEY, { v: 1, id: clean }, storage);
}

// ---- Automap (Tab map: F follow mode, G grid) ------------------------------

export interface AutomapPrefs {
  /** Follow Mode: the map scrolls with the player (F toggles). */
  followMode: boolean;
  /** 128-unit blockmap grid overlay (G toggles). */
  grid: boolean;
}

export const DEFAULT_AUTOMAP_PREFS: Readonly<AutomapPrefs> = Object.freeze({
  followMode: true,
  grid: false,
});

export function sanitizeAutomapPrefs(raw: unknown): AutomapPrefs {
  const d = DEFAULT_AUTOMAP_PREFS;
  const o = asRecord(raw);
  if (!o) return { ...d };
  return {
    followMode: asBool(o.followMode, d.followMode),
    grid: asBool(o.grid, d.grid),
  };
}

export function loadAutomapPrefs(
  storage: PreferenceReader | null = getDefaultPreferenceStorage(),
): AutomapPrefs {
  return sanitizeAutomapPrefs(readPreferenceJson(AUTOMAP_STORAGE_KEY, storage));
}

export function saveAutomapPrefs(
  prefs: AutomapPrefs,
  storage: Pick<PreferenceStorage, 'setItem'> | null = getDefaultPreferenceStorage(),
): boolean {
  return writePreferenceJson(AUTOMAP_STORAGE_KEY, { v: 1, ...sanitizeAutomapPrefs(prefs) }, storage);
}

// ---- Touch Controls (#controls-panel Touch section + ?touch=) --------------

/** User override for on-screen mobile touch controls. */
export type TouchMode = 'auto' | 'on' | 'off';

export const TOUCH_OPACITY_MIN = 0.25;
export const TOUCH_OPACITY_MAX = 1.0;
export const TOUCH_OPACITY_STEP = 0.05;
export const TOUCH_OPACITY_DEFAULT = 0.7;

export interface TouchPrefs {
  /** Auto-detect touch-only device vs force Always On / Always Off. */
  mode: TouchMode;
  /** Overlay opacity (0.25..1.0, stepped to 0.05). */
  opacity: number;
  /** Swap movement stick and look/fire sides for left-handed play. */
  leftHanded: boolean;
}

export const DEFAULT_TOUCH_PREFS: Readonly<TouchPrefs> = Object.freeze({
  mode: 'auto',
  opacity: TOUCH_OPACITY_DEFAULT,
  leftHanded: false,
});

export function clampTouchOpacity(v: number): number {
  if (!Number.isFinite(v)) return TOUCH_OPACITY_DEFAULT;
  const clamped = v < TOUCH_OPACITY_MIN ? TOUCH_OPACITY_MIN : v > TOUCH_OPACITY_MAX ? TOUCH_OPACITY_MAX : v;
  return Math.round(clamped * 20) / 20;
}

export function sanitizeTouchMode(raw: unknown): TouchMode | null {
  if (typeof raw !== 'string') return null;
  const s = raw.trim().toLowerCase();
  if (s === 'auto') return 'auto';
  if (s === 'on' || s === '1' || s === 'true' || s === 'yes') return 'on';
  if (s === 'off' || s === '0' || s === 'false' || s === 'no') return 'off';
  return null;
}

/**
 * Parse an explicit `?touch=` URL override, or return `null` when absent or
 * unrecognized. A bare `?touch` (empty value) enables touch controls (`'on'`)
 * so desktop testing only needs `?touch` or `?touch=on`.
 */
export function parseTouchModeFromSearch(search: string): TouchMode | null {
  const params = new URLSearchParams(search);
  if (!params.has('touch')) return null;
  const raw = params.get('touch');
  if (raw === null || raw.trim() === '') return 'on';
  return sanitizeTouchMode(raw);
}

export function sanitizeTouchPrefs(raw: unknown): TouchPrefs {
  const d = DEFAULT_TOUCH_PREFS;
  const o = asRecord(raw);
  if (!o) return { ...d };
  const mode = sanitizeTouchMode(o.mode) ?? d.mode;
  const opacity = typeof o.opacity === 'number' && Number.isFinite(o.opacity)
    ? clampTouchOpacity(o.opacity)
    : d.opacity;
  return {
    mode,
    opacity,
    leftHanded: asBool(o.leftHanded, d.leftHanded),
  };
}

export function isDefaultTouchPrefs(p: TouchPrefs): boolean {
  const d = DEFAULT_TOUCH_PREFS;
  return (
    p.mode === d.mode &&
    Math.abs(p.opacity - d.opacity) < 1e-6 &&
    p.leftHanded === d.leftHanded
  );
}

export function loadTouchPrefs(
  storage: PreferenceReader | null = getDefaultPreferenceStorage(),
): TouchPrefs {
  return sanitizeTouchPrefs(readPreferenceJson(TOUCH_STORAGE_KEY, storage));
}

export function saveTouchPrefs(
  prefs: TouchPrefs,
  storage: Pick<PreferenceStorage, 'setItem'> | null = getDefaultPreferenceStorage(),
): boolean {
  return writePreferenceJson(TOUCH_STORAGE_KEY, { v: 1, ...sanitizeTouchPrefs(prefs) }, storage);
}

// ---- Renderer backend mode (#renderer-select) ------------------------------

export type RendererMode = 'auto' | 'webgpu' | 'webgl';

export const DEFAULT_RENDERER_MODE: RendererMode = 'auto';
export const RENDERER_MODES: readonly RendererMode[] = Object.freeze(['auto', 'webgpu', 'webgl']);

/**
 * Parse/validate a renderer mode token ('auto' | 'webgpu' | 'webgl',
 * case-insensitive; accepts 'webgl2' as an alias for 'webgl').
 * Returns null when the input is missing or invalid.
 */
export function parseRendererMode(raw: unknown): RendererMode | null {
  const o = asRecord(raw);
  const val = o ? o.mode : raw;
  if (typeof val !== 'string') return null;
  const normalized = val.trim().toLowerCase();
  if (normalized === 'auto') return 'auto';
  if (normalized === 'webgpu') return 'webgpu';
  if (normalized === 'webgl' || normalized === 'webgl2') return 'webgl';
  return null;
}

/** Validate a stored renderer mode; anything missing or malformed falls back to 'auto'. */
export function sanitizeRendererMode(raw: unknown): RendererMode {
  return parseRendererMode(raw) ?? DEFAULT_RENDERER_MODE;
}

export function loadRendererModePref(
  storage: PreferenceReader | null = getDefaultPreferenceStorage(),
): RendererMode {
  return sanitizeRendererMode(readPreferenceJson(RENDERER_STORAGE_KEY, storage));
}

export function saveRendererModePref(
  mode: RendererMode,
  storage: Pick<PreferenceStorage, 'setItem'> | null = getDefaultPreferenceStorage(),
): boolean {
  const clean = parseRendererMode(mode);
  if (clean === null) return false;
  return writePreferenceJson(RENDERER_STORAGE_KEY, { v: 1, mode: clean }, storage);
}

// ---- Test helper -----------------------------------------------------------

/** In-memory PreferenceStorage for unit tests (no DOM, deterministic). */
export function createMemoryPreferenceStorage(initial?: Record<string, string>): PreferenceStorage & { readonly map: Map<string, string> } {
  const map = new Map<string, string>(Object.entries(initial ?? {}));
  return {
    map,
    getItem: (k) => map.get(k) ?? null,
    setItem: (k, v) => { map.set(k, String(v)); },
    removeItem: (k) => { map.delete(k); },
  };
}
