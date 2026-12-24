// Unit tests for touch-only device detection (src/touch-detect.ts),
// touch-to-DOOM input mapping (src/touch-input.ts), Menu save-name/slider
// touch hooks (src/m_menu.ts), Automap touch pan/pinch (src/am_map.ts),
// WebGPU/WebGL fallback URL preservation (src/renderer-select.ts), and Controls panel
// touch settings (src/controls-ui.ts).
//
//   npm run test:touch

import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  MOUSE_MOVE_SWITCH_PX,
  TOUCH_MOUSE_GUARD_MS,
  createTouchDetector,
  evaluateTouchCapabilities,
  isPhysicalKeyboardSignal,
  type MediaQueryListLike,
  type PointerCapabilities,
  type TouchDetectorEnv,
} from '../src/touch-detect.js';
import {
  STICK_DEADZONE,
  TOUCH_LOOK_PITCH_SCALE,
  TOUCH_LOOK_SPIKE_PX,
  TOUCH_LOOK_YAW_MULT,
  TouchInputState,
  clientToVirtualHud,
  computeStickAxes,
  defaultSaveName,
  findAdjacentWeapon,
  getWeaponSlotStates,
  sanitizeSaveName,
  weaponShortLabel,
  weaponToSlot,
} from '../src/touch-input.js';
import { FORWARD_MOVE, SIDE_MOVE } from '../src/g_input.js';
import { ANGLE_TURN_TO_RAD, MOUSE_SENS_DEFAULT, mouseSensitivityFactor } from '../src/mouse_controls.js';
import { WP } from '../src/info.js';
import { WP_NOCHANGE, ps_weapon } from '../src/p_pspr.js';
import { P_SetPendingWeapon, PST_LIVE } from '../src/p_user.js';
import type { PPlayer } from '../src/p_local.js';
import { Menu } from '../src/m_menu.js';
import { createAutomapCore } from '../src/am_map.js';
import { applyRendererModeChange, buildUrlWithoutRendererParam, isWebGPUUnavailable } from '../src/renderer-select.js';
import { DEFAULT_CONTROLS_PREFS, DEFAULT_TOUCH_PREFS, type TouchMode, type TouchPrefs } from '../src/preferences.js';
import { wireControlsUI } from '../src/controls-ui.js';

// ---- Test harness for createTouchDetector ----------------------------------

function createDetectorHarness(initialCaps: PointerCapabilities, mode: TouchMode = 'auto') {
  let clock = 10_000;
  let pointerLockEl: unknown = null;
  let activeElement: EventTarget | null = null;
  const winListeners = new Map<string, Set<(e: unknown) => void>>();
  const docListeners = new Map<string, Set<(e: unknown) => void>>();

  const queryState: Record<string, boolean> = {
    '(pointer: coarse)': initialCaps.coarsePrimary,
    '(pointer: fine)': initialCaps.finePrimary,
    '(hover: none)': initialCaps.hoverNone,
    '(any-pointer: fine)': initialCaps.anyFine,
    '(any-pointer: coarse)': initialCaps.anyCoarse,
    '(any-hover: hover)': initialCaps.anyHover,
  };
  const mqlListeners = new Map<string, Set<() => void>>();

  const env: TouchDetectorEnv = {
    now: () => clock,
    maxTouchPoints: initialCaps.maxTouchPoints,
    getActiveElement: () => activeElement,
    getPointerLockElement: () => pointerLockEl,
    matchMedia: (q: string): MediaQueryListLike => ({
      get matches() { return Boolean(queryState[q]); },
      addEventListener: (_t, fn) => {
        if (!mqlListeners.has(q)) mqlListeners.set(q, new Set());
        mqlListeners.get(q)!.add(fn);
      },
      removeEventListener: (_t, fn) => {
        mqlListeners.get(q)?.delete(fn);
      },
    }),
    addWindowListener: (t, fn) => {
      if (!winListeners.has(t)) winListeners.set(t, new Set());
      winListeners.get(t)!.add(fn);
    },
    removeWindowListener: (t, fn) => { winListeners.get(t)?.delete(fn); },
    addDocumentListener: (t, fn) => {
      if (!docListeners.has(t)) docListeners.set(t, new Set());
      docListeners.get(t)!.add(fn);
    },
    removeDocumentListener: (t, fn) => { docListeners.get(t)?.delete(fn); },
  };

  const detector = createTouchDetector({ mode, env });
  const events: boolean[] = [];
  detector.onChange((a) => events.push(a));

  return {
    detector,
    events,
    advance(ms: number) { clock += ms; },
    setActiveElement(el: EventTarget | null) { activeElement = el; },
    setPointerLock(el: unknown) {
      pointerLockEl = el;
      for (const fn of docListeners.get('pointerlockchange') ?? []) fn({});
    },
    fireWin(type: string, e: unknown) {
      for (const fn of winListeners.get(type) ?? []) fn(e);
    },
    setMedia(patch: Partial<Record<string, boolean>>) {
      const changed: string[] = [];
      for (const [k, v] of Object.entries(patch)) {
        if (v !== undefined) {
          queryState[k] = v;
          changed.push(k);
        }
      }
      for (const q of changed) {
        for (const fn of mqlListeners.get(q) ?? []) fn();
      }
    },
  };
}

