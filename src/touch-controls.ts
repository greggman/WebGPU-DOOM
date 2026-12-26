// Mobile / touch-only HUD overlay rendered purely with CSS + inline SVG
// (zero image assets, crisp at any DPR, zero impact when hidden on desktop).
//
// Mounts inside `#stage` (below `#controls-panel` and `#filter-panel` in z-order
// and never overlapping `#toolbar`) and adapts cleanly across:
//   - Active gameplay: floating analog thumbstick, RUN toggle, full right-side
//     touch-look pad, FIRE button with simultaneous hold+drag aim, USE button,
//     prev/next weapon buttons + expandable 1–7 direct weapon bar, top utility
//     pills (MENU, MAP, Settings).
//   - Automap: 1-finger drag pan (when Follow OFF), 2-finger pinch zoom,
//     compact dock (+, -, FIT, FOLLOW, GRID, MARK, CLR), plus walking stick when
//     Follow is ON.
//   - In-game menu: accurate 4:3 direct canvas tapping & slider dragging +
//     bottom navigation bar (arrows, SELECT, BACK), Y/N modal buttons, OK/NEXT
//     prompts, and a Save Game name sheet pre-filled with a 1-tap default that
//     also supports custom typing via the mobile virtual keyboard.
//   - Title / attract / intermission / finale / dead screens: clear touch
//     prompts + full-canvas tap-to-continue (respawn never triggered by held fire).
//   - Landscape & portrait orientations, safe-area insets (notches/home bars),
//     and left-handed mirroring.

import {
  clientToVirtualHud,
  computeStickAxes,
  defaultSaveName,
  sanitizeSaveName,
  weaponShortLabel,
  type TouchInputState,
  type WeaponSlotInfo,
} from './touch-input.js';
import type { TouchPrefs } from './preferences.js';
import { computeViewportLayout } from './view.js';

export type TouchScreenMode =
  | 'title'
  | 'play'
  | 'dead'
  | 'automap'
  | 'menu'
  | 'modal-yn'
  | 'modal-ok'
  | 'save-typing'
  | 'read'
  | 'advance';

export interface TouchHudSnapshot {
  screen: TouchScreenMode;
  running: boolean;
  automapActive: boolean;
  automapFollow: boolean;
  automapGrid: boolean;
  automapBig: boolean;
  statusBarVisible: boolean;
  activeWeapon: number;
  weaponSlots: readonly WeaponSlotInfo[];
  mapName: string;
  saveSlot: number;
  saveString: string;
  saveSlotOccupied: boolean;
  settingsOpen: boolean;
}

export interface TouchControlsBindings {
  readonly touchInput: TouchInputState;
  isForcedOn(): boolean;
  notifyTouchActivity(): void;
  unlockAudio(): void;
  addLookDelta(dx: number, dy: number): void;
  openMenu(): void;
  toggleMenu(): void;
  sendMenuKey(code: string, keyChar?: string): void;
  menuPointerDown(vx: number, vy: number): void;
  menuPointerDrag(vx: number, vy: number): void;
  commitSaveName(name: string): void;
  cancelSaveName(): void;
  toggleAutomap(): void;
  automapKey(code: string, down: boolean): void;
  automapPan(dxNdc: number, dyNdc: number): void;
  automapZoom(factor: number): void;
  selectWeaponSlot(slot: number): void;
  cycleWeapon(dir: -1 | 1): void;
  advanceScreen(): void;
  respawnPlayer(): void;
  /** Opens the settings panel; omit it to leave the Settings button out. */
  toggleSettings?(): void;
}

export interface TouchControlsHandle {
  readonly root: HTMLElement;
  setActive(active: boolean): void;
  isActive(): boolean;
  applyPrefs(prefs: Pick<TouchPrefs, 'opacity' | 'leftHanded'>): void;
  sync(snapshot: TouchHudSnapshot): void;
  clearHeld(): void;
  destroy(): void;
}

const SVG_NS = 'http://www.w3.org/2000/svg';

