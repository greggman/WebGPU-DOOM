import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

import {
  ANGLE_TURN,
  FORWARD_MOVE,
  InputState,
  MAX_PL_MOVE,
  SIDE_MOVE,
  SLOW_TURN_TICS,
  isShiftHeld,
  speedIndex,
  type TicCmd,
} from '../src/g_input.js';
import { Menu } from '../src/m_menu.js';
import { wireControlsUI } from '../src/controls-ui.js';
import { Wad } from '../src/wad.js';
import { G_LoadLevel } from '../src/g_level.js';
import { P_Ticker } from '../src/p_ticker.js';
import { FRACUNIT } from '../src/m_fixed.js';

function emptyCmd(): TicCmd {
  return { forwardMove: 0, sideMove: 0, angleTurn: 0, buttons: 0 };
}

function loadWad(): Wad {
  const buf = readFileSync('./doom1.wad');
  return new Wad(buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength) as ArrayBuffer);
}

describe('Original DOOM run/walk movement (g_input)', () => {
  it('defaults to walk speed (run mode OFF by default)', () => {
    const input = new InputState();
    const cmd = emptyCmd();

    assert.equal(input.alwaysRun, false);
    assert.equal(input.speed(), 0);

    input.keyDown('KeyW');
    input.buildTicCmd(cmd);
    assert.equal(cmd.forwardMove, FORWARD_MOVE[0], 'W should walk at forwardmove[0] = 25');
    assert.equal(cmd.forwardMove, 25);

    input.keyUp('KeyW');
    input.keyDown('KeyS');
    input.buildTicCmd(cmd);
    assert.equal(cmd.forwardMove, -FORWARD_MOVE[0], 'S should walk backward at -25');

    input.keyUp('KeyS');
    input.keyDown('KeyD');
    input.buildTicCmd(cmd);
    assert.equal(cmd.sideMove, SIDE_MOVE[0], 'D should strafe-walk at sidemove[0] = 24');
    assert.equal(cmd.sideMove, 24);

    input.keyUp('KeyD');
    input.keyDown('KeyA');
    input.buildTicCmd(cmd);
    assert.equal(cmd.sideMove, -SIDE_MOVE[0], 'A should strafe-walk left at -24');
  });

  it('switches to run speed while ShiftLeft or ShiftRight is held and returns to walk on release', () => {
    const input = new InputState();
    const cmd = emptyCmd();

    input.keyDown('KeyW');
    input.keyDown('KeyD');

    // Walking initially
    input.buildTicCmd(cmd);
    assert.equal(cmd.forwardMove, FORWARD_MOVE[0]);
    assert.equal(cmd.sideMove, SIDE_MOVE[0]);

    // Hold ShiftLeft -> run
    input.keyDown('ShiftLeft');
    assert.equal(isShiftHeld(input.keys), true);
    assert.equal(input.speed(), 1);
    input.buildTicCmd(cmd);
    assert.equal(cmd.forwardMove, FORWARD_MOVE[1]);
    assert.equal(cmd.sideMove, SIDE_MOVE[1]);

    // Release ShiftLeft -> walk again
    input.keyUp('ShiftLeft');
    assert.equal(isShiftHeld(input.keys), false);
    assert.equal(input.speed(), 0);
    input.buildTicCmd(cmd);
    assert.equal(cmd.forwardMove, FORWARD_MOVE[0]);
    assert.equal(cmd.sideMove, SIDE_MOVE[0]);

    // Hold ShiftRight -> run
    input.keyDown('ShiftRight');
    input.buildTicCmd(cmd);
    assert.equal(cmd.forwardMove, FORWARD_MOVE[1]);
    assert.equal(cmd.sideMove, SIDE_MOVE[1]);

    // Holding both Shift keys and releasing only one keeps run engaged
    input.keyDown('ShiftLeft');
    input.keyUp('ShiftRight');
    input.buildTicCmd(cmd);
    assert.equal(cmd.forwardMove, FORWARD_MOVE[1]);

    // Releasing the remaining Shift key returns to walk
    input.keyUp('ShiftLeft');
    input.buildTicCmd(cmd);
    assert.equal(cmd.forwardMove, FORWARD_MOVE[0]);
    assert.equal(cmd.sideMove, SIDE_MOVE[0]);
  });

  it('clears held Shift and movement keys on window blur so run mode never gets stuck', () => {
    const input = new InputState();
    const cmd = emptyCmd();

    input.keyDown('ShiftLeft');
    input.keyDown('KeyW');
    input.setMouseButton(0, true);
    input.addMouseTurn(120);
    input.buildTicCmd(cmd);
    assert.equal(cmd.forwardMove, FORWARD_MOVE[1]);
    assert.notEqual(cmd.buttons, 0);

    // Simulate window blur / visibilitychange -> hidden
    input.clearHeld();

    // Immediately idle with no stuck run/fire/movement
    input.buildTicCmd(cmd);
    assert.equal(cmd.forwardMove, 0);
    assert.equal(cmd.sideMove, 0);
    assert.equal(cmd.angleTurn, 0);
    assert.equal(cmd.buttons, 0);
    assert.equal(isShiftHeld(input.keys), false);
    assert.equal(input.speed(), 0);

    // Pressing W after blur moves at walk speed, not stuck run speed
    input.keyDown('KeyW');
    input.buildTicCmd(cmd);
    assert.equal(cmd.forwardMove, FORWARD_MOVE[0]);
  });

  it('ignores CapsLock so it cannot accidentally lock run mode on', () => {
    const input = new InputState();
    const cmd = emptyCmd();

    input.keyDown('CapsLock');
    input.keyDown('KeyW');
    input.buildTicCmd(cmd);
    assert.equal(input.speed(), 0);
    assert.equal(cmd.forwardMove, FORWARD_MOVE[0]);
  });

  it('matches DOOM two-stage keyboard turn speed (slow turn -> walk 640 / run 1280)', () => {
    const input = new InputState();
    const cmd = emptyCmd();

    input.keyDown('ArrowLeft');
    for (let tic = 1; tic < SLOW_TURN_TICS; tic++) {
      input.buildTicCmd(cmd);
      assert.equal(cmd.angleTurn, ANGLE_TURN[2], `tic ${tic} should use slow turn 320`);
    }
    // Tic 6 (SLOW_TURN_TICS) transitions to walk turn speed (640)
    input.buildTicCmd(cmd);
    assert.equal(cmd.angleTurn, ANGLE_TURN[0]);

    // Holding Shift switches turn speed to run turn speed (1280)
    input.keyDown('ShiftLeft');
    input.buildTicCmd(cmd);
    assert.equal(cmd.angleTurn, ANGLE_TURN[1]);

    // Releasing Shift returns to walk turn speed (640)
    input.keyUp('ShiftLeft');
    input.buildTicCmd(cmd);
    assert.equal(cmd.angleTurn, ANGLE_TURN[0]);

    // Blur resets turnHeld back to slow turn on next press
    input.clearHeld();
    input.keyDown('ArrowRight');
    input.buildTicCmd(cmd);
    assert.equal(cmd.angleTurn, -ANGLE_TURN[2]);
  });

  it('supports Always Run option defaulting OFF with Shift-to-walk inversion when ON', () => {
    const input = new InputState();
    const cmd = emptyCmd();

    assert.equal(speedIndex(new Set(), false), 0);
    assert.equal(speedIndex(new Set(['ShiftLeft']), false), 1);
    assert.equal(speedIndex(new Set(), true), 1);
    assert.equal(speedIndex(new Set(['ShiftLeft']), true), 0);
    assert.equal(speedIndex(new Set(['ShiftRight']), true), 0);

    input.setAlwaysRun(true);
    input.keyDown('KeyW');
    input.keyDown('KeyA');

    // Runs by default when Always Run is ON
    input.buildTicCmd(cmd);
    assert.equal(cmd.forwardMove, FORWARD_MOVE[1]);
    assert.equal(cmd.sideMove, -SIDE_MOVE[1]);

    // Holding Shift temporarily walks
    input.keyDown('ShiftLeft');
    input.buildTicCmd(cmd);
    assert.equal(cmd.forwardMove, FORWARD_MOVE[0]);
    assert.equal(cmd.sideMove, -SIDE_MOVE[0]);

    // Releasing Shift returns to running
    input.keyUp('ShiftLeft');
    input.buildTicCmd(cmd);
    assert.equal(cmd.forwardMove, FORWARD_MOVE[1]);

    // Window blur clears held Shift but preserves alwaysRun preference
    input.keyDown('ShiftRight');
    input.clearHeld();
    assert.equal(input.alwaysRun, true);
    input.keyDown('KeyW');
    input.buildTicCmd(cmd);
    assert.equal(cmd.forwardMove, FORWARD_MOVE[1]);
  });

  it('cancels opposite movement keys cleanly and clamps to MAX_PL_MOVE', () => {
    const input = new InputState();
    const cmd = emptyCmd();

    input.keyDown('ShiftLeft');
    input.keyDown('KeyW');
    input.keyDown('KeyS');
    input.keyDown('KeyA');
    input.keyDown('KeyD');
    input.buildTicCmd(cmd);
    assert.equal(cmd.forwardMove, 0);
    assert.equal(cmd.sideMove, 0);

    input.keyUp('KeyS');
    input.keyDown('ArrowUp'); // both W and ArrowUp should still produce single forwardmove[1]
    input.buildTicCmd(cmd);
    assert.equal(cmd.forwardMove, MAX_PL_MOVE);
  });
});

