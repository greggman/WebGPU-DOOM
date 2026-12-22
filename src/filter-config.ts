// Pure, backend-agnostic state, classification, serialization, and render-pass
// planner for whole-screen + per-object/surface graphical filters.
//
// Zero DOM or GPU dependencies so both WebGPU and WebGL2 backends share one
// source of truth and unit tests can run directly under Node.

import type { PostEffectInfo } from './renderer.js';
import {
  FILTER_STORAGE_KEY,
  getDefaultPreferenceStorage,
  readPreferenceItem,
  writePreferenceJson,
  type PreferenceReader,
  type PreferenceStorage,
} from './preferences.js';

export { FILTER_STORAGE_KEY };

export const NONE_EFFECT = 'none';
export const CUSTOM_EFFECT = 'custom';

/** Unmasked category mask (all pixels pass, skips per-pixel category lookup). */
export const CATEGORY_MASK_ALL = 0xffffffff;

/** Filter flags uniform bit 0: allow 3D world shaders (matrix, chrome, etc.) to
 *  render onto 2D overlay categories (weapons / HUD) when explicitly assigned. */
export const FILTER_FLAG_ALLOW_OVERLAY = 1;

export type ObjectCategoryId =
  | 'walls'
  | 'floors'
  | 'liquids'
  | 'sky'
  | 'monsters'
  | 'items'
  | 'props'
  | 'weapons'
  | 'hud';

export type ObjectCategoryGroup = 'world' | 'entities' | 'overlay';

export interface ObjectCategoryDef {
  readonly id: ObjectCategoryId;
  /** Bit index (0..8) matching _pixelCategory() in both WGSL and GLSL harnesses. */
  readonly index: number;
  readonly bit: number;
  readonly label: string;
  readonly group: ObjectCategoryGroup;
}

export interface ObjectCategoryGroupDef {
  readonly id: ObjectCategoryGroup;
  readonly label: string;
}

/** Visual grouping for the expanded per-object/surface effects UI. */
export const OBJECT_CATEGORY_GROUPS: readonly ObjectCategoryGroupDef[] = [
  { id: 'world',    label: 'World Surfaces' },
  { id: 'entities', label: 'Entities' },
  { id: 'overlay',  label: 'Overlay' },
] as const;

/** Complete partition of every pixel rendered into the DOOM G-buffer.
 *  Bit indices 0..8 MUST stay in lockstep with _pixelCategory() in
 *  src/webgpu/postprocess.ts and src/webgl2/postprocess.ts. */
export const OBJECT_CATEGORIES: readonly ObjectCategoryDef[] = [
  { id: 'walls',    index: 0, bit: 1 << 0, label: 'Walls',             group: 'world' },
  { id: 'floors',   index: 1, bit: 1 << 1, label: 'Floors & Ceilings', group: 'world' },
  { id: 'liquids',  index: 2, bit: 1 << 2, label: 'Liquids / Water',   group: 'world' },
  { id: 'sky',      index: 3, bit: 1 << 3, label: 'Sky',               group: 'world' },
  { id: 'monsters', index: 4, bit: 1 << 4, label: 'Monsters',          group: 'entities' },
  { id: 'items',    index: 5, bit: 1 << 5, label: 'Items & Pickups',   group: 'entities' },
  { id: 'props',    index: 6, bit: 1 << 6, label: 'Props & Effects',   group: 'entities' },
  { id: 'weapons',  index: 7, bit: 1 << 7, label: 'Weapons',           group: 'overlay' },
  { id: 'hud',      index: 8, bit: 1 << 8, label: 'HUD',               group: 'overlay' },
] as const;

export const ALL_OBJECT_CATEGORIES_MASK = (1 << OBJECT_CATEGORIES.length) - 1; // 0x1ff
export const OVERLAY_CATEGORIES_MASK = (1 << 7) | (1 << 8); // weapons | hud

const CATEGORY_BY_ID = new Map<string, ObjectCategoryDef>(
  OBJECT_CATEGORIES.map((c) => [c.id, c]),
);

export function isObjectCategoryId(value: string): value is ObjectCategoryId {
  return CATEGORY_BY_ID.has(value);
}

export function categoryDefOf(id: ObjectCategoryId): ObjectCategoryDef {
  return CATEGORY_BY_ID.get(id)!;
}

/** Full runtime filter configuration: global screen effect + per-category surface effects. */
export interface FilterConfig {
  screen: string;
  objects: Record<ObjectCategoryId, string>;
}

