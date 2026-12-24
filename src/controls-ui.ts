// Top web UI Controls dropdown/popover for movement (Always Run), mouse,
// vertical mouselook, auto-aim, crosshair, and GPU renderer settings on the
// unified WebGPU-DOOM entry page.
//
// Keeps DOOM's 320×200 in-game Options menu clean and vanilla while exposing
// new options in a scrollable top-bar web UI popover with bidirectional
// sensitivity sync and zero focus/pointer-lock interference during gameplay.
// The panel is a pure view over the engine state the bindings expose; the
// state itself is restored from / persisted to localStorage by game.ts via
// preferences.ts (ControlsPrefs), so `sync()` after wiring already reflects
// the user's saved settings.

import {
  MOUSE_SENS_DEFAULT,
  MOUSE_SENS_MAX,
  MOUSE_SENS_MIN,
  clampMouseSens,
  mouseSensitivityDisplay,
} from './mouse_controls.js';
import {
  DEFAULT_RENDERER_MODE,
  TOUCH_OPACITY_MAX,
  TOUCH_OPACITY_MIN,
  TOUCH_OPACITY_STEP,
  clampTouchOpacity,
  isDefaultControlsPrefs,
  isDefaultTouchPrefs,
  parseRendererMode,
  type ControlsPrefs,
  type TouchMode,
  type TouchPrefs,
} from './preferences.js';
import {
  updateRendererSelectOptions,
  type RendererController,
} from './renderer-select.js';

/** The live Controls state the panel renders; identical to the persisted ControlsPrefs. */
export type ControlsState = ControlsPrefs;

export interface TouchControlsPanelBindings {
  getState(): TouchPrefs;
  /** Live resolved state (whether touch controls are currently visible & URL override info). */
  getStatus(): { active: boolean; urlOverride: TouchMode | null };
  setMode(mode: TouchMode): void;
  setOpacity(opacity: number): void;
  setLeftHanded(leftHanded: boolean): void;
}

export interface ControlsBindings {
  getState(): ControlsState;
  setAlwaysRun(on: boolean): void;
  setMouseSens(v: number): void;
  setMouseMove(on: boolean): void;
  setVerticalLook(on: boolean): void;
  setInvertMouseY(on: boolean): void;
  setAutoAim(on: boolean): void;
  setCrosshair(on: boolean): void;
  resetDefaults(): void;
  /** Optional Touch Controls settings section (always wired by game.ts; optional for legacy unit tests). */
  touch?: TouchControlsPanelBindings;
  /** Optional GPU renderer controller (auto / webgpu / webgl) mirrored in a Graphics section. */
  renderer?: RendererController;
}

export interface ControlsUIEnv {
  document?: Document;
  window?: Window;
  /** Optional listener invoked after every sync() so mobile config badges stay live. */
  onSync?: (customized: boolean) => void;
}

export interface ControlsUIHandle {
  readonly button: HTMLButtonElement;
  readonly panel: HTMLElement;
  sync(): void;
  open(): void;
  close(returnFocus?: boolean): void;
  isOpen(): boolean;
  destroy(): void;
}

const PANEL_KEY_GUARD = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Space',
  'Enter',
]);

const HINT_ALWAYS_RUN_OFF = 'Walk by default; hold Shift to run (original DOOM)';
const HINT_ALWAYS_RUN_ON = 'Run by default; hold Shift to walk';

const isDefaultState = isDefaultControlsPrefs;

