import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { EFFECTS } from '../src/effects/index.js';
import type { PostEffectInfo, PostProcessControl } from '../src/renderer.js';
import { wirePostProcessToolbar } from '../src/postprocess-toolbar.js';
import {
  SURF_FLOOR, SURF_CEILING, SURF_WALL_SOLID, SURF_LIQUID_BIT,
  SPC_DAMAGE, SPC_DOOR, SPC_SWITCH,
  isLiquidFlat, packSurface,
} from '../src/surfaceid.js';
import {
  NONE_EFFECT, CUSTOM_EFFECT,
  CATEGORY_MASK_ALL, ALL_OBJECT_CATEGORIES_MASK, FILTER_FLAG_ALLOW_OVERLAY,
  OBJECT_CATEGORIES, categoryDefOf,
  createDefaultFilterConfig, sanitizeFilterConfig,
  isScreenEffect, isSurfaceEffect, getScreenEffects, getSurfaceEffects,
  setScreenFilter, setObjectFilter, applyAllObjectsFilter, applySingleEffect,
  summarizeObjectsFilter, countActiveObjectFilters, countActiveFilters,
  hasAnyActiveFilter, primaryEffectName,
  hasFilterUrlParams, parseFilterConfigFromSearch, writeFilterConfigToParams,
  serializeFilterConfigToJson, parseFilterConfigFromJson,
  planFilterPasses,
} from '../src/filter-config.js';

const EFFECT_INFOS: PostEffectInfo[] = EFFECTS.map((e) => ({
  name: e.name,
  scope: e.scope,
  defaultOnOverlay: e.defaultOnOverlay,
  author: e.author,
  authorUrl: e.authorUrl,
  src: e.src,
  license: e.license,
  licenseUrl: e.licenseUrl,
  hidden: e.hidden,
}));

describe('effect registry classification', () => {
  it('classifies every non-none effect as screen or surface with dual WGSL + GLSL shaders', () => {
    assert.equal(EFFECTS[0].name, NONE_EFFECT);
    for (const e of EFFECTS) {
      assert.equal(typeof e.wgsl, 'string', `${e.name} missing WGSL`);
      assert.ok(e.wgsl.includes('mainImage'), `${e.name} WGSL missing mainImage`);
      assert.equal(typeof e.glsl, 'string', `${e.name} missing GLSL`);
      assert.ok(e.glsl!.includes('mainImage'), `${e.name} GLSL missing mainImage`);
      if (e.name !== NONE_EFFECT) {
        assert.ok(
          e.scope === 'screen' || e.scope === 'surface',
          `effect "${e.name}" must specify scope: 'screen' | 'surface'`,
        );
      }
    }
  });

  it('partitions visible screen and surface dropdown lists cleanly with no overlap', () => {
    const screen = getScreenEffects(EFFECT_INFOS);
    const surface = getSurfaceEffects(EFFECT_INFOS);
    assert.equal(screen[0].name, NONE_EFFECT);
    assert.equal(surface[0].name, NONE_EFFECT);

    const screenNames = new Set(screen.slice(1).map((e) => e.name));
    const surfaceNames = new Set(surface.slice(1).map((e) => e.name));

    // Spot-check canonical classifications.
    assert.ok(screenNames.has('crt'));
    assert.ok(screenNames.has('MattiasCRT'));
    assert.ok(screenNames.has('vhs'));
    assert.ok(screenNames.has('depth of field'));
    assert.ok(surfaceNames.has('matrix'));
    assert.ok(surfaceNames.has('crosshatch'));
    assert.ok(surfaceNames.has('chrome'));
    assert.ok(surfaceNames.has('materials'));
    assert.ok(surfaceNames.has('blueprint'));
    assert.ok(surfaceNames.has('1-bit'));

    // Zero overlap between screen and surface lists.
    for (const n of screenNames) {
      assert.ok(!surfaceNames.has(n), `"${n}" must not appear in both screen and surface lists`);
    }
    // Hidden test effect stays out of both dropdowns.
    assert.ok(!screenNames.has('chtest'));
    assert.ok(!surfaceNames.has('chtest'));

    const visibleNonNone = EFFECT_INFOS.filter((e) => !e.hidden && e.name !== NONE_EFFECT);
    assert.equal(screenNames.size + surfaceNames.size, visibleNonNone.length);
  });

  it('distinguishes screen vs surface helper predicates', () => {
    const crt = EFFECT_INFOS.find((e) => e.name === 'crt')!;
    const matrix = EFFECT_INFOS.find((e) => e.name === 'matrix')!;
    const none = EFFECT_INFOS.find((e) => e.name === NONE_EFFECT)!;
    assert.equal(isScreenEffect(crt), true);
    assert.equal(isSurfaceEffect(crt), false);
    assert.equal(isScreenEffect(matrix), false);
    assert.equal(isSurfaceEffect(matrix), true);
    assert.equal(isScreenEffect(none), false);
    assert.equal(isSurfaceEffect(none), false);
  });
});