/** Default configuration: classic vanilla DOOM with zero filters enabled. */
export function createDefaultFilterConfig(): FilterConfig {
  return {
    screen: NONE_EFFECT,
    objects: {
      walls: NONE_EFFECT,
      floors: NONE_EFFECT,
      liquids: NONE_EFFECT,
      sky: NONE_EFFECT,
      monsters: NONE_EFFECT,
      items: NONE_EFFECT,
      props: NONE_EFFECT,
      weapons: NONE_EFFECT,
      hud: NONE_EFFECT,
    },
  };
}

export function cloneFilterConfig(cfg: FilterConfig): FilterConfig {
  return {
    screen: cfg.screen,
    objects: { ...cfg.objects },
  };
}

// ---- Effect classification helpers ----------------------------------------

export function isScreenEffect(info: PostEffectInfo): boolean {
  return info.name !== NONE_EFFECT && info.scope === 'screen';
}

export function isSurfaceEffect(info: PostEffectInfo): boolean {
  return info.name !== NONE_EFFECT && info.scope !== 'screen';
}

/** Visible effects for the Screen Effect selector (always starting with 'none'). */
export function getScreenEffects(effects: readonly PostEffectInfo[]): PostEffectInfo[] {
  return effects.filter((e) => !e.hidden && (e.name === NONE_EFFECT || isScreenEffect(e)));
}

/** Visible effects for per-object / surface selectors (always starting with 'none'). */
export function getSurfaceEffects(effects: readonly PostEffectInfo[]): PostEffectInfo[] {
  return effects.filter((e) => !e.hidden && (e.name === NONE_EFFECT || isSurfaceEffect(e)));
}

function buildEffectMap(effects: readonly PostEffectInfo[]): Map<string, PostEffectInfo> {
  const m = new Map<string, PostEffectInfo>();
  for (const e of effects) m.set(e.name, e);
  return m;
}

function isAllowedScreen(name: string, byName: Map<string, PostEffectInfo>): boolean {
  if (name === NONE_EFFECT) return true;
  const info = byName.get(name);
  return !!info && isScreenEffect(info);
}

function isAllowedSurface(name: string, byName: Map<string, PostEffectInfo>): boolean {
  if (name === NONE_EFFECT) return true;
  const info = byName.get(name);
  return !!info && isSurfaceEffect(info);
}

/** Sanitize a FilterConfig against the available effect registry allow-list. */
export function sanitizeFilterConfig(
  cfg: Partial<FilterConfig> | null | undefined,
  effects: readonly PostEffectInfo[],
): FilterConfig {
  const out = createDefaultFilterConfig();
  if (!cfg || typeof cfg !== 'object') return out;
  const byName = buildEffectMap(effects);
  if (typeof cfg.screen === 'string' && isAllowedScreen(cfg.screen, byName)) {
    out.screen = cfg.screen;
  }
  const rawObjects = cfg.objects;
  if (rawObjects && typeof rawObjects === 'object') {
    for (const cat of OBJECT_CATEGORIES) {
      if (!Object.prototype.hasOwnProperty.call(rawObjects, cat.id)) continue;
      const val = rawObjects[cat.id];
      if (typeof val === 'string' && isAllowedSurface(val, byName)) {
        out.objects[cat.id] = val;
      }
    }
  }
  return out;
}

// ---- State transitions ----------------------------------------------------

export function setScreenFilter(
  cfg: FilterConfig,
  name: string,
  effects: readonly PostEffectInfo[],
): FilterConfig {
  const next = cloneFilterConfig(cfg);
  const byName = buildEffectMap(effects);
  if (isAllowedScreen(name, byName)) next.screen = name;
  return next;
}

export function setObjectFilter(
  cfg: FilterConfig,
  category: ObjectCategoryId,
  name: string,
  effects: readonly PostEffectInfo[],
): FilterConfig {
  const next = cloneFilterConfig(cfg);
  const byName = buildEffectMap(effects);
  if (isObjectCategoryId(category) && isAllowedSurface(name, byName)) {
    next.objects[category] = name;
  }
  return next;
}

/** Apply one surface filter across all applicable categories (or clear all when 'none').
 *  3D world shaders with `defaultOnOverlay === false` apply to the 7 world & entity
 *  categories and leave weapons/HUD at 'none' so gameplay overlays remain crisp unless
 *  explicitly overridden. */
