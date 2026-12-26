// Unit tests for mobile-friendly web config menu (src/mobile-config-ui.ts)
// and docked cooperation with controls-ui.ts.
//
//   npm run test:mobile-config

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  MOBILE_CONFIG_MEDIA_QUERY,
  isSafeLinkHref,
  shouldUseMobileConfigLayout,
  wireMobileConfigUI,
  type MobileConfigStatus,
} from '../src/mobile-config-ui.js';
import { wireControlsUI } from '../src/controls-ui.js';
import { DEFAULT_CONTROLS_PREFS, DEFAULT_TOUCH_PREFS } from '../src/preferences.js';
import type { MediaQueryListLike } from '../src/touch-detect.js';

// ---- Minimal DOM stub with parent/sibling tracking + closest() -------------

class FakeClassList {
  private set = new Set<string>();
  add(...tokens: string[]) { for (const t of tokens) this.set.add(t); }
  remove(...tokens: string[]) { for (const t of tokens) this.set.delete(t); }
  toggle(token: string, force?: boolean) {
    if (force === undefined) {
      if (this.set.has(token)) { this.set.delete(token); return false; }
      this.set.add(token); return true;
    }
    if (force) this.set.add(token);
    else this.set.delete(token);
    return force;
  }
  contains(token: string) { return this.set.has(token); }
}

class FakeNode {
  id = '';
  className = '';
  classList = new FakeClassList();
  dataset: Record<string, string> = {};
  style: Record<string, string> & { setProperty?: (k: string, v: string) => void } = {
    setProperty(k: string, v: string) { (this as Record<string, unknown>)[k] = v; },
  };
  attributes = new Map<string, string>();
  children: FakeNode[] = [];
  parentNode: FakeNode | null = null;
  listeners = new Map<string, Array<{ fn: (e: any) => void; capture: boolean }>>();
  hidden = false;
  disabled = false;
  checked = false;
  value = '';
  min = '';
  max = '';
  step = '';
  type = '';
  htmlFor = '';
  href = '';
  target = '';
  rel = '';
  scrollTop = 0;
  private _textContent = '';

  constructor(public tagName: string, private doc: FakeDocument) {
    this.tagName = tagName.toUpperCase();
  }
  get textContent(): string {
    if (this.children.length === 0) return this._textContent;
    return this._textContent + this.children.map((c) => c.textContent).join('');
  }
  set textContent(v: string) {
    this.children = [];
    this._textContent = v;
  }
  setAttribute(k: string, v: string) {
    this.attributes.set(k, v);
    if (k === 'id') this.id = v;
    if (k === 'href') this.href = v;
  }
  getAttribute(k: string) {
    if (k === 'href' && this.href) return this.href;
    return this.attributes.get(k) ?? null;
  }
  appendChild(child: FakeNode) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    this.children.push(child);
    return child;
  }
  append(...kids: FakeNode[]) {
    for (const k of kids) this.appendChild(k);
  }
  insertBefore(child: FakeNode, ref: FakeNode | null) {
    if (child.parentNode) child.parentNode.removeChild(child);
    child.parentNode = this;
    const idx = ref ? this.children.indexOf(ref) : -1;
    if (idx >= 0) this.children.splice(idx, 0, child);
    else this.children.push(child);
    return child;
  }
  removeChild(child: FakeNode) {
    const idx = this.children.indexOf(child);
    if (idx >= 0) {
      this.children.splice(idx, 1);
      child.parentNode = null;
    }
    return child;
  }
  get parentElement(): FakeNode | null { return this.parentNode; }
  /** Enough of querySelectorAll for the sheet's focusable-element lookup. */
  querySelectorAll(_sel: string): FakeNode[] {
    const out: FakeNode[] = [];
    for (const c of this.children) {
      if (['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA'].includes(c.tagName) || (c.tagName === 'A' && c.href)) out.push(c);
      out.push(...c.querySelectorAll(_sel));
    }
    return out;
  }
  contains(other: unknown): boolean {
    if (other === this) return true;
    return this.children.some((c) => c.contains(other));
  }
  matches(sel: string): boolean {
    if (sel.startsWith('#')) return this.id === sel.slice(1);
    if (sel.startsWith('.')) {
      const cls = sel.slice(1);
      return this.classList.contains(cls) || this.className.split(/\s+/).includes(cls);
    }
    return false;
  }
  closest(sel: string): FakeNode | null {
    let cur: FakeNode | null = this;
    while (cur) {
      if (cur.matches(sel)) return cur;
      cur = cur.parentNode;
    }
    return null;
  }
  querySelector(sel: string): FakeNode | null {
    const parts = sel.trim().split(/\s+/);
    if (parts.length === 2) {
      const ancestor = this.querySelector(parts[0]);
      return ancestor ? ancestor.querySelector(parts[1]) : null;
    }
    for (const c of this.children) {
      if (c.matches(sel)) return c;
      const found = c.querySelector(sel);
      if (found) return found;
    }
    return null;
  }
  addEventListener(type: string, fn: (e: any) => void, capture = false) {
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: any) => void, capture = false) {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(type, list.filter((x) => x.fn !== fn || x.capture !== capture));
  }
  focus() { this.doc.activeElement = this; }
  blur() { if (this.doc.activeElement === this) this.doc.activeElement = null; }
  dispatch(type: string, event: Record<string, any> = {}) {
    const ev = {
      type,
      target: this,
      detail: 1,
      stopped: false,
      immStopped: false,
      defaultPrevented: false,
      stopPropagation() { this.stopped = true; },
      stopImmediatePropagation() { this.stopped = true; this.immStopped = true; },
      preventDefault() { this.defaultPrevented = true; },
      ...event,
    };
    for (const { fn } of [...(this.listeners.get(type) ?? [])]) {
      fn(ev);
      if (ev.immStopped) break;
    }
    return ev;
  }
}

