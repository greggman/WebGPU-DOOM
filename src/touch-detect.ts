// Touch-only device detection & live input-mode switching without User-Agent
// sniffing.
//
// No web API reports whether a physical keyboard is attached, and User-Agent
// sniffing fails on iPadOS (desktop macOS UA) and hybrid devices. Instead:
//   1. Initial capability guess from CSS Media Queries Level 4 interaction
//      features ((pointer: coarse), (hover: none), (any-pointer: fine),
//      (any-hover: hover)) plus navigator.maxTouchPoints.
//   2. Live input-driven adaptation via Pointer Events (pointerType separates
//      real touches from compatibility mouse events) and physical KeyboardEvents
//      (ignoring soft keyboards in text fields, IME composition, modifiers, and
//      hardware media/volume keys), with anti-flap hysteresis.
//   3. Media query `change` listeners for hot-plugged Bluetooth mice, keyboard
//      cases, or 2-in-1 tablet mode transitions.
//   4. Manual override (`auto` / `on` / `off`, persisted via preferences.ts)
//      plus `?touch=` URL parameter.
//
// Kept DOM-injectable so Node unit tests can exercise every device profile,
// hybrid transition, compatibility-mouse guard, and media-query change.

import { isTextInputTarget, type KeyEventLike } from './g_input.js';
import type { TouchMode } from './preferences.js';

/** Ignore mouse-typed pointer events for this long after a real touch to absorb
 *  compatibility mouse events and accidental palm/trackpad brushes. */
export const TOUCH_MOUSE_GUARD_MS = 1000;

/** Cumulative CSS-pixel travel a mouse pointer must cover (outside the post-touch
 *  guard window) before switching from touch mode back to desktop mode. Prevents
 *  optical sensor jitter or resting mice from flapping the overlay. */
export const MOUSE_MOVE_SWITCH_PX = 24;

/** Maximum gap (ms) between mouse move samples while accumulating travel distance. */
export const MOUSE_MOVE_WINDOW_MS = 600;

export interface PointerCapabilities {
  coarsePrimary: boolean;
  finePrimary: boolean;
  hoverNone: boolean;
  anyFine: boolean;
  anyCoarse: boolean;
  anyHover: boolean;
  maxTouchPoints: number;
}

export type TouchActivationSource =
  | 'forced-on'
  | 'forced-off'
  | 'capability'
  | 'touch-input'
  | 'mouse-input'
  | 'keyboard-input'
  | 'media-change';

/**
 * Pure initial capability heuristic for `'auto'` mode (before any input arrives).
 *
 * - Phones & standalone tablets (including iPadOS): `coarsePrimary && hoverNone
 *   && !anyFine` -> `true` (touch controls shown immediately).
 * - Touch laptops (Windows 2-in-1s in laptop mode, Chromebooks): primary pointer
 *   is fine (`coarsePrimary === false`, `anyFine === true`) -> `false`.
 * - Tablets with Magic Keyboard trackpad or Bluetooth mouse: `anyFine === true`
 *   -> `false` (until the player actually touches the screen).
 * - Quirky WebViews that match neither `(pointer: coarse)` nor `(pointer: fine)`:
 *   fall back to `maxTouchPoints > 0 && !finePrimary && !anyFine && !anyHover`.
 */
export function evaluateTouchCapabilities(caps: PointerCapabilities): boolean {
  if (caps.coarsePrimary && caps.hoverNone && !caps.anyFine) {
    return true;
  }
  if (caps.maxTouchPoints > 0 && !caps.finePrimary && !caps.anyFine && !caps.anyHover) {
    return true;
  }
  return false;
}

const IGNORED_KEYBOARD_CODES = new Set([
  '',
  'Unidentified',
  'ShiftLeft', 'ShiftRight',
  'ControlLeft', 'ControlRight',
  'AltLeft', 'AltRight',
  'MetaLeft', 'MetaRight',
  'CapsLock', 'NumLock', 'ScrollLock',
  'AudioVolumeUp', 'AudioVolumeDown', 'AudioVolumeMute',
  'MediaPlayPause', 'MediaStop', 'MediaTrackNext', 'MediaTrackPrevious',
  'BrowserBack', 'BrowserForward', 'BrowserRefresh', 'BrowserHome',
  'Power', 'Sleep', 'WakeUp', 'BrightnessUp', 'BrightnessDown',
  'Eject', 'Fn', 'FnLock', 'ContextMenu', 'Process',
]);

export interface TouchKeyEventLike extends KeyEventLike {
  isComposing?: boolean;
  keyCode?: number;
}