describe('surfaceid liquid flat classification & packing', () => {
  it('identifies DOOM / DOOM II liquid flats accurately', () => {
    for (const name of ['NUKAGE1', 'NUKAGE2', 'NUKAGE3', 'nukage3', 'FWATER1', 'FWATER4', 'SWATER2', 'LAVA1', 'LAVA4', 'BLOOD1', 'BLOOD3', 'SLIME01', 'SLIME09', 'SLIME12']) {
      assert.equal(isLiquidFlat(name), true, `expected ${name} to be liquid`);
    }
    for (const name of ['FLOOR4_8', 'CEIL5_1', 'F_SKY1', 'NUKAGE4', 'FWATER5', 'SLIME00', 'SLIME13', '']) {
      assert.equal(isLiquidFlat(name), false, `expected ${name} NOT to be liquid`);
    }
  });

  it('packs liquid bit into bit 3 without disturbing kind (bits 0..2) or flags (bits 8..15)', () => {
    const plainFloor = packSurface(SURF_FLOOR, SPC_DAMAGE, false);
    const liquidFloor = packSurface(SURF_FLOOR, SPC_DAMAGE, true);
    const wall = packSurface(SURF_WALL_SOLID, SPC_DOOR | SPC_SWITCH, false);

    assert.equal(plainFloor & 7, SURF_FLOOR);
    assert.equal(plainFloor & SURF_LIQUID_BIT, 0);
    assert.equal((plainFloor >> 8) & 255, SPC_DAMAGE);

    assert.equal(liquidFloor & 7, SURF_FLOOR);
    assert.equal(liquidFloor & SURF_LIQUID_BIT, SURF_LIQUID_BIT);
    assert.equal((liquidFloor >> 8) & 255, SPC_DAMAGE);
    assert.ok(liquidFloor <= 0xffff);

    assert.equal(wall & 7, SURF_WALL_SOLID);
    assert.equal(wall & SURF_LIQUID_BIT, 0);
    assert.equal((wall >> 8) & 255, SPC_DOOR | SPC_SWITCH);

    const ceil = packSurface(SURF_CEILING, 0, false);
    assert.equal(ceil & 7, SURF_CEILING);
    assert.equal(ceil & SURF_LIQUID_BIT, 0);
  });
});