export function wireControlsUI(
  canvas: HTMLCanvasElement,
  bindings: ControlsBindings,
  env?: ControlsUIEnv,
): ControlsUIHandle {
  const doc = env?.document ?? document;
  const win = env?.window ?? window;

  let button = doc.querySelector<HTMLButtonElement>('#controls-btn');
  let createdButton = false;
  if (!button) {
    button = doc.createElement('button');
    button.type = 'button';
    button.id = 'controls-btn';
    button.className = 'c-controls';
    button.appendChild(doc.createTextNode('Controls '));
    const caret = doc.createElement('span');
    caret.className = 'ctrl-caret';
    caret.setAttribute('aria-hidden', 'true');
    caret.textContent = '▾';
    button.appendChild(caret);

    const toolbar = doc.querySelector('#toolbar');
    if (toolbar) {
      const help = toolbar.querySelector('#help');
      if (help) toolbar.insertBefore(button, help);
      else toolbar.appendChild(button);
    } else {
      button.classList.add('ctrl-floating');
      doc.body.appendChild(button);
    }
    createdButton = true;
  }

  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-controls', 'controls-panel');

  const existingPanel = doc.querySelector('#controls-panel');
  if (existingPanel && existingPanel.parentNode) {
    existingPanel.parentNode.removeChild(existingPanel);
  }

  const panel = doc.createElement('div');
  panel.id = 'controls-panel';
  panel.className = 'ctrl-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'Movement, mouse and aim controls');
  panel.hidden = true;

  // Sticky header
  const header = doc.createElement('div');
  header.className = 'ctrl-header';

  const title = doc.createElement('span');
  title.className = 'ctrl-title';
  title.textContent = 'Controls';

  const headerActions = doc.createElement('div');
  headerActions.className = 'ctrl-header-actions';

  const resetBtn = doc.createElement('button');
  resetBtn.type = 'button';
  resetBtn.id = 'ctrl-reset';
  resetBtn.className = 'ctrl-btn';
  resetBtn.textContent = 'Reset';

  const closeBtn = doc.createElement('button');
  closeBtn.type = 'button';
  closeBtn.id = 'ctrl-close';
  closeBtn.className = 'ctrl-btn ctrl-close';
  closeBtn.setAttribute('aria-label', 'Close controls');
  closeBtn.textContent = '×';

  headerActions.appendChild(resetBtn);
  headerActions.appendChild(closeBtn);
  header.appendChild(title);
  header.appendChild(headerActions);
  panel.appendChild(header);

  interface ToggleRow {
    row: HTMLLabelElement;
    input: HTMLInputElement;
    hintEl: HTMLSpanElement;
  }

  const makeToggleRow = (
    id: string,
    labelTitle: string,
    hintText: string,
    extraClass?: string,
  ): ToggleRow => {
    const row = doc.createElement('label');
    row.htmlFor = id;
    row.className = extraClass ? `ctrl-row ${extraClass}` : 'ctrl-row';

    const textCol = doc.createElement('span');
    textCol.className = 'ctrl-row-text';

    const titleEl = doc.createElement('span');
    titleEl.className = 'ctrl-row-title';
    titleEl.textContent = labelTitle;

    const hintEl = doc.createElement('span');
    hintEl.id = `${id}-hint`;
    hintEl.className = 'ctrl-row-hint';
    hintEl.textContent = hintText;

    textCol.appendChild(titleEl);
    textCol.appendChild(hintEl);

    const input = doc.createElement('input');
    input.type = 'checkbox';
    input.id = id;
    input.className = 'ctrl-switch';

    row.appendChild(textCol);
    row.appendChild(input);
    return { row, input, hintEl };
  };

  // Section 1: Movement
  const movementSection = doc.createElement('div');
  movementSection.className = 'ctrl-section';

  const movementHeading = doc.createElement('div');
  movementHeading.className = 'ctrl-section-title';
  movementHeading.textContent = 'Movement';
  movementSection.appendChild(movementHeading);

  const alwaysRunRow = makeToggleRow(
    'ctrl-always-run',
    'Always Run',
    HINT_ALWAYS_RUN_OFF,
  );

  movementSection.appendChild(alwaysRunRow.row);
  panel.appendChild(movementSection);

  // Section 2: Mouse
  const mouseSection = doc.createElement('div');
  mouseSection.className = 'ctrl-section';

  const mouseHeading = doc.createElement('div');
  mouseHeading.className = 'ctrl-section-title';
  mouseHeading.textContent = 'Mouse';
  mouseSection.appendChild(mouseHeading);

  // Sensitivity slider block
  const sliderBlock = doc.createElement('div');
  sliderBlock.className = 'ctrl-slider-block';

  const sliderTop = doc.createElement('div');
  sliderTop.className = 'ctrl-slider-top';

  const sensLabel = doc.createElement('label');
  sensLabel.htmlFor = 'ctrl-mouse-sens';
  sensLabel.className = 'ctrl-label';
  sensLabel.textContent = 'Mouse Sensitivity';

  const sensVal = doc.createElement('span');
  sensVal.id = 'ctrl-mouse-sens-val';
  sensVal.className = 'ctrl-value';
  sensVal.textContent = mouseSensitivityDisplay(MOUSE_SENS_DEFAULT);

  sliderTop.appendChild(sensLabel);
  sliderTop.appendChild(sensVal);

  const sensInput = doc.createElement('input');
  sensInput.type = 'range';
  sensInput.id = 'ctrl-mouse-sens';
  sensInput.className = 'ctrl-range';
  sensInput.min = String(MOUSE_SENS_MIN);
  sensInput.max = String(MOUSE_SENS_MAX);
  sensInput.step = '1';

  const scaleRow = doc.createElement('div');
  scaleRow.className = 'ctrl-scale';
  for (const labelText of ['0.1×', '1.0× (default)', '10.0×']) {
    const s = doc.createElement('span');
    s.textContent = labelText;
    scaleRow.appendChild(s);
  }

  sliderBlock.appendChild(sliderTop);
  sliderBlock.appendChild(sensInput);
  sliderBlock.appendChild(scaleRow);
  mouseSection.appendChild(sliderBlock);

  const mouseMoveRow = makeToggleRow(
    'ctrl-mouse-move',
    'Mouse Forward/Back',
    'Push/pull mouse to walk forward & back (original DOOM)',
  );
  const verticalLookRow = makeToggleRow(
    'ctrl-vertical-look',
    'Vertical Mouse Look',
    'Look up & down with mouse (±75°; disables mouse walk)',
  );
  const invertYRow = makeToggleRow(
    'ctrl-invert-y',
    'Invert Mouse Y',
    'Requires Vertical Mouse Look',
    'ctrl-subrow',
  );

  mouseSection.appendChild(mouseMoveRow.row);
  mouseSection.appendChild(verticalLookRow.row);
  mouseSection.appendChild(invertYRow.row);
  panel.appendChild(mouseSection);

  // Section 3: Aim & HUD
  const aimSection = doc.createElement('div');
  aimSection.className = 'ctrl-section';

  const aimHeading = doc.createElement('div');
  aimHeading.className = 'ctrl-section-title';
  aimHeading.textContent = 'Aim & HUD';
  aimSection.appendChild(aimHeading);

  const autoAimRow = makeToggleRow(
    'ctrl-auto-aim',
    'Auto-Aim',
    'Vertical aim assist (off fires strictly along yaw/pitch)',
  );
  const crosshairRow = makeToggleRow(
    'ctrl-crosshair',
    'Visual Crosshair',
    'Centered aiming reticle during first-person play',
  );

  aimSection.appendChild(autoAimRow.row);
  aimSection.appendChild(crosshairRow.row);
  panel.appendChild(aimSection);

  // Section 4: Touch Controls (optional — always wired by game.ts)
  let touchModeButtons: Array<{ mode: TouchMode; btn: HTMLButtonElement }> = [];
  let touchModeHintEl: HTMLSpanElement | null = null;
  let touchOpacityInput: HTMLInputElement | null = null;
  let touchOpacityVal: HTMLSpanElement | null = null;
  let touchLeftHandedRow: ToggleRow | null = null;

  if (bindings.touch) {
    const touchSection = doc.createElement('div');
    touchSection.className = 'ctrl-section';

    const touchHeading = doc.createElement('div');
    touchHeading.className = 'ctrl-section-title';
    touchHeading.textContent = 'Touch Controls';
    touchSection.appendChild(touchHeading);

    // 3-way Auto / On / Off segmented control
    const modeBlock = doc.createElement('div');
    modeBlock.className = 'ctrl-seg-block';

    const modeTop = doc.createElement('div');
    modeTop.className = 'ctrl-slider-top';
    const modeLabel = doc.createElement('span');
    modeLabel.className = 'ctrl-label';
    modeLabel.textContent = 'On-Screen Controls';
    const modeHint = doc.createElement('span');
    modeHint.id = 'ctrl-touch-mode-hint';
    modeHint.className = 'ctrl-row-hint';
    touchModeHintEl = modeHint;
    modeTop.append(modeLabel, modeHint);

    const segGroup = doc.createElement('div');
    segGroup.id = 'ctrl-touch-mode';
    segGroup.className = 'ctrl-seg-group';
    segGroup.setAttribute('role', 'group');
    segGroup.setAttribute('aria-label', 'Touch controls visibility');

    for (const [m, text] of [['auto', 'Auto'], ['on', 'On'], ['off', 'Off']] as const) {
      const btn = doc.createElement('button');
      btn.type = 'button';
      btn.id = `ctrl-touch-mode-${m}`;
      btn.className = 'ctrl-seg-btn';
      btn.dataset.touchMode = m;
      btn.setAttribute('aria-pressed', 'false');
      btn.textContent = text;
      segGroup.appendChild(btn);
      touchModeButtons.push({ mode: m, btn });
    }

    modeBlock.append(modeTop, segGroup);
    touchSection.appendChild(modeBlock);

    // Touch overlay opacity slider
    const opBlock = doc.createElement('div');
    opBlock.className = 'ctrl-slider-block';

    const opTop = doc.createElement('div');
    opTop.className = 'ctrl-slider-top';
    const opLabel = doc.createElement('label');
    opLabel.htmlFor = 'ctrl-touch-opacity';
    opLabel.className = 'ctrl-label';
    opLabel.textContent = 'Control Opacity';
    const opVal = doc.createElement('span');
    opVal.id = 'ctrl-touch-opacity-val';
    opVal.className = 'ctrl-value';
    opVal.textContent = '70%';
    touchOpacityVal = opVal;
    opTop.append(opLabel, opVal);

    const opInput = doc.createElement('input');
    opInput.type = 'range';
    opInput.id = 'ctrl-touch-opacity';
    opInput.className = 'ctrl-range';
    opInput.min = String(Math.round(TOUCH_OPACITY_MIN * 100));
    opInput.max = String(Math.round(TOUCH_OPACITY_MAX * 100));
    opInput.step = String(Math.round(TOUCH_OPACITY_STEP * 100));
    touchOpacityInput = opInput;

    opBlock.append(opTop, opInput);
    touchSection.appendChild(opBlock);

    // Left-handed layout toggle
    touchLeftHandedRow = makeToggleRow(
      'ctrl-touch-left-handed',
      'Left-Handed Layout',
      'Swap move stick and look/fire sides',
    );
    touchSection.appendChild(touchLeftHandedRow.row);

    panel.appendChild(touchSection);
  }

  // Optional Section 5: Graphics (Renderer backend selector, synced with #renderer-select)
  let rendererSelect: HTMLSelectElement | null = null;
  if (bindings.renderer) {
    const gfxSection = doc.createElement('div');
    gfxSection.className = 'ctrl-section';

    const gfxHeading = doc.createElement('div');
    gfxHeading.className = 'ctrl-section-title';
    gfxHeading.textContent = 'Graphics';
    gfxSection.appendChild(gfxHeading);

    const row = doc.createElement('div');
    row.className = 'ctrl-row ctrl-select-row';

    const textCol = doc.createElement('span');
    textCol.className = 'ctrl-row-text';

    const labelEl = doc.createElement('label');
    labelEl.htmlFor = 'ctrl-renderer';
    labelEl.className = 'ctrl-row-title';
    labelEl.textContent = 'Renderer';

    const hintEl = doc.createElement('span');
    hintEl.id = 'ctrl-renderer-hint';
    hintEl.className = 'ctrl-row-hint';
    hintEl.textContent = 'Reloads page to switch GPU backend';

    textCol.appendChild(labelEl);
    textCol.appendChild(hintEl);

    rendererSelect = doc.createElement('select');
    rendererSelect.id = 'ctrl-renderer';
    rendererSelect.className = 'ctrl-select';
    rendererSelect.setAttribute('aria-label', 'Renderer');

    row.appendChild(textCol);
    row.appendChild(rendererSelect);
    gfxSection.appendChild(row);
    panel.appendChild(gfxSection);
  }

  doc.body.appendChild(panel);

  const isDockedInMobileSheet = (): boolean =>
    typeof panel.closest === 'function' && Boolean(panel.closest('.mcfg-sheet'));

  const setRangeFill = (el: HTMLInputElement, value: number, min: number, max: number): void => {
    if (typeof el.style?.setProperty !== 'function' || max <= min) return;
    const pct = Math.max(0, Math.min(100, ((value - min) / (max - min)) * 100));
    el.style.setProperty('--range-pct', `${pct.toFixed(1)}%`);
  };

  const focusCanvas = (): void => {
    // While docked inside the modal mobile settings sheet, gameplay is paused
    // behind the sheet — leave focus inside the sheet until it closes.
    if (isDockedInMobileSheet()) return;
    try {
      canvas.focus({ preventScroll: true });
    } catch {
      canvas.focus();
    }
  };

  const positionPanel = (): void => {
    if (panel.hidden || isDockedInMobileSheet()) return;
    const vw = Math.max(240, win.innerWidth || 960);
    const vh = Math.max(180, win.innerHeight || 600);
    const rect = button!.getBoundingClientRect?.() ?? {
      left: vw - 110,
      right: vw - 12,
      top: 6,
      bottom: 34,
      width: 98,
      height: 28,
    };
    const hasRect = rect.width > 0 || rect.height > 0 || rect.bottom > 0;
    const top = Math.max(8, Math.round((hasRect ? rect.bottom : 36) + 6));
    const maxHeight = Math.max(120, Math.round(vh - top - 8));
    panel.style.top = `${top}px`;
    panel.style.maxHeight = `${maxHeight}px`;

    const measuredW = panel.getBoundingClientRect?.().width || 0;
    const panelWidth = measuredW > 0 ? measuredW : Math.min(340, vw - 16);
    const btnCenter = hasRect ? (rect.left + rect.right) / 2 : vw - 60;
    let left = btnCenter > vw / 2
      ? (hasRect ? rect.right : vw - 12) - panelWidth
      : (hasRect ? rect.left : 12);
    const maxLeft = Math.max(8, vw - panelWidth - 8);
    left = Math.max(8, Math.min(maxLeft, Math.round(left)));
    panel.style.left = `${left}px`;
  };

  const sync = (): void => {
    const s = bindings.getState();
    alwaysRunRow.input.checked = s.alwaysRun;
    alwaysRunRow.hintEl.textContent = s.alwaysRun ? HINT_ALWAYS_RUN_ON : HINT_ALWAYS_RUN_OFF;
    sensInput.value = String(s.mouseSens);
    setRangeFill(sensInput, s.mouseSens, MOUSE_SENS_MIN, MOUSE_SENS_MAX);
    sensVal.textContent = mouseSensitivityDisplay(s.mouseSens);
    mouseMoveRow.input.checked = s.mouseMove;
    verticalLookRow.input.checked = s.verticalLook;
    invertYRow.input.checked = s.invertMouseY;
    invertYRow.input.disabled = !s.verticalLook;
    invertYRow.row.classList.toggle('is-disabled', !s.verticalLook);
    invertYRow.hintEl.textContent = s.verticalLook
      ? 'Pull back to look up'
      : 'Requires Vertical Mouse Look';
    autoAimRow.input.checked = s.autoAim;
    crosshairRow.input.checked = s.crosshair;

    let touchCustomized = false;
    if (bindings.touch) {
      const ts = bindings.touch.getState();
      const status = bindings.touch.getStatus();
      const effectiveMode = status.urlOverride ?? ts.mode;
      for (const { mode, btn } of touchModeButtons) {
        const selected = effectiveMode === mode;
        btn.classList.toggle('is-selected', selected);
        btn.setAttribute('aria-pressed', String(selected));
      }
      if (touchModeHintEl) {
        if (status.urlOverride) {
          touchModeHintEl.textContent = `URL ?touch=${status.urlOverride}`;
        } else if (ts.mode === 'auto') {
          touchModeHintEl.textContent = status.active ? 'Auto (active)' : 'Auto (hidden)';
        } else if (ts.mode === 'on') {
          touchModeHintEl.textContent = 'Always shown';
        } else {
          touchModeHintEl.textContent = 'Always hidden';
        }
      }
      const pct = Math.round(clampTouchOpacity(ts.opacity) * 100);
      if (touchOpacityInput) {
        touchOpacityInput.value = String(pct);
        setRangeFill(
          touchOpacityInput,
          pct,
          Math.round(TOUCH_OPACITY_MIN * 100),
          Math.round(TOUCH_OPACITY_MAX * 100),
        );
      }
      if (touchOpacityVal) touchOpacityVal.textContent = `${pct}%`;
      if (touchLeftHandedRow) touchLeftHandedRow.input.checked = ts.leftHanded;
      touchCustomized = !isDefaultTouchPrefs(ts);
    }

    let rendererCustom = false;
    if (bindings.renderer && rendererSelect) {
      const mode = bindings.renderer.getMode();
      const active = bindings.renderer.getActiveBackend();
      updateRendererSelectOptions(rendererSelect, mode, active, doc);
      rendererCustom = mode !== DEFAULT_RENDERER_MODE;
    }

    const customized = !isDefaultState(s) || touchCustomized || rendererCustom;
    resetBtn.disabled = !customized;
    if (customized) button!.dataset.custom = 'true';
    else delete button!.dataset.custom;
    env?.onSync?.(customized);
  };

  const isOpen = (): boolean => !panel.hidden;

  const open = (): void => {
    if (doc.pointerLockElement && typeof doc.exitPointerLock === 'function') {
      try { doc.exitPointerLock(); } catch { /* ignore */ }
    }
    sync();
    panel.hidden = false;
    button!.setAttribute('aria-expanded', 'true');
    button!.classList.add('is-open');
    positionPanel();
  };

  const close = (returnFocus = false): void => {
    if (!panel.hidden) {
      panel.hidden = true;
    }
    button!.setAttribute('aria-expanded', 'false');
    button!.classList.remove('is-open');
    const active = doc.activeElement as HTMLElement | null;
    if (active && (panel.contains(active) || active === button)) {
      active.blur?.();
    }
    if (returnFocus) focusCanvas();
  };

  const stopEvent = (e: Event): void => e.stopPropagation();

  const onButtonClick = (e: MouseEvent): void => {
    e.stopPropagation();
    if (panel.hidden) open();
    else close(e.detail > 0);
    if (e.detail > 0) {
      button!.blur();
      focusCanvas();
    }
  };

  const onCloseClick = (e: MouseEvent): void => {
    e.stopPropagation();
    close(true);
  };

  const onResetClick = (e: MouseEvent): void => {
    e.stopPropagation();
    bindings.resetDefaults();
    sync();
    if (e.detail > 0) {
      resetBtn.blur();
      focusCanvas();
    }
  };

  const onSensInput = (): void => {
    const val = clampMouseSens(Number(sensInput.value));
    bindings.setMouseSens(val);
    sync();
  };

  const onSensPointerUp = (): void => {
    sensInput.blur();
    focusCanvas();
  };

  const onRendererChange = (): void => {
    if (!rendererSelect || !bindings.renderer) return;
    const chosen = parseRendererMode(rendererSelect.value);
    if (!chosen) return;
    rendererSelect.blur();
    bindings.renderer.setMode(chosen);
  };

  const onRendererKeyDown = (e: KeyboardEvent): void => {
    if (isDockedInMobileSheet()) {
      if (e.key !== 'Escape') e.stopPropagation();
      return;
    }
    e.stopPropagation();
  };

  // Chromium synthesizes a click with detail === 0 and focuses the input when
  // clicking the wrapping <label> text, so track pointer presses on the row.
  let pointerToggle = false;
  const onRowPointerDown = (): void => {
    pointerToggle = true;
  };
  const onRowKeyDown = (): void => {
    pointerToggle = false;
  };

  const bindToggle = (toggle: ToggleRow, setter: (on: boolean) => void): (() => void) => {
    const { row, input } = toggle;
    const onChange = (): void => {
      setter(input.checked);
      sync();
      if (pointerToggle) {
        pointerToggle = false;
        input.blur();
        focusCanvas();
      }
    };
    const onClick = (e: MouseEvent): void => {
      e.stopPropagation();
      if (e.detail > 0 || pointerToggle) {
        pointerToggle = false;
        input.blur();
        focusCanvas();
      }
    };
    row.addEventListener('pointerdown', onRowPointerDown);
    row.addEventListener('mousedown', onRowPointerDown);
    row.addEventListener('keydown', onRowKeyDown);
    input.addEventListener('change', onChange);
    input.addEventListener('click', onClick);
    return () => {
      row.removeEventListener('pointerdown', onRowPointerDown);
      row.removeEventListener('mousedown', onRowPointerDown);
      row.removeEventListener('keydown', onRowKeyDown);
      input.removeEventListener('change', onChange);
      input.removeEventListener('click', onClick);
    };
  };

  const onPanelKeyDown = (e: KeyboardEvent): void => {
    if (PANEL_KEY_GUARD.has(e.code)) e.stopPropagation();
  };

  const onDocPointerDown = (e: Event): void => {
    if (panel.hidden || isDockedInMobileSheet()) return;
    const target = e.target as Node | null;
    if (target && (panel.contains(target) || button!.contains(target))) return;
    close(false);
  };

  const onDocPointerLockChange = (): void => {
    if (doc.pointerLockElement === canvas && !panel.hidden && !isDockedInMobileSheet()) {
      close(false);
    }
  };

  const onWinKeyDownCapture = (e: KeyboardEvent): void => {
    if (panel.hidden || isDockedInMobileSheet()) return;
    if (e.code === 'Escape') {
      close(true);
      e.preventDefault();
      e.stopImmediatePropagation();
    }
  };

  const onWinResize = (): void => {
    if (!panel.hidden) positionPanel();
  };

  for (const ev of ['mousedown', 'pointerdown'] as const) {
    button.addEventListener(ev, stopEvent);
    panel.addEventListener(ev, stopEvent);
  }
  panel.addEventListener('click', stopEvent);
  panel.addEventListener('keydown', onPanelKeyDown);

  button.addEventListener('click', onButtonClick);
  closeBtn.addEventListener('click', onCloseClick);
  resetBtn.addEventListener('click', onResetClick);

  sensInput.addEventListener('input', onSensInput);
  sensInput.addEventListener('change', onSensInput);
  sensInput.addEventListener('pointerup', onSensPointerUp);
  if (rendererSelect) {
    rendererSelect.addEventListener('change', onRendererChange);
    rendererSelect.addEventListener('keydown', onRendererKeyDown);
  }

  const unbindToggles = [
    bindToggle(alwaysRunRow, (on) => bindings.setAlwaysRun(on)),
    bindToggle(mouseMoveRow, (on) => bindings.setMouseMove(on)),
    bindToggle(verticalLookRow, (on) => bindings.setVerticalLook(on)),
    bindToggle(invertYRow, (on) => bindings.setInvertMouseY(on)),
    bindToggle(autoAimRow, (on) => bindings.setAutoAim(on)),
    bindToggle(crosshairRow, (on) => bindings.setCrosshair(on)),
  ];

  const unbindTouch: Array<() => void> = [];
  if (bindings.touch) {
    const tb = bindings.touch;
    for (const { mode, btn } of touchModeButtons) {
      const onClick = (e: MouseEvent): void => {
        e.stopPropagation();
        tb.setMode(mode);
        sync();
        if (e.detail > 0) {
          btn.blur();
          focusCanvas();
        }
      };
      btn.addEventListener('click', onClick);
      unbindTouch.push(() => btn.removeEventListener('click', onClick));
    }
    if (touchOpacityInput) {
      const opEl = touchOpacityInput;
      const onOpInput = (): void => {
        tb.setOpacity(clampTouchOpacity(Number(opEl.value) / 100));
        sync();
      };
      const onOpUp = (): void => {
        opEl.blur();
        focusCanvas();
      };
      opEl.addEventListener('input', onOpInput);
      opEl.addEventListener('change', onOpInput);
      opEl.addEventListener('pointerup', onOpUp);
      unbindTouch.push(() => {
        opEl.removeEventListener('input', onOpInput);
        opEl.removeEventListener('change', onOpInput);
        opEl.removeEventListener('pointerup', onOpUp);
      });
    }
    if (touchLeftHandedRow) {
      unbindTouch.push(bindToggle(touchLeftHandedRow, (on) => tb.setLeftHanded(on)));
    }
  }

  doc.addEventListener('pointerdown', onDocPointerDown);
  doc.addEventListener('pointerlockchange', onDocPointerLockChange);
  win.addEventListener('keydown', onWinKeyDownCapture, true);
  win.addEventListener('resize', onWinResize);

  sync();

  const destroy = (): void => {
    close(false);
    for (const ev of ['mousedown', 'pointerdown'] as const) {
      button!.removeEventListener(ev, stopEvent);
      panel.removeEventListener(ev, stopEvent);
    }
    panel.removeEventListener('click', stopEvent);
    panel.removeEventListener('keydown', onPanelKeyDown);
    button!.removeEventListener('click', onButtonClick);
    closeBtn.removeEventListener('click', onCloseClick);
    resetBtn.removeEventListener('click', onResetClick);
    sensInput.removeEventListener('input', onSensInput);
    sensInput.removeEventListener('change', onSensInput);
    sensInput.removeEventListener('pointerup', onSensPointerUp);
    if (rendererSelect) {
      rendererSelect.removeEventListener('change', onRendererChange);
      rendererSelect.removeEventListener('keydown', onRendererKeyDown);
    }
    for (const unbind of unbindToggles) unbind();
    for (const unbind of unbindTouch) unbind();
    doc.removeEventListener('pointerdown', onDocPointerDown);
    doc.removeEventListener('pointerlockchange', onDocPointerLockChange);
    win.removeEventListener('keydown', onWinKeyDownCapture, true);
    win.removeEventListener('resize', onWinResize);
    if (panel.parentNode) panel.parentNode.removeChild(panel);
    if (createdButton && button!.parentNode) button!.parentNode.removeChild(button!);
  };

  return {
    button,
    panel,
    sync,
    open,
    close,
    isOpen,
    destroy,
  };
}
