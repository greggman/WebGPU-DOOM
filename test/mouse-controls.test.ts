import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULT_MOUSE_FACTOR,
  MAX_PITCH_DEG,
  MAX_PITCH_RAD,
  MOUSE_FORWARD_DIVISOR,
  MOUSE_SENS_DEFAULT,
  MOUSE_SENS_MAX,
  MOUSE_SENS_MIN,
  MOUSE_SENS_STEPS,
  MOUSE_SPIKE_PX,
  ANGLE_TURN_TO_RAD,
  MouseControls,
  clampMouseSens,
  clampPitch,
  mouseSensitivityFactor,
  mouseSensitivityLabel,
  mouseSensitivityDisplay,
  pitchToSlope,
} from '../src/mouse_controls.js';
import { wireControlsUI } from '../src/controls-ui.js';
import {
  CROSSHAIR_PATCH_NAME,
  CROSSHAIR_SIZE,
  buildCrosshairQuad,
  createCrosshairPatch,
  shouldDrawCrosshair,
} from '../src/crosshair.js';
import { VIRT_W, VIRT_H } from '../src/hud2d.js';
import { Menu } from '../src/m_menu.js';
import { Wad } from '../src/wad.js';
import { decodePatch } from '../src/patch.js';
import { fontLumps } from '../src/st_stuff.js';
import { menuLumps } from '../src/m_menu.js';
import { G_LoadLevel } from '../src/g_level.js';
import { FRACUNIT } from '../src/m_fixed.js';
import { MF, MT, WP } from '../src/info.js';
import { R_PointToAngle2 } from '../src/r_point.js';
import { A_FirePistol, A_FireShotgun, A_FireCGun, A_Punch, A_Saw, A_BFGSpray } from '../src/p_pspr.js';
import { P_SpawnMobj, P_SpawnPlayerMissile } from '../src/p_mobj.js';
import { P_SetThingPosition, P_UnsetThingPosition } from '../src/p_blockmap.js';
import { P_Ticker } from '../src/p_ticker.js';
import { M_ClearRandom } from '../src/m_random.js';
import type { PMobj } from '../src/p_local.js';

