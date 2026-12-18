// Top web UI Controls dropdown/popover for movement settings across all 4
// WebGPU-DOOM entry pages.
//
// Keeps DOOM's 320×200 in-game Options menu clean and vanilla while exposing
// Always Run in a scrollable top-bar web UI popover with zero focus or
// pointer-lock interference during gameplay.

export interface ControlsState {
  alwaysRun: boolean;
}

export interface ControlsBindings {
  getState(): ControlsState;
  setAlwaysRun(on: boolean): void;
  resetDefaults(): void;
}

export interface ControlsUIEnv {
  document?: Document;
  window?: Window;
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
  panel.setAttribute('aria-label', 'Movement controls');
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

  // Movement section
  const movementSection = doc.createElement('div');
  movementSection.className = 'ctrl-section';

  const movementHeading = doc.createElement('div');
  movementHeading.className = 'ctrl-section-title';
  movementHeading.textContent = 'Movement';
  movementSection.appendChild(movementHeading);

  const row = doc.createElement('label');
  row.htmlFor = 'ctrl-always-run';
  row.className = 'ctrl-row';

  const textCol = doc.createElement('span');
  textCol.className = 'ctrl-row-text';

  const titleEl = doc.createElement('span');
  titleEl.className = 'ctrl-row-title';
  titleEl.textContent = 'Always Run';

  const hintEl = doc.createElement('span');
  hintEl.id = 'ctrl-always-run-hint';
  hintEl.className = 'ctrl-row-hint';
  hintEl.textContent = HINT_ALWAYS_RUN_OFF;

  textCol.appendChild(titleEl);
  textCol.appendChild(hintEl);

  const alwaysRunInput = doc.createElement('input');
  alwaysRunInput.type = 'checkbox';
  alwaysRunInput.id = 'ctrl-always-run';
  alwaysRunInput.className = 'ctrl-switch';

  row.appendChild(textCol);
  row.appendChild(alwaysRunInput);
  movementSection.appendChild(row);
  panel.appendChild(movementSection);

  doc.body.appendChild(panel);

  const focusCanvas = (): void => {
    try {
      canvas.focus({ preventScroll: true });
    } catch {
      canvas.focus();
    }
  };

  const positionPanel = (): void => {
    if (panel.hidden) return;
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
    alwaysRunInput.checked = s.alwaysRun;
    hintEl.textContent = s.alwaysRun ? HINT_ALWAYS_RUN_ON : HINT_ALWAYS_RUN_OFF;
    resetBtn.disabled = !s.alwaysRun;
    if (s.alwaysRun) button!.dataset.custom = 'true';
    else delete button!.dataset.custom;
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

  // Chromium synthesizes a click with detail === 0 and focuses the input when
  // clicking the wrapping <label> text, so track pointer presses on the row.
  let pointerToggle = false;
  const onRowPointerDown = (): void => {
    pointerToggle = true;
  };
  const onRowKeyDown = (): void => {
    pointerToggle = false;
  };
  const onAlwaysRunChange = (): void => {
    bindings.setAlwaysRun(alwaysRunInput.checked);
    sync();
    if (pointerToggle) {
      pointerToggle = false;
      alwaysRunInput.blur();
      focusCanvas();
    }
  };
  const onAlwaysRunClick = (e: MouseEvent): void => {
    e.stopPropagation();
    if (e.detail > 0 || pointerToggle) {
      pointerToggle = false;
      alwaysRunInput.blur();
      focusCanvas();
    }
  };

  const onPanelKeyDown = (e: KeyboardEvent): void => {
    if (PANEL_KEY_GUARD.has(e.code)) e.stopPropagation();
  };

  const onDocPointerDown = (e: Event): void => {
    if (panel.hidden) return;
    const target = e.target as Node | null;
    if (target && (panel.contains(target) || button!.contains(target))) return;
    close(false);
  };

  const onDocPointerLockChange = (): void => {
    if (doc.pointerLockElement === canvas && !panel.hidden) {
      close(false);
    }
  };

  const onWinKeyDownCapture = (e: KeyboardEvent): void => {
    if (panel.hidden) return;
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

  row.addEventListener('pointerdown', onRowPointerDown);
  row.addEventListener('mousedown', onRowPointerDown);
  row.addEventListener('keydown', onRowKeyDown);
  alwaysRunInput.addEventListener('change', onAlwaysRunChange);
  alwaysRunInput.addEventListener('click', onAlwaysRunClick);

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
    row.removeEventListener('pointerdown', onRowPointerDown);
    row.removeEventListener('mousedown', onRowPointerDown);
    row.removeEventListener('keydown', onRowKeyDown);
    alwaysRunInput.removeEventListener('change', onAlwaysRunChange);
    alwaysRunInput.removeEventListener('click', onAlwaysRunClick);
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