describe('filter state management & defaults', () => {
  it('defaults to classic vanilla rendering with zero active filters', () => {
    const cfg = createDefaultFilterConfig();
    assert.equal(cfg.screen, NONE_EFFECT);
    for (const cat of OBJECT_CATEGORIES) {
      assert.equal(cfg.objects[cat.id], NONE_EFFECT);
    }
    assert.equal(hasAnyActiveFilter(cfg), false);
    assert.equal(countActiveObjectFilters(cfg), 0);
    assert.equal(countActiveFilters(cfg), 0);
    assert.equal(summarizeObjectsFilter(cfg, EFFECT_INFOS), NONE_EFFECT);
    assert.equal(primaryEffectName(cfg), NONE_EFFECT);
  });

  it('enforces scope allow-lists when setting screen vs per-object filters', () => {
    let cfg = createDefaultFilterConfig();
    // Surface effect rejected on screen slot; screen effect accepted.
    cfg = setScreenFilter(cfg, 'matrix', EFFECT_INFOS);
    assert.equal(cfg.screen, NONE_EFFECT);
    cfg = setScreenFilter(cfg, 'crt', EFFECT_INFOS);
    assert.equal(cfg.screen, 'crt');

    // Screen effect rejected on object slot; surface effect accepted.
    cfg = setObjectFilter(cfg, 'monsters', 'crt', EFFECT_INFOS);
    assert.equal(cfg.objects.monsters, NONE_EFFECT);
    cfg = setObjectFilter(cfg, 'monsters', 'matrix', EFFECT_INFOS);
    assert.equal(cfg.objects.monsters, 'matrix');

    // Unknown names are safely ignored.
    cfg = setObjectFilter(cfg, 'walls', 'does-not-exist', EFFECT_INFOS);
    assert.equal(cfg.objects.walls, NONE_EFFECT);
  });

  it('applies All Surfaces presets properly (respecting defaultOnOverlay) and detects mixed state', () => {
    const base = createDefaultFilterConfig();

    // Matrix has defaultOnOverlay: false -> applies to 7 world/entity categories, leaves weapons & hud clean.
    const mat = applyAllObjectsFilter(base, 'matrix', EFFECT_INFOS);
    for (const cat of OBJECT_CATEGORIES) {
      assert.equal(mat.objects[cat.id], cat.group === 'overlay' ? NONE_EFFECT : 'matrix');
    }
    assert.equal(summarizeObjectsFilter(mat, EFFECT_INFOS), 'matrix');
    assert.equal(countActiveObjectFilters(mat), 7);

    // 1-bit has defaultOnOverlay !== false -> applies to all 9 categories.
    const oneBit = applyAllObjectsFilter(base, '1-bit', EFFECT_INFOS);
    for (const cat of OBJECT_CATEGORIES) {
      assert.equal(oneBit.objects[cat.id], '1-bit');
    }
    assert.equal(summarizeObjectsFilter(oneBit, EFFECT_INFOS), '1-bit');
    assert.equal(countActiveObjectFilters(oneBit), 9);

    // Overriding one category makes the summary 'custom'.
    let mixed = setObjectFilter(base, 'monsters', 'matrix', EFFECT_INFOS);
    mixed = setObjectFilter(mixed, 'walls', 'crosshatch', EFFECT_INFOS);
    mixed = setScreenFilter(mixed, 'crt', EFFECT_INFOS);
    assert.equal(summarizeObjectsFilter(mixed, EFFECT_INFOS), CUSTOM_EFFECT);
    assert.equal(countActiveObjectFilters(mixed), 2);
    assert.equal(countActiveFilters(mixed), 3);

    // Clearing all via 'none' resets every category.
    const cleared = applyAllObjectsFilter(mixed, NONE_EFFECT, EFFECT_INFOS);
    assert.equal(countActiveObjectFilters(cleared), 0);
    assert.equal(cleared.screen, 'crt'); // screen slot stays independent
  });
});

