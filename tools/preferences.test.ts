// Unit tests for unified localStorage user-preference persistence
// (src/preferences.ts + the per-family codecs it fronts).
//
//   npm run test:preferences
//
// Covers: the key registry, the hardened storage core (Node stub, SecurityError,
// QuotaExceededError, corrupt JSON), save/restore round-trips for every
// Controls / Render Pack / filter / Water PBR / automap / in-game Options
// preference, strict validation and clamping, URL-parameter precedence over
// saved values (without write-back), Reset-to-defaults persistence, and the
// bidirectional mouse-sensitivity sync between the in-game Options menu and the
// #controls-panel through a game.ts-equivalent wiring. Runs headless in Node.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  ALL_PREFERENCE_KEYS,
  AUTOMAP_STORAGE_KEY,
  CONTROLS_STORAGE_KEY,
  DEFAULT_AUTOMAP_PREFS,
  DEFAULT_CONTROLS_PREFS,
  DEFAULT_RENDERER_MODE,
  DEFAULT_TOUCH_PREFS,
  FILTER_STORAGE_KEY,
  OPTIONS_STORAGE_KEY,
  PREFERENCE_KEYS,
  RENDERER_MODES,
  RENDERER_STORAGE_KEY,
  RENDER_PACK_ID_PATTERN,
  RENDER_PACK_STORAGE_KEY,
  TOUCH_STORAGE_KEY,
  WATER_PBR_STORAGE_KEY,
  clearAllPreferences,
  createMemoryPreferenceStorage,
  getDefaultPreferenceStorage,
  isDefaultControlsPrefs,
  isDefaultTouchPrefs,
  loadAutomapPrefs,
  loadControlsPrefs,
  loadRenderPackPref,
  loadRendererModePref,
  loadTouchPrefs,
  parseRendererMode,
  parseTouchModeFromSearch,
  readPreferenceItem,
  readPreferenceJson,
  removePreference,
  sanitizeAutomapPrefs,
  sanitizeControlsPrefs,
  sanitizeRenderPackId,
  sanitizeRendererMode,
  sanitizeTouchPrefs,
  saveAutomapPrefs,
  saveControlsPrefs,
  saveRenderPackPref,
  saveRendererModePref,
  saveTouchPrefs,
  writePreferenceJson,
  type ControlsPrefs,
  type PreferenceStorage,
  type RendererMode,
  type TouchPrefs,
} from '../src/preferences.js';
import { DEFAULT_OPTIONS, loadOptions, saveOptions } from '../src/options.js';
import {
  NONE_EFFECT,
  createDefaultFilterConfig,
  loadFilterConfigPreference,
  resolveInitialFilterConfig,
  saveFilterConfigPreference,
  type FilterConfig,
} from '../src/filter-config.js';
import {
  loadWaterPbrPreference,
  resolveInitialWaterPbr,
  resolveInitialWaterPbrPreference,
  resolveWaterPbrOverride,
  saveWaterPbrPreference,
} from '../src/water-pbr.js';
import {
  RETRO_PACK_ID,
  RETRO_PBR_PACK_ID,
  RETRO_UPSCALE_PACK_ID,
  RETRO_UPSCALED_PBR_PACK_ID,
  createDefaultRenderPackRegistry,
  type RenderPackControl,
  type RenderPackState,
} from '../src/render-packs.js';
import { createAutomapCore } from '../src/am_map.js';
import { MOUSE_SENS_DEFAULT, MOUSE_SENS_MAX, MOUSE_SENS_MIN, MouseControls, mouseSensitivityDisplay } from '../src/mouse_controls.js';
import { InputState } from '../src/g_input.js';
import { Menu } from '../src/m_menu.js';
import { wireControlsUI } from '../src/controls-ui.js';
import { wireRenderPackSelector } from '../src/render-pack-ui.js';
import type { PostEffectInfo } from '../src/renderer.js';

// ---- helpers ---------------------------------------------------------------

/** Storage whose every method throws, like a sandboxed iframe (SecurityError)
 *  or Safari private mode / a full quota (QuotaExceededError). */
function throwingStorage(name: 'SecurityError' | 'QuotaExceededError'): PreferenceStorage {
  const boom = (): never => {
    const e = new Error(`${name} (simulated)`);
    e.name = name;
    throw e;
  };
  return { getItem: boom, setItem: boom, removeItem: boom };
}

/** Counts writes so tests can assert that a page load never writes anything back. */
function countingStorage(initial?: Record<string, string>) {
  const inner = createMemoryPreferenceStorage(initial);
  const counts = { get: 0, set: 0, remove: 0 };
  const storage: PreferenceStorage = {
    getItem: (k) => { counts.get++; return inner.getItem(k); },
    setItem: (k, v) => { counts.set++; inner.setItem(k, v); },
    removeItem: (k) => { counts.remove++; inner.removeItem(k); },
  };
  return { storage, counts, map: inner.map };
}

const CUSTOM_CONTROLS: ControlsPrefs = {
  alwaysRun: true,
  mouseSens: 16,
  mouseMove: false,
  verticalLook: true,
  invertMouseY: true,
  autoAim: false,
  crosshair: true,
};

const EFFECTS: PostEffectInfo[] = [
  { name: NONE_EFFECT, scope: 'screen' },
  { name: 'crt', scope: 'screen' },
  { name: 'vhs', scope: 'screen' },
  { name: 'matrix', scope: 'surface', defaultOnOverlay: false },
  { name: 'chrome', scope: 'surface' },
  { name: 'secret', scope: 'surface', hidden: true },
] as unknown as PostEffectInfo[];

// ---- 1. key registry -------------------------------------------------------

describe('Preference key registry', () => {
  it('owns exactly one namespaced, versioned key per preference family with zero collisions', () => {
    assert.deepEqual(PREFERENCE_KEYS, {
      options: 'webgpu-doom:options:v1',
      controls: 'webgpu-doom:controls:v1',
      renderPack: 'webgpu-doom:render-pack:v1',
      filters: 'webgpu-doom:filter-config:v1',
      waterPbr: 'webgpu-doom:water-pbr:v1',
      automap: 'webgpu-doom:automap:v1',
      touch: 'webgpu-doom:touch:v1',
      renderer: 'webgpu-doom:renderer:v1',
    });
    assert.equal(new Set(ALL_PREFERENCE_KEYS).size, ALL_PREFERENCE_KEYS.length);
    for (const key of ALL_PREFERENCE_KEYS) assert.match(key, /^webgpu-doom:[a-z-]+:v\d+$/);
    // The exported per-module constants are the same strings (no duplicated literals drifting apart).
    assert.equal(OPTIONS_STORAGE_KEY, PREFERENCE_KEYS.options);
    assert.equal(CONTROLS_STORAGE_KEY, PREFERENCE_KEYS.controls);
    assert.equal(RENDER_PACK_STORAGE_KEY, PREFERENCE_KEYS.renderPack);
    assert.equal(FILTER_STORAGE_KEY, PREFERENCE_KEYS.filters);
    assert.equal(WATER_PBR_STORAGE_KEY, PREFERENCE_KEYS.waterPbr);
    assert.equal(AUTOMAP_STORAGE_KEY, PREFERENCE_KEYS.automap);
    assert.equal(TOUCH_STORAGE_KEY, PREFERENCE_KEYS.touch);
    assert.equal(RENDERER_STORAGE_KEY, PREFERENCE_KEYS.renderer);
  });

  it('clearAllPreferences forgets every family and leaves unrelated keys (save slots) alone', () => {
    const storage = createMemoryPreferenceStorage({ 'webgpu-doom:saves:v1': '{"slot":0}' });
    saveControlsPrefs(CUSTOM_CONTROLS, storage);
    saveRenderPackPref(RETRO_PBR_PACK_ID, storage);
    saveAutomapPrefs({ followMode: false, grid: true }, storage);
    saveTouchPrefs({ mode: 'on', opacity: 0.85, leftHanded: true }, storage);
    saveFilterConfigPreference({ ...createDefaultFilterConfig(), screen: 'crt' }, storage);
    saveWaterPbrPreference(true, storage);
    saveOptions({ ...DEFAULT_OPTIONS, gamma: 3 }, storage);
    saveRendererModePref('webgl', storage);
    assert.equal(storage.map.size, 9);
    clearAllPreferences(storage);
    assert.deepEqual([...storage.map.keys()], ['webgpu-doom:saves:v1']);
  });
});

