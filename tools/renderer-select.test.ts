// Unit tests for GPU renderer feature detection, backend resolution,
// URL `?renderer=` precedence, refresh-on-change persistence, Controls Reset
// integration, and safe DOM recovery banners (src/renderer-select.ts).
//
//   npm run test:renderer-select
//
// Runs completely headless in Node using injectable probe/DOM/location stubs.

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  RENDERER_STORAGE_KEY,
  createMemoryPreferenceStorage,
  loadRendererModePref,
  saveRendererModePref,
  type ControlsPrefs,
  type PreferenceStorage,
  type RendererMode,
} from '../src/preferences.js';
import {
  SHADER_DOC_URLS,
  applyRendererModeChange,
  buildUrlWithoutRendererParam,
  formatRendererOptionLabel,
  isWebGL2Unavailable,
  isWebGPUUnavailable,
  parseRendererModeFromSearch,
  probeWebGL2,
  probeWebGPU,
  resetRendererToAuto,
  resolveInitialRendererMode,
  resolveRendererBackend,
  showBootError,
  showRendererUnavailable,
  wireRendererSelector,
  type ActiveBackend,
  type RendererController,
  type RendererLocationLike,
} from '../src/renderer-select.js';
import { wireControlsUI } from '../src/controls-ui.js';
import { DEFAULT_CONTROLS_PREFS } from '../src/preferences.js';

// ---- minimal DOM + Location stubs ------------------------------------------

class FakeClassList {
  private set = new Set<string>();
  add(...names: string[]): void { for (const n of names) this.set.add(n); }
  remove(...names: string[]): void { for (const n of names) this.set.delete(n); }
  toggle(n: string, force?: boolean): boolean {
    const on = force === undefined ? !this.set.has(n) : force;
    if (on) this.set.add(n); else this.set.delete(n);
    return on;
  }
  contains(n: string): boolean { return this.set.has(n); }
}

class FakeEl {
  tagName: string;
  id = '';
  className = '';
  classList = new FakeClassList();
  dataset: Record<string, string> = {};
  style: Record<string, string> = {};
  attrs: Record<string, string> = {};
  children: FakeEl[] = [];
  parentNode: FakeEl | null = null;
  hidden = false;
  disabled = false;
  checked = false;
  type = '';
  href = '';
  title = '';
  htmlFor = '';
  min = '';
  max = '';
  step = '';
  textContent = '';
  private _value = '';
  private listeners = new Map<string, Array<(e: unknown) => void>>();
  blurred = false;
  focused = false;

  constructor(tag: string) { this.tagName = tag.toUpperCase(); }

  get options(): FakeEl[] { return this.children.filter((c) => c.tagName === 'OPTION'); }
  get value(): string { return this._value; }
  set value(v: string) { this._value = String(v); }