describe('Restored vanilla in-game Options menu', () => {
  it('renders only the 6 vanilla Options items (including End Game) with no Always Run entry', () => {
    const menu = new Menu({ newGame: () => {} });
    menu.open();
    menu.key('ArrowDown'); // Options
    menu.key('Enter');

    const quads = menu.build();
    const names = quads.map((q) => q.name);
    for (const expected of ['M_OPTTTL', 'M_ENDGAM', 'M_MESSG', 'M_DETAIL', 'M_SCRNSZ', 'M_MSENS', 'M_SVOL']) {
      assert.ok(names.includes(expected), `Options menu should include ${expected}`);
    }
    assert.equal(names.some((n) => n.startsWith('STCFN')), false, 'Options menu must not draw custom STCFN text');
    assert.equal(names.filter((n) => n === 'M_MSGON').length, 1);
    assert.equal(names.filter((n) => n === 'M_MSGOFF').length, 0);

    // Stepping down 6 times wraps back to item 0 (6 items total: 0..5)
    for (let i = 0; i < 6; i++) menu.key('ArrowDown');
    const skull = quads.find((q) => q.name.startsWith('M_SKULL'))!;
    const wrappedSkull = menu.build().find((q) => q.name.startsWith('M_SKULL'))!;
    assert.equal(wrappedSkull.y, skull.y);
  });
});