describe('URL & JSON serialization and input validation', () => {
  it('supports legacy ?pp=<name> for both screen and surface effects (including hidden)', () => {
    assert.equal(hasFilterUrlParams('?pp=crt'), true);
    assert.equal(hasFilterUrlParams('?dev=1'), false);

    const crtCfg = parseFilterConfigFromSearch('?pp=crt', EFFECT_INFOS);
    assert.equal(crtCfg.screen, 'crt');
    assert.equal(countActiveObjectFilters(crtCfg), 0);

    const matCfg = parseFilterConfigFromSearch('?pp=matrix', EFFECT_INFOS);
    assert.equal(matCfg.screen, NONE_EFFECT);
    assert.equal(matCfg.objects.monsters, 'matrix');
    assert.equal(matCfg.objects.walls, 'matrix');
    assert.equal(matCfg.objects.hud, NONE_EFFECT);

    const hiddenCfg = parseFilterConfigFromSearch('?pp=chtest', EFFECT_INFOS);
    assert.equal(hiddenCfg.objects.walls, 'chtest');
  });

  it('round-trips mixed per-object + screen configs through URL params while preserving unrelated params', () => {
    let cfg = createDefaultFilterConfig();
    cfg = setScreenFilter(cfg, 'crt', EFFECT_INFOS);
    cfg = setObjectFilter(cfg, 'monsters', 'matrix', EFFECT_INFOS);
    cfg = setObjectFilter(cfg, 'walls', 'crosshatch', EFFECT_INFOS);
    cfg = setObjectFilter(cfg, 'floors', 'chrome', EFFECT_INFOS);

    const params = new URLSearchParams('dev=1&pp=stale');
    writeFilterConfigToParams(params, cfg, EFFECT_INFOS);
    assert.equal(params.get('dev'), '1');
    assert.equal(params.has('pp'), false);
    assert.equal(params.get('screen'), 'crt');
    assert.equal(params.get('obj'), 'walls:crosshatch,floors:chrome,monsters:matrix');

    const reparsed = parseFilterConfigFromSearch(`?${params.toString()}`, EFFECT_INFOS);
    assert.deepEqual(reparsed, cfg);

    // Single-effect configs stay compact via ?pp=.
    const singleParams = writeFilterConfigToParams(new URLSearchParams(), applySingleEffect('matrix', EFFECT_INFOS), EFFECT_INFOS);
    assert.equal(singleParams.toString(), 'pp=matrix');

    const defaultParams = writeFilterConfigToParams(new URLSearchParams('dev=1&screen=crt&obj=monsters:matrix'), createDefaultFilterConfig(), EFFECT_INFOS);
    assert.equal(defaultParams.toString(), 'dev=1');
  });

  it('rejects untrusted, corrupted, or out-of-scope URL and JSON payloads safely', () => {
    const badUrl = parseFilterConfigFromSearch(
      '?screen=matrix&obj=__proto__:matrix,constructor:blueprint,walls:crt,monsters:matrix,badcat:1-bit,items:<script>',
      EFFECT_INFOS,
    );
    assert.equal(badUrl.screen, NONE_EFFECT);
    assert.equal(badUrl.objects.walls, NONE_EFFECT);
    assert.equal(badUrl.objects.monsters, 'matrix');
    assert.equal(badUrl.objects.items, NONE_EFFECT);

    assert.equal(parseFilterConfigFromJson(null, EFFECT_INFOS), null);
    assert.equal(parseFilterConfigFromJson('not-json', EFFECT_INFOS), null);
    assert.equal(parseFilterConfigFromJson('[]', EFFECT_INFOS), null);

    const polluted = parseFilterConfigFromJson(
      '{"screen":"matrix","objects":{"__proto__":{"polluted":true},"monsters":"matrix","walls":"crt","floors":123}}',
      EFFECT_INFOS,
    );
    assert.ok(polluted);
    assert.equal(polluted.screen, NONE_EFFECT);
    assert.equal(polluted.objects.monsters, 'matrix');
    assert.equal(polluted.objects.walls, NONE_EFFECT);
    assert.equal(polluted.objects.floors, NONE_EFFECT);
    assert.equal(({} as Record<string, unknown>).polluted, undefined);

    // Valid JSON round-trip.
    const orig = setObjectFilter(setScreenFilter(createDefaultFilterConfig(), 'vhs', EFFECT_INFOS), 'liquids', 'materials', EFFECT_INFOS);
    const json = serializeFilterConfigToJson(orig);
    assert.deepEqual(parseFilterConfigFromJson(json, EFFECT_INFOS), orig);
    assert.deepEqual(sanitizeFilterConfig(undefined, EFFECT_INFOS), createDefaultFilterConfig());
  });
});