const PHONE_CAPS: PointerCapabilities = {
  coarsePrimary: true,
  finePrimary: false,
  hoverNone: true,
  anyFine: false,
  anyCoarse: true,
  anyHover: false,
  maxTouchPoints: 5,
};

const DESKTOP_CAPS: PointerCapabilities = {
  coarsePrimary: false,
  finePrimary: true,
  hoverNone: false,
  anyFine: true,
  anyCoarse: false,
  anyHover: true,
  maxTouchPoints: 0,
};

const TOUCH_LAPTOP_CAPS: PointerCapabilities = {
  coarsePrimary: false,
  finePrimary: true,
  hoverNone: false,
  anyFine: true,
  anyCoarse: true,
  anyHover: true,
  maxTouchPoints: 10,
};

const IPAD_KEYBOARD_CASE_CAPS: PointerCapabilities = {
  coarsePrimary: true,
  finePrimary: false,
  hoverNone: true,
  anyFine: true,
  anyCoarse: true,
  anyHover: true,
  maxTouchPoints: 5,
};

// ---- 1. Touch-only device detection ----------------------------------------

describe('Touch-only device detection (src/touch-detect.ts)', () => {
  it('classifies initial device capabilities without UA sniffing', () => {
    assert.equal(evaluateTouchCapabilities(PHONE_CAPS), true, 'phone / standalone iPad');
    assert.equal(evaluateTouchCapabilities(DESKTOP_CAPS), false, 'desktop with mouse');
    assert.equal(evaluateTouchCapabilities(TOUCH_LAPTOP_CAPS), false, 'Windows/Chromebook touch laptop');
    assert.equal(evaluateTouchCapabilities(IPAD_KEYBOARD_CASE_CAPS), false, 'iPad with Magic Keyboard trackpad');
    assert.equal(
      evaluateTouchCapabilities({
        coarsePrimary: false,
        finePrimary: false,
        hoverNone: false,
        anyFine: false,
        anyCoarse: false,
        anyHover: false,
        maxTouchPoints: 5,
      }),
      true,
      'fallback WebView with maxTouchPoints > 0 and no fine/hover pointer',
    );
  });

  it('activates on real touch and ignores compatibility mouse events within the guard window', () => {
    const h = createDetectorHarness(TOUCH_LAPTOP_CAPS, 'auto');
    assert.equal(h.detector.isActive(), false);

    // User taps the screen on a touch laptop -> activates immediately.
    h.fireWin('pointerdown', { pointerType: 'touch', clientX: 100, clientY: 100 });
    assert.equal(h.detector.isActive(), true);
    assert.equal(h.detector.getSource(), 'touch-input');
    assert.equal(h.detector.wasRecentTouch(), true);
    assert.deepEqual(h.events, [true]);

    // Compatibility mouse events right after touch MUST NOT flap back to desktop!
    h.advance(50);
    h.fireWin('pointerdown', { pointerType: 'mouse', clientX: 100, clientY: 100 });
    h.fireWin('pointermove', { pointerType: 'mouse', clientX: 250, clientY: 250 });
    assert.equal(h.detector.isActive(), true);
    assert.deepEqual(h.events, [true]);

    // Even just before the guard window expires, mouse is still ignored.
    h.advance(TOUCH_MOUSE_GUARD_MS - 100);
    h.fireWin('pointerdown', { pointerType: 'mouse', clientX: 300, clientY: 300 });
    assert.equal(h.detector.isActive(), true);

    // Once the guard window passes, a genuine mouse click hides touch controls.
    h.advance(100);
    assert.equal(h.detector.wasRecentTouch(), false);
    h.fireWin('pointerdown', { pointerType: 'mouse', clientX: 300, clientY: 300 });
    assert.equal(h.detector.isActive(), false);
    assert.equal(h.detector.getSource(), 'mouse-input');
    assert.deepEqual(h.events, [true, false]);

    h.detector.destroy();
  });

  it('requires deliberate mouse movement (>= 24px) rather than sensor jitter to hide touch controls', () => {
    const h = createDetectorHarness(PHONE_CAPS, 'auto');
    assert.equal(h.detector.isActive(), true);

    // Small 10px jitter does not flap.
    h.fireWin('pointermove', { pointerType: 'mouse', clientX: 100, clientY: 100 });
    h.fireWin('pointermove', { pointerType: 'mouse', clientX: 108, clientY: 104 });
    assert.equal(h.detector.isActive(), true);

    // Continuous back-and-forth jitter never adds up to a deliberate move.
    for (let i = 0; i < 4 * MOUSE_MOVE_SWITCH_PX; i++) {
      h.fireWin('pointermove', { pointerType: 'mouse', clientX: 100 + (i & 1), clientY: 100 });
    }
    assert.equal(h.detector.isActive(), true);

    // Deliberate travel crossing MOUSE_MOVE_SWITCH_PX hides touch controls.
    h.fireWin('pointermove', { pointerType: 'mouse', clientX: 108 + MOUSE_MOVE_SWITCH_PX, clientY: 104 });
    assert.equal(h.detector.isActive(), false);
    assert.equal(h.detector.getSource(), 'mouse-input');

    // Stylus (pen) stays neutral in both states.
    h.fireWin('pointerdown', { pointerType: 'pen', clientX: 50, clientY: 50 });
    assert.equal(h.detector.isActive(), false);
    h.fireWin('pointerdown', { pointerType: 'touch', clientX: 50, clientY: 50 });
    assert.equal(h.detector.isActive(), true);
    h.advance(TOUCH_MOUSE_GUARD_MS + 10);
    h.fireWin('pointerdown', { pointerType: 'pen', clientX: 50, clientY: 50 });
    assert.equal(h.detector.isActive(), true);

    h.detector.destroy();
  });

  it('hides on physical keyboard input but ignores soft keyboards, IME, modifiers, and volume keys', () => {
    assert.equal(isPhysicalKeyboardSignal({ code: 'KeyW', key: 'w' }), true);
    assert.equal(isPhysicalKeyboardSignal({ code: 'KeyA', key: 'a', target: { tagName: 'INPUT' } }), false);
    assert.equal(isPhysicalKeyboardSignal({ code: 'KeyA', key: 'a' }, { tagName: 'TEXTAREA' } as unknown as EventTarget), false);
    assert.equal(isPhysicalKeyboardSignal({ code: 'KeyA', key: 'a', isComposing: true }), false);
    assert.equal(isPhysicalKeyboardSignal({ code: 'KeyA', key: 'a', keyCode: 229 }), false);
    assert.equal(isPhysicalKeyboardSignal({ code: '', key: 'Unidentified' }), false);
    assert.equal(isPhysicalKeyboardSignal({ code: 'ShiftLeft', key: 'Shift' }), false);
    assert.equal(isPhysicalKeyboardSignal({ code: 'AudioVolumeUp', key: 'AudioVolumeUp' }), false);
    assert.equal(isPhysicalKeyboardSignal({ code: 'BrowserBack', key: 'BrowserBack' }), false);

    const h = createDetectorHarness(PHONE_CAPS, 'auto');
    assert.equal(h.detector.isActive(), true);

    // Typing a save-game name into an <input> on a mobile soft keyboard keeps touch controls ON.
    h.setActiveElement({ tagName: 'INPUT' } as unknown as EventTarget);
    h.fireWin('keydown', { code: 'KeyE', key: 'E', target: { tagName: 'INPUT' } });
    assert.equal(h.detector.isActive(), true);

    // Hardware volume button keeps touch controls ON.
    h.setActiveElement(null);
    h.fireWin('keydown', { code: 'AudioVolumeDown', key: 'AudioVolumeDown' });
    assert.equal(h.detector.isActive(), true);

    // Real physical W key outside inputs hides touch controls.
    h.fireWin('keydown', { code: 'KeyW', key: 'w' });
    assert.equal(h.detector.isActive(), false);
    assert.equal(h.detector.getSource(), 'keyboard-input');

    // Pointer lock also hides touch controls.
    h.fireWin('pointerdown', { pointerType: 'touch', clientX: 50, clientY: 50 });
    assert.equal(h.detector.isActive(), true);
    h.setPointerLock({});
    assert.equal(h.detector.isActive(), false);

    h.detector.destroy();
  });

  it('reacts to media query change events (attaching keyboard case / flipping 2-in-1 to tablet mode)', () => {
    const h = createDetectorHarness(PHONE_CAPS, 'auto');
    assert.equal(h.detector.isActive(), true);

    // Bluetooth mouse / Magic Keyboard attached -> (any-pointer: fine) becomes true.
    h.setMedia({ '(any-pointer: fine)': true, '(any-hover: hover)': true });
    assert.equal(h.detector.isActive(), false);
    assert.equal(h.detector.getSource(), 'media-change');

    // Detached again -> returns to touch-only.
    h.setMedia({ '(any-pointer: fine)': false, '(any-hover: hover)': false });
    assert.equal(h.detector.isActive(), true);
    assert.equal(h.detector.getSource(), 'media-change');

    // 2-in-1 laptop folded into tablet mode.
    const h2 = createDetectorHarness(TOUCH_LAPTOP_CAPS, 'auto');
    assert.equal(h2.detector.isActive(), false);
    h2.setMedia({
      '(pointer: coarse)': true,
      '(pointer: fine)': false,
      '(hover: none)': true,
      '(any-pointer: fine)': false,
      '(any-hover: hover)': false,
    });
    assert.equal(h2.detector.isActive(), true);

    h.detector.destroy();
    h2.detector.destroy();
  });

  it('respects manual On / Off overrides regardless of device capabilities or input events', () => {
    const h = createDetectorHarness(DESKTOP_CAPS, 'on');
    assert.equal(h.detector.isActive(), true);
    assert.equal(h.detector.isForcedOn(), true);
    assert.equal(h.detector.getSource(), 'forced-on');

    // Keyboard & mouse do not hide touch controls when forced ON.
    h.fireWin('keydown', { code: 'KeyW', key: 'w' });
    h.fireWin('pointerdown', { pointerType: 'mouse', clientX: 20, clientY: 20 });
    assert.equal(h.detector.isActive(), true);

    // Switching to Off hides immediately even on touch input.
    h.detector.setMode('off');
    assert.equal(h.detector.isActive(), false);
    assert.equal(h.detector.isForcedOn(), false);
    h.fireWin('pointerdown', { pointerType: 'touch', clientX: 20, clientY: 20 });
    assert.equal(h.detector.isActive(), false);

    // Switching back to Auto restores live state (touch was just received!).
    h.detector.setMode('auto');
    assert.equal(h.detector.isActive(), true);

    h.detector.destroy();
  });
});