function loadSharewareWad(): Wad {
  const buf = readFileSync('./doom1.wad');
  return new Wad(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
}

describe('Mouse sensitivity & expanded slider range', () => {
  it('increases default sensitivity 5x over previous value of 8', () => {
    assert.equal(MOUSE_SENS_DEFAULT, 10);
    assert.equal(DEFAULT_MOUSE_FACTOR, 40);
    assert.equal(mouseSensitivityFactor(MOUSE_SENS_DEFAULT), 40);
    assert.equal(mouseSensitivityLabel(MOUSE_SENS_DEFAULT), '1.0X');
  });

  it('spans a wide monotonic logarithmic range from fine low to ultra-fast high', () => {
    assert.equal(MOUSE_SENS_STEPS, 21);
    assert.equal(MOUSE_SENS_MIN, 0);
    assert.equal(MOUSE_SENS_MAX, 20);

    const minFactor = mouseSensitivityFactor(MOUSE_SENS_MIN);
    const midFactor = mouseSensitivityFactor(MOUSE_SENS_DEFAULT);
    const maxFactor = mouseSensitivityFactor(MOUSE_SENS_MAX);

    assert.ok(minFactor < 8, `min sensitivity ${minFactor} should be finer than old default 8`);
    assert.ok(Math.abs(minFactor - 4) < 1e-9);
    assert.equal(midFactor, 40);
    assert.ok(Math.abs(maxFactor - 400) < 1e-9);
    assert.equal(mouseSensitivityLabel(0), '0.1X');
    assert.equal(mouseSensitivityLabel(20), '10.0X');

    let prev = 0;
    for (let v = MOUSE_SENS_MIN; v <= MOUSE_SENS_MAX; v++) {
      const f = mouseSensitivityFactor(v);
      assert.ok(f > prev, `sensitivity must increase strictly at step ${v}`);
      prev = f;
    }
  });

  it('clamps out-of-range sensitivity values cleanly', () => {
    assert.equal(clampMouseSens(-10), MOUSE_SENS_MIN);
    assert.equal(clampMouseSens(999), MOUSE_SENS_MAX);
    assert.equal(mouseSensitivityFactor(-5), mouseSensitivityFactor(MOUSE_SENS_MIN));
    assert.equal(mouseSensitivityFactor(50), mouseSensitivityFactor(MOUSE_SENS_MAX));
  });

  it('preserves sub-unit turn remainder at fine low sensitivity and rejects spikes', () => {
    const mc = new MouseControls();
    mc.setSensitivity(0); // factor = 4.0
    mc.onMouseMove(0.1, 0); // -0.4 turn
    const d1 = mc.drainTic(50);
    assert.equal(d1.angleTurn, 0);
    mc.onMouseMove(0.1, 0); // -0.8 total -> rounds to -1, leaves +0.2
    const d2 = mc.drainTic(50);
    assert.equal(d2.angleTurn, -1);

    // Pointer-lock cursor warp spikes (> MOUSE_SPIKE_PX) are dropped completely.
    mc.clearAccumulators();
    mc.onMouseMove(MOUSE_SPIKE_PX + 1, 0);
    mc.onMouseMove(0, -(MOUSE_SPIKE_PX + 1));
    const d3 = mc.drainTic(50);
    assert.equal(d3.angleTurn, 0);
    assert.equal(d3.forwardMove, 0);
    assert.equal(d3.pitchDelta, 0);
  });
});

describe('Mouse Y-axis modes & pitch clamping', () => {
  it('defaults to original DOOM mouse forward/backward movement', () => {
    const mc = new MouseControls();
    assert.equal(mc.mouseMove, true);
    assert.equal(mc.verticalLook, false);
    assert.equal(mc.invertY, false);
    assert.equal(mc.yAxisMode, 'move');

    // Pushing mouse forward (negative dy) moves forward (+forwardMove) at 1/8 ratio.
    mc.onMouseMove(0, -4);
    const fwd = mc.drainTic(50);
    assert.equal(fwd.forwardMove, Math.round(4 * (DEFAULT_MOUSE_FACTOR / MOUSE_FORWARD_DIVISOR)));
    assert.equal(fwd.pitchDelta, 0);

    // Pulling mouse backward (positive dy) moves backward (-forwardMove).
    mc.onMouseMove(0, 6);
    const back = mc.drainTic(50);
    assert.equal(back.forwardMove, -Math.round(6 * (DEFAULT_MOUSE_FACTOR / MOUSE_FORWARD_DIVISOR)));
    assert.equal(back.pitchDelta, 0);

    // Clamps to maxForward (50) and does not coast on the following tic.
    mc.onMouseMove(0, -100);
    const clamped = mc.drainTic(50);
    assert.equal(clamped.forwardMove, 50);
    const next = mc.drainTic(50);
    assert.equal(next.forwardMove, 0);
  });

  it('disables mouse forward/back movement cleanly for modern horizontal-only mode', () => {
    const mc = new MouseControls();
    mc.setMouseMove(false);
    assert.equal(mc.mouseMove, false);
    assert.equal(mc.verticalLook, false);
    assert.equal(mc.yAxisMode, 'off');

    mc.onMouseMove(10, -25);
    const d = mc.drainTic(50);
    assert.equal(d.angleTurn, -10 * DEFAULT_MOUSE_FACTOR);
    assert.equal(d.forwardMove, 0);
    assert.equal(d.pitchDelta, 0);
  });

  it('switches cleanly between mouse forward/back and vertical mouselook (mutually exclusive)', () => {
    const mc = new MouseControls();
    assert.equal(mc.mouseMove, true);

    mc.setVerticalLook(true);
    assert.equal(mc.verticalLook, true);
    assert.equal(mc.mouseMove, false);
    assert.equal(mc.yAxisMode, 'look');

    // Non-inverted FPS default: pushing forward (dy < 0) pitches UP (+pitchDelta).
    mc.onMouseMove(10, -10);
    const d1 = mc.drainTic(50);
    assert.equal(d1.forwardMove, 0);
    assert.equal(d1.angleTurn, -10 * DEFAULT_MOUSE_FACTOR);
    // Isotropic horizontal and vertical radians/px.
    const expectedPitch = 10 * DEFAULT_MOUSE_FACTOR * ANGLE_TURN_TO_RAD;
    assert.ok(Math.abs(d1.pitchDelta - expectedPitch) < 1e-12);

    // Invert-Y reverses pitch direction.
    mc.setInvertY(true);
    mc.onMouseMove(0, -10);
    const d2 = mc.drainTic(50);
    assert.ok(Math.abs(d2.pitchDelta + expectedPitch) < 1e-12);

    // Re-enabling mouseMove automatically turns verticalLook off.
    mc.setMouseMove(true);
    assert.equal(mc.mouseMove, true);
    assert.equal(mc.verticalLook, false);
    assert.equal(mc.yAxisMode, 'move');
  });

  it('clamps vertical pitch symmetrically to ±MAX_PITCH_RAD and computes exact slopes', () => {
    assert.equal(MAX_PITCH_DEG, 75);
    assert.equal(clampPitch(10), MAX_PITCH_RAD);
    assert.equal(clampPitch(-10), -MAX_PITCH_RAD);
    assert.equal(clampPitch(Number.NaN), 0);
    assert.equal(pitchToSlope(0), 0);
    assert.equal(pitchToSlope(Math.PI / 4), FRACUNIT); // tan(45°) == 1.0
    assert.equal(pitchToSlope(-Math.PI / 4), -FRACUNIT);
    assert.equal(pitchToSlope(10), pitchToSlope(MAX_PITCH_RAD));
  });
});

describe('Options Menu integration', () => {
  it('keeps the vanilla 6-item Options layout with expanded 21-step sensitivity slider within 320x200 bounds', () => {
    const wad = loadSharewareWad();
    const patchOf = new Map<string, ReturnType<typeof decodePatch>>();
    for (const name of [...menuLumps(), ...fontLumps()]) {
      if (wad.checkNumForName(name) >= 0) patchOf.set(name, decodePatch(wad.lump(name)));
    }

    let observedSens = -1;
    let sensCalls = 0;

    const menu = new Menu({
      newGame: () => {},
      setMouseSens: (v) => {
        observedSens = v;
        sensCalls++;
      },
    });

    assert.deepEqual(menu.getOptions(), {
      sfxVol: 8,
      musVol: 8,
      screenSize: 7,
      messagesOn: true,
      detail: 0,
      gamma: 0,
    });
    assert.equal(menu.mouseSensitivity, MOUSE_SENS_DEFAULT);
    assert.equal(observedSens, MOUSE_SENS_DEFAULT);
    assert.equal(sensCalls, 1);

    // Open Main -> Options (item 1).
    menu.open();
    menu.key('ArrowDown');
    menu.key('Enter');

    const checkBounds = (quads: ReturnType<Menu['build']>) => {
      for (const q of quads) {
        const img = patchOf.get(q.name);
        assert.ok(img, `missing patch ${q.name}`);
        const x0 = q.x - img.leftOffset;
        const y0 = q.y - img.topOffset;
        assert.ok(x0 >= 0 && x0 + img.width <= VIRT_W, `quad ${q.name} x=[${x0},${x0 + img.width}] out of [0,${VIRT_W}]`);
        assert.ok(y0 >= 0 && y0 + img.height <= 168, `quad ${q.name} y=[${y0},${y0 + img.height}] overlaps status bar`);
      }
    };

    const quads = menu.build(patchOf);
    checkBounds(quads);

    // Verify exact vanilla DOOM Options layout: title + 6 graphic items (End Game first), no extra STCFN toggle labels.
    assert.equal(quads[0].name, 'M_OPTTTL');
    assert.equal(quads[0].x, 108);
    assert.equal(quads[0].y, 15);
    const lumpNames = quads.filter((q) => q.name.startsWith('M_') && q.name !== 'M_THERML' && q.name !== 'M_THERMM' && q.name !== 'M_THERMR' && q.name !== 'M_THERMO' && q.name !== 'M_SKULL1' && q.name !== 'M_SKULL2').map((q) => q.name);
    assert.deepEqual(lumpNames, ['M_OPTTTL', 'M_ENDGAM', 'M_MESSG', 'M_MSGON', 'M_DETAIL', 'M_GDHIGH', 'M_SCRNSZ', 'M_MSENS', 'M_SVOL']);
    assert.ok(lumpNames.includes('M_MESSG'));
    assert.ok(lumpNames.includes('M_DETAIL'));
    assert.ok(lumpNames.includes('M_SCRNSZ'));
    assert.ok(lumpNames.includes('M_MSENS'));
    assert.ok(lumpNames.includes('M_SVOL'));
    const svol = quads.find((q) => q.name === 'M_SVOL')!;
    const svolImg = patchOf.get('M_SVOL')!;
    assert.ok(svol.y + svolImg.height <= 168, `M_SVOL should sit above the status bar (bottom=${svol.y + svolImg.height})`);

    // Navigate to Mouse Sensitivity (index 4: End Game, Messages, Detail, Screen Size, Mouse Sens)
    // and test full 0..20 range + bounds at 0.1X and 10.0X.
    menu.key('ArrowDown'); // 1: Messages
    menu.key('ArrowDown'); // 2: Detail
    menu.key('ArrowDown'); // 3: Screen Size
    menu.key('ArrowDown'); // 4: Mouse Sensitivity
    for (let i = 0; i < 25; i++) menu.key('ArrowRight');
    assert.equal(observedSens, MOUSE_SENS_MAX);
    checkBounds(menu.build(patchOf));
    for (let i = 0; i < 30; i++) menu.key('ArrowLeft');
    assert.equal(observedSens, MOUSE_SENS_MIN);
    checkBounds(menu.build(patchOf));
    for (let i = 0; i < MOUSE_SENS_DEFAULT; i++) menu.key('ArrowRight');
    assert.equal(observedSens, MOUSE_SENS_DEFAULT);

    // syncMouseSens updates Menu without re-triggering hooks.setMouseSens.
    const callsBeforeSync = sensCalls;
    menu.syncMouseSens(17);
    assert.equal(menu.mouseSensitivity, 17);
    assert.equal(sensCalls, callsBeforeSync);
  });
});

describe('Top Web UI Controls panel binding & bidirectional sync', () => {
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

  class FakeElement {
    id = '';
    className = '';
    classList = new FakeClassList();
    dataset: Record<string, string> = {};
    style: Record<string, string> = {};
    attributes = new Map<string, string>();
    children: FakeElement[] = [];
    parentNode: FakeElement | null = null;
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
    private _textContent = '';
    rect = { left: 820, right: 920, top: 6, bottom: 34, width: 100, height: 28 };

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
    }
    getAttribute(k: string) { return this.attributes.get(k) ?? null; }
    appendChild(child: FakeElement) {
      child.parentNode = this;
      this.children.push(child);
      return child;
    }
    insertBefore(child: FakeElement, ref: FakeElement | null) {
      child.parentNode = this;
      const idx = ref ? this.children.indexOf(ref) : -1;
      if (idx >= 0) this.children.splice(idx, 0, child);
      else this.children.push(child);
      return child;
    }
    removeChild(child: FakeElement) {
      const idx = this.children.indexOf(child);
      if (idx >= 0) {
        this.children.splice(idx, 1);
        child.parentNode = null;
      }
      return child;
    }
    contains(other: any): boolean {
      if (other === this) return true;
      return this.children.some((c) => c.contains(other));
    }
    getBoundingClientRect() { return this.rect; }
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
    querySelector(sel: string): FakeElement | null {
      for (const c of this.children) {
        if (sel.startsWith('#') && c.id === sel.slice(1)) return c;
        if (sel.startsWith('.') && c.className.split(/\s+/).includes(sel.slice(1))) return c;
        const found = c.querySelector(sel);
        if (found) return found;
      }
      return null;
    }
    dispatch(type: string, event: Record<string, any> = {}) {
      const ev = {
        type,
        target: this,
        detail: 0,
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
    body: FakeElement;
    activeElement: FakeElement | null = null;
    pointerLockElement: FakeElement | null = null;
    exitPointerLockCalls = 0;
    listeners = new Map<string, Array<(e: any) => void>>();
    constructor() {
      this.body = new FakeElement('body', this);
    }
    createElement(tag: string) { return new FakeElement(tag, this); }
    createTextNode(text: string) {
      const el = new FakeElement('#text', this);
      el.textContent = text;
      return el;
    }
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
    exitPointerLock() {
      this.exitPointerLockCalls++;
      this.pointerLockElement = null;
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

  function setupHarness(withToolbar = true) {
    const doc = new FakeDocument();
    const win = new FakeWindow();
    if (withToolbar) {
      const toolbar = doc.createElement('div');
      toolbar.id = 'toolbar';
      const btn = doc.createElement('button');
      btn.id = 'controls-btn';
      toolbar.appendChild(btn);
      doc.body.appendChild(toolbar);
    }
    const canvas = doc.createElement('canvas');
    canvas.id = 'screen';
    doc.body.appendChild(canvas);

    const mc = new MouseControls();
    let autoAim = true;
    let crosshair = false;
    let alwaysRun = false;
    let ui: ReturnType<typeof wireControlsUI> | null = null;

    const menu = new Menu({
      newGame: () => {},
      setMouseSens: (v) => {
        mc.setSensitivity(v);
        ui?.sync();
      },
    });

    ui = wireControlsUI(canvas as any, {
      getState: () => ({
        alwaysRun,
        mouseSens: mc.sensitivity,
        mouseMove: mc.mouseMove,
        verticalLook: mc.verticalLook,
        invertMouseY: mc.invertY,
        autoAim,
        crosshair,
      }),
      setAlwaysRun: (on) => { alwaysRun = on; ui?.sync(); },
      setMouseSens: (v) => {
        mc.setSensitivity(v);
        menu.syncMouseSens(mc.sensitivity);
        ui?.sync();
      },
      setMouseMove: (on) => { mc.setMouseMove(on); ui?.sync(); },
      setVerticalLook: (on) => { mc.setVerticalLook(on); ui?.sync(); },
      setInvertMouseY: (on) => { mc.setInvertY(on); ui?.sync(); },
      setAutoAim: (on) => { autoAim = on; ui?.sync(); },
      setCrosshair: (on) => { crosshair = on; ui?.sync(); },
      resetDefaults: () => {
        alwaysRun = false;
        mc.setSensitivity(MOUSE_SENS_DEFAULT);
        mc.setInvertY(false);
        mc.setMouseMove(true);
        autoAim = true;
        crosshair = false;
        menu.syncMouseSens(mc.sensitivity);
        ui?.sync();
      },
    }, { document: doc as any, window: win as any });

    return { doc, win, canvas, mc, menu, ui, getAutoAim: () => autoAim, getCrosshair: () => crosshair };
  }

  it('mounts cleanly both in #toolbar and standalone, with accurate defaults and reset state', () => {
    const h1 = setupHarness(true);
    assert.equal(h1.ui.isOpen(), false);
    assert.equal(h1.ui.panel.hidden, true);
    assert.equal(h1.ui.button.getAttribute('aria-expanded'), 'false');

    const slider = h1.doc.querySelector('#ctrl-mouse-sens')!;
    const sensVal = h1.doc.querySelector('#ctrl-mouse-sens-val')!;
    const mouseMove = h1.doc.querySelector('#ctrl-mouse-move')!;
    const vertLook = h1.doc.querySelector('#ctrl-vertical-look')!;
    const invertY = h1.doc.querySelector('#ctrl-invert-y')!;
    const autoAim = h1.doc.querySelector('#ctrl-auto-aim')!;
    const crosshair = h1.doc.querySelector('#ctrl-crosshair')!;
    const resetBtn = h1.doc.querySelector('#ctrl-reset')!;

    assert.equal(slider.value, String(MOUSE_SENS_DEFAULT));
    assert.equal(sensVal.textContent, mouseSensitivityDisplay(MOUSE_SENS_DEFAULT));
    assert.equal(mouseMove.checked, true);
    assert.equal(vertLook.checked, false);
    assert.equal(invertY.checked, false);
    assert.equal(invertY.disabled, true);
    assert.equal(autoAim.checked, true);
    assert.equal(crosshair.checked, false);
    assert.equal(resetBtn.disabled, true);

    h1.ui.destroy();

    const h2 = setupHarness(false);
    assert.ok(h2.ui.button.classList.contains('ctrl-floating'));
    h2.ui.destroy();
  });

  it('bidirectionally syncs mouse sensitivity between top web UI slider and in-game Options menu', () => {
    const { doc, mc, menu, ui } = setupHarness();
    const slider = doc.querySelector('#ctrl-mouse-sens')!;
    const sensVal = doc.querySelector('#ctrl-mouse-sens-val')!;

    // 1. Web UI slider -> MouseControls + Menu
    slider.value = '20';
    slider.dispatch('input');
    assert.equal(mc.sensitivity, 20);
    assert.equal(menu.mouseSensitivity, 20);
    assert.equal(sensVal.textContent, '10.0×');
    assert.equal(ui.button.dataset.custom, 'true');

    // 2. In-game Options menu slider -> MouseControls + Web UI
    menu.open();
    menu.key('ArrowDown'); // Options
    menu.key('Enter');
    menu.key('ArrowDown'); // Messages
    menu.key('ArrowDown'); // Detail
    menu.key('ArrowDown'); // Screen Size
    menu.key('ArrowDown'); // Mouse Sens
    for (let i = 0; i < 20; i++) menu.key('ArrowLeft');
    assert.equal(mc.sensitivity, 0);
    assert.equal(slider.value, '0');
    assert.equal(sensVal.textContent, '0.1×');

    ui.destroy();
  });

  it('enforces Y-axis mutual exclusivity, Invert Y enablement, live toggles, and Reset', () => {
    const { doc, mc, menu, ui, getAutoAim, getCrosshair } = setupHarness();
    const mouseMove = doc.querySelector('#ctrl-mouse-move')!;
    const vertLook = doc.querySelector('#ctrl-vertical-look')!;
    const invertY = doc.querySelector('#ctrl-invert-y')!;
    const autoAimEl = doc.querySelector('#ctrl-auto-aim')!;
    const crosshairEl = doc.querySelector('#ctrl-crosshair')!;
    const resetBtn = doc.querySelector('#ctrl-reset')!;

    // Turn on Vertical Look -> disables Mouse Move & enables Invert Y.
    vertLook.checked = true;
    vertLook.dispatch('change');
    assert.equal(mc.verticalLook, true);
    assert.equal(mc.mouseMove, false);
    assert.equal(mouseMove.checked, false);
    assert.equal(invertY.disabled, false);

    // Enable Invert Y, Auto-Aim OFF, Crosshair ON.
    invertY.checked = true;
    invertY.dispatch('change');
    autoAimEl.checked = false;
    autoAimEl.dispatch('change');
    crosshairEl.checked = true;
    crosshairEl.dispatch('change');
    assert.equal(mc.invertY, true);
    assert.equal(getAutoAim(), false);
    assert.equal(getCrosshair(), true);
    assert.equal(resetBtn.disabled, false);

    // Turn Mouse Move back ON -> disables Vertical Look & disables Invert Y control.
    mouseMove.checked = true;
    mouseMove.dispatch('change');
    assert.equal(mc.mouseMove, true);
    assert.equal(mc.verticalLook, false);
    assert.equal(vertLook.checked, false);
    assert.equal(invertY.disabled, true);

    // Reset restores all defaults and syncs Menu.
    doc.querySelector('#ctrl-mouse-sens')!.value = '16';
    doc.querySelector('#ctrl-mouse-sens')!.dispatch('input');
    resetBtn.dispatch('click', { detail: 1 });
    assert.equal(mc.sensitivity, MOUSE_SENS_DEFAULT);
    assert.equal(menu.mouseSensitivity, MOUSE_SENS_DEFAULT);
    assert.equal(mc.mouseMove, true);
    assert.equal(mc.verticalLook, false);
    assert.equal(mc.invertY, false);
    assert.equal(getAutoAim(), true);
    assert.equal(getCrosshair(), false);
    assert.equal(resetBtn.disabled, true);
    assert.equal(ui.button.dataset.custom, undefined);

    ui.destroy();
  });

  it('prevents pointer-lock/focus stealing and handles Escape, outside click, and viewport clamping', () => {
    const { doc, win, canvas, ui } = setupHarness();
    win.innerHeight = 260;

    // Opening exits existing pointer lock and positions within short viewport.
    doc.pointerLockElement = canvas;
    const clickEv = ui.button.dispatch('click', { detail: 1 });
    assert.equal(clickEv.stopped, true);
    assert.equal(doc.exitPointerLockCalls, 1);
    assert.equal(ui.isOpen(), true);
    assert.ok(parseInt(ui.panel.style.maxHeight, 10) <= 260);

    // Mouse down on panel does not bubble to canvas.
    const md = ui.panel.dispatch('mousedown');
    assert.equal(md.stopped, true);

    // Mouse click on a checkbox blurs it and focuses canvas.
    const crosshair = doc.querySelector('#ctrl-crosshair')!;
    crosshair.focus();
    crosshair.dispatch('click', { detail: 1 });
    assert.equal(doc.activeElement, canvas);

    // Escape closes panel first, stops immediate propagation, and focuses canvas.
    const esc = win.dispatch('keydown', { code: 'Escape' });
    assert.equal(ui.isOpen(), false);
    assert.equal(esc.defaultPrevented, true);
    assert.equal(esc.immStopped, true);
    assert.equal(doc.activeElement, canvas);

    // Re-open, then pointerlockchange to canvas closes panel automatically.
    ui.open();
    assert.equal(ui.isOpen(), true);
    doc.pointerLockElement = canvas;
    doc.dispatch('pointerlockchange');
    assert.equal(ui.isOpen(), false);

    ui.destroy();
  });
});

describe('Visual crosshair alignment & visibility', () => {
  it('builds a centered symmetric 11x11 crosshair patch with opaque center dot', () => {
    const patch = createCrosshairPatch();
    assert.equal(patch.width, CROSSHAIR_SIZE);
    assert.equal(patch.height, CROSSHAIR_SIZE);
    assert.equal(patch.leftOffset, CROSSHAIR_SIZE / 2);
    assert.equal(patch.topOffset, CROSSHAIR_SIZE / 2);

    const mid = Math.floor(CROSSHAIR_SIZE / 2);
    const centerOff = (mid * CROSSHAIR_SIZE + mid) * 2;
    assert.equal(patch.data[centerOff + 1], 255, 'center texel must be opaque');

    // Verify 4-way symmetry.
    for (let y = 0; y < CROSSHAIR_SIZE; y++) {
      for (let x = 0; x < CROSSHAIR_SIZE; x++) {
        const a = (y * CROSSHAIR_SIZE + x) * 2;
        const b = (y * CROSSHAIR_SIZE + (CROSSHAIR_SIZE - 1 - x)) * 2;
        const c = ((CROSSHAIR_SIZE - 1 - y) * CROSSHAIR_SIZE + x) * 2;
        assert.equal(patch.data[a], patch.data[b]);
        assert.equal(patch.data[a + 1], patch.data[b + 1]);
        assert.equal(patch.data[a], patch.data[c]);
        assert.equal(patch.data[a + 1], patch.data[c + 1]);
      }
    }
  });

  it('centers exactly on NDC (0,0) and remains physically square across aspect ratios', () => {
    const patch = createCrosshairPatch();
    for (const [cw, ch] of [[640, 480], [1280, 800], [1280, 720], [2560, 1080]]) {
      const aspect = cw / ch;
      const q = buildCrosshairQuad(aspect);
      assert.equal(q.name, CROSSHAIR_PATCH_NAME);
      assert.equal(q.x, VIRT_W / 2);
      assert.equal(q.y, VIRT_H / 2);

      const w = q.w!;
      const h = q.h!;
      const left = q.x - patch.leftOffset * (w / patch.width);
      const top = q.y - patch.topOffset * (h / patch.height);
      const centerX = left + w / 2;
      const centerY = top + h / 2;
      assert.ok(Math.abs(centerX - VIRT_W / 2) < 1e-9);
      assert.ok(Math.abs(centerY - VIRT_H / 2) < 1e-9);

      // Physical pixel width must equal physical pixel height.
      const physW = (w / VIRT_W) * cw;
      const physH = (h / VIRT_H) * ch;
      assert.ok(Math.abs(physW - physH) < 1e-6, `aspect ${cw}x${ch}: physW=${physW} vs physH=${physH}`);
    }
  });

  it('only displays during active first-person play', () => {
    const base = {
      enabled: true,
      mode: 'play',
      menuActive: false,
      automapActive: false,
      consoleOpen: false,
      freeCamActive: false,
      playerDead: false,
    };
    assert.equal(shouldDrawCrosshair(base), true);
    assert.equal(shouldDrawCrosshair({ ...base, enabled: false }), false);
    assert.equal(shouldDrawCrosshair({ ...base, mode: 'title' }), false);
    assert.equal(shouldDrawCrosshair({ ...base, mode: 'intermission' }), false);
    assert.equal(shouldDrawCrosshair({ ...base, mode: 'finale' }), false);
    assert.equal(shouldDrawCrosshair({ ...base, mode: 'attract' }), false);
    assert.equal(shouldDrawCrosshair({ ...base, menuActive: true }), false);
    assert.equal(shouldDrawCrosshair({ ...base, automapActive: true }), false);
    assert.equal(shouldDrawCrosshair({ ...base, consoleOpen: true }), false);
    assert.equal(shouldDrawCrosshair({ ...base, freeCamActive: true }), false);
    assert.equal(shouldDrawCrosshair({ ...base, playerDead: true }), false);
  });
});

describe('Playsim vertical auto-aim ON vs OFF & vertical mouselook aiming (E1M1)', () => {
  const wad = loadSharewareWad();

  /**
   * Set up E1M1 with player at (3056, -3472) on the zigzag walkway (floor -24)
   * facing the elevated Imp perched on the ledge at (3440, -3472) (floor +96).
   * The ledge lip sits 292 units ahead at z=96, so the Imp's visible upper torso
   * spans ~16.0°–20.0° above horizontal (aiming dead level hits the wall below).
   */
  function setupElevatedImpScenario() {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    const { player } = level;
    const mo = player.mo!;

    let imp: PMobj | null = null;
    for (const sec of level.sim.sectors) {
      for (let m = sec.thingList; m; m = m.snext) {
        if (m.type === MT.MT_TROOP && m.z === 96 * FRACUNIT) { imp = m; break; }
      }
    }
    assert.ok(imp, 'E1M1 elevated ledge Imp must exist');

    P_UnsetThingPosition(mo);
    mo.x = 3056 * FRACUNIT;
    mo.y = -3472 * FRACUNIT;
    const sec = level.sectorAt(mo.x, mo.y);
    mo.z = mo.floorZ = sec.floorHeight;
    mo.ceilingZ = sec.ceilingHeight;
    P_SetThingPosition(mo);
    mo.angle = R_PointToAngle2(mo.x, mo.y, imp.x, imp.y);
    player.viewZ = (mo.z + player.viewHeight) | 0;
    player.refire = 0;

    // Aim at the Imp's visible upper chest (z + 42) so both hitscan and missiles clear the ledge lip.
    const shootZ = (mo.z + (mo.height >> 1) + 8 * FRACUNIT) / FRACUNIT;
    const dist = Math.hypot(imp.x - mo.x, imp.y - mo.y) / FRACUNIT;
    const exactPitch = Math.atan2(imp.z / FRACUNIT + 42 - shootZ, dist);
    return { level, player, mo, imp, exactPitch };
  }

  it('hitscan weapons (pistol, shotgun, chaingun): miss elevated Imp horizontally when auto-aim is OFF, hit when pitched up', () => {
    for (const [name, fireFn, weapon] of [
      ['pistol', A_FirePistol, WP.wp_pistol],
      ['shotgun', A_FireShotgun, WP.wp_shotgun],
      ['chaingun', A_FireCGun, WP.wp_chaingun],
    ] as const) {
      // 1. Auto-aim ON + level pitch -> hits elevated Imp.
      {
        const { player, imp } = setupElevatedImpScenario();
        player.weaponOwned[weapon] = true;
        player.readyWeapon = weapon;
        player.ammo = [50, 50, 50, 50];
        player.autoAim = true;
        player.pitch = 0;
        const hpBefore = imp.health;
        M_ClearRandom();
        fireFn(player, player.psprites[0]);
        assert.ok(imp.health < hpBefore, `${name} with autoAim=ON should hit elevated Imp`);
      }

      // 2. Auto-aim OFF + level pitch -> MISSES elevated Imp.
      {
        const { player, imp } = setupElevatedImpScenario();
        player.weaponOwned[weapon] = true;
        player.readyWeapon = weapon;
        player.ammo = [50, 50, 50, 50];
        player.autoAim = false;
        player.pitch = 0;
        const hpBefore = imp.health;
        M_ClearRandom();
        fireFn(player, player.psprites[0]);
        assert.equal(imp.health, hpBefore, `${name} with autoAim=OFF and level pitch must miss elevated Imp`);
      }

      // 3. Auto-aim OFF + vertical mouselook pitched at Imp -> HITS elevated Imp!
      {
        const { player, imp, exactPitch } = setupElevatedImpScenario();
        player.weaponOwned[weapon] = true;
        player.readyWeapon = weapon;
        player.ammo = [50, 50, 50, 50];
        player.autoAim = false;
        player.pitch = exactPitch;
        const hpBefore = imp.health;
        M_ClearRandom();
        fireFn(player, player.psprites[0]);
        assert.ok(imp.health < hpBefore, `${name} with autoAim=OFF and pitched at Imp must hit`);
      }
    }
  });

  it('downward aiming: shooting from elevated ledge at lower enemy misses horizontally when auto-aim OFF and hits when pitched down', () => {
    const run = (autoAim: boolean, pitchDown: boolean): number => {
      const level = G_LoadLevel(wad, 'E1M1', 2);
      const { player } = level;
      const mo = player.mo!;

      // Find the lower zombieman at (3056, -3584, floor=-24) and stand on the z=96 ledge.
      let target: PMobj | null = null;
      for (const sec of level.sim.sectors) {
        for (let m = sec.thingList; m; m = m.snext) {
          if (m.type === MT.MT_POSSESSED && m.x === 3056 * FRACUNIT && m.y === -3584 * FRACUNIT) {
            target = m;
          }
        }
      }
      assert.ok(target, 'lower E1M1 zombieman must exist');

      P_UnsetThingPosition(mo);
      mo.x = 3400 * FRACUNIT;
      mo.y = -3472 * FRACUNIT;
      const sec = level.sectorAt(mo.x, mo.y);
      mo.z = mo.floorZ = sec.floorHeight; // 96
      mo.ceilingZ = sec.ceilingHeight;
      P_SetThingPosition(mo);
      mo.angle = R_PointToAngle2(mo.x, mo.y, target.x, target.y);

      const shootZ = (mo.z + (mo.height >> 1) + 8 * FRACUNIT) / FRACUNIT;
      const dist = Math.hypot(target.x - mo.x, target.y - mo.y) / FRACUNIT;
      const downPitch = Math.atan2(target.z / FRACUNIT + (target.height / FRACUNIT) / 2 - shootZ, dist);
      assert.ok(downPitch < -0.15, `expected downward pitch, got ${downPitch}`);

      player.autoAim = autoAim;
      player.pitch = pitchDown ? downPitch : 0;
      player.refire = 0;
      M_ClearRandom();
      const hpBefore = target.health;
      A_FirePistol(player, player.psprites[0]);
      return hpBefore - target.health;
    };

    assert.ok(run(true, false) > 0, 'autoAim=ON should hit lower enemy');
    assert.equal(run(false, false), 0, 'autoAim=OFF horizontal must shoot over lower enemy');
    assert.ok(run(false, true) > 0, 'autoAim=OFF pitched downward must hit lower enemy');
  });

  it('projectile weapons (rocket, plasma, BFG): obey auto-aim OFF and travel strictly along 3D pitch to hit elevated Imp', () => {
    for (const type of [MT.MT_ROCKET, MT.MT_PLASMA, MT.MT_BFG]) {
      // Auto-aim ON + level -> spawns upward velocity toward Imp.
      {
        const { player, mo } = setupElevatedImpScenario();
        player.autoAim = true;
        player.pitch = 0;
        const proj = P_SpawnPlayerMissile(mo, type);
        assert.ok(proj.momz > 0, `missile ${type} with autoAim=ON should aim upward`);
      }

      // Auto-aim OFF + level -> strictly horizontal (momz === 0) and misses elevated Imp.
      {
        const { player, mo, imp } = setupElevatedImpScenario();
        player.autoAim = false;
        player.pitch = 0;
        const hpBefore = imp.health;
        const proj = P_SpawnPlayerMissile(mo, type);
        assert.equal(proj.momz, 0, `missile ${type} with autoAim=OFF and pitch=0 must have momz=0`);
        assert.equal(proj.angle, mo.angle);
        for (let t = 0; t < 40; t++) P_Ticker([player]);
        assert.equal(imp.health, hpBefore, `horizontal missile ${type} must miss elevated Imp`);
      }

      // Auto-aim OFF + pitched directly at elevated Imp -> true 3D speed and HITS the Imp!
      {
        const { player, mo, imp, exactPitch } = setupElevatedImpScenario();
        player.autoAim = false;
        player.pitch = exactPitch;
        const hpBefore = imp.health;
        const proj = P_SpawnPlayerMissile(mo, type);
        assert.ok(proj.momz > 0, `pitched missile ${type} must fly upward`);
        // Verify 3D speed magnitude matches nominal projectile speed within rounding.
        const horiz = Math.hypot(proj.momx, proj.momy);
        const total = Math.hypot(horiz, proj.momz);
        assert.ok(Math.abs(total - (type === MT.MT_ROCKET ? 20 : 25) * FRACUNIT) < FRACUNIT,
          `3D speed ${total / FRACUNIT} should preserve nominal missile speed`);
        for (let t = 0; t < 40; t++) P_Ticker([player]);
        assert.ok(imp.health < hpBefore, `pitched missile ${type} must strike elevated Imp`);
      }
    }
  });

  it('melee weapons (fist & chainsaw): respect auto-aim OFF and vertical pitch', () => {
    for (const [name, fn] of [['fist', A_Punch], ['chainsaw', A_Saw]] as const) {
      const runMelee = (autoAim: boolean, pitchAtTarget: boolean): number => {
        const level = G_LoadLevel(wad, 'E1M1', 2);
        const { player } = level;
        const mo = player.mo!;
        // Place a target 48 units ahead and 42 units higher than player feet (so z=42..98 > shootZ=36).
        const target = P_SpawnMobj(mo.x, (mo.y + 48 * FRACUNIT) | 0, 42 * FRACUNIT, MT.MT_TROOP);
        target.flags |= MF.MF_NOGRAVITY; // hold on elevated height for deterministic check
        mo.angle = R_PointToAngle2(mo.x, mo.y, target.x, target.y);

        const shootZ = (mo.z + (mo.height >> 1) + 8 * FRACUNIT) / FRACUNIT;
        const targetMidZ = (target.z + (target.height >> 1)) / FRACUNIT;
        const pitch = Math.atan2(targetMidZ - shootZ, 48);

        player.autoAim = autoAim;
        player.pitch = pitchAtTarget ? pitch : 0;
        M_ClearRandom();
        const hpBefore = target.health;
        fn(player, player.psprites[0]);
        return hpBefore - target.health;
      };

      assert.ok(runMelee(true, false) > 0, `${name} with autoAim=ON should hit elevated melee target`);
      assert.equal(runMelee(false, false), 0, `${name} with autoAim=OFF horizontal must miss elevated melee target`);
      assert.ok(runMelee(false, true) > 0, `${name} with autoAim=OFF pitched up must hit elevated melee target`);
    }
  });

  it('BFG secondary spray respects auto-aim OFF and vertical pitch', () => {
    const runSpray = (autoAim: boolean, pitchUp: boolean): number => {
      const { player, mo, imp, exactPitch } = setupElevatedImpScenario();
      player.autoAim = autoAim;
      player.pitch = pitchUp ? exactPitch : 0;
      const ball = P_SpawnMobj(mo.x, mo.y, (mo.z + 32 * FRACUNIT) | 0, MT.MT_BFG);
      ball.target = mo;
      ball.angle = mo.angle;
      M_ClearRandom();
      const hpBefore = imp.health;
      A_BFGSpray(ball);
      return hpBefore - imp.health;
    };

    assert.ok(runSpray(true, false) > 0, 'BFG spray with autoAim=ON should hit elevated Imp');
    assert.equal(runSpray(false, false), 0, 'BFG spray with autoAim=OFF horizontal must miss elevated Imp');
    assert.ok(runSpray(false, true) > 0, 'BFG spray with autoAim=OFF pitched up must hit elevated Imp');
  });

  it('steep downward hitscan stops on the floor plane instead of shooting through the floor', () => {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    const { player } = level;
    const mo = player.mo!;

    // Spawn an Imp 150 units ahead on the same floor. Looking -60° down points into
    // the floor ~21 units in front of the player, well short of the Imp.
    const target = P_SpawnMobj(mo.x, (mo.y + 150 * FRACUNIT) | 0, mo.z, MT.MT_TROOP);
    mo.angle = R_PointToAngle2(mo.x, mo.y, target.x, target.y);
    player.autoAim = false;
    player.pitch = (-60 * Math.PI) / 180;
    player.refire = 0;

    const hpBefore = target.health;
    A_FirePistol(player, player.psprites[0]);
    assert.equal(target.health, hpBefore, 'steep downward shot must hit floor, not enemy 150u away');
  });

  it('auto-aim OFF also disables ±5.6° horizontal aim assist on projectiles', () => {
    const runOffAxis = (autoAim: boolean): number => {
      const level = G_LoadLevel(wad, 'E1M1', 2);
      const { player } = level;
      const mo = player.mo!;
      // Place stationary Imp 384u ahead (north). At 5.625° (1<<26 BAM), horizontal miss
      // at the Imp's front AABB edge (384 - 33 = 351u) is 351*tan(5.625°) = 34.6u > 33u combined radius.
      const target = P_SpawnMobj(mo.x, (mo.y + 384 * FRACUNIT) | 0, mo.z, MT.MT_TROOP);
      target.tics = -1;
      const direct = R_PointToAngle2(mo.x, mo.y, target.x, target.y);
      mo.angle = (direct + (1 << 26)) >>> 0;
      player.autoAim = autoAim;
      player.pitch = 0;
      M_ClearRandom();
      const hpBefore = target.health;
      const plasma = P_SpawnPlayerMissile(mo, MT.MT_PLASMA);
      assert.equal(plasma.angle === mo.angle, !autoAim);
      for (let t = 0; t < 25; t++) P_Ticker([player]);
      return hpBefore - target.health;
    };

    assert.ok(runOffAxis(true) > 0, 'autoAim=ON bends plasma horizontally into off-axis target');
    assert.equal(runOffAxis(false), 0, 'autoAim=OFF fires strictly along player angle');
  });

  it('auto-aim ON with vertical mouselook still fires along player pitch when no enemy is in cone', () => {
    const level = G_LoadLevel(wad, 'E1M1', 2);
    const { player } = level;
    const mo = player.mo!;
    player.autoAim = true;
    player.pitch = (30 * Math.PI) / 180;
    const rocket = P_SpawnPlayerMissile(mo, MT.MT_ROCKET);
    assert.ok(rocket.momz > 9 * FRACUNIT, `expected upward rocket momz along +30°, got ${rocket.momz / FRACUNIT}`);
  });
});