class FakeDocument {
  body: FakeNode;
  activeElement: FakeNode | null = null;
  pointerLockElement: FakeNode | null = null;
  listeners = new Map<string, Array<(e: any) => void>>();
  constructor() { this.body = new FakeNode('body', this); }
  createElement(tag: string) { return new FakeNode(tag, this); }
  createElementNS(_ns: string, tag: string) { return new FakeNode(tag, this); }
  createTextNode(text: string) { const n = new FakeNode('#text', this); n.textContent = text; return n; }
  createComment(text: string) { const n = new FakeNode('#comment', this); n.textContent = text; return n; }
  querySelector(sel: string) { return this.body.querySelector(sel); }
  addEventListener(type: string, fn: (e: any) => void) {
    const list = this.listeners.get(type) ?? [];
    list.push(fn);
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: any) => void) {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(type, list.filter((f) => f !== fn));
  }
  dispatch(type: string, event: Record<string, any> = {}) {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn(event);
  }
}

class FakeWindow {
  innerWidth = 960;
  innerHeight = 600;
  listeners = new Map<string, Array<{ fn: (e: any) => void; capture: boolean }>>();
  addEventListener(type: string, fn: (e: any) => void, capture = false) {
    const list = this.listeners.get(type) ?? [];
    list.push({ fn, capture });
    this.listeners.set(type, list);
  }
  removeEventListener(type: string, fn: (e: any) => void, capture = false) {
    const list = this.listeners.get(type);
    if (!list) return;
    this.listeners.set(type, list.filter((x) => x.fn !== fn || x.capture !== capture));
  }
  dispatch(type: string, event: Record<string, any> = {}) {
    const ev = {
      type,
      stopped: false,
      immStopped: false,
      defaultPrevented: false,
      stopPropagation() { this.stopped = true; },
      stopImmediatePropagation() { this.stopped = true; this.immStopped = true; },
      preventDefault() { this.defaultPrevented = true; },
      ...event,
    };
    for (const { fn } of [...(this.listeners.get(type) ?? [])]) {
      fn(ev);
      if (ev.immStopped) break;
    }
    return ev;
  }
}