/**
 * True when a `keydown` event represents deliberate physical keyboard use
 * outside a text field (and therefore should hide touch controls in `'auto'` mode).
 *
 * Rejects:
 * - Soft/virtual keyboard typing inside `<input>`, `<textarea>`, `<select>`,
 *   or `[contenteditable]` (e.g. mobile save-game naming or shader editor).
 * - IME composition / Android virtual keyboard `Unidentified` / `keyCode === 229`.
 * - Modifier-only, volume, media, browser-back, and power keys.
 */
export function isPhysicalKeyboardSignal(
  e: TouchKeyEventLike,
  activeElement?: EventTarget | null,
): boolean {
  if (isTextInputTarget(e.target) || isTextInputTarget(activeElement)) return false;
  if (e.isComposing || e.keyCode === 229) return false;
  if (e.key === 'Unidentified' || e.key === 'Process' || e.key === 'Dead') return false;
  if (!e.code || IGNORED_KEYBOARD_CODES.has(e.code)) return false;
  return true;
}

export interface MediaQueryListLike {
  readonly matches: boolean;
  addEventListener?: (type: 'change', listener: () => void) => void;
  removeEventListener?: (type: 'change', listener: () => void) => void;
  addListener?: (listener: () => void) => void;
  removeListener?: (listener: () => void) => void;
}

export interface PointerEventLike {
  pointerType?: string;
  clientX?: number;
  clientY?: number;
  isPrimary?: boolean;
}

export interface TouchDetectorEnv {
  matchMedia?: (query: string) => MediaQueryListLike;
  maxTouchPoints?: number;
  now?: () => number;
  getActiveElement?: () => EventTarget | null;
  getPointerLockElement?: () => unknown;
  addWindowListener?: (type: string, listener: (e: unknown) => void, options?: boolean | AddEventListenerOptions) => void;
  removeWindowListener?: (type: string, listener: (e: unknown) => void, options?: boolean | AddEventListenerOptions) => void;
  addDocumentListener?: (type: string, listener: (e: unknown) => void, options?: boolean | AddEventListenerOptions) => void;
  removeDocumentListener?: (type: string, listener: (e: unknown) => void, options?: boolean | AddEventListenerOptions) => void;
}

export interface TouchDetectorOptions {
  /** Initial effective mode (`'auto' | 'on' | 'off'`), already incorporating URL override if any. */
  mode?: TouchMode;
  env?: TouchDetectorEnv;
}

export interface TouchDetector {
  /** Whether touch controls should currently be displayed. */
  isActive(): boolean;
  /** True when the user/URL explicitly forced touch controls ON (allows desktop mouse testing). */
  isForcedOn(): boolean;
  /** Current effective override mode (`'auto' | 'on' | 'off'`). */
  getMode(): TouchMode;
  /** Change the override mode live (e.g. from #controls-panel). */
  setMode(mode: TouchMode): void;
  /** Most recent reason the active state was chosen (diagnostics & UI status hint). */
  getSource(): TouchActivationSource;
  /** Current media-query + maxTouchPoints snapshot. */
  getCapabilities(): PointerCapabilities;
  /** True while inside the post-touch guard window (suppresses compatibility mouse events). */
  wasRecentTouch(nowMs?: number): boolean;
  /** Record a real touch interaction directly (e.g. from a touch overlay handler). */
  notifyTouchActivity(nowMs?: number): void;
  /** Subscribe to active-state changes. Returns an unsubscribe function. */
  onChange(cb: (active: boolean) => void): () => void;
  /** Unsubscribe all DOM/media listeners. */
  destroy(): void;
}

const QUERIES = {
  coarsePrimary: '(pointer: coarse)',
  finePrimary: '(pointer: fine)',
  hoverNone: '(hover: none)',
  anyFine: '(any-pointer: fine)',
  anyCoarse: '(any-pointer: coarse)',
  anyHover: '(any-hover: hover)',
} as const;

function readCapabilities(
  mqls: Record<keyof typeof QUERIES, MediaQueryListLike | null>,
  maxTouchPoints: number,
): PointerCapabilities {
  return {
    coarsePrimary: Boolean(mqls.coarsePrimary?.matches),
    finePrimary: Boolean(mqls.finePrimary?.matches),
    hoverNone: Boolean(mqls.hoverNone?.matches),
    anyFine: Boolean(mqls.anyFine?.matches),
    anyCoarse: Boolean(mqls.anyCoarse?.matches),
    anyHover: Boolean(mqls.anyHover?.matches),
    maxTouchPoints,
  };
}