export function applyAllObjectsFilter(
  cfg: FilterConfig,
  name: string,
  effects: readonly PostEffectInfo[],
): FilterConfig {
  const next = cloneFilterConfig(cfg);
  const byName = buildEffectMap(effects);
  if (!isAllowedSurface(name, byName)) return next;
  const info = byName.get(name);
  const includeOverlay = name === NONE_EFFECT ? true : info?.defaultOnOverlay !== false;
  for (const cat of OBJECT_CATEGORIES) {
    next.objects[cat.id] = (!includeOverlay && cat.group === 'overlay') ? NONE_EFFECT : name;
  }
  return next;
}

/** Backward-compatible single-effect setter (used by ?pp=<name> and PostProcessControl.setEffect). */
export function applySingleEffect(
  name: string,
  effects: readonly PostEffectInfo[],
): FilterConfig {
  const base = createDefaultFilterConfig();
  const byName = buildEffectMap(effects);
  const info = byName.get(name);
  if (!info || info.name === NONE_EFFECT) return base;
  if (isScreenEffect(info)) return { ...base, screen: info.name };
  return applyAllObjectsFilter(base, info.name, effects);
}

/** Summarize the per-object assignments for the "All Surfaces" preset dropdown:
 *  - 'none' when every category is 'none'
 *  - '<effect>' when categories match applyAllObjectsFilter(default, '<effect>')
 *    or when all 9 categories share '<effect>'
 *  - 'custom' when categories have a mixed selection */
export function summarizeObjectsFilter(
  cfg: FilterConfig,
  effects: readonly PostEffectInfo[],
): string {
  const first = cfg.objects[OBJECT_CATEGORIES[0].id];
  if (OBJECT_CATEGORIES.every((c) => cfg.objects[c.id] === first)) {
    return first;
  }
  // Check whether it matches the 3D-only "All Surfaces" preset (world+entities = X, overlay = none).
  const byName = buildEffectMap(effects);
  const worldVal = cfg.objects.walls;
  if (worldVal !== NONE_EFFECT) {
    const info = byName.get(worldVal);
    if (info && info.defaultOnOverlay === false) {
      const matches3D = OBJECT_CATEGORIES.every((c) =>
        c.group === 'overlay' ? cfg.objects[c.id] === NONE_EFFECT : cfg.objects[c.id] === worldVal,
      );
      if (matches3D) return worldVal;
    }
  }
  return CUSTOM_EFFECT;
}

/** Count how many individual object categories have a non-'none' filter active. */
export function countActiveObjectFilters(cfg: FilterConfig): number {
  let n = 0;
  for (const c of OBJECT_CATEGORIES) {
    if (cfg.objects[c.id] !== NONE_EFFECT) n++;
  }
  return n;
}

/** Count total active filters (number of active object categories + 1 if screen filter active). */
export function countActiveFilters(cfg: FilterConfig): number {
  return countActiveObjectFilters(cfg) + (cfg.screen !== NONE_EFFECT ? 1 : 0);
}

export function hasAnyActiveFilter(cfg: FilterConfig): boolean {
  return countActiveFilters(cfg) > 0;
}

/** Resolve a representative "primary" effect name for attribution links and legacy callers. */
export function primaryEffectName(cfg: FilterConfig, preferred?: string): string {
  if (preferred && preferred !== NONE_EFFECT) {
    if (cfg.screen === preferred) return preferred;
    if (OBJECT_CATEGORIES.some((c) => cfg.objects[c.id] === preferred)) return preferred;
  }
  for (const c of OBJECT_CATEGORIES) {
    if (cfg.objects[c.id] !== NONE_EFFECT) return cfg.objects[c.id];
  }
  if (cfg.screen !== NONE_EFFECT) return cfg.screen;
  return NONE_EFFECT;
}

// ---- URL & JSON serialization (strict allow-list validation) ---------------

export function hasFilterUrlParams(search: string): boolean {
  const q = new URLSearchParams(search);
  return q.has('pp') || q.has('screen') || q.has('obj');
}

/** Parse filter config from URL query string. Supports:
 *  - Legacy `?pp=<name>` (routes screen vs surface automatically)
 *  - Explicit `?screen=<name>` and `?obj=<cat>:<effect>,<cat>:<effect>`
 *  Unknown categories or effects are safely ignored. */