function buildTestPage(opts: { postProcess: boolean; touchActive: boolean; compactViewport: boolean }) {
  const doc = new FakeDocument();
  const win = new FakeWindow();

  const toolbar = doc.createElement('div');
  toolbar.id = 'toolbar';

  const packWrap = doc.createElement('span');
  packWrap.className = 'c-pack';
  const packSel = doc.createElement('select');
  packSel.id = 'render-pack';
  const packStatus = doc.createElement('span');
  packStatus.id = 'render-pack-status';
  packWrap.append(doc.createTextNode('render pack: '), packSel, packStatus);

  const controlsBtn = doc.createElement('button');
  controlsBtn.id = 'controls-btn';
  controlsBtn.className = 'c-controls';

  let filtersBtn: FakeNode | null = null;
  let filterPanel: FakeNode | null = null;
  let helpAnchor: FakeNode | null = null;
  let srcAnchor: FakeNode | null = null;

  if (opts.postProcess) {
    filtersBtn = doc.createElement('button');
    filtersBtn.id = 'filters-btn';
    toolbar.appendChild(filtersBtn);
  }
  toolbar.appendChild(packWrap);
  if (opts.postProcess) {
    srcAnchor = doc.createElement('a');
    srcAnchor.id = 'src';
    srcAnchor.setAttribute('href', 'https://example.com/shader');
    srcAnchor.textContent = 'src';
    toolbar.appendChild(srcAnchor);
  }
  toolbar.appendChild(controlsBtn);
  if (opts.postProcess) {
    helpAnchor = doc.createElement('a');
    helpAnchor.id = 'help';
    helpAnchor.setAttribute('href', 'https://github.com/greggman/WebGPU-DOOM/blob/main/docs/post-process-wgsl.md');
    toolbar.appendChild(helpAnchor);
  }
  doc.body.appendChild(toolbar);

  const stage = doc.createElement('div');
  stage.id = 'stage';
  if (opts.postProcess) {
    filterPanel = doc.createElement('div');
    filterPanel.id = 'filter-panel';
    filterPanel.className = 'fx-panel';
    filterPanel.hidden = true;
    stage.appendChild(filterPanel);
  }
  const canvas = doc.createElement('canvas');
  canvas.id = 'screen';
  stage.appendChild(canvas);
  doc.body.appendChild(stage);

  let touchActive = opts.touchActive;
  let compact = opts.compactViewport;
  let ctrlPrefs = { ...DEFAULT_CONTROLS_PREFS };
  let touchPrefs = { ...DEFAULT_TOUCH_PREFS };
  const controlsUi = wireControlsUI(canvas as unknown as HTMLCanvasElement, {
    getState: () => ctrlPrefs,
    setAlwaysRun: (on) => { ctrlPrefs = { ...ctrlPrefs, alwaysRun: on }; },
    setMouseSens: (v) => { ctrlPrefs = { ...ctrlPrefs, mouseSens: v }; },
    setMouseMove: (on) => { ctrlPrefs = { ...ctrlPrefs, mouseMove: on }; },
    setVerticalLook: (on) => { ctrlPrefs = { ...ctrlPrefs, verticalLook: on }; },
    setInvertMouseY: (on) => { ctrlPrefs = { ...ctrlPrefs, invertMouseY: on }; },
    setAutoAim: (on) => { ctrlPrefs = { ...ctrlPrefs, autoAim: on }; },
    setCrosshair: (on) => { ctrlPrefs = { ...ctrlPrefs, crosshair: on }; },
    resetDefaults: () => { ctrlPrefs = { ...DEFAULT_CONTROLS_PREFS }; touchPrefs = { ...DEFAULT_TOUCH_PREFS }; },
    touch: {
      getState: () => touchPrefs,
      getStatus: () => ({ active: touchActive, urlOverride: null }),
      setMode: (m) => { touchPrefs = { ...touchPrefs, mode: m }; },
      setOpacity: (o) => { touchPrefs = { ...touchPrefs, opacity: o }; },
      setLeftHanded: (lh) => { touchPrefs = { ...touchPrefs, leftHanded: lh }; },
    },
  }, { document: doc as unknown as Document, window: win as unknown as Window });

  const touchListeners = new Set<(active: boolean) => void>();
  const mqlListeners = new Set<() => void>();

  const mql: MediaQueryListLike = {
    get matches() { return compact; },
    addEventListener: (_t, fn) => { mqlListeners.add(fn); },
    removeEventListener: (_t, fn) => { mqlListeners.delete(fn); },
  };

  let status: MobileConfigStatus = {
    controlsCustomized: false,
    activeFilterCount: 0,
    nonDefaultPack: false,
    packStatus: 'ready',
  };
  const openEvents: boolean[] = [];
  const modeEvents: boolean[] = [];
  let syncCalls = 0;

  const ui = wireMobileConfigUI(canvas as unknown as HTMLCanvasElement, {
    isTouchActive: () => touchActive,
    onTouchActiveChange: (cb) => { touchListeners.add(cb); return () => touchListeners.delete(cb); },
    getStatus: () => status,
    syncControls: () => { syncCalls++; controlsUi.sync(); },
    onOpenChange: (o) => openEvents.push(o),
    onModeChange: (m) => modeEvents.push(m),
  }, {
    document: doc as unknown as Document,
    window: win as unknown as Window,
    matchMedia: (q) => {
      assert.equal(q, MOBILE_CONFIG_MEDIA_QUERY);
      return mql;
    },
  });

  return {
    doc,
    win,
    toolbar,
    stage,
    canvas,
    packWrap,
    filterPanel,
    controlsUi,
    ui,
    openEvents,
    modeEvents,
    getSyncCalls: () => syncCalls,
    setStatus(patch: Partial<MobileConfigStatus>) {
      status = { ...status, ...patch };
      ui.syncStatus();
    },
    setTouchActive(next: boolean) {
      touchActive = next;
      for (const fn of touchListeners) fn(next);
    },
    setCompact(next: boolean) {
      compact = next;
      for (const fn of mqlListeners) fn();
    },
  };
}