describe('render pass planner (planFilterPasses)', () => {
  it('uses a single unmasked pass for default (none), screen-only, and uniform all-9 surface configs', () => {
    const defPasses = planFilterPasses(createDefaultFilterConfig());
    assert.deepEqual(defPasses, [{
      effect: NONE_EFFECT,
      source: 'scene',
      target: 'output',
      loadOp: 'clear',
      categoryMask: CATEGORY_MASK_ALL,
      flags: 0,
    }]);

    const crtPasses = planFilterPasses(setScreenFilter(createDefaultFilterConfig(), 'crt', EFFECT_INFOS));
    assert.deepEqual(crtPasses, [{
      effect: 'crt',
      source: 'scene',
      target: 'output',
      loadOp: 'clear',
      categoryMask: CATEGORY_MASK_ALL,
      flags: 0,
    }]);

    const oneBitAll = applyAllObjectsFilter(createDefaultFilterConfig(), '1-bit', EFFECT_INFOS);
    const oneBitPasses = planFilterPasses(oneBitAll);
    assert.equal(oneBitPasses.length, 1);
    assert.equal(oneBitPasses[0].effect, '1-bit');
    assert.equal(oneBitPasses[0].target, 'output');
    assert.equal(oneBitPasses[0].categoryMask, CATEGORY_MASK_ALL);
  });

  it('composites mixed per-object filters directly to output when no screen effect is active', () => {
    let cfg = createDefaultFilterConfig();
    cfg = setObjectFilter(cfg, 'monsters', 'matrix', EFFECT_INFOS);
    cfg = setObjectFilter(cfg, 'walls', 'crosshatch', EFFECT_INFOS);
    cfg = setObjectFilter(cfg, 'floors', 'crosshatch', EFFECT_INFOS);

    const passes = planFilterPasses(cfg);
    assert.equal(passes.length, 3);
    // Base blit initializes all 'none' categories cleanly.
    assert.deepEqual(passes[0], {
      effect: NONE_EFFECT,
      source: 'scene',
      target: 'output',
      loadOp: 'clear',
      categoryMask: CATEGORY_MASK_ALL,
      flags: 0,
    });
    // Walls + floors share one batched crosshatch pass.
    assert.deepEqual(passes[1], {
      effect: 'crosshatch',
      source: 'scene',
      target: 'output',
      loadOp: 'load',
      categoryMask: categoryDefOf('walls').bit | categoryDefOf('floors').bit,
      flags: 0,
    });
    // Monsters run matrix with exact bitmask.
    assert.deepEqual(passes[2], {
      effect: 'matrix',
      source: 'scene',
      target: 'output',
      loadOp: 'load',
      categoryMask: categoryDefOf('monsters').bit,
      flags: 0,
    });
  });

  it('stages mixed per-object filters into scratch then runs the whole-screen filter reading scratch', () => {
    let cfg = createDefaultFilterConfig();
    cfg = setObjectFilter(cfg, 'monsters', 'matrix', EFFECT_INFOS);
    cfg = setObjectFilter(cfg, 'walls', 'blueprint', EFFECT_INFOS);
    cfg = setScreenFilter(cfg, 'crt', EFFECT_INFOS);

    const passes = planFilterPasses(cfg);
    assert.equal(passes.length, 4);
    assert.equal(passes[0].target, 'scratch');
    assert.equal(passes[0].effect, NONE_EFFECT);
    assert.equal(passes[1].target, 'scratch');
    assert.equal(passes[1].effect, 'blueprint');
    assert.equal(passes[1].categoryMask, categoryDefOf('walls').bit);
    assert.equal(passes[2].target, 'scratch');
    assert.equal(passes[2].effect, 'matrix');
    assert.equal(passes[2].categoryMask, categoryDefOf('monsters').bit);
    assert.deepEqual(passes[3], {
      effect: 'crt',
      source: 'scratch',
      target: 'output',
      loadOp: 'clear',
      categoryMask: CATEGORY_MASK_ALL,
      flags: 0,
    });
  });

  it('skips base passthrough when all 9 categories have active filters and covers the full bitmask', () => {
    let cfg = applyAllObjectsFilter(createDefaultFilterConfig(), '1-bit', EFFECT_INFOS);
    cfg = setObjectFilter(cfg, 'monsters', 'matrix', EFFECT_INFOS);

    const passes = planFilterPasses(cfg);
    assert.equal(passes.length, 2);
    assert.equal(passes[0].effect, '1-bit');
    assert.equal(passes[0].loadOp, 'clear');
    assert.equal(passes[1].effect, 'matrix');
    assert.equal(passes[1].loadOp, 'load');
    assert.equal(passes[0].categoryMask | passes[1].categoryMask, ALL_OBJECT_CATEGORIES_MASK);
    assert.equal(passes[0].categoryMask & passes[1].categoryMask, 0);
  });

  it('sets FILTER_FLAG_ALLOW_OVERLAY only when weapons or hud are targeted', () => {
    const monsterOnly = setObjectFilter(createDefaultFilterConfig(), 'monsters', 'matrix', EFFECT_INFOS);
    assert.equal(planFilterPasses(monsterOnly)[1].flags, 0);

    const weaponOnly = setObjectFilter(createDefaultFilterConfig(), 'weapons', 'matrix', EFFECT_INFOS);
    assert.equal(planFilterPasses(weaponOnly)[1].flags, FILTER_FLAG_ALLOW_OVERLAY);

    const hudOnly = setObjectFilter(createDefaultFilterConfig(), 'hud', 'chrome', EFFECT_INFOS);
    assert.equal(planFilterPasses(hudOnly)[1].flags, FILTER_FLAG_ALLOW_OVERLAY);
  });

  it('routes live-edited custom shaders to screen, specific surface, or all-screen targets', () => {
    let cfg = createDefaultFilterConfig();
    cfg = setObjectFilter(cfg, 'monsters', 'matrix', EFFECT_INFOS);
    cfg = setObjectFilter(cfg, 'walls', 'blueprint', EFFECT_INFOS);
    cfg = setScreenFilter(cfg, 'crt', EFFECT_INFOS);

    const customSurface = planFilterPasses(cfg, { kind: 'surface', replaceEffect: 'matrix' });
    assert.equal(customSurface.find((p) => p.categoryMask === categoryDefOf('monsters').bit)?.effect, CUSTOM_EFFECT);
    assert.equal(customSurface.find((p) => p.categoryMask === categoryDefOf('walls').bit)?.effect, 'blueprint');
    assert.equal(customSurface[customSurface.length - 1].effect, 'crt');

    const customScreen = planFilterPasses(cfg, { kind: 'screen' });
    assert.equal(customScreen[customScreen.length - 1].effect, CUSTOM_EFFECT);

    const customAll = planFilterPasses(cfg, { kind: 'all' });
    assert.equal(customAll.length, 1);
    assert.equal(customAll[0].effect, CUSTOM_EFFECT);
    assert.equal(customAll[0].categoryMask, CATEGORY_MASK_ALL);
  });
});