// ---- 2. storage core -------------------------------------------------------

describe('Hardened storage core', () => {
  it('returns no default storage under Node (never touches the experimental localStorage stub)', () => {
    assert.equal(typeof (globalThis as { document?: unknown }).document, 'undefined');
    assert.equal(getDefaultPreferenceStorage(), null);
    // Default-argument reads/writes degrade to "nothing stored" without throwing.
    assert.equal(readPreferenceJson(CONTROLS_STORAGE_KEY), null);
    assert.equal(writePreferenceJson(CONTROLS_STORAGE_KEY, { v: 1 }), false);
    assert.equal(removePreference(CONTROLS_STORAGE_KEY), false);
    assert.deepEqual(loadControlsPrefs(), DEFAULT_CONTROLS_PREFS);
    assert.equal(loadRenderPackPref(), null);
    assert.deepEqual(loadAutomapPrefs(), DEFAULT_AUTOMAP_PREFS);
    assert.deepEqual(loadTouchPrefs(), DEFAULT_TOUCH_PREFS);
    assert.deepEqual(loadOptions(), DEFAULT_OPTIONS);
    assert.equal(loadWaterPbrPreference(), null);
    assert.equal(loadFilterConfigPreference(EFFECTS), null);
    assert.equal(loadRendererModePref(), DEFAULT_RENDERER_MODE);
  });

  it('only accepts a real Web Storage object once a document exists (blocked, missing or shimmed storage -> null)', () => {
    const g = globalThis as Record<string, unknown>;
    const saved = { document: g.document, localStorage: Object.getOwnPropertyDescriptor(globalThis, 'localStorage') };
    try {
      g.document = {};
      // A non-functional stub (what Node exposes without --localstorage-file) is rejected.
      Object.defineProperty(globalThis, 'localStorage', { value: {}, configurable: true, writable: true });
      assert.equal(getDefaultPreferenceStorage(), null);
      // A throwing accessor (sandboxed iframe / blocked third-party storage) is swallowed.
      Object.defineProperty(globalThis, 'localStorage', {
        get() { const e = new Error('The operation is insecure.'); e.name = 'SecurityError'; throw e; },
        configurable: true,
      });
      assert.equal(getDefaultPreferenceStorage(), null);
      // A real Storage-shaped object is used as-is.
      const real = createMemoryPreferenceStorage();
      Object.defineProperty(globalThis, 'localStorage', { value: real, configurable: true, writable: true });
      assert.equal(getDefaultPreferenceStorage(), real);
      saveRenderPackPref(RETRO_UPSCALE_PACK_ID); // default storage -> the page's localStorage
      assert.equal(loadRenderPackPref(), RETRO_UPSCALE_PACK_ID);
    } finally {
      if (saved.localStorage) Object.defineProperty(globalThis, 'localStorage', saved.localStorage);
      else delete g.localStorage;
      if (saved.document === undefined) delete g.document;
      else g.document = saved.document;
    }
    assert.equal(getDefaultPreferenceStorage(), null);
  });

  for (const kind of ['SecurityError', 'QuotaExceededError'] as const) {
    it(`never throws when every storage call raises ${kind}; loads fall back to defaults and saves report false`, () => {
      const s = throwingStorage(kind);
      assert.equal(readPreferenceItem('x', s), null);
      assert.equal(readPreferenceJson('x', s), null);
      assert.equal(writePreferenceJson('x', { v: 1 }, s), false);
      assert.equal(removePreference('x', s), false);
      assert.doesNotThrow(() => clearAllPreferences(s));
      assert.deepEqual(loadControlsPrefs(s), DEFAULT_CONTROLS_PREFS);
      assert.equal(saveControlsPrefs(CUSTOM_CONTROLS, s), false);
      assert.equal(loadRenderPackPref(s), null);
      assert.equal(saveRenderPackPref(RETRO_PBR_PACK_ID, s), false);
      assert.deepEqual(loadAutomapPrefs(s), DEFAULT_AUTOMAP_PREFS);
      assert.equal(saveAutomapPrefs({ followMode: false, grid: true }, s), false);
      assert.deepEqual(loadOptions(s), DEFAULT_OPTIONS);
      assert.doesNotThrow(() => saveOptions({ ...DEFAULT_OPTIONS, sfxVol: 3 }, s));
      assert.equal(loadFilterConfigPreference(EFFECTS, s), null);
      assert.equal(saveFilterConfigPreference(createDefaultFilterConfig(), s), false);
      assert.equal(loadWaterPbrPreference(s), null);
      assert.equal(saveWaterPbrPreference(true, s), false);
      assert.deepEqual(resolveInitialFilterConfig('', EFFECTS, s), createDefaultFilterConfig());
      assert.equal(resolveInitialWaterPbrPreference('', s), false);
      assert.equal(loadRendererModePref(s), DEFAULT_RENDERER_MODE);
      assert.equal(saveRendererModePref('webgl', s), false);
      assert.deepEqual(loadTouchPrefs(s), DEFAULT_TOUCH_PREFS);
      assert.equal(saveTouchPrefs({ mode: 'on', opacity: 0.8, leftHanded: true }, s), false);
    });
  }

  it('treats corrupt JSON, non-object JSON and non-string values as "nothing stored"', () => {
    for (const bad of ['{not valid json', '', 'null', '42', '"str"', '[1,2]', 'true']) {
      const s = createMemoryPreferenceStorage({ [CONTROLS_STORAGE_KEY]: bad, [RENDER_PACK_STORAGE_KEY]: bad, [AUTOMAP_STORAGE_KEY]: bad, [OPTIONS_STORAGE_KEY]: bad, [FILTER_STORAGE_KEY]: bad, [WATER_PBR_STORAGE_KEY]: bad, [TOUCH_STORAGE_KEY]: bad, [RENDERER_STORAGE_KEY]: bad });
      assert.deepEqual(loadControlsPrefs(s), DEFAULT_CONTROLS_PREFS, `controls <- ${JSON.stringify(bad)}`);
      // A bare JSON string is a well-formed id by design (registration is checked later by the registry).
      assert.equal(loadRenderPackPref(s), bad === '"str"' ? 'str' : null, `render pack <- ${JSON.stringify(bad)}`);
      assert.deepEqual(loadAutomapPrefs(s), DEFAULT_AUTOMAP_PREFS, `automap <- ${JSON.stringify(bad)}`);
      assert.deepEqual(loadOptions(s), DEFAULT_OPTIONS, `options <- ${JSON.stringify(bad)}`);
      assert.equal(loadFilterConfigPreference(EFFECTS, s), null, `filters <- ${JSON.stringify(bad)}`);
      assert.equal(loadWaterPbrPreference(s), null, `water <- ${JSON.stringify(bad)}`);
      assert.deepEqual(loadTouchPrefs(s), DEFAULT_TOUCH_PREFS, `touch <- ${JSON.stringify(bad)}`);
      assert.equal(loadRendererModePref(s), DEFAULT_RENDERER_MODE, `renderer <- ${JSON.stringify(bad)}`);
    }
    const odd = { getItem: () => 12345 as unknown as string, setItem() {}, removeItem() {} };
    assert.equal(readPreferenceItem('x', odd), null);
  });
});

// ---- 3. Controls (#controls-panel + Options mouse slider) ------------------