describe('Top web UI Controls menu (Always Run & focus hygiene)', () => {
  class FakeClassList {
    private set = new Set<string>();
    add(...names: string[]) { for (const n of names) this.set.add(n); }
    remove(...names: string[]) { for (const n of names) this.set.delete(n); }
    contains(name: string) { return this.set.has(name); }
    toggle(name: string, force?: boolean) {
      if (force === undefined) {
        if (this.set.has(name)) { this.set.delete(name); return false; }
        this.set.add(name); return true;
      }
      if (force) this.set.add(name);
      else this.set.delete(name);
      return force;
    }
  }

  class FakeElement {
    tagName: string;
    id = '';
    className = '';
    classList = new FakeClassList();
    style: Record<string, string> = {};
    dataset: Record<string, string | undefined> = {};
    attributes = new Map<string, string>();
    children: FakeElement[] = [];
    parentNode: FakeElement | null = null;
    hidden = false;
    disabled = false;
    checked = false;
    type = '';
    htmlFor = '';
    private _textContent = '';
    listeners = new Map<string, Array<{ fn: (e: any) => void; capture: boolean }>>();
    rect = { left: 840, right: 948, top: 6, bottom: 34, width: 108, height: 28 };
    doc: FakeDocument;

    constructor(tagName: string, doc: FakeDocument) {
      this.tagName = tagName.toUpperCase();
      this.doc = doc;
    }
    get textContent() {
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

    const input = new InputState();
    let ui: ReturnType<typeof wireControlsUI> | null = null;
    // Mouse/aim bindings are owned by the mouse-controls PR; this harness only
    // exercises Always Run, so they stay at their defaults.
    ui = wireControlsUI(canvas as any, {
      getState: () => ({
        alwaysRun: input.alwaysRun,
        mouseSens: 10,
        mouseMove: true,
        verticalLook: false,
        invertMouseY: false,
        autoAim: true,
        crosshair: false,
      }),
      setAlwaysRun: (on) => {
        input.setAlwaysRun(on);
        ui?.sync();
      },
      setMouseSens: () => {},
      setMouseMove: () => {},
      setVerticalLook: () => {},
      setInvertMouseY: () => {},
      setAutoAim: () => {},
      setCrosshair: () => {},
      resetDefaults: () => {
        input.setAlwaysRun(false);
        ui?.sync();
      },
    }, { document: doc as any, window: win as any });

    return { doc, win, canvas, input, ui };
  }

  it('mounts cleanly in #toolbar and standalone, defaulting Always Run OFF', () => {
    const h1 = setupHarness(true);
    assert.equal(h1.ui.isOpen(), false);
    assert.equal(h1.ui.panel.hidden, true);
    assert.equal(h1.ui.button.getAttribute('aria-expanded'), 'false');
    assert.equal(h1.input.alwaysRun, false);

    const alwaysRun = h1.doc.querySelector('#ctrl-always-run')!;
    const hint = h1.doc.querySelector('#ctrl-always-run-hint')!;
    const resetBtn = h1.doc.querySelector('#ctrl-reset')!;

    assert.equal(alwaysRun.checked, false);
    assert.match(hint.textContent, /Walk by default; hold Shift to run/i);
    assert.equal(resetBtn.disabled, true);
    assert.equal(h1.ui.button.dataset.custom, undefined);
    h1.ui.destroy();

    const h2 = setupHarness(false);
    assert.ok(h2.ui.button.classList.contains('ctrl-floating'));
    h2.ui.destroy();
  });

  it('toggles Always Run ON/OFF, drives InputState ticcmd speeds, and resets cleanly', () => {
    const { doc, canvas, input, ui } = setupHarness(true);
    const alwaysRun = doc.querySelector('#ctrl-always-run')!;
    const hint = doc.querySelector('#ctrl-always-run-hint')!;
    const resetBtn = doc.querySelector('#ctrl-reset')!;
    const cmd = emptyCmd();

    // Toggle Always Run ON
    alwaysRun.checked = true;
    alwaysRun.dispatch('change');
    assert.equal(input.alwaysRun, true);
    assert.match(hint.textContent, /Run by default; hold Shift to walk/i);
    assert.equal(resetBtn.disabled, false);
    assert.equal(ui.button.dataset.custom, 'true');

    // Runs without Shift, walks while Shift is held
    input.keyDown('KeyW');
    input.buildTicCmd(cmd);
    assert.equal(cmd.forwardMove, FORWARD_MOVE[1]);

    input.keyDown('ShiftLeft');
    input.buildTicCmd(cmd);
    assert.equal(cmd.forwardMove, FORWARD_MOVE[0]);
    input.keyUp('ShiftLeft');

    // Reset restores default OFF, disables Reset, clears custom dot, and focuses canvas
    resetBtn.focus();
    const resetEv = resetBtn.dispatch('click', { detail: 1 });
    assert.equal(resetEv.stopped, true);
    assert.equal(input.alwaysRun, false);
    assert.equal(alwaysRun.checked, false);
    assert.equal(resetBtn.disabled, true);
    assert.equal(ui.button.dataset.custom, undefined);
    assert.equal(doc.activeElement, canvas);

    ui.destroy();
  });

  it('prevents pointer-lock/focus stealing on button, checkbox, and label clicks, and handles Escape/outside/resize', () => {
    const { doc, win, canvas, input, ui } = setupHarness(true);
    win.innerHeight = 260;

    // Opening via pointer click exits pointer lock, clamps height, blurs button, and focuses canvas
    doc.pointerLockElement = canvas;
    ui.button.focus();
    const btnClick = ui.button.dispatch('click', { detail: 1 });
    assert.equal(btnClick.stopped, true);
    assert.equal(doc.exitPointerLockCalls, 1);
    assert.equal(ui.isOpen(), true);
    assert.ok(parseInt(ui.panel.style.maxHeight, 10) <= 260);
    assert.equal(doc.activeElement, canvas);

    // mousedown / pointerdown on button and panel do not bubble to canvas
    assert.equal(ui.button.dispatch('mousedown').stopped, true);
    assert.equal(ui.button.dispatch('pointerdown').stopped, true);
    assert.equal(ui.panel.dispatch('mousedown').stopped, true);
    assert.equal(ui.panel.dispatch('pointerdown').stopped, true);

    // Direct pointer click on checkbox blurs it and focuses canvas
    const alwaysRun = doc.querySelector('#ctrl-always-run')!;
    alwaysRun.focus();
    alwaysRun.checked = true;
    alwaysRun.dispatch('change');
    alwaysRun.dispatch('click', { detail: 1 });
    assert.equal(input.alwaysRun, true);
    assert.equal(doc.activeElement, canvas);

    // Label click (pointerdown on <label.ctrl-row> + synthesized click with detail === 0) blurs checkbox & focuses canvas
    const row = doc.querySelector('.ctrl-row')!;
    row.dispatch('pointerdown');
    alwaysRun.focus();
    alwaysRun.checked = false;
    alwaysRun.dispatch('click', { detail: 0 });
    alwaysRun.dispatch('change');
    assert.equal(input.alwaysRun, false);
    assert.equal(doc.activeElement, canvas);

    // Escape closes panel first, stops immediate propagation, and focuses canvas
    const esc = win.dispatch('keydown', { code: 'Escape' });
    assert.equal(ui.isOpen(), false);
    assert.equal(esc.defaultPrevented, true);
    assert.equal(esc.immStopped, true);
    assert.equal(doc.activeElement, canvas);

    // Outside pointerdown closes panel
    ui.open();
    assert.equal(ui.isOpen(), true);
    doc.dispatch('pointerdown', { target: canvas });
    assert.equal(ui.isOpen(), false);

    // pointerlockchange to canvas closes panel automatically
    ui.open();
    assert.equal(ui.isOpen(), true);
    doc.pointerLockElement = canvas;
    doc.dispatch('pointerlockchange');
    assert.equal(ui.isOpen(), false);

    ui.destroy();
    assert.equal(doc.querySelector('#controls-panel'), null);
  });
});

describe('Playsim integration on E1M1 (walk vs Shift-run speed)', () => {
  it('moves roughly 2x faster with Shift held and decelerates back to walk speed on release & blur', () => {
    const wad = loadWad();

    const measureRun = (holdShift: boolean, tics: number): { dist: number; finalSpeed: number } => {
      const level = G_LoadLevel(wad, 'E1M1', 2);
      const player = level.player;
      const mo = player.mo!;
      const startX = mo.x;
      const startY = mo.y;
      const input = new InputState();
      input.keyDown('KeyW');
      if (holdShift) input.keyDown('ShiftLeft');

      for (let i = 0; i < tics; i++) {
        input.buildTicCmd(player.cmd);
        P_Ticker([player]);
      }
      const dx = (mo.x - startX) / FRACUNIT;
      const dy = (mo.y - startY) / FRACUNIT;
      const finalSpeed = Math.hypot(mo.momx / FRACUNIT, mo.momy / FRACUNIT);
      return { dist: Math.hypot(dx, dy), finalSpeed };
    };

    const walk = measureRun(false, 25);
    const run = measureRun(true, 25);

    // DOOM applies FRICTION (0xe800 = 0.90625) after thrust each tic:
    // steady-state speed is a*f/(1-f) = 7.55 u/tic (walk) vs 15.10 u/tic (run).
    // At 25 tics (~91.5% of terminal velocity), walk ~6.91 u/tic, run ~13.81 u/tic.
    assert.ok(walk.finalSpeed > 6.5 && walk.finalSpeed < 7.7, `walk speed ${walk.finalSpeed} out of expected range`);
    assert.ok(run.finalSpeed > 13.0 && run.finalSpeed < 15.5, `run speed ${run.finalSpeed} out of expected range`);
    const ratio = run.dist / walk.dist;
    assert.ok(ratio > 1.95 && ratio < 2.05, `expected run/walk distance ratio ~2.0, got ${ratio.toFixed(3)}`);

    // Verify releasing Shift and blurring mid-run return velocity to walk speed
    const level = G_LoadLevel(wad, 'E1M1', 2);
    const player = level.player;
    const mo = player.mo!;
    const input = new InputState();
    input.keyDown('KeyW');
    input.keyDown('ShiftLeft');
    for (let i = 0; i < 20; i++) {
      input.buildTicCmd(player.cmd);
      P_Ticker([player]);
    }
    const peakRunSpeed = Math.hypot(mo.momx / FRACUNIT, mo.momy / FRACUNIT);
    assert.ok(peakRunSpeed > 12.0, `expected high run speed before release, got ${peakRunSpeed}`);

    // Release Shift while walking backward across the flat start area -> returns to walk speed
    input.keyUp('ShiftLeft');
    input.keyUp('KeyW');
    input.keyDown('KeyS');
    for (let i = 0; i < 40; i++) {
      input.buildTicCmd(player.cmd);
      P_Ticker([player]);
    }
    const afterReleaseSpeed = Math.hypot(mo.momx / FRACUNIT, mo.momy / FRACUNIT);
    assert.ok(afterReleaseSpeed > 6.5 && afterReleaseSpeed < 7.8, `expected return to walk speed, got ${afterReleaseSpeed}`);

    // Hold Shift again, then blur -> resume W -> stays at walk speed
    input.keyDown('ShiftLeft');
    input.clearHeld();
    // Let residual momentum settle briefly, then press W (without Shift)
    for (let i = 0; i < 20; i++) {
      input.buildTicCmd(player.cmd);
      P_Ticker([player]);
    }
    input.keyDown('KeyW');
    for (let i = 0; i < 25; i++) {
      input.buildTicCmd(player.cmd);
      P_Ticker([player]);
    }
    const afterBlurSpeed = Math.hypot(mo.momx / FRACUNIT, mo.momy / FRACUNIT);
    assert.ok(afterBlurSpeed > 6.5 && afterBlurSpeed < 7.8, `expected walk speed after blur, got ${afterBlurSpeed}`);
  });
});