describe('post-process toolbar UI (no author:/license: elements, ? GitHub button intact)', () => {
  for (const page of ['index.html', 'index-postprocess-webgl2.html']) {
    it(`${page} omits author: and license: toolbar elements while keeping #help (?) GitHub button`, () => {
      const html = readFileSync(resolve(process.cwd(), page), 'utf8');
      assert.ok(!/id=["'](?:info-author|info-license|author|license)["']/i.test(html), `${page} must not contain author/license elements`);
      assert.ok(!/\bauthor:/i.test(html), `${page} must not render "author:" text`);
      assert.ok(!/\blicense:/i.test(html), `${page} must not render "license:" text`);
      assert.match(
        html,
        /<a\b[^>]*id=["']help["'][^>]*href=["']https:\/\/github\.com\/greggman\/WebGPU-DOOM\/[^"']+["'][^>]*>\?<\/a>/,
        `${page} must keep the ? GitHub docs link (#help)`,
      );
    });
  }

  it('wirePostProcessToolbar shows #info-sep/#info-src only when an effect has src, hides sep for author/license-only effects, and leaves ? intact', () => {
    class StubEl {
      id = '';
      className = '';
      dataset: Record<string, string> = {};
      style: Record<string, string> = {};
      attrs = new Map<string, string>();
      children: StubEl[] = [];
      parentNode: StubEl | null = null;
      listeners = new Map<string, Array<(e: unknown) => void>>();
      hidden = false;
      disabled = false;
      checked = false;
      type = '';
      value = '';
      href = '';
      htmlFor = '';
      textContent = '';
      classList = {
        set: new Set<string>(),
        toggle(tok: string, force?: boolean) {
          const on = force === undefined ? !this.set.has(tok) : force;
          if (on) this.set.add(tok);
          else this.set.delete(tok);
          return on;
        },
        contains(tok: string) { return this.set.has(tok); },
      };
      constructor(public tagName: string) { this.tagName = tagName.toUpperCase(); }
      get options(): StubEl[] { return this.children.filter((c) => c.tagName === 'OPTION'); }
      appendChild(c: StubEl): StubEl { c.parentNode = this; this.children.push(c); return c; }
      append(...nodes: StubEl[]): void { for (const n of nodes) this.appendChild(n); }
      replaceChildren(...nodes: StubEl[]): void { this.children = []; for (const n of nodes) this.appendChild(n); }
      setAttribute(k: string, v: string): void { this.attrs.set(k, v); if (k === 'id') this.id = v; }
      getAttribute(k: string): string | null { return this.attrs.get(k) ?? null; }
      addEventListener(type: string, fn: (e: unknown) => void): void {
        const arr = this.listeners.get(type) ?? [];
        arr.push(fn);
        this.listeners.set(type, arr);
      }
      dispatch(type: string): void {
        for (const fn of [...(this.listeners.get(type) ?? [])]) fn({ target: this, stopPropagation() {} });
      }
      matches(sel: string): boolean {
        if (sel.startsWith('#')) return this.id === sel.slice(1);
        if (sel.startsWith('.')) return this.className.split(/\s+/).includes(sel.slice(1));
        return this.tagName === sel.toUpperCase();
      }
      closest(sel: string): StubEl | null {
        for (let cur: StubEl | null = this; cur; cur = cur.parentNode) {
          if (cur.matches(sel)) return cur;
        }
        return null;
      }
      querySelector(sel: string): StubEl | null {
        for (const c of this.children) {
          if (c.matches(sel)) return c;
          const deep = c.querySelector(sel);
          if (deep) return deep;
        }
        return null;
      }
      focus(): void {}
      getBoundingClientRect() { return { left: 0, top: 0, width: 320, height: 200 }; }
    }

    const root = new StubEl('body');
    const toolbar = new StubEl('div'); toolbar.id = 'toolbar';
    const screenSel = new StubEl('select'); screenSel.id = 'pp-screen';
    const surfaceSel = new StubEl('select'); surfaceSel.id = 'pp';
    const infoSep = new StubEl('span'); infoSep.id = 'info-sep'; infoSep.className = 'c-info sep'; infoSep.hidden = true; infoSep.textContent = '|';
    const infoSrc = new StubEl('span'); infoSrc.id = 'info-src'; infoSrc.className = 'c-info'; infoSrc.hidden = true;
    const srcEl = new StubEl('a'); srcEl.id = 'src';
    infoSrc.appendChild(srcEl);
    const helpEl = new StubEl('a'); helpEl.id = 'help'; helpEl.className = 'c-help';
    helpEl.href = 'https://github.com/greggman/WebGPU-DOOM/blob/main/docs/post-process-wgsl.md';
    helpEl.textContent = '?';
    toolbar.append(screenSel, surfaceSel, infoSep, infoSrc, helpEl);
    const canvas = new StubEl('canvas'); canvas.id = 'screen';
    root.append(toolbar, canvas);

    const g = globalThis as Record<string, unknown>;
    const prev = {
      document: g.document,
      window: g.window,
      location: g.location,
      history: g.history,
      CustomEvent: g.CustomEvent,
    };

    try {
      g.document = {
        createElement: (tag: string) => new StubEl(tag),
        querySelector: (sel: string) => root.querySelector(sel),
      };
      g.window = { devicePixelRatio: 1, dispatchEvent() {} };
      g.location = { search: '', pathname: '/index.html', hash: '' };
      g.history = { replaceState() {} };
      g.CustomEvent = class { constructor(public type: string, public init?: unknown) {} };

      let cfg = createDefaultFilterConfig();
      let waterPbr = false;
      const pp: PostProcessControl = {
        effects: EFFECT_INFOS,
        language: 'wgsl',
        current: () => primaryEffectName(cfg),
        setEffect: (name) => { cfg = applySingleEffect(name, EFFECT_INFOS); },
        getFilterConfig: () => cfg,
        setFilterConfig: (next) => { cfg = next; },
        setScreenEffect: (name) => { cfg = setScreenFilter(cfg, name, EFFECT_INFOS); },
        setObjectEffect: (cat, name) => { cfg = setObjectFilter(cfg, cat, name, EFFECT_INFOS); },
        setAllObjectEffects: (name) => { cfg = applyAllObjectsFilter(cfg, name, EFFECT_INFOS); },
        resetFilters: () => { cfg = createDefaultFilterConfig(); },
        isWaterPbrEnabled: () => waterPbr,
        setWaterPbrEnabled: (on) => { waterPbr = on; },
        setMouse() {},
        setCamera() {},
        sourceOf: () => '',
        setCustomSource: async () => [],
      };

      wirePostProcessToolbar(canvas as unknown as HTMLCanvasElement, pp);

      // Default 'none': sep + src hidden, ? help button intact.
      assert.equal(infoSep.hidden, true);
      assert.equal(infoSrc.hidden, true);
      assert.equal(helpEl.textContent, '?');
      assert.equal(helpEl.hidden, false);

      // Built-in effect ('crt': author='Claude', license='MIT', NO src):
      // #info-sep must stay hidden so no orphaned '|' separator appears.
      screenSel.value = 'crt';
      screenSel.dispatch('change');
      assert.equal(infoSep.hidden, true, 'no orphaned | separator for author/license-only effects');
      assert.equal(infoSrc.hidden, true);
      assert.equal(root.querySelector('#info-author'), null);
      assert.equal(root.querySelector('#info-license'), null);
      assert.equal(helpEl.textContent, '?');

      // Third-party effect ('MattiasCRT': has src + author + license):
      // shows #info-sep and #info-src link only, no author/license UI, ? intact.
      screenSel.value = 'MattiasCRT';
      screenSel.dispatch('change');
      assert.equal(infoSep.hidden, false);
      assert.equal(infoSrc.hidden, false);
      assert.equal(srcEl.href, 'https://www.shadertoy.com/view/Ms23DR');
      assert.equal(srcEl.textContent, 'src');
      assert.equal(helpEl.textContent, '?');
      assert.ok(helpEl.href.startsWith('https://github.com/greggman/WebGPU-DOOM/'));
    } finally {
      g.document = prev.document;
      g.window = prev.window;
      g.location = prev.location;
      g.history = prev.history;
      g.CustomEvent = prev.CustomEvent;
    }
  });
});