function makeSvgIcon(paths: readonly string[], viewBox = '0 0 24 24'): SVGSVGElement {
  const svg = document.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', viewBox);
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('th-icon');
  for (const d of paths) {
    const p = document.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

function makeButton(
  doc: Document,
  className: string,
  ariaLabel: string,
  iconPaths: readonly string[] | null,
  labelText?: string,
): HTMLButtonElement {
  const btn = doc.createElement('button');
  btn.type = 'button';
  btn.className = className;
  btn.setAttribute('aria-label', ariaLabel);
  if (iconPaths && iconPaths.length > 0) {
    btn.appendChild(makeSvgIcon(iconPaths));
  }
  if (labelText !== undefined) {
    const span = doc.createElement('span');
    span.className = 'th-btn-label';
    span.textContent = labelText;
    btn.appendChild(span);
  }
  return btn;
}

function trySetCapture(el: Element, pointerId: number): void {
  try {
    el.setPointerCapture?.(pointerId);
  } catch {
    // Synthetic or already-released pointer; safe to ignore.
  }
}

function tryReleaseCapture(el: Element, pointerId: number): void {
  try {
    if (el.hasPointerCapture?.(pointerId)) el.releasePointerCapture(pointerId);
  } catch {
    // Ignore.
  }
}

const ICON_MENU = ['M4 7h16', 'M4 12h16', 'M4 17h16'];
const ICON_MAP = ['M3 6l6-2 6 2 6-2v14l-6 2-6-2-6 2V6z', 'M9 4v14', 'M15 6v14'];
const ICON_SETTINGS = [
  'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
];
const ICON_FIRE = [
  'M12 2v4', 'M12 18v4', 'M2 12h4', 'M18 12h4',
  'M12 7a5 5 0 1 0 0 10 5 5 0 0 0 0-10z',
];
const ICON_USE = ['M5 4h10v16H5z', 'M12 12h.01', 'M19 8v8', 'M16 12h3'];
const ICON_RUN = ['M13 5l5 7-5 7', 'M6 5l5 7-5 7'];
const ICON_PREV = ['M15 6l-6 6 6 6'];
const ICON_NEXT = ['M9 6l6 6-6 6'];
const ICON_UP = ['M6 15l6-6 6 6'];
const ICON_DOWN = ['M6 9l6 6 6-6'];
const ICON_BACK = ['M19 12H5', 'M12 19l-7-7 7-7'];

export function wireTouchControls(
  canvas: HTMLCanvasElement,
  bindings: TouchControlsBindings,
): TouchControlsHandle {
  const doc = canvas.ownerDocument ?? document;
  const stage = canvas.parentElement ?? doc.body;

  doc.getElementById('touch-hud')?.remove();

  const root = doc.createElement('div');
  root.id = 'touch-hud';
  root.className = 'touch-hud';
  root.hidden = true;
  root.dataset.screen = 'title';
  root.dataset.handed = 'right';
  root.setAttribute('aria-label', 'Touch controls');

  // 1. Full-area interactive gesture surface (behind buttons)
  const surface = doc.createElement('div');
  surface.className = 'th-surface';
  surface.dataset.role = 'surface';
  root.appendChild(surface);

  // 2. Top utility strip (MENU, MAP, SETTINGS)
  const topBar = doc.createElement('div');
  topBar.className = 'th-top-bar';

  const topLeft = doc.createElement('div');
  topLeft.className = 'th-top-group';
  const menuBtn = makeButton(doc, 'th-pill th-util-btn', 'In-game menu', ICON_MENU, 'MENU');
  menuBtn.dataset.action = 'menu';
  const mapBtn = makeButton(doc, 'th-pill th-util-btn', 'Toggle automap', ICON_MAP, 'MAP');
  mapBtn.dataset.action = 'automap';
  topLeft.append(menuBtn, mapBtn);

  const topRight = doc.createElement('div');
  topRight.className = 'th-top-group';
  const settingsBtn = makeButton(doc, 'th-pill th-util-btn', 'Controls settings', ICON_SETTINGS);
  settingsBtn.dataset.action = 'settings';
  if (bindings.toggleSettings) topRight.append(settingsBtn);

  topBar.append(topLeft, topRight);
  root.appendChild(topBar);

  // 3. Gameplay layer: left move zone (stick + RUN) & right action/look zone
  const playLayer = doc.createElement('div');
  playLayer.className = 'th-play-layer';

  const moveZone = doc.createElement('div');
  moveZone.className = 'th-move-zone';
  moveZone.dataset.role = 'move-zone';

  const runBtn = makeButton(doc, 'th-pill th-run-btn', 'Toggle run', ICON_RUN, 'RUN');
  runBtn.dataset.action = 'run';
  runBtn.setAttribute('aria-pressed', 'false');

  const stickBase = doc.createElement('div');
  stickBase.className = 'th-stick-base';
  stickBase.dataset.role = 'stick-base';
  stickBase.setAttribute('aria-hidden', 'true');
  const stickRing = doc.createElement('div');
  stickRing.className = 'th-stick-ring';
  const stickKnob = doc.createElement('div');
  stickKnob.className = 'th-stick-knob';
  stickKnob.dataset.role = 'stick-knob';
  stickBase.append(stickRing, stickKnob);

  moveZone.append(runBtn, stickBase);

  const actionZone = doc.createElement('div');
  actionZone.className = 'th-action-zone';
  actionZone.dataset.role = 'look-zone';

  // Weapon switcher cluster (prev / current badge / next + direct 1..7 drawer)
  const weaponCluster = doc.createElement('div');
  weaponCluster.className = 'th-weapon-cluster';

  const weaponRow = doc.createElement('div');
  weaponRow.className = 'th-weapon-row';
  const weapPrevBtn = makeButton(doc, 'th-mini-btn', 'Previous weapon', ICON_PREV);
  weapPrevBtn.dataset.action = 'weapon-prev';
  const weapBadgeBtn = makeButton(doc, 'th-mini-btn th-weapon-badge', 'Select weapon', null, '2 PSTL');
  weapBadgeBtn.dataset.action = 'weapon-drawer';
  weapBadgeBtn.setAttribute('aria-expanded', 'false');
  const weapNextBtn = makeButton(doc, 'th-mini-btn', 'Next weapon', ICON_NEXT);
  weapNextBtn.dataset.action = 'weapon-next';
  weaponRow.append(weapPrevBtn, weapBadgeBtn, weapNextBtn);

  const weaponDrawer = doc.createElement('div');
  weaponDrawer.className = 'th-weapon-drawer';
  weaponDrawer.dataset.role = 'weapon-drawer';
  weaponDrawer.hidden = true;
  const slotButtons: HTMLButtonElement[] = [];
  for (let slot = 0; slot <= 6; slot++) {
    const sb = doc.createElement('button');
    sb.type = 'button';
    sb.className = 'th-slot-btn';
    sb.dataset.weaponSlot = String(slot);
    sb.textContent = String(slot + 1);
    sb.setAttribute('aria-label', `Weapon ${slot + 1}`);
    weaponDrawer.appendChild(sb);
    slotButtons.push(sb);
  }
  weaponCluster.append(weaponRow, weaponDrawer);

  // Combat buttons: USE + FIRE (hold & drag to aim while firing)
  const combatCluster = doc.createElement('div');
  combatCluster.className = 'th-combat-cluster';
  const useBtn = makeButton(doc, 'th-action-btn th-use-btn', 'Use or open', ICON_USE, 'USE');
  useBtn.dataset.action = 'use';
  const fireBtn = makeButton(doc, 'th-action-btn th-fire-btn', 'Fire (drag to aim)', ICON_FIRE, 'FIRE');
  fireBtn.dataset.action = 'fire';
  combatCluster.append(useBtn, fireBtn);

  actionZone.append(weaponCluster, combatCluster);
  playLayer.append(moveZone, actionZone);
  root.appendChild(playLayer);

  // 4. Automap dock
  const automapDock = doc.createElement('div');
  automapDock.className = 'th-automap-dock';
  const amZoomOutBtn = makeButton(doc, 'th-pill th-am-btn', 'Zoom out', null, '\u2212');
  amZoomOutBtn.dataset.action = 'am-zoom-out';
  const amZoomInBtn = makeButton(doc, 'th-pill th-am-btn', 'Zoom in', null, '+');
  amZoomInBtn.dataset.action = 'am-zoom-in';
  const amFitBtn = makeButton(doc, 'th-pill th-am-btn', 'Fit whole map', null, 'FIT');
  amFitBtn.dataset.action = 'am-fit';
  const amFollowBtn = makeButton(doc, 'th-pill th-am-btn', 'Toggle follow mode', null, 'FOLLOW');
  amFollowBtn.dataset.action = 'am-follow';
  const amGridBtn = makeButton(doc, 'th-pill th-am-btn', 'Toggle map grid', null, 'GRID');
  amGridBtn.dataset.action = 'am-grid';
  const amMarkBtn = makeButton(doc, 'th-pill th-am-btn', 'Mark spot', null, 'MARK');
  amMarkBtn.dataset.action = 'am-mark';
  const amClearBtn = makeButton(doc, 'th-pill th-am-btn', 'Clear marks', null, 'CLR');
  amClearBtn.dataset.action = 'am-clear';
  automapDock.append(amZoomOutBtn, amZoomInBtn, amFitBtn, amFollowBtn, amGridBtn, amMarkBtn, amClearBtn);
  root.appendChild(automapDock);

  // 5. Menu navigation bar (supplements direct canvas tap/slider drag)
  const menuBar = doc.createElement('div');
  menuBar.className = 'th-menu-bar';
  const menuDpad = doc.createElement('div');
  menuDpad.className = 'th-menu-group';
  const mUp = makeButton(doc, 'th-pill th-nav-btn', 'Menu up', ICON_UP);
  mUp.dataset.menuKey = 'ArrowUp';
  const mDown = makeButton(doc, 'th-pill th-nav-btn', 'Menu down', ICON_DOWN);
  mDown.dataset.menuKey = 'ArrowDown';
  const mLeft = makeButton(doc, 'th-pill th-nav-btn', 'Decrease / left', ICON_PREV);
  mLeft.dataset.menuKey = 'ArrowLeft';
  const mRight = makeButton(doc, 'th-pill th-nav-btn', 'Increase / right', ICON_NEXT);
  mRight.dataset.menuKey = 'ArrowRight';
  menuDpad.append(mUp, mDown, mLeft, mRight);

  const menuActions = doc.createElement('div');
  menuActions.className = 'th-menu-group';
  const mOk = makeButton(doc, 'th-pill th-primary-pill', 'Select menu item', null, 'SELECT');
  mOk.dataset.menuKey = 'Enter';
  const mBack = makeButton(doc, 'th-pill', 'Back', ICON_BACK, 'BACK');
  mBack.dataset.menuKey = 'Escape';
  menuActions.append(mOk, mBack);
  menuBar.append(menuDpad, menuActions);
  root.appendChild(menuBar);

  // 6. Modal Y/N bar
  const modalYnBar = doc.createElement('div');
  modalYnBar.className = 'th-modal-yn';
  const yesBtn = makeButton(doc, 'th-pill th-yes-btn', 'Confirm Yes', null, 'YES (Y)');
  yesBtn.dataset.menuKey = 'KeyY';
  const noBtn = makeButton(doc, 'th-pill th-no-btn', 'Cancel No', null, 'NO (N)');
  noBtn.dataset.menuKey = 'KeyN';
  modalYnBar.append(yesBtn, noBtn);
  root.appendChild(modalYnBar);

  // 7. Single-prompt bar (Title, Intermission/Finale, Read This!, Modal OK, Dead Respawn)
  const promptBar = doc.createElement('div');
  promptBar.className = 'th-prompt-bar';
  const promptMainBtn = makeButton(doc, 'th-pill th-primary-pill th-prompt-main', 'Continue', null, 'TAP TO START');
  promptMainBtn.dataset.action = 'prompt-main';
  const promptBackBtn = makeButton(doc, 'th-pill', 'Back', ICON_BACK, 'BACK');
  promptBackBtn.dataset.action = 'prompt-back';
  promptBackBtn.hidden = true;
  promptBar.append(promptMainBtn, promptBackBtn);
  root.appendChild(promptBar);

  // 8. Save-Game name sheet (1-tap default name + mobile virtual keyboard editing)
  const saveForm = doc.createElement('form');
  saveForm.className = 'th-save-bar';
  const saveLabel = doc.createElement('label');
  saveLabel.className = 'th-save-label';
  saveLabel.htmlFor = 'th-save-input';
  saveLabel.textContent = 'Save slot name';

  const saveInput = doc.createElement('input');
  saveInput.id = 'th-save-input';
  saveInput.className = 'th-save-input';
  saveInput.type = 'text';
  saveInput.maxLength = 23;
  saveInput.autocomplete = 'off';
  saveInput.autocapitalize = 'characters';
  saveInput.spellcheck = false;
  saveInput.setAttribute('enterkeyhint', 'done');

  const saveActions = doc.createElement('div');
  saveActions.className = 'th-save-actions';
  const saveConfirmBtn = makeButton(doc, 'th-pill th-primary-pill', 'Save game', null, 'SAVE');
  saveConfirmBtn.type = 'submit';
  saveConfirmBtn.dataset.action = 'save-confirm';
  const saveCancelBtn = makeButton(doc, 'th-pill', 'Cancel save', null, 'CANCEL');
  saveCancelBtn.dataset.action = 'save-cancel';
  saveActions.append(saveConfirmBtn, saveCancelBtn);

  saveForm.append(saveLabel, saveInput, saveActions);
  root.appendChild(saveForm);

  stage.appendChild(root);

  // ---- Internal runtime state ---------------------------------------------
  let active = false;
  let screen: TouchScreenMode = 'title';
  let statusBarVisible = true;
  let automapFollow = true;
  let weaponDrawerOpen = false;
  let lastWeaponKey = '';
  let lastRunning: boolean | null = null;
  let lastAmStateKey = '';
  let lastSettingsOpen: boolean | null = null;
  let lastSaveSessionKey = '';

  // Multi-touch pointer tracking
  let stickPointerId: number | null = null;
  let stickOriginX = 0;
  let stickOriginY = 0;
  let stickRadius = 48;

  const firePointers = new Map<number, { x: number; y: number }>();
  const usePointers = new Set<number>();
  const lookPointers = new Map<number, { x: number; y: number }>();
  const amZoomPointers = new Map<number, 'Equal' | 'Minus'>();
  const surfacePointers = new Map<number, { x: number; y: number }>();
  let lastPinchDist: number | null = null;
  let menuDragPointerId: number | null = null;

  const acceptsPointer = (e: PointerEvent): boolean => {
    if (!active) return false;
    if (e.pointerType === 'touch') return true;
    if (e.pointerType === 'mouse' && bindings.isForcedOn()) return true;
    return false;
  };

  const onTouchGestureStart = (e: PointerEvent): void => {
    bindings.unlockAudio();
    if (e.pointerType === 'touch') bindings.notifyTouchActivity();
  };

  const resetStickVisual = (): void => {
    stickBase.classList.remove('is-active');
    stickBase.style.left = '';
    stickBase.style.top = '';
    stickBase.style.transform = '';
    stickKnob.style.transform = 'translate3d(0px, 0px, 0px)';
  };

  const releaseStick = (): void => {
    stickPointerId = null;
    bindings.touchInput.releaseStick();
    resetStickVisual();
  };

  const clearHeld = (): void => {
    releaseStick();
    for (const pid of firePointers.keys()) tryReleaseCapture(fireBtn, pid);
    firePointers.clear();
    fireBtn.classList.remove('is-pressed');
    bindings.touchInput.setFire(false);

    for (const pid of usePointers) tryReleaseCapture(useBtn, pid);
    usePointers.clear();
    useBtn.classList.remove('is-pressed');
    bindings.touchInput.setUse(false);

    for (const pid of lookPointers.keys()) tryReleaseCapture(actionZone, pid);
    lookPointers.clear();

    for (const [pid, code] of amZoomPointers) {
      bindings.automapKey(code, false);
      tryReleaseCapture(code === 'Equal' ? amZoomInBtn : amZoomOutBtn, pid);
    }
    amZoomPointers.clear();
    amZoomInBtn.classList.remove('is-pressed');
    amZoomOutBtn.classList.remove('is-pressed');

    surfacePointers.clear();
    lastPinchDist = null;
    menuDragPointerId = null;
    bindings.touchInput.clearHeld();
  };

  const closeWeaponDrawer = (): void => {
    if (!weaponDrawerOpen) return;
    weaponDrawerOpen = false;
    weaponDrawer.hidden = true;
    weapBadgeBtn.setAttribute('aria-expanded', 'false');
    weapBadgeBtn.classList.remove('is-active');
  };

  // ---- Move zone (floating analog thumbstick) -----------------------------
  const onMovePointerDown = (e: PointerEvent): void => {
    if (!acceptsPointer(e)) return;
    if (screen !== 'play' && !(screen === 'automap' && automapFollow)) return;
    const target = e.target as Element | null;
    if (target && target.closest('button')) return;
    if (stickPointerId !== null) return;

    e.preventDefault();
    e.stopPropagation();
    onTouchGestureStart(e);
    closeWeaponDrawer();

    const zoneRect = moveZone.getBoundingClientRect();
    const baseRect = stickBase.getBoundingClientRect();
    stickRadius = Math.max(36, Math.min(60, (baseRect.width || 108) * 0.44));

    const pad = stickRadius + 6;
    const localX = Math.max(pad, Math.min(Math.max(pad, zoneRect.width - pad), e.clientX - zoneRect.left));
    const localY = Math.max(pad, Math.min(Math.max(pad, zoneRect.height - pad), e.clientY - zoneRect.top));

    stickPointerId = e.pointerId;
    stickOriginX = zoneRect.left + localX;
    stickOriginY = zoneRect.top + localY;

    stickBase.style.left = `${Math.round(localX)}px`;
    stickBase.style.top = `${Math.round(localY)}px`;
    stickBase.style.transform = 'translate3d(-50%, -50%, 0)';
    stickBase.classList.add('is-active');
    stickKnob.style.transform = 'translate3d(0px, 0px, 0px)';
    trySetCapture(moveZone, e.pointerId);
  };

  const onMovePointerMove = (e: PointerEvent): void => {
    if (e.pointerId !== stickPointerId) return;
    e.preventDefault();
    const axes = computeStickAxes(e.clientX - stickOriginX, e.clientY - stickOriginY, stickRadius);
    bindings.touchInput.setStick(axes.forward, axes.strafe);
    stickKnob.style.transform = `translate3d(${axes.knobX.toFixed(1)}px, ${axes.knobY.toFixed(1)}px, 0px)`;
  };

  const onMovePointerEnd = (e: PointerEvent): void => {
    if (e.pointerId !== stickPointerId) return;
    e.preventDefault();
    tryReleaseCapture(moveZone, e.pointerId);
    releaseStick();
  };

  // ---- Action / Look zone (right-half drag look) --------------------------
  const onLookPointerDown = (e: PointerEvent): void => {
    if (!acceptsPointer(e)) return;
    if (screen !== 'play') return;
    const target = e.target as Element | null;
    if (target && target.closest('button, .th-weapon-drawer')) return;

    e.preventDefault();
    e.stopPropagation();
    onTouchGestureStart(e);
    closeWeaponDrawer();

    lookPointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    trySetCapture(actionZone, e.pointerId);
  };

  const onLookPointerMove = (e: PointerEvent): void => {
    const prev = lookPointers.get(e.pointerId);
    if (!prev) return;
    e.preventDefault();
    const dx = e.clientX - prev.x;
    const dy = e.clientY - prev.y;
    prev.x = e.clientX;
    prev.y = e.clientY;
    if (dx !== 0 || dy !== 0) bindings.addLookDelta(dx, dy);
  };

  const onLookPointerEnd = (e: PointerEvent): void => {
    if (!lookPointers.delete(e.pointerId)) return;
    e.preventDefault();
    tryReleaseCapture(actionZone, e.pointerId);
  };

  // ---- FIRE button (hold to fire + drag simultaneously to aim!) -----------
  const onFirePointerDown = (e: PointerEvent): void => {
    if (!acceptsPointer(e)) return;
    if (screen !== 'play') return;
    e.preventDefault();
    e.stopPropagation();
    onTouchGestureStart(e);
    closeWeaponDrawer();

    firePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    fireBtn.classList.add('is-pressed');
    bindings.touchInput.setFire(true);
    trySetCapture(fireBtn, e.pointerId);
  };

  const onFirePointerMove = (e: PointerEvent): void => {
    const prev = firePointers.get(e.pointerId);
    if (!prev) return;
    e.preventDefault();
    const dx = e.clientX - prev.x;
    const dy = e.clientY - prev.y;
    prev.x = e.clientX;
    prev.y = e.clientY;
    // Allow simultaneous fire + aim with one thumb; if a dedicated look finger
    // is already steering, only aim from the fire finger if it moves intentionally.
    if (lookPointers.size === 0 || Math.hypot(dx, dy) >= 2) {
      if (dx !== 0 || dy !== 0) bindings.addLookDelta(dx, dy);
    }
  };

  const onFirePointerEnd = (e: PointerEvent): void => {
    if (!firePointers.delete(e.pointerId)) return;
    e.preventDefault();
    tryReleaseCapture(fireBtn, e.pointerId);
    if (firePointers.size === 0) {
      fireBtn.classList.remove('is-pressed');
      bindings.touchInput.setFire(false);
    }
  };

  // ---- USE button (1-tic latched + holdable) ------------------------------
  const onUsePointerDown = (e: PointerEvent): void => {
    if (!acceptsPointer(e)) return;
    if (screen !== 'play') return;
    e.preventDefault();
    e.stopPropagation();
    onTouchGestureStart(e);
    closeWeaponDrawer();

    usePointers.add(e.pointerId);
    useBtn.classList.add('is-pressed');
    bindings.touchInput.setUse(true);
    trySetCapture(useBtn, e.pointerId);
  };

  const onUsePointerEnd = (e: PointerEvent): void => {
    if (!usePointers.delete(e.pointerId)) return;
    e.preventDefault();
    tryReleaseCapture(useBtn, e.pointerId);
    if (usePointers.size === 0) {
      useBtn.classList.remove('is-pressed');
      bindings.touchInput.setUse(false);
    }
  };

  // ---- Holdable automap zoom buttons (+/-) --------------------------------
  const bindHoldZoomBtn = (btn: HTMLButtonElement, code: 'Equal' | 'Minus'): (() => void) => {
    const onDown = (e: PointerEvent): void => {
      if (!acceptsPointer(e)) return;
      e.preventDefault();
      e.stopPropagation();
      onTouchGestureStart(e);
      amZoomPointers.set(e.pointerId, code);
      btn.classList.add('is-pressed');
      bindings.automapKey(code, true);
      trySetCapture(btn, e.pointerId);
    };
    const onEnd = (e: PointerEvent): void => {
      if (amZoomPointers.get(e.pointerId) !== code) return;
      e.preventDefault();
      amZoomPointers.delete(e.pointerId);
      tryReleaseCapture(btn, e.pointerId);
      const stillHeld = [...amZoomPointers.values()].includes(code);
      if (!stillHeld) {
        btn.classList.remove('is-pressed');
        bindings.automapKey(code, false);
      }
    };
    btn.addEventListener('pointerdown', onDown);
    btn.addEventListener('pointerup', onEnd);
    btn.addEventListener('pointercancel', onEnd);
    btn.addEventListener('lostpointercapture', onEnd);
    return () => {
      btn.removeEventListener('pointerdown', onDown);
      btn.removeEventListener('pointerup', onEnd);
      btn.removeEventListener('pointercancel', onEnd);
      btn.removeEventListener('lostpointercapture', onEnd);
    };
  };

  // ---- Simple tap button helper (fires immediately on pointerdown) --------
  const bindTapBtn = (btn: HTMLButtonElement, handler: () => void): (() => void) => {
    const onDown = (e: PointerEvent): void => {
      if (!acceptsPointer(e)) return;
      e.preventDefault();
      e.stopPropagation();
      onTouchGestureStart(e);
      btn.classList.add('is-pressed');
      handler();
    };
    const onEnd = (): void => { btn.classList.remove('is-pressed'); };
    const onClick = (e: MouseEvent): void => {
      // Suppress browser follow-up click (already handled on pointerdown), while
      // still allowing keyboard accessibility activation (detail === 0).
      if (e.detail === 0 && active) {
        e.preventDefault();
        e.stopPropagation();
        bindings.unlockAudio();
        handler();
      } else {
        e.preventDefault();
        e.stopPropagation();
      }
    };
    btn.addEventListener('pointerdown', onDown);
    btn.addEventListener('pointerup', onEnd);
    btn.addEventListener('pointercancel', onEnd);
    btn.addEventListener('click', onClick);
    return () => {
      btn.removeEventListener('pointerdown', onDown);
      btn.removeEventListener('pointerup', onEnd);
      btn.removeEventListener('pointercancel', onEnd);
      btn.removeEventListener('click', onClick);
    };
  };

  // ---- Full-screen gesture surface (title / menu / automap / advance) -----
  const onSurfacePointerDown = (e: PointerEvent): void => {
    if (!acceptsPointer(e)) return;
    e.preventDefault();
    e.stopPropagation();
    onTouchGestureStart(e);

    if (screen === 'title') {
      bindings.openMenu();
      return;
    }
    if (screen === 'advance') {
      bindings.advanceScreen();
      return;
    }
    if (screen === 'read' || screen === 'modal-ok') {
      bindings.sendMenuKey('Enter');
      return;
    }
    if (screen === 'menu') {
      const rect = canvas.getBoundingClientRect();
      const [vx, vy] = clientToVirtualHud(e.clientX, e.clientY, rect, statusBarVisible);
      menuDragPointerId = e.pointerId;
      trySetCapture(surface, e.pointerId);
      bindings.menuPointerDown(vx, vy);
      return;
    }
    if (screen === 'automap') {
      surfacePointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
      trySetCapture(surface, e.pointerId);
      if (surfacePointers.size === 2) {
        const pts = [...surfacePointers.values()];
        lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      } else {
        lastPinchDist = null;
      }
    }
  };

  const onSurfacePointerMove = (e: PointerEvent): void => {
    if (screen === 'menu' && e.pointerId === menuDragPointerId) {
      e.preventDefault();
      const rect = canvas.getBoundingClientRect();
      const [vx, vy] = clientToVirtualHud(e.clientX, e.clientY, rect, statusBarVisible);
      bindings.menuPointerDrag(vx, vy);
      return;
    }
    if (screen === 'automap' && surfacePointers.has(e.pointerId)) {
      e.preventDefault();
      const prev = surfacePointers.get(e.pointerId)!;
      const dx = e.clientX - prev.x;
      const dy = e.clientY - prev.y;
      prev.x = e.clientX;
      prev.y = e.clientY;

      const rect = canvas.getBoundingClientRect();
      if (surfacePointers.size === 1) {
        if (!automapFollow && rect.width > 0 && rect.height > 0) {
          // Direct map drag: dragging finger right moves the map right (center moves left).
          // The automap is drawn into the view viewport (full width, but excluding
          // portrait letterboxing and the status bar), so normalize to its height.
          const { vpH } = computeViewportLayout(rect.width, rect.height, statusBarVisible);
          bindings.automapPan(-(dx / rect.width) * 2, (dy / vpH) * 2);
        }
      } else if (surfacePointers.size >= 2) {
        const pts = [...surfacePointers.values()];
        const dist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
        if (lastPinchDist !== null && lastPinchDist > 8 && dist > 8) {
          bindings.automapZoom(dist / lastPinchDist);
        }
        lastPinchDist = dist;
      }
    }
  };

  const onSurfacePointerEnd = (e: PointerEvent): void => {
    if (e.pointerId === menuDragPointerId) {
      menuDragPointerId = null;
      tryReleaseCapture(surface, e.pointerId);
    }
    if (surfacePointers.delete(e.pointerId)) {
      tryReleaseCapture(surface, e.pointerId);
      if (surfacePointers.size === 2) {
        const pts = [...surfacePointers.values()];
        lastPinchDist = Math.hypot(pts[1].x - pts[0].x, pts[1].y - pts[0].y);
      } else {
        lastPinchDist = null;
      }
    }
  };

  // ---- Save-game form handlers --------------------------------------------
  const submitSaveName = (): void => {
    if (screen !== 'save-typing') return;
    bindings.unlockAudio();
    const cleaned = sanitizeSaveName(saveInput.value);
    saveInput.blur();
    bindings.commitSaveName(cleaned || saveInput.placeholder || 'DOOM SAVE');
  };

  const onSaveSubmit = (e: Event): void => {
    e.preventDefault();
    e.stopPropagation();
    submitSaveName();
  };

  const onSaveInput = (): void => {
    // Keep cursor friendly while uppercasing to DOOM's STCFN font range.
    const pos = saveInput.selectionStart;
    const upper = saveInput.value.toUpperCase();
    if (upper !== saveInput.value) {
      saveInput.value = upper;
      if (pos !== null) {
        try { saveInput.setSelectionRange(pos, pos); } catch { /* ignore */ }
      }
    }
  };

  const onSaveCancel = (): void => {
    saveInput.blur();
    bindings.cancelSaveName();
  };

  const onSaveKeyDown = (e: KeyboardEvent): void => {
    // Allow Escape inside the save input to cancel cleanly without leaking to game.
    if (e.code === 'Escape') {
      e.preventDefault();
      e.stopPropagation();
      onSaveCancel();
    } else {
      e.stopPropagation();
    }
  };

  // ---- Browser gesture guards (iOS Safari long-press / pinch / scroll) ----
  const onContextMenu = (e: Event): void => {
    if (active) e.preventDefault();
  };
  const onSelectStart = (e: Event): void => {
    if (!active) return;
    if (e.target === saveInput) return;
    e.preventDefault();
  };
  const onTouchEventGuard = (e: TouchEvent): void => {
    if (!active) return;
    bindings.unlockAudio();
    bindings.notifyTouchActivity();
    const target = e.target as Node | null;
    if (target && saveForm.contains(target)) {
      // Let native input focus, caret positioning, and form submission work normally.
      if (target === saveInput) return;
    }
    if (e.cancelable) e.preventDefault();
  };

  // ---- Attach listeners ---------------------------------------------------
  moveZone.addEventListener('pointerdown', onMovePointerDown);
  moveZone.addEventListener('pointermove', onMovePointerMove);
  moveZone.addEventListener('pointerup', onMovePointerEnd);
  moveZone.addEventListener('pointercancel', onMovePointerEnd);
  moveZone.addEventListener('lostpointercapture', onMovePointerEnd);

  actionZone.addEventListener('pointerdown', onLookPointerDown);
  actionZone.addEventListener('pointermove', onLookPointerMove);
  actionZone.addEventListener('pointerup', onLookPointerEnd);
  actionZone.addEventListener('pointercancel', onLookPointerEnd);
  actionZone.addEventListener('lostpointercapture', onLookPointerEnd);

  fireBtn.addEventListener('pointerdown', onFirePointerDown);
  fireBtn.addEventListener('pointermove', onFirePointerMove);
  fireBtn.addEventListener('pointerup', onFirePointerEnd);
  fireBtn.addEventListener('pointercancel', onFirePointerEnd);
  fireBtn.addEventListener('lostpointercapture', onFirePointerEnd);

  useBtn.addEventListener('pointerdown', onUsePointerDown);
  useBtn.addEventListener('pointerup', onUsePointerEnd);
  useBtn.addEventListener('pointercancel', onUsePointerEnd);
  useBtn.addEventListener('lostpointercapture', onUsePointerEnd);

  surface.addEventListener('pointerdown', onSurfacePointerDown);
  surface.addEventListener('pointermove', onSurfacePointerMove);
  surface.addEventListener('pointerup', onSurfacePointerEnd);
  surface.addEventListener('pointercancel', onSurfacePointerEnd);
  surface.addEventListener('lostpointercapture', onSurfacePointerEnd);

  saveForm.addEventListener('submit', onSaveSubmit);
  saveInput.addEventListener('input', onSaveInput);
  saveInput.addEventListener('keydown', onSaveKeyDown);

  root.addEventListener('contextmenu', onContextMenu);
  root.addEventListener('selectstart', onSelectStart);
  root.addEventListener('touchstart', onTouchEventGuard, { passive: false });
  root.addEventListener('touchmove', onTouchEventGuard, { passive: false });

  const unbindButtons: Array<() => void> = [
    bindHoldZoomBtn(amZoomInBtn, 'Equal'),
    bindHoldZoomBtn(amZoomOutBtn, 'Minus'),
    bindTapBtn(menuBtn, () => { closeWeaponDrawer(); bindings.toggleMenu(); }),
    bindTapBtn(mapBtn, () => { closeWeaponDrawer(); bindings.toggleAutomap(); }),
    bindTapBtn(settingsBtn, () => { closeWeaponDrawer(); clearHeld(); bindings.toggleSettings?.(); }),
    bindTapBtn(runBtn, () => { bindings.touchInput.toggleRun(); }),
    bindTapBtn(weapPrevBtn, () => { closeWeaponDrawer(); bindings.cycleWeapon(-1); }),
    bindTapBtn(weapNextBtn, () => { closeWeaponDrawer(); bindings.cycleWeapon(1); }),
    bindTapBtn(weapBadgeBtn, () => {
      weaponDrawerOpen = !weaponDrawerOpen;
      weaponDrawer.hidden = !weaponDrawerOpen;
      weapBadgeBtn.setAttribute('aria-expanded', String(weaponDrawerOpen));
      weapBadgeBtn.classList.toggle('is-active', weaponDrawerOpen);
    }),
    ...slotButtons.map((sb, slot) => bindTapBtn(sb, () => {
      bindings.selectWeaponSlot(slot);
      closeWeaponDrawer();
    })),
    bindTapBtn(amFitBtn, () => bindings.automapKey('Digit0', true)),
    bindTapBtn(amFollowBtn, () => bindings.automapKey('KeyF', true)),
    bindTapBtn(amGridBtn, () => bindings.automapKey('KeyG', true)),
    bindTapBtn(amMarkBtn, () => bindings.automapKey('KeyM', true)),
    bindTapBtn(amClearBtn, () => bindings.automapKey('KeyC', true)),
    bindTapBtn(mUp, () => bindings.sendMenuKey('ArrowUp')),
    bindTapBtn(mDown, () => bindings.sendMenuKey('ArrowDown')),
    bindTapBtn(mLeft, () => bindings.sendMenuKey('ArrowLeft')),
    bindTapBtn(mRight, () => bindings.sendMenuKey('ArrowRight')),
    bindTapBtn(mOk, () => bindings.sendMenuKey('Enter')),
    bindTapBtn(mBack, () => bindings.sendMenuKey('Escape')),
    bindTapBtn(yesBtn, () => bindings.sendMenuKey('KeyY', 'y')),
    bindTapBtn(noBtn, () => bindings.sendMenuKey('KeyN', 'n')),
    bindTapBtn(promptMainBtn, () => {
      if (screen === 'title') bindings.openMenu();
      else if (screen === 'dead') bindings.respawnPlayer();
      else if (screen === 'advance') bindings.advanceScreen();
      else if (screen === 'read' || screen === 'modal-ok') bindings.sendMenuKey('Enter');
    }),
    bindTapBtn(promptBackBtn, () => bindings.sendMenuKey('Escape')),
    bindTapBtn(saveConfirmBtn, submitSaveName),
    bindTapBtn(saveCancelBtn, onSaveCancel),
  ];

  // ---- Public handle methods ----------------------------------------------
  const setActive = (next: boolean): void => {
    if (active === next) return;
    active = next;
    root.hidden = !active;
    doc.body?.classList.toggle('touch-active', active);
    if (!active) {
      closeWeaponDrawer();
      clearHeld();
    }
  };

  const applyPrefs = (prefs: Pick<TouchPrefs, 'opacity' | 'leftHanded'>): void => {
    root.style.setProperty('--touch-opacity', String(prefs.opacity));
    root.dataset.handed = prefs.leftHanded ? 'left' : 'right';
  };

  const syncPromptLabels = (nextScreen: TouchScreenMode): void => {
    const labelSpan = promptMainBtn.querySelector('.th-btn-label');
    if (!labelSpan) return;
    promptBackBtn.hidden = nextScreen !== 'read';
    if (nextScreen === 'title') labelSpan.textContent = 'TAP TO START';
    else if (nextScreen === 'dead') labelSpan.textContent = 'TAP TO RESPAWN';
    else if (nextScreen === 'advance') labelSpan.textContent = 'CONTINUE';
    else if (nextScreen === 'read') labelSpan.textContent = 'NEXT';
    else if (nextScreen === 'modal-ok') labelSpan.textContent = 'OK';
  };

  const sync = (snap: TouchHudSnapshot): void => {
    statusBarVisible = snap.statusBarVisible;
    automapFollow = snap.automapFollow;

    if (snap.screen !== screen) {
      const prevScreen = screen;
      screen = snap.screen;
      root.dataset.screen = screen;
      closeWeaponDrawer();
      // Release gameplay inputs whenever leaving play/automap so held fire can
      // never linger into menus or trigger accidental actions.
      if (prevScreen === 'play' || prevScreen === 'automap') clearHeld();
      syncPromptLabels(screen);
    }

    // Update top utility pill states (dirty-checked)
    const amStateKey = `${snap.automapActive ? 1 : 0}:${snap.automapFollow ? 1 : 0}:${snap.automapGrid ? 1 : 0}:${snap.automapBig ? 1 : 0}`;
    if (amStateKey !== lastAmStateKey) {
      lastAmStateKey = amStateKey;
      mapBtn.classList.toggle('is-active', snap.automapActive);
      mapBtn.setAttribute('aria-pressed', String(snap.automapActive));
      amFollowBtn.classList.toggle('is-active', snap.automapFollow);
      amFollowBtn.setAttribute('aria-pressed', String(snap.automapFollow));
      amGridBtn.classList.toggle('is-active', snap.automapGrid);
      amGridBtn.setAttribute('aria-pressed', String(snap.automapGrid));
      amFitBtn.classList.toggle('is-active', snap.automapBig);
      amFitBtn.setAttribute('aria-pressed', String(snap.automapBig));
      root.dataset.amFollow = snap.automapFollow ? 'true' : 'false';
    }

    if (snap.running !== lastRunning) {
      lastRunning = snap.running;
      runBtn.classList.toggle('is-active', snap.running);
      runBtn.setAttribute('aria-pressed', String(snap.running));
    }

    if (snap.settingsOpen !== lastSettingsOpen) {
      lastSettingsOpen = snap.settingsOpen;
      settingsBtn.classList.toggle('is-active', snap.settingsOpen);
      settingsBtn.setAttribute('aria-pressed', String(snap.settingsOpen));
    }

    // Update weapon badge & direct 1..7 slots (dirty-checked)
    const weaponKey = `${snap.activeWeapon}|${snap.weaponSlots.map((s) => `${s.owned ? 1 : 0}${s.hasAmmo ? 1 : 0}${s.active ? 1 : 0}`).join('')}`;
    if (weaponKey !== lastWeaponKey) {
      lastWeaponKey = weaponKey;
      const badgeLabel = weapBadgeBtn.querySelector('.th-btn-label');
      if (badgeLabel) badgeLabel.textContent = weaponShortLabel(snap.activeWeapon);
      for (let i = 0; i < slotButtons.length && i < snap.weaponSlots.length; i++) {
        const info = snap.weaponSlots[i];
        const sb = slotButtons[i];
        sb.disabled = !info.owned || !info.hasAmmo;
        sb.classList.toggle('is-owned', info.owned);
        sb.classList.toggle('is-active', info.active);
      }
    }

    // Pre-fill save-game sheet once per save-typing session
    if (snap.screen === 'save-typing') {
      const saveKey = `${snap.saveSlot}:${snap.saveSlotOccupied ? 1 : 0}:${snap.mapName}`;
      if (saveKey !== lastSaveSessionKey) {
        lastSaveSessionKey = saveKey;
        const suggested = snap.saveSlotOccupied && snap.saveString.trim()
          ? sanitizeSaveName(snap.saveString)
          : defaultSaveName(snap.mapName, snap.saveSlot);
        saveLabel.textContent = `Save slot ${snap.saveSlot + 1}`;
        saveInput.placeholder = defaultSaveName(snap.mapName, snap.saveSlot);
        saveInput.value = suggested;
      }
    } else if (lastSaveSessionKey !== '') {
      lastSaveSessionKey = '';
      if (doc.activeElement === saveInput) saveInput.blur();
    }
  };

  const destroy = (): void => {
    setActive(false);
    moveZone.removeEventListener('pointerdown', onMovePointerDown);
    moveZone.removeEventListener('pointermove', onMovePointerMove);
    moveZone.removeEventListener('pointerup', onMovePointerEnd);
    moveZone.removeEventListener('pointercancel', onMovePointerEnd);
    moveZone.removeEventListener('lostpointercapture', onMovePointerEnd);

    actionZone.removeEventListener('pointerdown', onLookPointerDown);
    actionZone.removeEventListener('pointermove', onLookPointerMove);
    actionZone.removeEventListener('pointerup', onLookPointerEnd);
    actionZone.removeEventListener('pointercancel', onLookPointerEnd);
    actionZone.removeEventListener('lostpointercapture', onLookPointerEnd);

    fireBtn.removeEventListener('pointerdown', onFirePointerDown);
    fireBtn.removeEventListener('pointermove', onFirePointerMove);
    fireBtn.removeEventListener('pointerup', onFirePointerEnd);
    fireBtn.removeEventListener('pointercancel', onFirePointerEnd);
    fireBtn.removeEventListener('lostpointercapture', onFirePointerEnd);

    useBtn.removeEventListener('pointerdown', onUsePointerDown);
    useBtn.removeEventListener('pointerup', onUsePointerEnd);
    useBtn.removeEventListener('pointercancel', onUsePointerEnd);
    useBtn.removeEventListener('lostpointercapture', onUsePointerEnd);

    surface.removeEventListener('pointerdown', onSurfacePointerDown);
    surface.removeEventListener('pointermove', onSurfacePointerMove);
    surface.removeEventListener('pointerup', onSurfacePointerEnd);
    surface.removeEventListener('pointercancel', onSurfacePointerEnd);
    surface.removeEventListener('lostpointercapture', onSurfacePointerEnd);

    saveForm.removeEventListener('submit', onSaveSubmit);
    saveInput.removeEventListener('input', onSaveInput);
    saveInput.removeEventListener('keydown', onSaveKeyDown);

    root.removeEventListener('contextmenu', onContextMenu);
    root.removeEventListener('selectstart', onSelectStart);
    root.removeEventListener('touchstart', onTouchEventGuard);
    root.removeEventListener('touchmove', onTouchEventGuard);

    for (const unbind of unbindButtons) unbind();
    root.remove();
  };

  return {
    root,
    setActive,
    isActive: () => active,
    applyPrefs,
    sync,
    clearHeld,
    destroy,
  };
}