describe('Controls preferences (mouse, mouselook, auto-aim, crosshair, Always Run)', () => {
  it('has vanilla defaults and detects them', () => {
    assert.deepEqual(DEFAULT_CONTROLS_PREFS, {
      alwaysRun: false, mouseSens: MOUSE_SENS_DEFAULT, mouseMove: true, verticalLook: false,
      invertMouseY: false, autoAim: true, crosshair: false,
    });
    assert.equal(isDefaultControlsPrefs({ ...DEFAULT_CONTROLS_PREFS }), true);
    assert.equal(isDefaultControlsPrefs(CUSTOM_CONTROLS), false);
    for (const key of Object.keys(DEFAULT_CONTROLS_PREFS) as (keyof ControlsPrefs)[]) {
      const one = { ...DEFAULT_CONTROLS_PREFS, [key]: key === 'mouseSens' ? 3 : !DEFAULT_CONTROLS_PREFS[key] };
      assert.equal(isDefaultControlsPrefs(one), false, `${key} change must count as customised`);
    }
  });

  it('round-trips every field (and every single-field change) through storage', () => {
    const s = createMemoryPreferenceStorage();
    assert.equal(saveControlsPrefs(CUSTOM_CONTROLS, s), true);
    assert.deepEqual(loadControlsPrefs(s), CUSTOM_CONTROLS);
    const stored = JSON.parse(s.getItem(CONTROLS_STORAGE_KEY)!) as Record<string, unknown>;
    assert.equal(stored.v, 1, 'payload is versioned');

    for (const key of Object.keys(DEFAULT_CONTROLS_PREFS) as (keyof ControlsPrefs)[]) {
      const one: ControlsPrefs = { ...DEFAULT_CONTROLS_PREFS };
      if (key === 'mouseSens') one.mouseSens = MOUSE_SENS_MAX;
      else if (key === 'verticalLook') { one.verticalLook = true; one.mouseMove = false; }
      else (one as unknown as Record<string, boolean>)[key] = !DEFAULT_CONTROLS_PREFS[key];
      saveControlsPrefs(one, s);
      assert.deepEqual(loadControlsPrefs(s), one, `round-trip of ${key}`);
    }
    for (let v = MOUSE_SENS_MIN; v <= MOUSE_SENS_MAX; v++) {
      saveControlsPrefs({ ...DEFAULT_CONTROLS_PREFS, mouseSens: v }, s);
      assert.equal(loadControlsPrefs(s).mouseSens, v);
    }
  });

  it('validates types, clamps/rounds sensitivity, ignores unknown keys, and resolves mouse-move vs vertical-look conflicts', () => {
    assert.deepEqual(sanitizeControlsPrefs(null), DEFAULT_CONTROLS_PREFS);
    assert.deepEqual(sanitizeControlsPrefs('nope'), DEFAULT_CONTROLS_PREFS);
    assert.deepEqual(sanitizeControlsPrefs([1, 2, 3]), DEFAULT_CONTROLS_PREFS);
    assert.deepEqual(sanitizeControlsPrefs({}), DEFAULT_CONTROLS_PREFS);

    // Wrong types fall back per field, other fields survive.
    const wrong = sanitizeControlsPrefs({ alwaysRun: 'yes', mouseSens: '15', crosshair: 1, autoAim: null, invertMouseY: true, bogus: 7 });
    assert.deepEqual(wrong, { ...DEFAULT_CONTROLS_PREFS, invertMouseY: true });
    assert.equal('bogus' in wrong, false);

    // Out-of-range / fractional / non-finite sensitivity.
    assert.equal(sanitizeControlsPrefs({ mouseSens: 99 }).mouseSens, MOUSE_SENS_MAX);
    assert.equal(sanitizeControlsPrefs({ mouseSens: -3 }).mouseSens, MOUSE_SENS_MIN);
    assert.equal(sanitizeControlsPrefs({ mouseSens: 7.6 }).mouseSens, 8);
    assert.equal(sanitizeControlsPrefs({ mouseSens: Number.NaN }).mouseSens, MOUSE_SENS_DEFAULT);
    assert.equal(sanitizeControlsPrefs({ mouseSens: Number.POSITIVE_INFINITY }).mouseSens, MOUSE_SENS_DEFAULT);

    // Mutual exclusivity: a record claiming both resolves to vertical look (the explicit opt-in).
    const both = sanitizeControlsPrefs({ mouseMove: true, verticalLook: true });
    assert.equal(both.verticalLook, true);
    assert.equal(both.mouseMove, false);
    const neither = sanitizeControlsPrefs({ mouseMove: false, verticalLook: false });
    assert.equal(neither.verticalLook, false);
    assert.equal(neither.mouseMove, false);

    // The persisted form is always the sanitized form.
    const s = createMemoryPreferenceStorage();
    saveControlsPrefs({ ...CUSTOM_CONTROLS, mouseSens: 1000 }, s);
    assert.equal(loadControlsPrefs(s).mouseSens, MOUSE_SENS_MAX);
  });
});

// ---- 4. Render Pack --------------------------------------------------------

describe('Render Pack preference', () => {
  it('round-trips every built-in pack id and accepts registered extension ids', () => {
    const s = createMemoryPreferenceStorage();
    for (const id of [RETRO_PACK_ID, RETRO_UPSCALE_PACK_ID, RETRO_PBR_PACK_ID, RETRO_UPSCALED_PBR_PACK_ID, 'christmas-snow-2025', 'x_y-1']) {
      assert.equal(saveRenderPackPref(id, s), true);
      assert.equal(loadRenderPackPref(s), id);
      assert.match(id, RENDER_PACK_ID_PATTERN);
    }
    assert.deepEqual(JSON.parse(s.getItem(RENDER_PACK_STORAGE_KEY)!), { v: 1, id: 'x_y-1' });
  });

  it('rejects malformed ids on save and on load (never crashes on garbage)', () => {
    for (const bad of ['', ' ', 'Retro PBR', 'RETRO', 'retro pbr', '-leading', 'a'.repeat(65), '<script>', 'é']) {
      assert.equal(sanitizeRenderPackId(bad), null, JSON.stringify(bad));
      const s = createMemoryPreferenceStorage();
      assert.equal(saveRenderPackPref(bad, s), false);
      assert.equal(s.map.size, 0, 'nothing written for an invalid id');
    }
    for (const bad of [null, undefined, 42, true, {}, { id: 7 }, { id: 'Bad Id' }, [RETRO_PACK_ID]]) {
      assert.equal(sanitizeRenderPackId(bad), null, JSON.stringify(bad));
    }
    assert.equal(sanitizeRenderPackId('  retro-pbr  '), RETRO_PBR_PACK_ID, 'surrounding whitespace is tolerated');
    assert.equal(sanitizeRenderPackId({ v: 1, id: RETRO_PBR_PACK_ID, extra: 1 }), RETRO_PBR_PACK_ID);
    const legacy = createMemoryPreferenceStorage({ [RENDER_PACK_STORAGE_KEY]: JSON.stringify(RETRO_UPSCALE_PACK_ID) });
    assert.equal(loadRenderPackPref(legacy), RETRO_UPSCALE_PACK_ID, 'a bare JSON string id is accepted too');
  });

  it('resolves startup precedence: ?pack= / legacy ?hd= > saved (only if registered) > retro', () => {
    const registry = createDefaultRenderPackRegistry();
    // Saved and registered -> restored.
    assert.equal(registry.resolveInitialPackId('', RETRO_PACK_ID, RETRO_PBR_PACK_ID), RETRO_PBR_PACK_ID);
    assert.equal(registry.resolveInitialPackId('?dev', RETRO_PACK_ID, RETRO_UPSCALED_PBR_PACK_ID), RETRO_UPSCALED_PBR_PACK_ID);
    // Saved but unknown in this build (e.g. an extension pack that is not loaded) -> retro, no throw.
    assert.equal(registry.resolveInitialPackId('', RETRO_PACK_ID, 'christmas-snow-2025'), RETRO_PACK_ID);
    assert.equal(registry.resolveInitialPackId('', RETRO_PACK_ID, null), RETRO_PACK_ID);
    assert.equal(registry.resolveInitialPackId('', RETRO_PACK_ID, undefined), RETRO_PACK_ID);
    assert.equal(registry.resolveInitialPackId(''), RETRO_PACK_ID, 'legacy two-argument form unchanged');
    // Once the extension pack registers, the same saved id is honoured.
    registry.register({ id: 'christmas-snow-2025', label: 'Christmas Snow', description: 'test', order: 500 });
    assert.equal(registry.resolveInitialPackId('', RETRO_PACK_ID, 'christmas-snow-2025'), 'christmas-snow-2025');
    registry.unregister('christmas-snow-2025');
    // Explicit URL wins over the saved preference (id or label, legacy ?hd=1 too).
    assert.equal(registry.resolveInitialPackId('?pack=retro', RETRO_PACK_ID, RETRO_PBR_PACK_ID), RETRO_PACK_ID);
    assert.equal(registry.resolveInitialPackId('?pack=Retro%20Upscale', RETRO_PACK_ID, RETRO_PBR_PACK_ID), RETRO_UPSCALE_PACK_ID);
    assert.equal(registry.resolveInitialPackId('?hd=1', RETRO_PACK_ID, RETRO_PBR_PACK_ID), RETRO_UPSCALE_PACK_ID);
    assert.equal(registry.resolveInitialPackId('?upscaled', RETRO_PACK_ID, RETRO_PBR_PACK_ID), RETRO_UPSCALE_PACK_ID);
    // An unknown ?pack= is ignored, so the saved preference still applies.
    assert.equal(registry.resolveInitialPackId('?pack=bogus', RETRO_PACK_ID, RETRO_PBR_PACK_ID), RETRO_PBR_PACK_ID);
    // Saved ids are matched exactly (never by label) so a stale label cannot resurrect a pack.
    assert.equal(registry.resolveInitialPackId('', RETRO_PACK_ID, 'Retro PBR'), RETRO_PACK_ID);
  });
});