// ---- Tests -----------------------------------------------------------------

describe('Mobile web config layout decision & link validation', () => {
  it('activates mobile layout iff touchActive or compactViewport (and never while editing shaders)', () => {
    assert.equal(shouldUseMobileConfigLayout(false, false), false, 'desktop stays desktop');
    assert.equal(shouldUseMobileConfigLayout(true, false), true, 'tablet / ?touch=on activates mobile sheet');
    assert.equal(shouldUseMobileConfigLayout(false, true), true, 'phone with Touch Controls Off keeps mobile trigger');
    assert.equal(shouldUseMobileConfigLayout(true, true), true, 'phone portrait & landscape');
    assert.equal(shouldUseMobileConfigLayout(true, true, true), false, 'shader editor suppresses mobile docking');
  });

  it('rejects unsafe javascript: or empty hrefs when mirroring shader links', () => {
    assert.equal(isSafeLinkHref('https://github.com/greggman/WebGPU-DOOM'), true);
    assert.equal(isSafeLinkHref('./docs/post-process-wgsl.md'), true);
    assert.equal(isSafeLinkHref('javascript:alert(1)'), false);
    assert.equal(isSafeLinkHref('data:text/html,foo'), false);
    assert.equal(isSafeLinkHref('#'), false);
    assert.equal(isSafeLinkHref(''), false);
    assert.equal(isSafeLinkHref(null), false);
  });
});