  appendChild(c: FakeEl): FakeEl {
    if (c.parentNode) c.parentNode.removeChild(c);
    c.parentNode = this;
    this.children.push(c);
    return c;
  }
  insertBefore(c: FakeEl, ref: FakeEl | null): FakeEl {
    if (!ref) return this.appendChild(c);
    const idx = this.children.indexOf(ref);
    if (idx < 0) return this.appendChild(c);
    c.parentNode = this;
    this.children.splice(idx, 0, c);
    return c;
  }
  removeChild(c: FakeEl): FakeEl {
    const idx = this.children.indexOf(c);
    if (idx >= 0) { this.children.splice(idx, 1); c.parentNode = null; }
    return c;
  }
  replaceChildren(...nodes: FakeEl[]): void {
    for (const c of this.children) c.parentNode = null;
    this.children = [];
    for (const n of nodes) this.appendChild(n);
  }
  setAttribute(k: string, v: string): void { this.attrs[k] = v; }
  getAttribute(k: string): string | null { return this.attrs[k] ?? null; }
  addEventListener(type: string, fn: (e: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, fn: (e: unknown) => void): void {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }
  dispatch(type: string, extra: Record<string, unknown> = {}): { stopped: boolean } {
    let stopped = false;
    const ev = {
      type,
      target: this,
      detail: 0,
      stopPropagation() { stopped = true; },
      stopImmediatePropagation() { stopped = true; },
      preventDefault() {},
      ...extra,
    };
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(ev);
    return { stopped };
  }
  closest(sel: string): FakeEl | null {
    let cur: FakeEl | null = this;
    while (cur) {
      if (matchesSimple(cur, sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelector(sel: string): FakeEl | null {
    for (const c of this.children) {
      if (matchesSimple(c, sel)) return c;
      const deep = c.querySelector(sel);
      if (deep) return deep;
    }
    return null;
  }
  contains(node: FakeEl | null): boolean {
    let cur = node;
    while (cur) {
      if (cur === this) return true;
      cur = cur.parentNode;
    }
    return false;
  }
  blur(): void { this.blurred = true; }
  focus(): void { this.focused = true; }
  getBoundingClientRect() { return { left: 100, right: 200, top: 6, bottom: 32, width: 100, height: 26 }; }
}

function matchesSimple(el: FakeEl, sel: string): boolean {
  if (sel.startsWith('#')) return el.id === sel.slice(1);
  if (sel.startsWith('.')) return el.className.split(/\s+/).includes(sel.slice(1));
  return el.tagName === sel.toUpperCase();
}

class FakeDoc {
  title = 'WebGPU Doom';
  body = new FakeEl('body');
  activeElement: FakeEl | null = null;
  pointerLockElement: FakeEl | null = null;
  private listeners = new Map<string, Array<(e: unknown) => void>>();

  createElement(tag: string): FakeEl { return new FakeEl(tag); }
  createTextNode(text: string): FakeEl { const t = new FakeEl('#text'); t.textContent = text; return t; }
  querySelector(sel: string): FakeEl | null { return this.body.querySelector(sel); }
  addEventListener(type: string, fn: (e: unknown) => void): void {
    const arr = this.listeners.get(type) ?? [];
    arr.push(fn);
    this.listeners.set(type, arr);
  }
  removeEventListener(type: string, fn: (e: unknown) => void): void {
    const arr = this.listeners.get(type);
    if (!arr) return;
    const idx = arr.indexOf(fn);
    if (idx >= 0) arr.splice(idx, 1);
  }
}

class FakeWin {
  innerWidth = 1280;
  innerHeight = 720;
  addEventListener() {}
  removeEventListener() {}
}

function makeUnifiedPage() {
  const doc = new FakeDoc();
  const toolbar = doc.createElement('div');
  toolbar.id = 'toolbar';

  const rendererWrap = doc.createElement('span');
  rendererWrap.className = 'c-renderer';
  const rendererSel = doc.createElement('select');
  rendererSel.id = 'renderer-select';
  rendererWrap.appendChild(rendererSel);

  const controlsBtn = doc.createElement('button');
  controlsBtn.id = 'controls-btn';
  const helpLink = doc.createElement('a');
  helpLink.id = 'help';
  helpLink.href = SHADER_DOC_URLS.webgpu.href;

  toolbar.appendChild(rendererWrap);
  toolbar.appendChild(controlsBtn);
  toolbar.appendChild(helpLink);

  const stage = doc.createElement('div');
  stage.id = 'stage';
  const canvas = doc.createElement('canvas');
  canvas.id = 'screen';
  stage.appendChild(canvas);

  doc.body.appendChild(toolbar);
  doc.body.appendChild(stage);
  return { doc, win: new FakeWin(), toolbar, rendererWrap, rendererSel, controlsBtn, helpLink, stage, canvas };
}

function makeFakeLocation(url: string) {
  const u = new URL(url, 'http://127.0.0.1:8080');
  const calls: Array<{ op: 'reload' } | { op: 'replace'; url: string }> = [];
  const location: RendererLocationLike = {
    pathname: u.pathname,
    search: u.search,
    hash: u.hash,
    reload() { calls.push({ op: 'reload' }); },
    replace(next: string) { calls.push({ op: 'replace', url: next }); },
  };
  return { location, calls };
}

function throwingStorage(): PreferenceStorage {
  const boom = (): never => { const e = new Error('blocked'); e.name = 'SecurityError'; throw e; };
  return { getItem: boom, setItem: boom, removeItem: boom };
}

// ---- 1. Feature probes -----------------------------------------------------

describe('Feature probes (probeWebGPU / probeWebGL2)', () => {
  it('probeWebGPU returns true only when navigator.gpu.requestAdapter() resolves to a non-null adapter', async () => {
    assert.equal(await probeWebGPU({ navigator: { gpu: { requestAdapter: async () => ({ name: 'mock-gpu' }) } } }), true);
    assert.equal(await probeWebGPU({ navigator: undefined }), false);
    assert.equal(await probeWebGPU({ navigator: {} }), false);
    assert.equal(await probeWebGPU({ navigator: { gpu: {} } }), false);
    assert.equal(await probeWebGPU({ navigator: { gpu: { requestAdapter: async () => null } } }), false);
    assert.equal(await probeWebGPU({ navigator: { gpu: { requestAdapter: async () => { throw new Error('adapter blocked'); } } } }), false);
  });

  it('probeWebGL2 checks WebGL2RenderingContext + throwaway canvas context and releases it cleanly', () => {
    let lost = false;
    let ctxType = '';
    const ok = probeWebGL2({
      WebGL2RenderingContext: function MockGL2() {},
      createCanvas: () => ({
        getContext(id: string) {
          ctxType = id;
          return { getExtension: (name: string) => (name === 'WEBGL_lose_context' ? { loseContext: () => { lost = true; } } : null) };
        },
      }),
    });
    assert.equal(ok, true);
    assert.equal(ctxType, 'webgl2');
    assert.equal(lost, true, 'probe releases its temporary WebGL2 context');

    assert.equal(probeWebGL2({ WebGL2RenderingContext: undefined, createCanvas: () => ({ getContext: () => ({}) }) }), false);
    assert.equal(probeWebGL2({ WebGL2RenderingContext: function MockGL2() {}, createCanvas: () => ({ getContext: () => null }) }), false);
    assert.equal(probeWebGL2({ WebGL2RenderingContext: function MockGL2() {}, createCanvas: () => ({ getContext: () => { throw new Error('gl failed'); } }) }), false);
    assert.equal(probeWebGL2({ WebGL2RenderingContext: function MockGL2() {}, createCanvas: () => null }), false);
  });

  it('recognizes WebGPU and WebGL2 unavailability errors accurately', () => {
    assert.equal(isWebGPUUnavailable(new Error('no WebGPU adapter'), { navigator: { gpu: {} } }), true);
    assert.equal(isWebGPUUnavailable(new Error('requestDevice failed'), { navigator: { gpu: {} } }), true);
    assert.equal(isWebGPUUnavailable(new Error('doom1.wad: 404'), { navigator: { gpu: {} } }), false);
    assert.equal(isWebGPUUnavailable(new Error('anything'), { navigator: {} }), true);
    assert.equal(isWebGL2Unavailable(new Error('WebGL2 not available in this browser')), true);
    assert.equal(isWebGL2Unavailable(new Error('doom1.wad: 404')), false);
  });
});

// ---- 2. URL precedence & storage fallback ----------------------------------

describe('URL ?renderer= precedence & storage fallback', () => {
  it('parses valid ?renderer= values case-insensitively and ignores invalid values', () => {
    assert.equal(parseRendererModeFromSearch(''), null);
    assert.equal(parseRendererModeFromSearch('?pp=matrix'), null);
    assert.equal(parseRendererModeFromSearch('?renderer=auto'), 'auto');
    assert.equal(parseRendererModeFromSearch('?renderer=WebGPU'), 'webgpu');
    assert.equal(parseRendererModeFromSearch('?pp=matrix&renderer=webgl'), 'webgl');
    assert.equal(parseRendererModeFromSearch('?renderer=webgl2'), 'webgl');
    assert.equal(parseRendererModeFromSearch('?renderer=unknown'), null);
  });

  it('URL ?renderer= wins over localStorage without overwriting storage', () => {
    const storage = createMemoryPreferenceStorage();
    saveRendererModePref('webgpu', storage);

    const r = resolveInitialRendererMode('?renderer=webgl', storage);
    assert.deepEqual(r, { mode: 'webgl', fromUrl: true });
    assert.equal(loadRendererModePref(storage), 'webgpu', 'URL override must not overwrite localStorage');

    // Invalid URL param falls back to saved localStorage preference.
    const rBad = resolveInitialRendererMode('?renderer=invalid', storage);
    assert.deepEqual(rBad, { mode: 'webgpu', fromUrl: false });
  });

  it('corrupt or blocked localStorage safely falls back to auto', () => {
    const corrupt = createMemoryPreferenceStorage({ [RENDERER_STORAGE_KEY]: '{not-json' });
    assert.deepEqual(resolveInitialRendererMode('', corrupt), { mode: 'auto', fromUrl: false });
    assert.deepEqual(resolveInitialRendererMode('', throwingStorage()), { mode: 'auto', fromUrl: false });
    assert.deepEqual(resolveInitialRendererMode('?renderer=webgl', throwingStorage()), { mode: 'webgl', fromUrl: true });
  });
});

// ---- 3. Backend resolution logic (auto / webgpu / webgl) -------------------

describe('resolveRendererBackend (auto / webgpu / webgl)', () => {
  it('auto: picks WebGPU when available without probing WebGL2', async () => {
    let glProbed = false;
    const res = await resolveRendererBackend('', {
      storage: createMemoryPreferenceStorage(),
      probeWebGPU: async () => true,
      probeWebGL2: () => { glProbed = true; return true; },
    });
    assert.equal(res.mode, 'auto');
    assert.equal(res.fromUrl, false);
    assert.equal(res.backend, 'webgpu');
    assert.equal(res.unavailableReason, null);
    assert.equal(glProbed, false, 'WebGL2 should not be probed when WebGPU succeeds');
  });

  it('auto: falls back to WebGL2 when navigator.gpu is missing, adapter is null, or requestAdapter throws', async () => {
    for (const gpuStub of [
      undefined,
      { requestAdapter: async () => null },
      { requestAdapter: async () => { throw new Error('blocked'); } },
    ]) {
      const res = await resolveRendererBackend('', {
        storage: createMemoryPreferenceStorage(),
        navigator: gpuStub ? { gpu: gpuStub } : {},
        probeWebGL2: () => true,
      });
      assert.equal(res.mode, 'auto');
      assert.equal(res.backend, 'webgl');
      assert.equal(res.unavailableReason, null);
      assert.deepEqual(res.capabilities, { webgpu: false, webgl2: true });
    }
  });

  it('auto: reports none-available when both WebGPU and WebGL2 fail', async () => {
    const res = await resolveRendererBackend('', {
      storage: createMemoryPreferenceStorage(),
      probeWebGPU: async () => false,
      probeWebGL2: () => false,
    });
    assert.equal(res.backend, null);
    assert.equal(res.unavailableReason, 'none-available');
    assert.deepEqual(res.capabilities, { webgpu: false, webgl2: false });
  });

  it('webgpu (forced): picks WebGPU when available, or reports webgpu-unavailable with webgl2 capability when not', async () => {
    const storage = createMemoryPreferenceStorage();
    saveRendererModePref('webgpu', storage);

    const ok = await resolveRendererBackend('', {
      storage,
      probeWebGPU: async () => true,
      probeWebGL2: () => true,
    });
    assert.equal(ok.mode, 'webgpu');
    assert.equal(ok.backend, 'webgpu');

    const fail = await resolveRendererBackend('', {
      storage,
      probeWebGPU: async () => false,
      probeWebGL2: () => true,
    });
    assert.equal(fail.mode, 'webgpu');
    assert.equal(fail.backend, null);
    assert.equal(fail.unavailableReason, 'webgpu-unavailable');
    assert.deepEqual(fail.capabilities, { webgpu: false, webgl2: true });
  });

  it('webgl (forced): picks WebGL2 without probing WebGPU, or reports webgl-unavailable with webgpu capability when not', async () => {
    let gpuProbed = false;
    const ok = await resolveRendererBackend('?renderer=webgl', {
      storage: createMemoryPreferenceStorage(),
      probeWebGPU: async () => { gpuProbed = true; return true; },
      probeWebGL2: () => true,
    });
    assert.equal(ok.mode, 'webgl');
    assert.equal(ok.fromUrl, true);
    assert.equal(ok.backend, 'webgl');
    assert.equal(gpuProbed, false, 'WebGPU should not be probed when WebGL is forced and available');

    const fail = await resolveRendererBackend('?renderer=webgl', {
      storage: createMemoryPreferenceStorage(),
      probeWebGPU: async () => true,
      probeWebGL2: () => false,
    });
    assert.equal(fail.mode, 'webgl');
    assert.equal(fail.backend, null);
    assert.equal(fail.unavailableReason, 'webgl-unavailable');
    assert.deepEqual(fail.capabilities, { webgpu: true, webgl2: false });
  });
});

// ---- 4. Mode change & Reset refresh behavior -------------------------------

describe('applyRendererModeChange & resetRendererToAuto', () => {
  it('persists choice and calls location.reload() when no ?renderer= param is present', () => {
    const storage = createMemoryPreferenceStorage();
    const { location, calls } = makeFakeLocation('/index.html?pp=matrix#frag');
    assert.equal(applyRendererModeChange('webgl', { storage, location }), true);
    assert.equal(loadRendererModePref(storage), 'webgl');
    assert.deepEqual(calls, [{ op: 'reload' }]);
  });

  it('persists choice and strips conflicting ?renderer= via location.replace() preserving other params & hash', () => {
    const storage = createMemoryPreferenceStorage();
    const { location, calls } = makeFakeLocation('/index.html?pp=matrix&renderer=webgpu&pack=retro-pbr#top');
    assert.equal(applyRendererModeChange('webgl', { storage, location }), true);
    assert.equal(loadRendererModePref(storage), 'webgl');
    assert.deepEqual(calls, [{ op: 'replace', url: '/index.html?pp=matrix&pack=retro-pbr#top' }]);
  });

  it('buildUrlWithoutRendererParam returns null when ?renderer= is absent and strips cleanly when sole param', () => {
    assert.equal(buildUrlWithoutRendererParam({ pathname: '/', search: '?pp=crt', hash: '' }), null);
    assert.equal(buildUrlWithoutRendererParam({ pathname: '/', search: '?renderer=webgl', hash: '#h' }), '/#h');
  });

  it('gracefully preserves mode in URL via location.replace() when localStorage is blocked', () => {
    const { location, calls } = makeFakeLocation('/index.html?pp=crt');
    assert.equal(applyRendererModeChange('webgl', { storage: throwingStorage(), location }), true);
    assert.deepEqual(calls, [{ op: 'replace', url: '/index.html?pp=crt&renderer=webgl' }]);

    const autoCase = makeFakeLocation('/index.html?pp=crt&renderer=webgl');
    assert.equal(applyRendererModeChange('auto', { storage: throwingStorage(), location: autoCase.location }), true);
    assert.deepEqual(autoCase.calls, [{ op: 'replace', url: '/index.html?pp=crt' }]);
  });

  it('rejects invalid mode without modifying storage or reloading', () => {
    const storage = createMemoryPreferenceStorage();
    const { location, calls } = makeFakeLocation('/index.html');
    assert.equal(applyRendererModeChange('bogus' as RendererMode, { storage, location }), false);
    assert.equal(storage.getItem(RENDERER_STORAGE_KEY), null);
    assert.deepEqual(calls, []);
  });

  it('resetRendererToAuto reloads when resolved Auto backend differs from current active backend', async () => {
    const storage = createMemoryPreferenceStorage();
    saveRendererModePref('webgl', storage);
    const { location, calls } = makeFakeLocation('/index.html?renderer=webgl&pp=crt');

    const res = await resetRendererToAuto('webgl', {
      storage,
      location,
      probeWebGPU: async () => true,
      probeWebGL2: () => true,
    });
    assert.equal(loadRendererModePref(storage), 'auto');
    assert.deepEqual(res, { reloaded: true, nextBackend: 'webgpu' });
    assert.deepEqual(calls, [{ op: 'replace', url: '/index.html?pp=crt' }]);
  });

  it('resetRendererToAuto updates in-place (no reload) and strips ?renderer= via replaceState when Auto matches current backend', async () => {
    const storage = createMemoryPreferenceStorage();
    saveRendererModePref('webgpu', storage);
    const { location, calls } = makeFakeLocation('/index.html?renderer=webgpu&pp=crt');
    const replacedUrls: string[] = [];

    const res = await resetRendererToAuto('webgpu', {
      storage,
      location,
      history: { replaceState: (_d, _u, url) => { replacedUrls.push(String(url)); } },
      probeWebGPU: async () => true,
      probeWebGL2: () => true,
    });
    assert.equal(loadRendererModePref(storage), 'auto');
    assert.deepEqual(res, { reloaded: false, nextBackend: 'webgpu' });
    assert.deepEqual(calls, [], 'must not reload when backend stays unchanged');
    assert.deepEqual(replacedUrls, ['/index.html?pp=crt']);
  });
});

// ---- 5. Toolbar UI, Controls Reset integration & Recovery Banner -----------

describe('Renderer UI wiring, Controls integration & safe recovery banner', () => {
  it('wireRendererSelector shows Auto (<Active>), syncs #help docs URL & document.title, and fires callback on user change', () => {
    assert.equal(formatRendererOptionLabel('auto', 'webgpu'), 'Auto (WebGPU)');
    assert.equal(formatRendererOptionLabel('auto', 'webgl'), 'Auto (WebGL)');
    assert.equal(formatRendererOptionLabel('auto', null), 'Auto');

    const page = makeUnifiedPage();
    const chosen: RendererMode[] = [];
    const handle = wireRendererSelector(
      { mode: 'auto', backend: 'webgl' },
      (m) => chosen.push(m),
      { document: page.doc as unknown as Document, canvas: page.canvas as unknown as HTMLCanvasElement },
    );

    assert.equal(page.rendererSel.value, 'auto');
    assert.equal(page.rendererSel.options[0].textContent, 'Auto (WebGL)');
    assert.equal(page.rendererSel.dataset.mode, 'auto');
    assert.equal(page.rendererSel.dataset.backend, 'webgl');
    assert.equal(page.doc.title, 'WebGL2 Doom');
    assert.equal(page.helpLink.href, SHADER_DOC_URLS.webgl.href);

    // Selecting WebGPU invokes the user callback cleanly and stops propagation.
    const keyEv = page.rendererSel.dispatch('keydown', { key: 'ArrowDown' });
    assert.equal(keyEv.stopped, true);
    page.rendererSel.value = 'webgpu';
    page.rendererSel.dispatch('change');
    assert.deepEqual(chosen, ['webgpu']);

    handle.sync('webgpu', 'webgpu');
    assert.equal(page.rendererSel.options[0].textContent, 'Auto (WebGPU)');
    assert.equal(page.doc.title, 'WebGPU Doom');
    assert.equal(page.helpLink.href, SHADER_DOC_URLS.webgpu.href);
    handle.destroy();
  });

  it('Controls panel mirrors Renderer in Graphics section and enables Reset when Renderer is non-auto', async () => {
    const page = makeUnifiedPage();
    let mode: RendererMode = 'webgl';
    const active: ActiveBackend = 'webgl';
    let controls: ControlsPrefs = { ...DEFAULT_CONTROLS_PREFS };
    const setModes: RendererMode[] = [];
    let resetCalled = 0;

    const rendererCtl: RendererController = {
      getMode: () => mode,
      getActiveBackend: () => active,
      isFromUrl: () => false,
      setMode: (m) => { setModes.push(m); return true; },
      resetToAuto: async () => { resetCalled++; mode = 'auto'; return { reloaded: false, nextBackend: 'webgl' }; },
    };

    const ui = wireControlsUI(page.canvas as unknown as HTMLCanvasElement, {
      getState: () => controls,
      setAlwaysRun: (on) => { controls = { ...controls, alwaysRun: on }; },
      setMouseSens: (v) => { controls = { ...controls, mouseSens: v }; },
      setMouseMove: (on) => { controls = { ...controls, mouseMove: on }; },
      setVerticalLook: (on) => { controls = { ...controls, verticalLook: on }; },
      setInvertMouseY: (on) => { controls = { ...controls, invertMouseY: on }; },
      setAutoAim: (on) => { controls = { ...controls, autoAim: on }; },
      setCrosshair: (on) => { controls = { ...controls, crosshair: on }; },
      resetDefaults: () => {
        controls = { ...DEFAULT_CONTROLS_PREFS };
        void rendererCtl.resetToAuto().then(() => ui.sync());
      },
      renderer: rendererCtl,
    }, { document: page.doc as unknown as Document, window: page.win as unknown as Window });

    const ctrlRenderer = page.doc.querySelector('#ctrl-renderer')!;
    const resetBtn = page.doc.querySelector('#ctrl-reset')!;
    assert.ok(ctrlRenderer, 'Graphics section renders #ctrl-renderer');
    assert.equal(ctrlRenderer.value, 'webgl');
    assert.equal(resetBtn.disabled, false, 'Reset must be enabled when renderer is forced even with default controls');
    assert.equal(ui.button.dataset.custom, 'true');

    ctrlRenderer.value = 'webgpu';
    ctrlRenderer.dispatch('change');
    assert.deepEqual(setModes, ['webgpu']);

    // Clicking Reset invokes renderer resetToAuto and disables Reset once back to auto.
    resetBtn.dispatch('click', { detail: 1 });
    await Promise.resolve();
    assert.equal(resetCalled, 1);
    assert.equal(ctrlRenderer.value, 'auto');
    assert.equal(resetBtn.disabled, true);
    ui.destroy();
  });

  it('showRendererUnavailable renders one-click recovery buttons for forced WebGPU/WebGL and Retry when neither works', () => {
    // 1. Forced WebGPU unavailable -> Switch to WebGL + Use Auto
    const page1 = makeUnifiedPage();
    const storage1 = createMemoryPreferenceStorage();
    saveRendererModePref('webgpu', storage1);
    const loc1 = makeFakeLocation('/index.html?renderer=webgpu');

    const overlay1 = showRendererUnavailable({
      mode: 'webgpu',
      fromUrl: true,
      backend: null,
      unavailableReason: 'webgpu-unavailable',
      capabilities: { webgpu: false, webgl2: true },
    }, { document: page1.doc as unknown as Document, storage: storage1, location: loc1.location });

    assert.equal(overlay1.id, 'renderer-unavailable');
    const switchGlBtn = page1.doc.querySelector('#renderer-fallback-webgl')!;
    const autoBtn1 = page1.doc.querySelector('#renderer-fallback-auto')!;
    assert.ok(switchGlBtn && autoBtn1);
    switchGlBtn.dispatch('click');
    assert.equal(loadRendererModePref(storage1), 'webgl');
    assert.deepEqual(loc1.calls, [{ op: 'replace', url: '/index.html' }]);

    // 2. Forced WebGL unavailable -> Switch to WebGPU + Use Auto
    const page2 = makeUnifiedPage();
    const storage2 = createMemoryPreferenceStorage();
    const loc2 = makeFakeLocation('/index.html');
    showRendererUnavailable({
      mode: 'webgl',
      fromUrl: false,
      backend: null,
      unavailableReason: 'webgl-unavailable',
      capabilities: { webgpu: true, webgl2: false },
    }, { document: page2.doc as unknown as Document, storage: storage2, location: loc2.location });

    const switchGpuBtn = page2.doc.querySelector('#renderer-fallback-webgpu')!;
    assert.ok(switchGpuBtn);
    switchGpuBtn.dispatch('click');
    assert.equal(loadRendererModePref(storage2), 'webgpu');
    assert.deepEqual(loc2.calls, [{ op: 'reload' }]);

    // 3. Neither available -> Retry
    const page3 = makeUnifiedPage();
    const loc3 = makeFakeLocation('/index.html');
    showRendererUnavailable({
      mode: 'auto',
      fromUrl: false,
      backend: null,
      unavailableReason: 'none-available',
      capabilities: { webgpu: false, webgl2: false },
    }, { document: page3.doc as unknown as Document, location: loc3.location });

    const retryBtn = page3.doc.querySelector('#renderer-fallback-retry')!;
    assert.ok(retryBtn);
    retryBtn.dispatch('click');
    assert.deepEqual(loc3.calls, [{ op: 'reload' }]);

    // 4. Safe boot error uses textContent (no HTML injection)
    const page4 = makeUnifiedPage();
    const pre = showBootError(new Error('<img src=x onerror=alert(1)>'), { document: page4.doc as unknown as Document });
    assert.ok(pre.textContent?.includes('<img src=x onerror=alert(1)>'));
    assert.equal(page4.stage.children.length, 1);
  });
});