// ---- 5. Automap ------------------------------------------------------------

describe('Automap Follow Mode / Grid preferences', () => {
  it('round-trips, validates, and restores into the automap core silently', () => {
    const s = createMemoryPreferenceStorage();
    assert.deepEqual(loadAutomapPrefs(s), { followMode: true, grid: false });
    assert.equal(saveAutomapPrefs({ followMode: false, grid: true }, s), true);
    assert.deepEqual(loadAutomapPrefs(s), { followMode: false, grid: true });
    assert.deepEqual(sanitizeAutomapPrefs({ followMode: 'no', grid: 1 }), DEFAULT_AUTOMAP_PREFS);
    assert.deepEqual(sanitizeAutomapPrefs({ grid: true, junk: 1 }), { followMode: true, grid: true });

    const core = createAutomapCore();
    const saved = loadAutomapPrefs(s);
    core.setFollowMode(saved.followMode);
    core.setGrid(saved.grid);
    assert.equal(core.followMode, false);
    assert.equal(core.grid, true);
    assert.equal(core.consumeMessage(), '', 'restoring preferences shows no HUD message');

    // The live F / G toggles still work on top of the restored state and are what gets persisted.
    core.toggle();
    assert.equal(core.key('KeyF', true, false), true);
    assert.equal(core.followMode, true);
    assert.equal(core.consumeMessage(), 'Follow Mode ON');
    assert.equal(core.key('KeyG', true, false), true);
    assert.equal(core.grid, false);
    saveAutomapPrefs({ followMode: core.followMode, grid: core.grid }, s);
    assert.deepEqual(loadAutomapPrefs(s), { followMode: true, grid: false });
  });
});

// ---- 6. In-game Options ----------------------------------------------------

describe('In-game Options preference (SFX, Music, Screen Size, Messages, Detail, Gamma)', () => {
  it('round-trips through the shared storage core and clamps on the way in and out', () => {
    const s = createMemoryPreferenceStorage();
    const custom = { sfxVol: 11, musVol: 2, screenSize: 3, messagesOn: false, detail: 1, gamma: 4 };
    saveOptions(custom, s);
    assert.deepEqual(loadOptions(s), custom);
    assert.deepEqual(JSON.parse(s.getItem(OPTIONS_STORAGE_KEY)!), custom);
    s.setItem(OPTIONS_STORAGE_KEY, JSON.stringify({ sfxVol: 99, musVol: -1, screenSize: 'big', messagesOn: 0, detail: 2, gamma: 9 }));
    assert.deepEqual(loadOptions(s), { sfxVol: 15, musVol: 0, screenSize: 7, messagesOn: true, detail: 1, gamma: 4 });
  });

  it('F5 / F8 / F11 and the Options sliders persist on every change (Menu -> onOptionsChange -> saveOptions)', () => {
    const s = createMemoryPreferenceStorage();
    const menu = new Menu({ newGame: () => {}, onOptionsChange: (o) => saveOptions(o, s) }, loadOptions(s));
    menu.key('F5'); menu.key('F8'); menu.key('F11'); menu.key('F11'); menu.key('F11');
    menu.adjustScreenSize(-3);
    assert.deepEqual(loadOptions(s), { ...DEFAULT_OPTIONS, detail: 1, messagesOn: false, gamma: 3, screenSize: 4 });
    const restored = new Menu({ newGame: () => {} }, loadOptions(s));
    assert.deepEqual(restored.getOptions(), loadOptions(s));
  });
});

// ---- 7. Filters & Water PBR ------------------------------------------------

describe('Filter (screen + per-object) preference', () => {
  const custom = (): FilterConfig => {
    const cfg = createDefaultFilterConfig();
    cfg.screen = 'crt';
    cfg.objects.walls = 'matrix';
    cfg.objects.monsters = 'chrome';
    cfg.objects.sky = 'chrome';
    return cfg;
  };

  it('round-trips every category and drops unknown/hidden-scope effect names on load', () => {
    const s = createMemoryPreferenceStorage();
    assert.equal(loadFilterConfigPreference(EFFECTS, s), null);
    assert.equal(saveFilterConfigPreference(custom(), s), true);
    assert.deepEqual(loadFilterConfigPreference(EFFECTS, s), custom());
    assert.equal((JSON.parse(s.getItem(FILTER_STORAGE_KEY)!) as { v: number }).v, 1);

    // A stored effect that no longer exists (or a screen effect in a surface slot) is ignored per field.
    s.setItem(FILTER_STORAGE_KEY, JSON.stringify({ v: 1, screen: 'matrix', objects: { walls: 'gone', floors: 'chrome', liquids: 'crt', hud: 42, extra: 'x' } }));
    const loaded = loadFilterConfigPreference(EFFECTS, s)!;
    assert.equal(loaded.screen, NONE_EFFECT);
    assert.equal(loaded.objects.walls, NONE_EFFECT);
    assert.equal(loaded.objects.floors, 'chrome');
    assert.equal(loaded.objects.liquids, NONE_EFFECT);
    assert.equal(loaded.objects.hud, NONE_EFFECT);
    assert.equal('extra' in loaded.objects, false);

    // Reset persists the explicit all-'none' default so a refresh cannot resurrect old filters.
    saveFilterConfigPreference(createDefaultFilterConfig(), s);
    assert.deepEqual(loadFilterConfigPreference(EFFECTS, s), createDefaultFilterConfig());
  });

  it('gives explicit URL params precedence for the page load without writing them back', () => {
    const { storage, counts } = countingStorage();
    saveFilterConfigPreference(custom(), storage);
    const setsAfterSave = counts.set;

    // No URL params -> saved preference.
    assert.deepEqual(resolveInitialFilterConfig('', EFFECTS, storage), custom());
    assert.deepEqual(resolveInitialFilterConfig('?dev&magenta', EFFECTS, storage), custom());
    // ?pp= / ?screen= / ?obj= -> URL config, saved one untouched.
    assert.deepEqual(resolveInitialFilterConfig('?pp=vhs', EFFECTS, storage), { ...createDefaultFilterConfig(), screen: 'vhs' });
    const objOnly = resolveInitialFilterConfig('?obj=floors:chrome', EFFECTS, storage);
    assert.equal(objOnly.screen, NONE_EFFECT);
    assert.equal(objOnly.objects.floors, 'chrome');
    assert.equal(objOnly.objects.walls, NONE_EFFECT, 'URL config does not inherit saved per-object filters');
    assert.deepEqual(resolveInitialFilterConfig('?screen=crt&obj=walls:bogus', EFFECTS, storage).objects.walls, NONE_EFFECT);
    assert.equal(counts.set, setsAfterSave, 'resolving the initial config never writes');
    assert.deepEqual(loadFilterConfigPreference(EFFECTS, storage), custom(), 'saved filters survive a URL-driven load');
    // Nothing saved and no URL -> vanilla.
    assert.deepEqual(resolveInitialFilterConfig('', EFFECTS, createMemoryPreferenceStorage()), createDefaultFilterConfig());
  });
});