// ---- 2. Touch-to-DOOM input mapping ----------------------------------------

describe('Touch-to-DOOM input mapping (src/touch-input.ts)', () => {
  it('computes analog thumbstick axes with radial deadzone, clamping, and precision curve', () => {
    const zero = computeStickAxes(0, 0, 50);
    assert.equal(zero.forward, 0);
    assert.equal(zero.strafe, 0);

    // Inside deadzone (12% of 50 = 6px) -> zero movement, knob still tracks smoothly.
    const dead = computeStickAxes(3, -4, 50); // dist = 5 <= 6
    assert.equal(dead.forward, 0);
    assert.equal(dead.strafe, 0);
    assert.equal(dead.knobX, 3);
    assert.equal(dead.knobY, -4);

    // Full push up -> forward = +1, strafe = 0, knob clamped to radius.
    const fwd = computeStickAxes(0, -120, 50);
    assert.ok(Math.abs(fwd.forward - 1) < 1e-6);
    assert.equal(fwd.strafe, 0);
    assert.equal(fwd.knobY, -50);

    // Full push right -> strafe = +1, forward = 0.
    const right = computeStickAxes(80, 0, 50);
    assert.equal(right.forward, 0);
    assert.ok(Math.abs(right.strafe - 1) < 1e-6);

    // Mid deflection is gentler than linear (precision curve).
    const midFrac = STICK_DEADZONE + (1 - STICK_DEADZONE) * 0.5;
    const mid = computeStickAxes(0, -50 * midFrac, 50);
    assert.ok(mid.forward > 0.35 && mid.forward < 0.5, `expected gentle curve ~0.4125, got ${mid.forward}`);
  });

  it('maps thumbstick + Always Run + RUN toggle to DOOM walk/run TicCmd speeds', () => {
    const ti = new TouchInputState();
    ti.setStick(1, 1);

    // Default: alwaysRun = false, runToggle = false -> walk speeds (25 / 24).
    const walk = ti.drainTic({ alwaysRun: false, mouseSens: MOUSE_SENS_DEFAULT, verticalLook: false, invertMouseY: false });
    assert.equal(walk.forwardMove, FORWARD_MOVE[0]);
    assert.equal(walk.sideMove, SIDE_MOVE[0]);

    // Toggle RUN ON -> run speeds (50 / 40).
    ti.toggleRun();
    assert.equal(ti.isRunning(false), true);
    const run = ti.drainTic({ alwaysRun: false, mouseSens: MOUSE_SENS_DEFAULT, verticalLook: false, invertMouseY: false });
    assert.equal(run.forwardMove, FORWARD_MOVE[1]);
    assert.equal(run.sideMove, SIDE_MOVE[1]);

    // With alwaysRun = true and runToggle = true -> XOR inverts to walk (Shift parity).
    assert.equal(ti.isRunning(true), false);
    const invertedWalk = ti.drainTic({ alwaysRun: true, mouseSens: MOUSE_SENS_DEFAULT, verticalLook: false, invertMouseY: false });
    assert.equal(invertedWalk.forwardMove, FORWARD_MOVE[0]);
    assert.equal(invertedWalk.sideMove, SIDE_MOVE[0]);

    // clearHeld resets stick/fire/use while preserving runToggle.
    ti.clearHeld();
    assert.equal(ti.forward, 0);
    assert.equal(ti.runToggled, true);
  });

  it('scales touch look by mouseSens, honors Vertical Mouse Look & Invert Y, and preserves sub-unit remainder', () => {
    const ti = new TouchInputState();
    const factor = mouseSensitivityFactor(MOUSE_SENS_DEFAULT) * TOUCH_LOOK_YAW_MULT;

    // Vertical look OFF: dy neither pitches nor walks.
    ti.addLookDelta(10, -20, MOUSE_SENS_DEFAULT, false, false);
    const d1 = ti.drainTic({ alwaysRun: false, mouseSens: MOUSE_SENS_DEFAULT, verticalLook: false, invertMouseY: false });
    assert.equal(d1.angleTurn, Math.round(-10 * factor));
    assert.equal(d1.pitchDelta, 0);
    assert.equal(d1.forwardMove, 0);

    // Vertical look ON (non-inverted): swipe up (dy < 0) pitches UP (+pitchDelta).
    ti.addLookDelta(0, -10, MOUSE_SENS_DEFAULT, true, false);
    const d2 = ti.drainTic({ alwaysRun: false, mouseSens: MOUSE_SENS_DEFAULT, verticalLook: true, invertMouseY: false });
    const expectedPitch = 10 * factor * TOUCH_LOOK_PITCH_SCALE * ANGLE_TURN_TO_RAD;
    assert.ok(Math.abs(d2.pitchDelta - expectedPitch) < 1e-9);

    // Invert Y flips pitch sign.
    ti.addLookDelta(0, -10, MOUSE_SENS_DEFAULT, true, true);
    const d3 = ti.drainTic({ alwaysRun: false, mouseSens: MOUSE_SENS_DEFAULT, verticalLook: true, invertMouseY: true });
    assert.ok(Math.abs(d3.pitchDelta + expectedPitch) < 1e-9);

    // Rejects extreme spikes (> TOUCH_LOOK_SPIKE_PX).
    ti.addLookDelta(TOUCH_LOOK_SPIKE_PX + 1, 0, MOUSE_SENS_DEFAULT, true, false);
    const d4 = ti.drainTic({ alwaysRun: false, mouseSens: MOUSE_SENS_DEFAULT, verticalLook: true, invertMouseY: false });
    assert.equal(d4.angleTurn, 0);
  });

  it('latches brief fire and use taps for at least 1 tic so quick taps are never dropped', () => {
    const ti = new TouchInputState();
    // Press and immediately release before the next 35Hz tic runs.
    ti.setFire(true);
    ti.setFire(false);
    ti.setUse(true);
    ti.setUse(false);

    const t1 = ti.drainTic({ alwaysRun: false, mouseSens: MOUSE_SENS_DEFAULT, verticalLook: false, invertMouseY: false });
    assert.equal(t1.fire, true);
    assert.equal(t1.use, true);

    // Second tic clears the latch.
    const t2 = ti.drainTic({ alwaysRun: false, mouseSens: MOUSE_SENS_DEFAULT, verticalLook: false, invertMouseY: false });
    assert.equal(t2.fire, false);
    assert.equal(t2.use, false);
  });

  it('cycles owned weapons with ammo and builds 1..7 direct weapon slot descriptors', () => {
    const owned = new Array<boolean>(WP.wp_nochange).fill(false);
    owned[WP.wp_fist] = true;
    owned[WP.wp_pistol] = true;
    owned[WP.wp_shotgun] = true;
    owned[WP.wp_chaingun] = true;
    owned[WP.wp_chainsaw] = true;
    const ammo = [50, 0, 0, 0]; // bullets=50, shells=0 (shotgun empty!), cells=0, missiles=0

    const player = { readyWeapon: WP.wp_pistol, pendingWeapon: WP_NOCHANGE, weaponOwned: owned, ammo };
    const avail = (wp: number) => wp !== WP.wp_plasma && wp !== WP.wp_bfg && wp !== WP.wp_supershotgun;

    // Next from pistol skips empty shotgun -> chaingun.
    assert.equal(findAdjacentWeapon(player, 1, avail, true), WP.wp_chaingun);
    // Prev from pistol -> chainsaw.
    assert.equal(findAdjacentWeapon(player, -1, avail, true), WP.wp_chainsaw);
    // Prev from chainsaw -> fist.
    assert.equal(findAdjacentWeapon({ ...player, readyWeapon: WP.wp_chainsaw }, -1, avail, true), WP.wp_fist);

    // An empty current weapon with a single usable alternative still switches.
    const fistOnly = new Array<boolean>(WP.wp_nochange).fill(false);
    fistOnly[WP.wp_fist] = true;
    fistOnly[WP.wp_pistol] = true;
    const emptyPistol = { readyWeapon: WP.wp_pistol, pendingWeapon: WP_NOCHANGE, weaponOwned: fistOnly, ammo: [0, 0, 0, 0] };
    assert.equal(findAdjacentWeapon(emptyPistol, 1, avail, true), WP.wp_fist);
    assert.equal(findAdjacentWeapon(emptyPistol, -1, avail, true), WP.wp_fist);
    // Nothing to switch to when the current weapon is the only usable one.
    assert.equal(findAdjacentWeapon({ ...emptyPistol, readyWeapon: WP.wp_fist }, 1, avail, true), null);

    const slots = getWeaponSlotStates(player, avail, true, false);
    assert.equal(slots.length, 7);
    assert.equal(slots[0].owned, true);
    assert.equal(slots[0].hasAmmo, true);
    assert.equal(slots[1].active, true);
    assert.equal(slots[2].owned, true);
    assert.equal(slots[2].hasAmmo, false); // 0 shells
    assert.equal(slots[3].owned, true);
    assert.equal(slots[3].hasAmmo, true);
    assert.equal(slots[5].owned, false);

    assert.equal(weaponToSlot(WP.wp_chainsaw), 0);
    assert.equal(weaponToSlot(WP.wp_supershotgun), 2);
    assert.equal(weaponShortLabel(WP.wp_shotgun), '3 SHTG');
  });

  it('cycles through both weapons of the fist/chainsaw and shotgun/SSG pairs', () => {
    const owned = new Array<boolean>(WP.wp_nochange).fill(false);
    for (const wp of [WP.wp_fist, WP.wp_chainsaw, WP.wp_pistol, WP.wp_shotgun, WP.wp_supershotgun]) owned[wp] = true;
    const player = {
      state: PST_LIVE,
      health: 100,
      readyWeapon: WP.wp_pistol,
      pendingWeapon: WP_NOCHANGE,
      weaponOwned: owned,
      ammo: [50, 20, 0, 0],
      psprites: [] as { state: unknown }[],
    };
    player.psprites[ps_weapon] = { state: null };
    const avail = () => true;

    const step = (dir: -1 | 1): number => {
      const wp = findAdjacentWeapon(player, dir, avail, false);
      assert.notEqual(wp, null);
      assert.equal(P_SetPendingWeapon(player as unknown as PPlayer, wp!, 'commercial'), true);
      // Pretend the switch finished so the next press cycles from the new weapon.
      player.readyWeapon = player.pendingWeapon;
      player.pendingWeapon = WP_NOCHANGE;
      return player.readyWeapon;
    };

    const next = [step(1), step(1), step(1), step(1), step(1)];
    assert.deepEqual(next, [WP.wp_shotgun, WP.wp_supershotgun, WP.wp_fist, WP.wp_chainsaw, WP.wp_pistol]);
    const prev = [step(-1), step(-1), step(-1), step(-1), step(-1)];
    assert.deepEqual(prev, [WP.wp_chainsaw, WP.wp_fist, WP.wp_supershotgun, WP.wp_shotgun, WP.wp_pistol]);
  });

  it('maps client coordinates accurately into centered 4:3 virtual HUD space in landscape & portrait', () => {
    // 4:3 exact: center -> (160, 100)
    const [cx, cy] = clientToVirtualHud(400, 300, { left: 0, top: 0, width: 800, height: 600 });
    assert.ok(Math.abs(cx - 160) < 1e-6);
    assert.ok(Math.abs(cy - 100) < 1e-6);

    // Landscape phone (844x390): HUD width is 390 * 4/3 = 520, centered horizontally (left edge = 162).
    const [lx, ly] = clientToVirtualHud(162, 0, { left: 0, top: 0, width: 844, height: 390 });
    assert.ok(Math.abs(lx - 0) < 1e-6);
    assert.ok(Math.abs(ly - 0) < 1e-6);

    // Portrait phone (390x844): HUD height is 390 / (4/3) = 292.5, centered vertically (top edge = 275.75).
    const [px, py] = clientToVirtualHud(195, 275.75, { left: 0, top: 0, width: 390, height: 844 });
    assert.ok(Math.abs(px - 160) < 1e-6);
    assert.ok(Math.abs(py - 0) < 1e-3);
  });

  it('formats & sanitizes touch save-game names and integrates with Menu.commitSaveString', () => {
    assert.equal(defaultSaveName('E1M1', 0), 'E1M1 SLOT 1');
    assert.equal(sanitizeSaveName('my save ~!@# 123'), 'MY SAVE !@# 123');

    const saved: Array<{ slot: number; desc: string }> = [];
    const slotDesc: Array<string | null> = [null, null, null, null, null, null];
    const menu = new Menu({
      newGame: () => {},
      canSave: () => true,
      getSaveSlots: () => slotDesc,
      saveGame: (slot, desc) => {
        saved.push({ slot, desc });
        slotDesc[slot] = desc;
        return true;
      },
    });
    menu.key('F2');
    assert.equal(menu.currentMenuId, 'save');
    menu.key('Enter');
    assert.equal(menu.isTyping(), true);
    assert.equal(menu.activeSaveSlot, 0);

    assert.equal(menu.commitSaveString('e1m1 slot 1'), true);
    assert.equal(menu.isTyping(), false);
    assert.equal(menu.active, false);
    assert.deepEqual(saved, [{ slot: 0, desc: 'E1M1 SLOT 1' }]);

    // Cancel restores previous string without saving.
    menu.key('F2');
    menu.key('Enter');
    assert.equal(menu.isTyping(), true);
    menu.cancelSaveString();
    assert.equal(menu.isTyping(), false);
    assert.equal(menu.slotLabels()[0], 'E1M1 SLOT 1');
  });

  it('supports automap panByNdc (only when Follow is OFF) and zoomByFactor', () => {
    const am = createAutomapCore();
    am.toggle();
    const z0 = am.zoom;
    am.zoomByFactor(1.5);
    assert.ok(am.zoom > z0);

    // With Follow ON, panByNdc is a no-op.
    const cx0 = am.centerX;
    am.panByNdc(0.5, 0.5);
    assert.equal(am.centerX, cx0);

    // With Follow OFF, panByNdc shifts center cleanly.
    am.key('KeyF', true);
    assert.equal(am.followMode, false);
    am.panByNdc(0.25, -0.25);
    assert.notEqual(am.centerX, cx0);
  });

  it('preserves full query string and hash across renderer switches/fallbacks and recognizes null-context errors', () => {
    assert.equal(
      buildUrlWithoutRendererParam({ pathname: '/index.html', search: '?renderer=webgpu&pack=retro-pbr&touch=on', hash: '#top' }),
      '/index.html?pack=retro-pbr&touch=on#top',
    );
    assert.equal(
      buildUrlWithoutRendererParam({ pathname: '/index.html', search: '', hash: '' }),
      null,
    );
    // When storage is blocked, switching to WebGL carries ?renderer=webgl while preserving ?pack= and ?touch= and #hash.
    let replacedUrl = '';
    applyRendererModeChange('webgl', {
      storage: null,
      location: {
        pathname: '/index.html',
        search: '?pack=retro-pbr&touch=on',
        hash: '#top',
        reload() {},
        replace(u) { replacedUrl = u; },
      },
    });
    assert.equal(replacedUrl, '/index.html?pack=retro-pbr&touch=on&renderer=webgl#top');
    assert.equal(isWebGPUUnavailable(new Error('WebGPU canvas context not available'), { navigator: { gpu: {} } }), true);
  });

  it('wires the Touch Controls section inside #controls-panel and resets cleanly', () => {
    // Minimal DOM stub matching test/mouse-controls.test.ts style.
    class El {
      tagName: string;
      id = '';
      className = '';
      textContent = '';
      type = '';
      value = '';
      min = '';
      max = '';
      step = '';
      checked = false;
      disabled = false;
      hidden = false;
      htmlFor = '';
      dataset: Record<string, string> = {};
      style: Record<string, string> = {};
      attrs = new Map<string, string>();
      children: El[] = [];
      parentNode: El | null = null;
      listeners = new Map<string, Set<(e: unknown) => void>>();
      classList = {
        set: new Set<string>(),
        add: (...c: string[]) => c.forEach((x) => this.classList.set.add(x)),
        remove: (...c: string[]) => c.forEach((x) => this.classList.set.delete(x)),
        toggle: (c: string, f?: boolean) => (f === undefined ? (this.classList.set.has(c) ? (this.classList.set.delete(c), false) : (this.classList.set.add(c), true)) : (f ? this.classList.set.add(c) : this.classList.set.delete(c), f)),
        contains: (c: string) => this.classList.set.has(c),
      };
      constructor(tag: string) { this.tagName = tag.toUpperCase(); }
      appendChild(c: El) { c.parentNode = this; this.children.push(c); return c; }
      append(...cs: El[]) { cs.forEach((c) => this.appendChild(c)); }
      removeChild(c: El) { const i = this.children.indexOf(c); if (i >= 0) this.children.splice(i, 1); c.parentNode = null; return c; }
      insertBefore(c: El, ref: El | null) { const i = ref ? this.children.indexOf(ref) : -1; c.parentNode = this; if (i >= 0) this.children.splice(i, 0, c); else this.children.push(c); return c; }
      setAttribute(k: string, v: string) { this.attrs.set(k, v); }
      getAttribute(k: string) { return this.attrs.get(k) ?? null; }
      addEventListener(t: string, fn: (e: unknown) => void) { if (!this.listeners.has(t)) this.listeners.set(t, new Set()); this.listeners.get(t)!.add(fn); }
      removeEventListener(t: string, fn: (e: unknown) => void) { this.listeners.get(t)?.delete(fn); }
      dispatch(t: string, e: Record<string, unknown> = {}) {
        const ev = { stopPropagation() {}, preventDefault() {}, detail: 1, ...e };
        for (const fn of this.listeners.get(t) ?? []) fn(ev);
      }
      contains(n: unknown): boolean { return n === this || this.children.some((c) => c.contains(n)); }
      querySelector(sel: string): El | null {
        if (sel.startsWith('#')) {
          const id = sel.slice(1);
          if (this.id === id) return this;
        }
        for (const c of this.children) {
          const hit = c.querySelector(sel);
          if (hit) return hit;
        }
        return null;
      }
      focus() {}
      blur() {}
    }

    const body = new El('body');
    const toolbar = new El('div');
    toolbar.id = 'toolbar';
    body.appendChild(toolbar);
    const canvas = new El('canvas');
    body.appendChild(canvas);

    const doc = {
      body,
      activeElement: null,
      pointerLockElement: null,
      createElement: (t: string) => new El(t),
      createTextNode: (t: string) => { const e = new El('#text'); e.textContent = t; return e; },
      querySelector: (s: string) => body.querySelector(s),
      addEventListener: () => {},
      removeEventListener: () => {},
    };
    const win = { innerWidth: 960, innerHeight: 600, addEventListener: () => {}, removeEventListener: () => {} };

    let touchPrefs: TouchPrefs = { ...DEFAULT_TOUCH_PREFS };
    let ctrlPrefs = { ...DEFAULT_CONTROLS_PREFS };
    const ui = wireControlsUI(canvas as unknown as HTMLCanvasElement, {
      getState: () => ctrlPrefs,
      setAlwaysRun: (on) => { ctrlPrefs = { ...ctrlPrefs, alwaysRun: on }; },
      setMouseSens: (v) => { ctrlPrefs = { ...ctrlPrefs, mouseSens: v }; },
      setMouseMove: (on) => { ctrlPrefs = { ...ctrlPrefs, mouseMove: on }; },
      setVerticalLook: (on) => { ctrlPrefs = { ...ctrlPrefs, verticalLook: on }; },
      setInvertMouseY: (on) => { ctrlPrefs = { ...ctrlPrefs, invertMouseY: on }; },
      setAutoAim: (on) => { ctrlPrefs = { ...ctrlPrefs, autoAim: on }; },
      setCrosshair: (on) => { ctrlPrefs = { ...ctrlPrefs, crosshair: on }; },
      resetDefaults: () => {
        ctrlPrefs = { ...DEFAULT_CONTROLS_PREFS };
        touchPrefs = { ...DEFAULT_TOUCH_PREFS };
      },
      touch: {
        getState: () => touchPrefs,
        getStatus: () => ({ active: touchPrefs.mode === 'on', urlOverride: null }),
        setMode: (m) => { touchPrefs = { ...touchPrefs, mode: m }; },
        setOpacity: (o) => { touchPrefs = { ...touchPrefs, opacity: o }; },
        setLeftHanded: (lh) => { touchPrefs = { ...touchPrefs, leftHanded: lh }; },
      },
    }, { document: doc as unknown as Document, window: win as unknown as Window });

    const onBtn = body.querySelector('#ctrl-touch-mode-on')!;
    const opSlider = body.querySelector('#ctrl-touch-opacity')!;
    const lhToggle = body.querySelector('#ctrl-touch-left-handed')!;
    const resetBtn = body.querySelector('#ctrl-reset')!;

    assert.equal(resetBtn.disabled, true);
    onBtn.dispatch('click');
    assert.equal(touchPrefs.mode, 'on');
    assert.equal(onBtn.getAttribute('aria-pressed'), 'true');
    assert.equal(resetBtn.disabled, false);

    opSlider.value = '90';
    opSlider.dispatch('input');
    assert.equal(touchPrefs.opacity, 0.9);
    assert.equal(body.querySelector('#ctrl-touch-opacity-val')!.textContent, '90%');

    lhToggle.checked = true;
    lhToggle.dispatch('change');
    assert.equal(touchPrefs.leftHanded, true);

    resetBtn.dispatch('click');
    assert.deepEqual(touchPrefs, DEFAULT_TOUCH_PREFS);
    assert.equal(resetBtn.disabled, true);

    ui.destroy();
  });
});