export function parseFilterConfigFromSearch(
  search: string,
  effects: readonly PostEffectInfo[],
): FilterConfig {
  const q = new URLSearchParams(search);
  const byName = buildEffectMap(effects);
  let cfg = createDefaultFilterConfig();

  const legacy = q.get('pp');
  if (legacy && byName.has(legacy)) {
    cfg = applySingleEffect(legacy, effects);
  }

  const screenParam = q.get('screen');
  if (screenParam !== null && isAllowedScreen(screenParam, byName)) {
    cfg.screen = screenParam;
  }

  const objParam = q.get('obj');
  if (objParam) {
    for (const entry of objParam.split(',')) {
      const colon = entry.indexOf(':');
      if (colon <= 0) continue;
      const cat = entry.slice(0, colon).trim();
      const eff = entry.slice(colon + 1).trim();
      if (isObjectCategoryId(cat) && isAllowedSurface(eff, byName)) {
        cfg.objects[cat] = eff;
      }
    }
  }

  return cfg;
}

/** Update a URLSearchParams instance in place to represent `cfg` cleanly.
 *  Preserves unrelated params (e.g. `?dev`, `?magenta`, `?playerpos`). */
export function writeFilterConfigToParams(
  params: URLSearchParams,
  cfg: FilterConfig,
  effects: readonly PostEffectInfo[],
): URLSearchParams {
  params.delete('pp');
  params.delete('screen');
  params.delete('obj');

  const summary = summarizeObjectsFilter(cfg, effects);
  const hasScreen = cfg.screen !== NONE_EFFECT;

  if (!hasScreen && summary === NONE_EFFECT) {
    return params;
  }
  if (hasScreen && summary === NONE_EFFECT) {
    params.set('pp', cfg.screen);
    return params;
  }
  if (!hasScreen && summary !== CUSTOM_EFFECT) {
    params.set('pp', summary);
    return params;
  }

  if (hasScreen) params.set('screen', cfg.screen);
  const entries: string[] = [];
  for (const c of OBJECT_CATEGORIES) {
    const eff = cfg.objects[c.id];
    if (eff !== NONE_EFFECT) entries.push(`${c.id}:${eff}`);
  }
  if (entries.length) params.set('obj', entries.join(','));
  return params;
}

export function serializeFilterConfigToJson(cfg: FilterConfig): string {
  return JSON.stringify({
    v: 1,
    screen: cfg.screen,
    objects: cfg.objects,
  });
}

export function parseFilterConfigFromJson(
  raw: string | null | undefined,
  effects: readonly PostEffectInfo[],
): FilterConfig | null {
  if (!raw || typeof raw !== 'string') return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
    return sanitizeFilterConfig(parsed as Partial<FilterConfig>, effects);
  } catch {
    return null;
  }
}

// ---- localStorage persistence (FILTER_STORAGE_KEY) ------------------------

/** Saved filter preferences, validated against the live effect registry, or
 *  null when nothing (or nothing parseable) is stored. Never throws. */
export function loadFilterConfigPreference(
  effects: readonly PostEffectInfo[],
  storage: PreferenceReader | null = getDefaultPreferenceStorage(),
): FilterConfig | null {
  return parseFilterConfigFromJson(readPreferenceItem(FILTER_STORAGE_KEY, storage), effects);
}

/** Persist the full screen + per-object filter configuration (always written
 *  explicitly, including the all-'none' default, so a Reset survives a refresh).
 *  Never throws; returns false when storage is unavailable. */
export function saveFilterConfigPreference(
  cfg: FilterConfig,
  storage: Pick<PreferenceStorage, 'setItem'> | null = getDefaultPreferenceStorage(),
): boolean {
  return writePreferenceJson(FILTER_STORAGE_KEY, { v: 1, screen: cfg.screen, objects: cfg.objects }, storage);
}

/** Startup filter configuration: explicit URL params (?pp= / ?screen= / ?obj=)
 *  win for this page load, else the saved preference, else vanilla (all 'none').
 *  Pure: nothing is written back, so a URL never clobbers a saved preference. */
export function resolveInitialFilterConfig(
  search: string,
  effects: readonly PostEffectInfo[],
  storage: PreferenceReader | null = getDefaultPreferenceStorage(),
): FilterConfig {
  if (hasFilterUrlParams(search)) return parseFilterConfigFromSearch(search, effects);
  return loadFilterConfigPreference(effects, storage) ?? createDefaultFilterConfig();
}

// ---- Render pass planner (shared by WebGPU & WebGL2 backends) --------------

export type CustomShaderTarget =
  | { kind: 'all' }
  | { kind: 'screen' }
  | { kind: 'surface'; replaceEffect: string };