describe('Water / Liquid Realtime PBR preference', () => {
  it('stores OFF explicitly (so a manual OFF inside a PBR pack survives) and round-trips', () => {
    const s = createMemoryPreferenceStorage();
    assert.equal(loadWaterPbrPreference(s), null);
    assert.equal(saveWaterPbrPreference(true, s), true);
    assert.equal(loadWaterPbrPreference(s), true);
    assert.equal(saveWaterPbrPreference(false, s), true);
    assert.equal(loadWaterPbrPreference(s), false, 'explicit false, not "no preference"');
    assert.deepEqual(JSON.parse(s.getItem(WATER_PBR_STORAGE_KEY)!), { v: 1, enabled: false });
    // Legacy payload shape and garbage.
    s.setItem(WATER_PBR_STORAGE_KEY, JSON.stringify({ enabled: true }));
    assert.equal(loadWaterPbrPreference(s), true);
    s.setItem(WATER_PBR_STORAGE_KEY, JSON.stringify({ enabled: 'yes' }));
    assert.equal(loadWaterPbrPreference(s), null);
  });

  it('applies ?waterPbr= over the saved state, and null means "follow the Render Pack default"', () => {
    assert.equal(resolveWaterPbrOverride('?waterPbr=1', false), true);
    assert.equal(resolveWaterPbrOverride('?waterPbr=0', true), false);
    assert.equal(resolveWaterPbrOverride('?waterPbr=maybe', true), true, 'unparseable flag falls through to saved');
    assert.equal(resolveWaterPbrOverride('', true), true);
    assert.equal(resolveWaterPbrOverride('', false), false);
    assert.equal(resolveWaterPbrOverride('', null), null);

    const { storage, counts } = countingStorage();
    saveWaterPbrPreference(true, storage);
    const sets = counts.set;
    assert.equal(resolveInitialWaterPbrPreference('', storage), true);
    assert.equal(resolveInitialWaterPbrPreference('?waterPbr=off', storage), false);
    assert.equal(resolveInitialWaterPbrPreference('', createMemoryPreferenceStorage()), false, 'default OFF');
    assert.equal(counts.set, sets, 'startup resolution never writes');
    // The pre-existing JSON-string resolver keeps its semantics.
    assert.equal(resolveInitialWaterPbr('', storage.getItem(WATER_PBR_STORAGE_KEY)), true);
    assert.equal(resolveInitialWaterPbr('?waterPbr=0', storage.getItem(WATER_PBR_STORAGE_KEY)), false);
  });
});

// ---- 8. Minimal DOM for the two web UIs -----------------------------------

class FakeClassList {
  private set = new Set<string>();
  add(...t: string[]) { for (const x of t) this.set.add(x); }
  remove(...t: string[]) { for (const x of t) this.set.delete(x); }
  toggle(t: string, force?: boolean) {
    const on = force === undefined ? !this.set.has(t) : force;
    if (on) this.set.add(t); else this.set.delete(t);
    return on;
  }
  contains(t: string) { return this.set.has(t); }
}

class FakeElement {
  id = '';
  className = '';
  classList = new FakeClassList();
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attributes = new Map<string, string>();
  children: FakeElement[] = [];
  parentNode: FakeElement | null = null;
  listeners = new Map<string, Array<(e: any) => void>>();
  hidden = false;
  disabled = false;
  checked = false;
  value = '';
  min = ''; max = ''; step = ''; type = ''; htmlFor = ''; title = '';
  private _text = '';
  rect = { left: 820, right: 920, top: 6, bottom: 34, width: 100, height: 28 };
  constructor(public tagName: string, private doc: FakeDocument) { this.tagName = tagName.toUpperCase(); }
  get textContent(): string { return this.children.length ? this._text + this.children.map((c) => c.textContent).join('') : this._text; }
  set textContent(v: string) { this.children = []; this._text = v; }
  get options(): FakeElement[] { return this.children.filter((c) => c.tagName === 'OPTION'); }
  setAttribute(k: string, v: string) { this.attributes.set(k, v); if (k === 'id') this.id = v; }
  getAttribute(k: string) { return this.attributes.get(k) ?? null; }
  appendChild(c: FakeElement) { return this.insertBefore(c, null); }
  insertBefore(c: FakeElement, ref: FakeElement | null) {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    const i = ref ? this.children.indexOf(ref) : -1;
    if (i >= 0) this.children.splice(i, 0, c); else this.children.push(c);
    return c;
  }
  removeChild(c: FakeElement) { const i = this.children.indexOf(c); if (i >= 0) { this.children.splice(i, 1); c.parentNode = null; } return c; }
  replaceChildren(...nodes: FakeElement[]) { for (const c of [...this.children]) this.removeChild(c); for (const n of nodes) this.appendChild(n); }
  contains(o: FakeElement | null): boolean { return o === this || this.children.some((c) => c.contains(o)); }
  matches(sel: string): boolean {
    if (sel.startsWith('#')) return this.id === sel.slice(1);
    if (sel.startsWith('.')) return this.className.split(/\s+/).includes(sel.slice(1));
    return this.tagName === sel.toUpperCase();
  }
  closest(sel: string): FakeElement | null { for (let n: FakeElement | null = this; n; n = n.parentNode) if (n.matches(sel)) return n; return null; }
  querySelector(sel: string): FakeElement | null {
    for (const c of this.children) { if (c.matches(sel)) return c; const f = c.querySelector(sel); if (f) return f; }
    return null;
  }
  getBoundingClientRect() { return this.rect; }
  addEventListener(t: string, fn: (e: any) => void) { const l = this.listeners.get(t) ?? []; l.push(fn); this.listeners.set(t, l); }
  removeEventListener(t: string, fn: (e: any) => void) { this.listeners.set(t, (this.listeners.get(t) ?? []).filter((f) => f !== fn)); }
  focus() { this.doc.activeElement = this; }
  blur() { if (this.doc.activeElement === this) this.doc.activeElement = null; }
  dispatch(type: string, init: Record<string, unknown> = {}) {
    const ev = { type, target: this, detail: 0, stopped: false, defaultPrevented: false,
      stopPropagation() { this.stopped = true; }, stopImmediatePropagation() { this.stopped = true; }, preventDefault() { this.defaultPrevented = true; }, ...init };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
    return ev;
  }
}

class FakeDocument {
  body: FakeElement;
  activeElement: FakeElement | null = null;
  pointerLockElement: FakeElement | null = null;
  listeners = new Map<string, Array<(e: any) => void>>();
  constructor() { this.body = new FakeElement('body', this); }
  createElement(tag: string) { return new FakeElement(tag, this); }
  createTextNode(text: string) { const t = new FakeElement('#text', this); t.textContent = text; return t; }
  querySelector(sel: string) { return this.body.querySelector(sel); }
  addEventListener(t: string, fn: (e: any) => void) { const l = this.listeners.get(t) ?? []; l.push(fn); this.listeners.set(t, l); }
  removeEventListener(t: string, fn: (e: any) => void) { this.listeners.set(t, (this.listeners.get(t) ?? []).filter((f) => f !== fn)); }
  exitPointerLock() { this.pointerLockElement = null; }
}

class FakeWindow {
  innerWidth = 960; innerHeight = 600;
  listeners = new Map<string, Array<(e: any) => void>>();
  addEventListener(t: string, fn: (e: any) => void) { const l = this.listeners.get(t) ?? []; l.push(fn); this.listeners.set(t, l); }
  removeEventListener(t: string, fn: (e: any) => void) { this.listeners.set(t, (this.listeners.get(t) ?? []).filter((f) => f !== fn)); }
}

function pageWithToolbar() {
  const doc = new FakeDocument();
  const toolbar = doc.createElement('div'); toolbar.id = 'toolbar';
  const btn = doc.createElement('button'); btn.id = 'controls-btn';
  toolbar.appendChild(btn);
  doc.body.appendChild(toolbar);
  const canvas = doc.createElement('canvas'); canvas.id = 'screen';
  doc.body.appendChild(canvas);
  return { doc, win: new FakeWindow(), canvas, toolbar };
}

/** render-pack-ui reads the page URL at wire time; Node has no `location` / `history`. */
async function withPageGlobals<T>(search: string, fn: () => T | Promise<T>): Promise<T> {
  const g = globalThis as Record<string, unknown>;
  const saved = { location: g.location, history: g.history };
  g.location = { search, pathname: '/index.html' };
  g.history = { replaceState() {} };
  try { return await fn(); } finally { g.location = saved.location; g.history = saved.history; }
}

// ---- 9. game.ts-equivalent Controls wiring --------------------------------

/** Mirrors game.ts: restore ControlsPrefs into the engine BEFORE the Menu and
 *  the Controls panel exist, gate persistence behind `prefsReady`, and persist
 *  on every explicit setter (panel, Options slider, Reset). */