describe('Mobile web config sheet docking, tabs, pause hooks, and desktop round-trip', () => {
  it('leaves desktop DOM completely untouched when touchActive=false and compactViewport=false', () => {
    const h = buildTestPage({ postProcess: true, touchActive: false, compactViewport: false });
    assert.equal(h.ui.isMobileMode(), false);
    assert.equal(h.doc.body.classList.contains('config-mobile'), false);
    assert.equal(h.packWrap.parentNode, h.toolbar, '.c-pack stays inside #toolbar on desktop');
    assert.equal(h.controlsUi.panel.parentNode, h.doc.body, '#controls-panel stays on body on desktop');
    assert.equal(h.filterPanel!.parentNode, h.stage, '#filter-panel stays inside #stage on desktop');
    assert.equal(h.doc.querySelector('#config-trigger-wrap')!.hidden, true);
    h.ui.destroy();
    h.controlsUi.destroy();
  });

  it('docks real controls/pack/filters on post-process phone, pauses while open, and restores exact desktop slots', () => {
    const h = buildTestPage({ postProcess: true, touchActive: true, compactViewport: true });
    assert.equal(h.ui.isMobileMode(), true);
    assert.equal(h.doc.body.classList.contains('config-mobile'), true);
    assert.equal(h.ui.isOpen(), false);
    assert.equal(h.doc.querySelector('#config-trigger-wrap')!.hidden, false);

    // Real nodes were reparented into the sheet (zero duplicated IDs).
    assert.ok((h.ui.sheet as unknown as FakeNode).contains(h.packWrap));
    assert.ok((h.ui.sheet as unknown as FakeNode).contains(h.controlsUi.panel as unknown as FakeNode));
    assert.ok((h.ui.sheet as unknown as FakeNode).contains(h.filterPanel!));

    // Closed by default: both docked panels hidden and game not paused.
    assert.equal(h.controlsUi.panel.hidden, true);
    assert.equal(h.filterPanel!.hidden, true);
    assert.deepEqual(h.openEvents, []);

    // Tap trigger -> opens sheet on Controls tab, notifies pause hook, sets body.config-open.
    (h.ui.trigger as unknown as FakeNode).dispatch('click');
    assert.equal(h.ui.isOpen(), true);
    assert.equal(h.ui.getActiveTab(), 'controls');
    assert.equal(h.doc.body.classList.contains('config-open'), true);
    assert.equal(h.controlsUi.panel.hidden, false);
    assert.equal(h.filterPanel!.hidden, true);
    assert.deepEqual(h.openEvents, [true]);
    assert.ok(h.getSyncCalls() >= 1);

    // Clicking inside the sheet header / switching to Graphics tab must NOT trigger controlsUi outside-click close.
    const tabGraphics = h.doc.querySelector('#mcfg-tab-graphics')!;
    h.doc.dispatch('pointerdown', { target: tabGraphics });
    tabGraphics.dispatch('click');
    assert.equal(h.ui.isOpen(), true);
    assert.equal(h.ui.getActiveTab(), 'graphics');
    assert.equal(h.controlsUi.panel.hidden, true);
    assert.equal(h.filterPanel!.hidden, false);

    // Status badges reflect active filters, custom controls, and loading render pack.
    h.setStatus({ controlsCustomized: true, activeFilterCount: 2, nonDefaultPack: true, packStatus: 'loading', packStatusText: 'Loading pack...' });
    assert.equal(h.doc.querySelector('#config-trigger-badge')!.textContent, '2');
    assert.equal(h.doc.querySelector('#config-trigger-badge')!.hidden, false);
    assert.equal(h.doc.querySelector('#mcfg-graphics-badge')!.textContent, '3');
    // Pack chip hides while sheet is open and shows once closed.
    assert.equal(h.doc.querySelector('#config-pack-chip')!.hidden, true);

    // Sloppy drag starting inside sheet and releasing on backdrop must NOT close sheet!
    const bd = h.ui.backdrop as unknown as FakeNode;
    bd.dispatch('pointerdown', { target: h.ui.sheet });
    bd.dispatch('click', { target: bd });
    assert.equal(h.ui.isOpen(), true);

    // Clean backdrop tap closes sheet, unpauses, returns focus to canvas, and shows loading chip.
    bd.dispatch('pointerdown', { target: bd });
    bd.dispatch('click', { target: bd });
    assert.equal(h.ui.isOpen(), false);
    assert.equal(h.doc.body.classList.contains('config-open'), false);
    assert.equal(h.doc.activeElement, h.canvas);
    assert.deepEqual(h.openEvents, [true, false]);
    assert.equal(h.doc.querySelector('#config-pack-chip')!.hidden, false);
    assert.equal(h.doc.querySelector('#config-pack-chip')!.textContent, 'Loading pack...');

    // Turning Touch Controls Off on a phone (compactViewport still true) keeps mobile trigger reachable!
    h.setTouchActive(false);
    assert.equal(h.ui.isMobileMode(), true);
    assert.equal(h.doc.querySelector('#config-trigger-wrap')!.hidden, false);

    // Re-open and press Escape -> closes cleanly and stops propagation.
    h.ui.open('controls');
    const esc = h.win.dispatch('keydown', { code: 'Escape' });
    assert.equal(h.ui.isOpen(), false);
    assert.equal(esc.defaultPrevented, true);
    assert.equal(esc.immStopped, true);

    // Returning to desktop (both touchActive=false and compactViewport=false) restores exact DOM positions!
    h.ui.open('graphics');
    h.setCompact(false);
    assert.equal(h.ui.isMobileMode(), false);
    assert.equal(h.ui.isOpen(), false);
    assert.equal(h.doc.body.classList.contains('config-mobile'), false);
    assert.equal(h.packWrap.parentNode, h.toolbar);
    assert.equal(h.controlsUi.panel.parentNode, h.doc.body);
    assert.equal(h.filterPanel!.parentNode, h.stage);
    // Exact order inside #toolbar restored: filtersBtn, packWrap, srcAnchor, controlsBtn, helpAnchor.
    assert.deepEqual(
      h.toolbar.children.map((c) => c.id || c.className),
      ['filters-btn', 'c-pack', 'src', 'controls-btn', 'help'],
    );
    assert.equal(h.openEvents[h.openEvents.length - 1], false);

    h.ui.destroy();
    h.controlsUi.destroy();
  });

  it('uses a single unified Settings view (no tabs) on plain pages (index.html / index-webgl2.html)', () => {
    const h = buildTestPage({ postProcess: false, touchActive: true, compactViewport: true });
    assert.equal(h.ui.isMobileMode(), true);
    assert.equal(h.doc.querySelector('#mcfg-tab-controls'), null, 'no redundant tab bar on plain pages');
    assert.equal(h.doc.querySelector('#mcfg-tab-graphics'), null);

    h.ui.open();
    assert.equal(h.ui.isOpen(), true);
    assert.equal(h.controlsUi.panel.hidden, false);
    assert.ok((h.ui.sheet as unknown as FakeNode).contains(h.packWrap), 'Render Pack lives in the single Settings view');
    assert.ok((h.ui.sheet as unknown as FakeNode).contains(h.controlsUi.panel as unknown as FakeNode));

    // Done button closes and returns focus to canvas.
    h.doc.querySelector('#mcfg-close')!.dispatch('click');
    assert.equal(h.ui.isOpen(), false);
    assert.equal(h.doc.activeElement, h.canvas);

    // Switching back to desktop restores exact plain-page toolbar order: c-pack, controls-btn.
    h.setTouchActive(false);
    h.setCompact(false);
    assert.deepEqual(
      h.toolbar.children.map((c) => c.id || c.className),
      ['c-pack', 'controls-btn'],
    );

    h.ui.destroy();
    h.controlsUi.destroy();
  });
  it('moves focus into the open sheet, traps Tab inside it, and restores focus on close', () => {
    const h = buildTestPage({ postProcess: true, touchActive: true, compactViewport: true });
    const sheet = h.ui.sheet as unknown as FakeNode;
    const trigger = h.ui.trigger as unknown as FakeNode;
    trigger.focus();
    trigger.dispatch('click');
    assert.equal(h.ui.isOpen(), true);
    const tabControls = h.doc.querySelector('#mcfg-tab-controls')!;
    assert.ok(h.doc.activeElement === tabControls, 'focus moves to the first sheet control');

    // Shift+Tab from the first control wraps to the last; Tab from the last wraps to the first.
    const shiftTab = h.win.dispatch('keydown', { key: 'Tab', code: 'Tab', shiftKey: true });
    assert.equal(shiftTab.defaultPrevented, true);
    const last = h.doc.activeElement!;
    assert.ok(sheet.contains(last) && last !== tabControls, 'Shift+Tab from the first control wraps to the last');
    const tab = h.win.dispatch('keydown', { key: 'Tab', code: 'Tab' });
    assert.equal(tab.defaultPrevented, true);
    assert.ok(h.doc.activeElement === tabControls, 'Tab from the last control wraps to the first');

    // Focus that escaped the sheet is pulled back in.
    h.canvas.focus();
    h.win.dispatch('keydown', { key: 'Tab', code: 'Tab' });
    assert.ok(sheet.contains(h.doc.activeElement), 'Tab pulls focus back into the sheet');

    // Done restores focus to the trigger that opened the sheet.
    h.doc.querySelector('#mcfg-close')!.dispatch('click');
    assert.equal(h.ui.isOpen(), false);
    assert.ok(h.doc.activeElement === trigger, 'focus returns to the trigger');

    h.ui.destroy();
    h.controlsUi.destroy();
  });

  it('consumes Escape on a tablet in Auto touch mode even though the key switches touch mode off first', () => {
    const h = buildTestPage({ postProcess: true, touchActive: true, compactViewport: false });
    assert.equal(h.ui.isMobileMode(), true);
    // TouchDetector's window capture listener is registered before the sheet's.
    h.win.listeners.get('keydown')!.unshift({ fn: () => h.setTouchActive(false), capture: true });

    h.ui.open('controls');
    const esc = h.win.dispatch('keydown', { code: 'Escape', key: 'Escape' });
    assert.equal(esc.immStopped, true, 'Escape never reaches the game menu');
    assert.equal(esc.defaultPrevented, true);
    assert.equal(h.ui.isOpen(), false);
    assert.equal(h.ui.isMobileMode(), false, 'deferred switch to desktop applies once the sheet closes');
    assert.ok(h.controlsUi.panel.parentNode === (h.doc.body as unknown), 'controls panel restored to desktop slot');

    h.ui.destroy();
    h.controlsUi.destroy();
  });

  it('re-evaluates the layout when the shader editor opens or closes', () => {
    const h = buildTestPage({ postProcess: true, touchActive: false, compactViewport: false });
    h.doc.body.classList.add('editing');
    h.win.dispatch('resize');
    h.setCompact(true);
    assert.equal(h.ui.isMobileMode(), false, 'editor suppresses the mobile sheet');

    // Closing the editor removes body.editing and fires a window resize.
    h.doc.body.classList.remove('editing');
    h.win.dispatch('resize');
    assert.equal(h.ui.isMobileMode(), true);

    // Opening it again while docked returns the panels to the desktop toolbar.
    h.doc.body.classList.add('editing');
    h.win.dispatch('resize');
    assert.equal(h.ui.isMobileMode(), false);
    assert.ok(h.packWrap.parentNode === h.toolbar, 'render pack restored to toolbar');

    const resizeListeners = h.win.listeners.get('resize')!.length;
    h.ui.destroy();
    assert.equal(h.win.listeners.get('resize')!.length, resizeListeners - 1, 'destroy removes the resize listener');
    h.controlsUi.destroy();
  });

  it('mobile Graphics meta card renders Shader Source and Shader Docs (?) links only, omitting any Author:/License: links', () => {
    const h = buildTestPage({ postProcess: true, touchActive: true, compactViewport: true });
    // Even if legacy #author / #license anchors existed on a custom page, mobile UI must not render them.
    const legacyAuthor = h.doc.createElement('a');
    legacyAuthor.id = 'author';
    legacyAuthor.setAttribute('href', 'https://example.com/author');
    legacyAuthor.textContent = 'Mattias';
    const legacyLicense = h.doc.createElement('a');
    legacyLicense.id = 'license';
    legacyLicense.setAttribute('href', 'https://example.com/license');
    legacyLicense.textContent = 'CC-BY-NC-SA';
    h.toolbar.append(legacyAuthor, legacyLicense);

    h.ui.open('graphics');
    const metaCard = h.doc.querySelector('.mcfg-meta-card')!;
    assert.equal(metaCard.hidden, false);
    const links = metaCard.querySelectorAll('a');
    assert.deepEqual(
      links.map((a) => ({ text: a.textContent, href: a.href })),
      [
        { text: 'Shader Source', href: 'https://example.com/shader' },
        { text: 'Shader Docs', href: 'https://github.com/greggman/WebGPU-DOOM/blob/main/docs/post-process-wgsl.md' },
      ],
    );
    assert.ok(!/\bauthor:/i.test(metaCard.textContent), 'mobile meta card must not render Author:');
    assert.ok(!/\blicense:/i.test(metaCard.textContent), 'mobile meta card must not render License:');

    // When #src is cleared (e.g. built-in effect with no external source), only Shader Docs remains.
    const srcAnchor = h.doc.querySelector('#src')!;
    srcAnchor.href = '';
    srcAnchor.attributes.delete('href');
    h.ui.syncStatus();
    const docsOnly = metaCard.querySelectorAll('a');
    assert.deepEqual(
      docsOnly.map((a) => a.textContent),
      ['Shader Docs'],
    );

    h.ui.destroy();
    h.controlsUi.destroy();
  });
});