export interface PlannedFilterPass {
  /** Effect name in EFFECTS, or 'custom' when overridden by live shader editor. */
  effect: string;
  /** Which color texture binds to iChannel0: raw G-buffer 'scene' or Stage-1 'scratch'. */
  source: 'scene' | 'scratch';
  /** Render destination: Stage-1 'scratch' or final 'output'. */
  target: 'scratch' | 'output';
  /** 'clear' on first pass targeting a destination; 'load' for subsequent composited passes. */
  loadOp: 'clear' | 'load';
  /** Bitmask of categories written (CATEGORY_MASK_ALL = unmasked, else bits 0..8). */
  categoryMask: number;
  /** Bit 0 = FILTER_FLAG_ALLOW_OVERLAY when an overlay category is explicitly targeted. */
  flags: number;
}

/** Plan the minimal sequence of GPU post-process passes for `cfg`.
 *
 *  Fast paths:
 *  - All 'none' -> 1 passthrough pass directly to output.
 *  - Screen-only -> 1 screen pass directly to output.
 *  - All 9 object categories share 1 surface effect (and no screen effect) -> 1 pass to output.
 *  - Mixed per-object filters (no screen effect) -> composited directly into output (no scratch).
 *  - Mixed/surface filters + screen effect -> Stage 1 composites into scratch, Stage 2 runs
 *    the screen effect reading scratch and writing output. */
export function planFilterPasses(
  cfg: FilterConfig,
  customTarget: CustomShaderTarget | null = null,
): PlannedFilterPass[] {
  if (customTarget?.kind === 'all') {
    return [{
      effect: CUSTOM_EFFECT,
      source: 'scene',
      target: 'output',
      loadOp: 'clear',
      categoryMask: CATEGORY_MASK_ALL,
      flags: 0,
    }];
  }

  // Group non-'none' object categories by their effect name in deterministic order.
  const maskByEffect = new Map<string, number>();
  let noneMask = 0;
  for (const cat of OBJECT_CATEGORIES) {
    let eff = cfg.objects[cat.id];
    if (customTarget?.kind === 'surface' && eff === customTarget.replaceEffect) {
      eff = CUSTOM_EFFECT;
    }
    if (eff === NONE_EFFECT) {
      noneMask |= cat.bit;
    } else {
      maskByEffect.set(eff, (maskByEffect.get(eff) ?? 0) | cat.bit);
    }
  }

  const screenEffect = customTarget?.kind === 'screen' ? CUSTOM_EFFECT : cfg.screen;
  const hasScreen = screenEffect !== NONE_EFFECT;
  const surfaceEntries = [...maskByEffect.entries()];

  // Case 1: no per-object filters active -> single pass (screen or passthrough).
  if (surfaceEntries.length === 0) {
    return [{
      effect: hasScreen ? screenEffect : NONE_EFFECT,
      source: 'scene',
      target: 'output',
      loadOp: 'clear',
      categoryMask: CATEGORY_MASK_ALL,
      flags: 0,
    }];
  }

  const stage1Target: 'scratch' | 'output' = hasScreen ? 'scratch' : 'output';
  const passes: PlannedFilterPass[] = [];

  // Case 2: all 9 categories share a single surface effect -> unmasked single Stage-1 pass.
  if (surfaceEntries.length === 1 && surfaceEntries[0][1] === ALL_OBJECT_CATEGORIES_MASK) {
    const [eff] = surfaceEntries[0];
    passes.push({
      effect: eff,
      source: 'scene',
      target: stage1Target,
      loadOp: 'clear',
      categoryMask: CATEGORY_MASK_ALL,
      flags: FILTER_FLAG_ALLOW_OVERLAY,
    });
  } else {
    // Case 3: mixed per-object filters. Initialize 'none' categories with a clean blit if any.
    let initialized = false;
    if (noneMask !== 0) {
      passes.push({
        effect: NONE_EFFECT,
        source: 'scene',
        target: stage1Target,
        loadOp: 'clear',
        categoryMask: CATEGORY_MASK_ALL,
        flags: 0,
      });
      initialized = true;
    }

    for (const [eff, mask] of surfaceEntries) {
      const flags = (mask & OVERLAY_CATEGORIES_MASK) !== 0 ? FILTER_FLAG_ALLOW_OVERLAY : 0;
      passes.push({
        effect: eff,
        source: 'scene',
        target: stage1Target,
        loadOp: initialized ? 'load' : 'clear',
        categoryMask: mask,
        flags,
      });
      initialized = true;
    }
  }

  if (hasScreen) {
    passes.push({
      effect: screenEffect,
      source: 'scratch',
      target: 'output',
      loadOp: 'clear',
      categoryMask: CATEGORY_MASK_ALL,
      flags: 0,
    });
  }

  return passes;
}