function bootControls(storage: PreferenceStorage) {
  const { doc, win, canvas } = pageWithToolbar();
  const mouse = new MouseControls();
  const input = new InputState();
  let autoAim = true;
  let crosshair = false;
  let prefsReady = false;
  let ui: ReturnType<typeof wireControlsUI> | null = null;

  const current = (): ControlsPrefs => ({
    alwaysRun: input.alwaysRun, mouseSens: mouse.sensitivity, mouseMove: mouse.mouseMove,
    verticalLook: mouse.verticalLook, invertMouseY: mouse.invertY, autoAim, crosshair,
  });
  const apply = (p: ControlsPrefs): void => {
    input.setAlwaysRun(p.alwaysRun);
    mouse.setSensitivity(p.mouseSens);
    if (p.verticalLook) mouse.setVerticalLook(true); else mouse.setMouseMove(p.mouseMove);
    mouse.setInvertY(p.invertMouseY);
    autoAim = p.autoAim;
    crosshair = p.crosshair;
  };
  const persist = (): void => { if (prefsReady) saveControlsPrefs(current(), storage); };

  const prefs = loadControlsPrefs(storage);
  apply(prefs);
  const menu = new Menu({
    newGame: () => {},
    setMouseSens: (v) => { mouse.setSensitivity(v); ui?.sync(); persist(); },
  }, { ...loadOptions(storage), mouseSens: prefs.mouseSens });
  ui = wireControlsUI(canvas as unknown as HTMLCanvasElement, {
    getState: current,
    setAlwaysRun: (on) => { input.setAlwaysRun(on); ui?.sync(); persist(); },
    setMouseSens: (v) => { mouse.setSensitivity(v); menu.syncMouseSens(mouse.sensitivity); ui?.sync(); persist(); },
    setMouseMove: (on) => { mouse.setMouseMove(on); ui?.sync(); persist(); },
    setVerticalLook: (on) => { mouse.setVerticalLook(on); ui?.sync(); persist(); },
    setInvertMouseY: (on) => { mouse.setInvertY(on); ui?.sync(); persist(); },
    setAutoAim: (on) => { autoAim = on; ui?.sync(); persist(); },
    setCrosshair: (on) => { crosshair = on; ui?.sync(); persist(); },
    resetDefaults: () => { apply({ ...DEFAULT_CONTROLS_PREFS }); menu.syncMouseSens(mouse.sensitivity); ui?.sync(); persist(); },
  }, { document: doc as unknown as Document, window: win as unknown as Window });
  prefsReady = true;

  const q = (sel: string): FakeElement => doc.querySelector(sel)!;
  return { doc, mouse, input, menu, ui, current, q, getAutoAim: () => autoAim, getCrosshair: () => crosshair };
}

function openOptionsMouseSlider(menu: Menu): void {
  menu.open();
  menu.key('ArrowDown'); // Options
  menu.key('Enter');
  menu.key('ArrowDown'); // Messages
  menu.key('ArrowDown'); // Detail
  menu.key('ArrowDown'); // Screen Size
  menu.key('ArrowDown'); // Mouse Sens
}

describe('Controls panel <-> in-game Options <-> localStorage (game.ts wiring)', () => {
  it('boots with vanilla defaults on a fresh profile and writes nothing during boot', () => {
    const { storage, counts } = countingStorage();
    const h = bootControls(storage);
    assert.equal(counts.set, 0, 'page load must not write preferences');
    assert.deepEqual(h.current(), DEFAULT_CONTROLS_PREFS);
    assert.equal(h.menu.mouseSensitivity, MOUSE_SENS_DEFAULT);
    assert.equal(h.q('#ctrl-mouse-sens').value, String(MOUSE_SENS_DEFAULT));
    assert.equal(h.q('#ctrl-reset').disabled, true);
    h.ui.destroy();
  });

  it('restores every saved control into the engine, the Options slider and every DOM control on load (no write-back)', () => {
    const { storage, counts } = countingStorage();
    saveControlsPrefs(CUSTOM_CONTROLS, storage);
    const setsBefore = counts.set;
    const h = bootControls(storage);
    assert.equal(counts.set, setsBefore, 'restoring must not echo values back into storage');

    // Engine state.
    assert.equal(h.mouse.sensitivity, 16);
    assert.equal(h.mouse.mouseMove, false);
    assert.equal(h.mouse.verticalLook, true);
    assert.equal(h.mouse.invertY, true);
    assert.equal(h.input.alwaysRun, true);
    assert.equal(h.getAutoAim(), false);
    assert.equal(h.getCrosshair(), true);
    assert.deepEqual(h.current(), CUSTOM_CONTROLS);
    // In-game Options slider (single source of truth with the panel).
    assert.equal(h.menu.mouseSensitivity, 16);
    // DOM controls + readouts.
    assert.equal(h.q('#ctrl-mouse-sens').value, '16');
    assert.equal(h.q('#ctrl-mouse-sens-val').textContent, mouseSensitivityDisplay(16));
    assert.equal(h.q('#ctrl-always-run').checked, true);
    assert.equal(h.q('#ctrl-mouse-move').checked, false);
    assert.equal(h.q('#ctrl-vertical-look').checked, true);
    assert.equal(h.q('#ctrl-invert-y').checked, true);
    assert.equal(h.q('#ctrl-invert-y').disabled, false);
    assert.equal(h.q('#ctrl-auto-aim').checked, false);
    assert.equal(h.q('#ctrl-crosshair').checked, true);
    assert.equal(h.q('#ctrl-reset').disabled, false);
    assert.equal(h.ui.button.dataset.custom, 'true');
    h.ui.destroy();
  });

  it('survives corrupt storage on boot (defaults, no throw) and keeps working', () => {
    const storage = createMemoryPreferenceStorage({ [CONTROLS_STORAGE_KEY]: '{"mouseSens":"x",' });
    const h = bootControls(storage);
    assert.deepEqual(h.current(), DEFAULT_CONTROLS_PREFS);
    h.q('#ctrl-crosshair').checked = true;
    h.q('#ctrl-crosshair').dispatch('change');
    assert.equal(loadControlsPrefs(storage).crosshair, true, 'the corrupt record is replaced by a valid one');
    h.ui.destroy();
  });

  it('persists each panel control the moment the user changes it', () => {
    const storage = createMemoryPreferenceStorage();
    const h = bootControls(storage);
    const toggle = (id: string, on: boolean): void => { h.q(id).checked = on; h.q(id).dispatch('change'); };

    toggle('#ctrl-always-run', true);
    assert.equal(loadControlsPrefs(storage).alwaysRun, true);
    toggle('#ctrl-vertical-look', true);
    assert.deepEqual([loadControlsPrefs(storage).verticalLook, loadControlsPrefs(storage).mouseMove], [true, false]);
    toggle('#ctrl-invert-y', true);
    assert.equal(loadControlsPrefs(storage).invertMouseY, true);
    toggle('#ctrl-auto-aim', false);
    assert.equal(loadControlsPrefs(storage).autoAim, false);
    toggle('#ctrl-crosshair', true);
    assert.equal(loadControlsPrefs(storage).crosshair, true);
    toggle('#ctrl-mouse-move', true);
    assert.deepEqual([loadControlsPrefs(storage).verticalLook, loadControlsPrefs(storage).mouseMove], [false, true]);
    toggle('#ctrl-mouse-move', false);
    assert.deepEqual([loadControlsPrefs(storage).verticalLook, loadControlsPrefs(storage).mouseMove], [false, false]);

    // A second boot from the same storage reproduces the exact state.
    const h2 = bootControls(storage);
    assert.deepEqual(h2.current(), h.current());
    h.ui.destroy(); h2.ui.destroy();
  });

  it('keeps mouse sensitivity as one bidirectionally synced, persisted value (panel slider <-> Options slider)', () => {
    const storage = createMemoryPreferenceStorage();
    const h = bootControls(storage);
    const slider = h.q('#ctrl-mouse-sens');

    // Panel slider -> engine + Options menu + storage.
    slider.value = '20';
    slider.dispatch('input');
    assert.equal(h.mouse.sensitivity, 20);
    assert.equal(h.menu.mouseSensitivity, 20);
    assert.equal(loadControlsPrefs(storage).mouseSens, 20);
    assert.equal(h.q('#ctrl-mouse-sens-val').textContent, '10.0×');

    // Options menu slider -> engine + panel + storage.
    openOptionsMouseSlider(h.menu);
    for (let i = 0; i < 5; i++) h.menu.key('ArrowLeft');
    assert.equal(h.mouse.sensitivity, 15);
    assert.equal(slider.value, '15');
    assert.equal(loadControlsPrefs(storage).mouseSens, 15);
    assert.equal(h.q('#ctrl-mouse-sens-val').textContent, mouseSensitivityDisplay(15));
    h.menu.close();

    // Out-of-range DOM input is clamped before it is applied or saved.
    slider.value = '999';
    slider.dispatch('input');
    assert.equal(h.mouse.sensitivity, MOUSE_SENS_MAX);
    assert.equal(loadControlsPrefs(storage).mouseSens, MOUSE_SENS_MAX);

    // Reload: the saved sensitivity seeds the engine, the Options slider and the panel at once.
    const h2 = bootControls(storage);
    assert.equal(h2.mouse.sensitivity, MOUSE_SENS_MAX);
    assert.equal(h2.menu.mouseSensitivity, MOUSE_SENS_MAX);
    assert.equal(h2.q('#ctrl-mouse-sens').value, String(MOUSE_SENS_MAX));
    h.ui.destroy(); h2.ui.destroy();
  });

  it('Reset persists the defaults so a refresh does not resurrect the old settings', () => {
    const storage = createMemoryPreferenceStorage();
    saveControlsPrefs(CUSTOM_CONTROLS, storage);
    const h = bootControls(storage);
    assert.deepEqual(h.current(), CUSTOM_CONTROLS);

    h.q('#ctrl-reset').dispatch('click', { detail: 1 });
    assert.deepEqual(h.current(), DEFAULT_CONTROLS_PREFS);
    assert.equal(h.menu.mouseSensitivity, MOUSE_SENS_DEFAULT);
    assert.deepEqual(loadControlsPrefs(storage), DEFAULT_CONTROLS_PREFS, 'defaults are written, not merely applied');
    assert.equal(h.q('#ctrl-reset').disabled, true);

    const h2 = bootControls(storage);
    assert.deepEqual(h2.current(), DEFAULT_CONTROLS_PREFS);
    assert.equal(h2.q('#ctrl-crosshair').checked, false);
    assert.equal(h2.q('#ctrl-vertical-look').checked, false);
    assert.equal(h2.q('#ctrl-mouse-move').checked, true);
    h.ui.destroy(); h2.ui.destroy();
  });

  it('keeps working (in-memory only) when storage throws', () => {
    const h = bootControls(throwingStorage('QuotaExceededError'));
    assert.deepEqual(h.current(), DEFAULT_CONTROLS_PREFS);
    h.q('#ctrl-crosshair').checked = true;
    assert.doesNotThrow(() => h.q('#ctrl-crosshair').dispatch('change'));
    assert.equal(h.getCrosshair(), true);
    h.q('#ctrl-mouse-sens').value = '3';
    assert.doesNotThrow(() => h.q('#ctrl-mouse-sens').dispatch('input'));
    assert.equal(h.mouse.sensitivity, 3);
    h.ui.destroy();
  });
});