function capabilitiesEqual(a: PointerCapabilities, b: PointerCapabilities): boolean {
  return (
    a.coarsePrimary === b.coarsePrimary &&
    a.finePrimary === b.finePrimary &&
    a.hoverNone === b.hoverNone &&
    a.anyFine === b.anyFine &&
    a.anyCoarse === b.anyCoarse &&
    a.anyHover === b.anyHover &&
    a.maxTouchPoints === b.maxTouchPoints
  );
}

export function createTouchDetector(opts: TouchDetectorOptions = {}): TouchDetector {
  const env = opts.env;
  const now = env?.now ?? (() => (typeof performance !== 'undefined' ? performance.now() : Date.now()));
  const matchMediaFn = env?.matchMedia
    ?? (typeof window !== 'undefined' && typeof window.matchMedia === 'function'
      ? (q: string) => window.matchMedia(q)
      : undefined);
  const maxTouchPoints = env?.maxTouchPoints
    ?? (typeof navigator !== 'undefined' && typeof navigator.maxTouchPoints === 'number'
      ? navigator.maxTouchPoints
      : 0);
  const getActiveElement = env?.getActiveElement
    ?? (() => (typeof document !== 'undefined' ? document.activeElement : null));
  const getPointerLockElement = env?.getPointerLockElement
    ?? (() => (typeof document !== 'undefined' ? document.pointerLockElement : null));

  const addWin = env?.addWindowListener
    ?? (typeof window !== 'undefined'
      ? (t, l, o) => window.addEventListener(t, l as EventListener, o)
      : undefined);
  const removeWin = env?.removeWindowListener
    ?? (typeof window !== 'undefined'
      ? (t, l, o) => window.removeEventListener(t, l as EventListener, o)
      : undefined);
  const addDoc = env?.addDocumentListener
    ?? (typeof document !== 'undefined'
      ? (t, l, o) => document.addEventListener(t, l as EventListener, o)
      : undefined);
  const removeDoc = env?.removeDocumentListener
    ?? (typeof document !== 'undefined'
      ? (t, l, o) => document.removeEventListener(t, l as EventListener, o)
      : undefined);

  const mqls: Record<keyof typeof QUERIES, MediaQueryListLike | null> = {
    coarsePrimary: matchMediaFn ? matchMediaFn(QUERIES.coarsePrimary) : null,
    finePrimary: matchMediaFn ? matchMediaFn(QUERIES.finePrimary) : null,
    hoverNone: matchMediaFn ? matchMediaFn(QUERIES.hoverNone) : null,
    anyFine: matchMediaFn ? matchMediaFn(QUERIES.anyFine) : null,
    anyCoarse: matchMediaFn ? matchMediaFn(QUERIES.anyCoarse) : null,
    anyHover: matchMediaFn ? matchMediaFn(QUERIES.anyHover) : null,
  };

  let mode: TouchMode = opts.mode ?? 'auto';
  let lastCaps = readCapabilities(mqls, maxTouchPoints);
  let autoActive = evaluateTouchCapabilities(lastCaps);
  let autoSource: TouchActivationSource = 'capability';

  let lastTouchMs = -Infinity;
  let mouseTravelPx = 0;
  let lastMouseX: number | null = null;
  let lastMouseY: number | null = null;
  let lastMouseMoveMs = -Infinity;

  const listeners = new Set<(active: boolean) => void>();

  const resolveActive = (): boolean => {
    if (mode === 'on') return true;
    if (mode === 'off') return false;
    return autoActive;
  };

  let lastNotifiedActive = resolveActive();

  const emitIfChanged = (): void => {
    const next = resolveActive();
    if (next !== lastNotifiedActive) {
      lastNotifiedActive = next;
      for (const cb of listeners) cb(next);
    }
  };

  const resetMouseTravel = (): void => {
    mouseTravelPx = 0;
    lastMouseX = null;
    lastMouseY = null;
    lastMouseMoveMs = -Infinity;
  };

  const markTouch = (t: number): void => {
    lastTouchMs = t;
    resetMouseTravel();
    if (!autoActive) {
      autoActive = true;
      autoSource = 'touch-input';
      emitIfChanged();
    } else if (autoSource !== 'touch-input') {
      autoSource = 'touch-input';
    }
  };

  const onPointerDown = (raw: unknown): void => {
    const e = raw as PointerEventLike | null;
    if (!e) return;
    const t = now();
    if (e.pointerType === 'touch') {
      markTouch(t);
      return;
    }
    if (e.pointerType === 'mouse') {
      if (t - lastTouchMs < TOUCH_MOUSE_GUARD_MS) return;
      resetMouseTravel();
      if (autoActive) {
        autoActive = false;
        autoSource = 'mouse-input';
        emitIfChanged();
      }
    }
    // `pen` (stylus) stays neutral: neither activates nor hides touch controls.
  };

  const onPointerMove = (raw: unknown): void => {
    const e = raw as PointerEventLike | null;
    if (!e || e.pointerType !== 'mouse') return;
    const t = now();
    if (t - lastTouchMs < TOUCH_MOUSE_GUARD_MS) return;
    if (!autoActive) return;

    const x = typeof e.clientX === 'number' ? e.clientX : null;
    const y = typeof e.clientY === 'number' ? e.clientY : null;
    if (x === null || y === null) return;

    if (t - lastMouseMoveMs > MOUSE_MOVE_WINDOW_MS || lastMouseX === null || lastMouseY === null) {
      mouseTravelPx = 0;
    } else {
      mouseTravelPx += Math.hypot(x - lastMouseX, y - lastMouseY);
    }
    lastMouseX = x;
    lastMouseY = y;
    lastMouseMoveMs = t;

    if (mouseTravelPx >= MOUSE_MOVE_SWITCH_PX) {
      resetMouseTravel();
      autoActive = false;
      autoSource = 'mouse-input';
      emitIfChanged();
    }
  };

  const onTouchStart = (): void => {
    // Fallback / belt-and-braces alongside PointerEvents (guarantees guard window
    // starts immediately on browsers that fire touchstart before pointerdown).
    markTouch(now());
  };

  const onKeyDown = (raw: unknown): void => {
    const e = raw as TouchKeyEventLike | null;
    if (!e) return;
    if (!isPhysicalKeyboardSignal(e, getActiveElement())) return;
    resetMouseTravel();
    if (autoActive) {
      autoActive = false;
      autoSource = 'keyboard-input';
      emitIfChanged();
    }
  };

  const onPointerLockChange = (): void => {
    if (getPointerLockElement()) {
      resetMouseTravel();
      if (autoActive) {
        autoActive = false;
        autoSource = 'mouse-input';
        emitIfChanged();
      }
    }
  };

  const onMediaChange = (): void => {
    const nextCaps = readCapabilities(mqls, maxTouchPoints);
    if (capabilitiesEqual(lastCaps, nextCaps)) return;
    lastCaps = nextCaps;
    const nextAuto = evaluateTouchCapabilities(nextCaps);
    resetMouseTravel();
    if (nextAuto !== autoActive) {
      autoActive = nextAuto;
      autoSource = 'media-change';
      emitIfChanged();
    }
  };

  // Subscribe to media query changes (modern addEventListener + legacy addListener fallback).
  const mqlList = Object.values(mqls).filter((m): m is MediaQueryListLike => m !== null);
  for (const mql of mqlList) {
    if (typeof mql.addEventListener === 'function') mql.addEventListener('change', onMediaChange);
    else if (typeof mql.addListener === 'function') mql.addListener(onMediaChange);
  }

  addWin?.('pointerdown', onPointerDown, true);
  addWin?.('pointermove', onPointerMove, true);
  addWin?.('touchstart', onTouchStart, { capture: true, passive: true });
  addWin?.('keydown', onKeyDown, true);
  addDoc?.('pointerlockchange', onPointerLockChange);

  return {
    isActive: resolveActive,
    isForcedOn: () => mode === 'on',
    getMode: () => mode,
    setMode(nextMode: TouchMode): void {
      if (mode === nextMode) return;
      mode = nextMode;
      emitIfChanged();
    },
    getSource(): TouchActivationSource {
      if (mode === 'on') return 'forced-on';
      if (mode === 'off') return 'forced-off';
      return autoSource;
    },
    getCapabilities: () => ({ ...lastCaps }),
    wasRecentTouch(nowMs = now()): boolean {
      return nowMs - lastTouchMs < TOUCH_MOUSE_GUARD_MS;
    },
    notifyTouchActivity(nowMs = now()): void {
      markTouch(nowMs);
    },
    onChange(cb: (active: boolean) => void): () => void {
      listeners.add(cb);
      return () => { listeners.delete(cb); };
    },
    destroy(): void {
      for (const mql of mqlList) {
        if (typeof mql.removeEventListener === 'function') mql.removeEventListener('change', onMediaChange);
        else if (typeof mql.removeListener === 'function') mql.removeListener(onMediaChange);
      }
      removeWin?.('pointerdown', onPointerDown, true);
      removeWin?.('pointermove', onPointerMove, true);
      removeWin?.('touchstart', onTouchStart, true);
      removeWin?.('keydown', onKeyDown, true);
      removeDoc?.('pointerlockchange', onPointerLockChange);
      listeners.clear();
    },
  };
}