// ---- 10. Render Pack selector persistence ---------------------------------

/** Minimal RenderPackControl over the real registry that records select() calls. */
function fakePackControl() {
  const registry = createDefaultRenderPackRegistry();
  const listeners = new Set<(s: RenderPackState) => void>();
  const selects: Array<{ id: string; opts: { waterPbrOverride?: boolean } | undefined }> = [];
  const ctl = {
    registry,
    activeId: RETRO_PACK_ID,
    activePack: registry.get(RETRO_PACK_ID)!,
    pendingId: null as string | null,
    status: 'ready' as RenderPackState['status'],
    error: null as string | null,
    selects,
    list: (o?: { includeHidden?: boolean }) => registry.list(o),
    async select(id: string, opts?: { waterPbrOverride?: boolean }) {
      selects.push({ id, opts });
      const pack = registry.find(id);
      if (!pack) return false;
      ctl.activeId = pack.id;
      ctl.activePack = pack;
      for (const l of listeners) l({ activeId: ctl.activeId, activePack: ctl.activePack, pendingId: null, status: 'ready', error: null });
      return true;
    },
    async cycle() { return true; },
    onChange(l: (s: RenderPackState) => void) { listeners.add(l); return () => { listeners.delete(l); }; },
  };
  return ctl as typeof ctl & RenderPackControl;
}

const tick = (): Promise<void> => new Promise((r) => setTimeout(r, 0));

describe('Render Pack selector persistence (#render-pack)', () => {
  it('restores the saved pack on load with the saved Water PBR state as the override, writing nothing', async () => {
    await withPageGlobals('', async () => {
      const { storage, counts } = countingStorage();
      saveRenderPackPref(RETRO_PBR_PACK_ID, storage);
      saveWaterPbrPreference(false, storage); // manual OFF inside a PBR pack
      const sets = counts.set;
      const { doc, canvas } = pageWithToolbar();
      const packs = fakePackControl();
      const userSelects: string[] = [];
      const sel = wireRenderPackSelector(canvas as unknown as HTMLCanvasElement, packs, undefined, {
        document: doc as unknown as Document, storage, onUserSelect: (id) => userSelects.push(id),
      });
      await tick();
      assert.deepEqual(packs.selects, [{ id: RETRO_PBR_PACK_ID, opts: { waterPbrOverride: false } }]);
      assert.equal(packs.activeId, RETRO_PBR_PACK_ID);
      assert.equal((sel as unknown as FakeElement).value, RETRO_PBR_PACK_ID, 'dropdown reflects the restored pack');
      assert.equal(counts.set, sets, 'startup restore never writes');
      assert.deepEqual(userSelects, [], 'startup restore is not a user selection');
    });
  });

  it('uses the pack default for Water PBR when nothing is saved, and honours ?waterPbr= over the saved state', async () => {
    await withPageGlobals('', async () => {
      const storage = createMemoryPreferenceStorage();
      saveRenderPackPref(RETRO_UPSCALED_PBR_PACK_ID, storage);
      const packs = fakePackControl();
      wireRenderPackSelector(pageWithToolbar().canvas as unknown as HTMLCanvasElement, packs, undefined, { document: pageWithToolbar().doc as unknown as Document, storage });
      await tick();
      assert.deepEqual(packs.selects, [{ id: RETRO_UPSCALED_PBR_PACK_ID, opts: undefined }]);
    });
    await withPageGlobals('?waterPbr=1', async () => {
      const storage = createMemoryPreferenceStorage();
      saveRenderPackPref(RETRO_UPSCALE_PACK_ID, storage);
      saveWaterPbrPreference(false, storage);
      const packs = fakePackControl();
      const { doc, canvas } = pageWithToolbar();
      wireRenderPackSelector(canvas as unknown as HTMLCanvasElement, packs, undefined, { document: doc as unknown as Document, storage });
      await tick();
      assert.deepEqual(packs.selects, [{ id: RETRO_UPSCALE_PACK_ID, opts: { waterPbrOverride: true } }]);
      assert.equal(loadWaterPbrPreference(storage), false, 'the URL flag is not written back');
    });
  });

  it('lets an explicit ?pack= win over the saved pack for that load and ignores unregistered saved ids', async () => {
    await withPageGlobals('?pack=retro', async () => {
      const storage = createMemoryPreferenceStorage();
      saveRenderPackPref(RETRO_PBR_PACK_ID, storage);
      const packs = fakePackControl();
      const { doc, canvas } = pageWithToolbar();
      wireRenderPackSelector(canvas as unknown as HTMLCanvasElement, packs, undefined, { document: doc as unknown as Document, storage });
      await tick();
      assert.deepEqual(packs.selects, [], 'retro is already active: nothing to switch');
      assert.equal(packs.activeId, RETRO_PACK_ID);
      assert.equal(loadRenderPackPref(storage), RETRO_PBR_PACK_ID, 'saved preference untouched by the URL');
    });
    await withPageGlobals('?pack=retro-upscale', async () => {
      const storage = createMemoryPreferenceStorage();
      saveRenderPackPref(RETRO_PBR_PACK_ID, storage);
      const packs = fakePackControl();
      const { doc, canvas } = pageWithToolbar();
      wireRenderPackSelector(canvas as unknown as HTMLCanvasElement, packs, undefined, { document: doc as unknown as Document, storage });
      await tick();
      assert.equal(packs.activeId, RETRO_UPSCALE_PACK_ID);
      assert.equal(loadRenderPackPref(storage), RETRO_PBR_PACK_ID);
    });
    await withPageGlobals('', async () => {
      const storage = createMemoryPreferenceStorage({ [RENDER_PACK_STORAGE_KEY]: JSON.stringify({ v: 1, id: 'christmas-snow-2025' }) });
      const packs = fakePackControl();
      const { doc, canvas } = pageWithToolbar();
      assert.doesNotThrow(() => wireRenderPackSelector(canvas as unknown as HTMLCanvasElement, packs, undefined, { document: doc as unknown as Document, storage }));
      await tick();
      assert.deepEqual(packs.selects, [], 'unknown saved pack falls back to retro silently');
      assert.equal(packs.activeId, RETRO_PACK_ID);
    });
  });

  it('persists a user pick (and reports it) but never programmatic switches, and tolerates missing storage', async () => {
    await withPageGlobals('', async () => {
      const storage = createMemoryPreferenceStorage();
      const packs = fakePackControl();
      const { doc, canvas } = pageWithToolbar();
      const userSelects: string[] = [];
      const sel = wireRenderPackSelector(canvas as unknown as HTMLCanvasElement, packs, undefined, {
        document: doc as unknown as Document, storage, onUserSelect: (id) => userSelects.push(id),
      }) as unknown as FakeElement;
      await tick();
      assert.equal(loadRenderPackPref(storage), null);

      // Programmatic switch (console/API/startup) -> not a preference.
      await packs.select(RETRO_UPSCALE_PACK_ID);
      assert.equal(loadRenderPackPref(storage), null);
      assert.deepEqual(userSelects, []);

      // User picks from the dropdown -> persisted + reported.
      sel.value = RETRO_PBR_PACK_ID;
      sel.dispatch('change');
      await tick();
      assert.equal(loadRenderPackPref(storage), RETRO_PBR_PACK_ID);
      assert.deepEqual(userSelects, [RETRO_PBR_PACK_ID]);

      // Picking Retro again is remembered as Retro (so a stale PBR choice does not come back).
      sel.value = RETRO_PACK_ID;
      sel.dispatch('change');
      await tick();
      assert.equal(loadRenderPackPref(storage), RETRO_PACK_ID);
    });
    await withPageGlobals('', async () => {
      const packs = fakePackControl();
      const { doc, canvas } = pageWithToolbar();
      const sel = wireRenderPackSelector(canvas as unknown as HTMLCanvasElement, packs, undefined, { document: doc as unknown as Document, storage: null }) as unknown as FakeElement;
      sel.value = RETRO_PBR_PACK_ID;
      assert.doesNotThrow(() => sel.dispatch('change'));
      await tick();
      assert.equal(packs.activeId, RETRO_PBR_PACK_ID);
    });
    await withPageGlobals('', async () => {
      const packs = fakePackControl();
      const { doc, canvas } = pageWithToolbar();
      const sel = wireRenderPackSelector(canvas as unknown as HTMLCanvasElement, packs, undefined, { document: doc as unknown as Document, storage: throwingStorage('SecurityError') }) as unknown as FakeElement;
      sel.value = RETRO_PBR_PACK_ID;
      assert.doesNotThrow(() => sel.dispatch('change'));
      await tick();
      assert.equal(packs.activeId, RETRO_PBR_PACK_ID);
    });
  });
});

// ---- 11. Touch controls preferences (webgpu-doom:touch:v1) -----------------

describe('Touch controls preferences', () => {
  it('round-trips mode, opacity, and leftHanded with clamping & corrupt-JSON recovery', () => {
    const storage = createMemoryPreferenceStorage();
    assert.deepEqual(loadTouchPrefs(storage), DEFAULT_TOUCH_PREFS);
    assert.equal(isDefaultTouchPrefs(DEFAULT_TOUCH_PREFS), true);

    const custom: TouchPrefs = { mode: 'on', opacity: 0.85, leftHanded: true };
    assert.equal(isDefaultTouchPrefs(custom), false);
    assert.equal(saveTouchPrefs(custom, storage), true);
    assert.deepEqual(loadTouchPrefs(storage), custom);

    // Clamping & bad fields fall back cleanly per field.
    assert.deepEqual(
      sanitizeTouchPrefs({ mode: 'bogus', opacity: 99, leftHanded: 'yes' }),
      { mode: 'auto', opacity: 1.0, leftHanded: false },
    );
    assert.deepEqual(
      sanitizeTouchPrefs({ mode: 'off', opacity: 0.01, leftHanded: true }),
      { mode: 'off', opacity: 0.25, leftHanded: true },
    );
    assert.deepEqual(sanitizeTouchPrefs(null), DEFAULT_TOUCH_PREFS);

    storage.setItem(TOUCH_STORAGE_KEY, '{not-json');
    assert.deepEqual(loadTouchPrefs(storage), DEFAULT_TOUCH_PREFS);
  });

  it('parses ?touch= URL overrides cleanly without colliding with stored values', () => {
    assert.equal(parseTouchModeFromSearch(''), null);
    assert.equal(parseTouchModeFromSearch('?pack=retro'), null);
    assert.equal(parseTouchModeFromSearch('?touch'), 'on');
    assert.equal(parseTouchModeFromSearch('?touch='), 'on');
    assert.equal(parseTouchModeFromSearch('?touch=on'), 'on');
    assert.equal(parseTouchModeFromSearch('?touch=1'), 'on');
    assert.equal(parseTouchModeFromSearch('?touch=true'), 'on');
    assert.equal(parseTouchModeFromSearch('?touch=off'), 'off');
    assert.equal(parseTouchModeFromSearch('?touch=0'), 'off');
    assert.equal(parseTouchModeFromSearch('?touch=false'), 'off');
    assert.equal(parseTouchModeFromSearch('?touch=auto'), 'auto');
    assert.equal(parseTouchModeFromSearch('?touch=invalid'), null);
  });
});

// ---- 12. Renderer mode preference (webgpu-doom:renderer:v1) ----------------

describe('Renderer mode preference (Auto / WebGPU / WebGL)', () => {
  it('defaults to "auto" and exposes the exact canonical mode list', () => {
    assert.equal(DEFAULT_RENDERER_MODE, 'auto');
    assert.deepEqual(RENDERER_MODES, ['auto', 'webgpu', 'webgl']);
    assert.equal(loadRendererModePref(createMemoryPreferenceStorage()), 'auto');
  });

  it('round-trips every valid mode as a versioned JSON payload', () => {
    const s = createMemoryPreferenceStorage();
    for (const mode of RENDERER_MODES) {
      assert.equal(saveRendererModePref(mode, s), true);
      assert.equal(loadRendererModePref(s), mode);
      const raw = JSON.parse(s.getItem(RENDERER_STORAGE_KEY)!) as Record<string, unknown>;
      assert.deepEqual(raw, { v: 1, mode });
    }
  });

  it('parses case-insensitive tokens and accepts webgl2 as an alias for webgl', () => {
    assert.equal(parseRendererMode('auto'), 'auto');
    assert.equal(parseRendererMode('  WebGPU '), 'webgpu');
    assert.equal(parseRendererMode('WebGL'), 'webgl');
    assert.equal(parseRendererMode('WEBGL2'), 'webgl');
    assert.equal(parseRendererMode({ v: 1, mode: 'webgl2' }), 'webgl');
    assert.equal(sanitizeRendererMode({ mode: 'WEBGPU' }), 'webgpu');
  });

  it('rejects malformed or unknown values cleanly and falls back to auto', () => {
    const s = createMemoryPreferenceStorage();
    for (const bad of ['', '   ', 'vulkan', 'canvas2d', 'webgl1', 42, null, undefined, [], { mode: 'invalid' }]) {
      assert.equal(parseRendererMode(bad), null, `parseRendererMode(${JSON.stringify(bad)})`);
      assert.equal(sanitizeRendererMode(bad), 'auto', `sanitizeRendererMode(${JSON.stringify(bad)})`);
    }
    assert.equal(saveRendererModePref('vulkan' as RendererMode, s), false);
    assert.equal(s.getItem(RENDERER_STORAGE_KEY), null);
  });
});
