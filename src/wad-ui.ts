// Bring-Your-Own-WAD toolbar control, popover dialog, and viewport drag-and-drop
// across all 4 WebGPU-DOOM entry pages (index.html, index-postprocess.html,
// index-webgl2.html, index-postprocess-webgl2.html).
//
// Lets players drop or pick their own legally owned Ultimate DOOM (DOOM.WAD),
// Registered DOOM, Freedoom: Phase 1, or .wad PWAD files (persisted locally in
// IndexedDB) and reset back to bundled Shareware doom1.wad in one click.
//
// Security & UX:
//   - Zero innerHTML / outerHTML / alert() / confirm(): built strictly with
//     createElement() and textContent.
//   - Stops mouse/pointer/key propagation and exits pointer lock on open so
//     clicking or dropping a WAD never leaks inputs into gameplay.

import type { WadInfo } from './wad.js';
import { formatWadSize, type WadApplyResult } from './wad-store.js';

export interface WadUIController {
  getInfo(): WadInfo;
  loadFile(file: File): Promise<WadApplyResult>;
  clearPwads(): Promise<void>;
  resetToShareware(): Promise<void>;
}

export interface WadUIEnv {
  document?: Document;
  window?: Window;
}

export interface WadUIHandle {
  readonly button: HTMLButtonElement;
  readonly panel: HTMLElement;
  readonly fileInput: HTMLInputElement;
  readonly dropOverlay: HTMLElement;
  open(): void;
  close(returnFocus?: boolean): void;
  isOpen(): boolean;
  setStatus(message: string, kind?: 'info' | 'error' | 'success'): void;
  sync(): void;
  destroy(): void;
}

// Control keys that must reach the focused WAD button/panel control natively
// (activation, focus traversal, scrolling) but never the game's window-level
// keydown handler, which preventDefaults them. Propagation is stopped on the
// button/panel (before the event bubbles to window); defaults are untouched.
const PANEL_KEY_GUARD = new Set([
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
  'Home', 'End', 'PageUp', 'PageDown', 'Space', 'Enter', 'NumpadEnter', 'Tab',
]);

function formatEpisodeSummary(episodes: readonly number[]): string {
  if (episodes.length === 0) return 'No episodes';
  if (episodes.length === 1) return `Episode ${episodes[0]} only`;
  const contiguous = episodes.every((ep, i) => ep === episodes[0] + i);
  return contiguous
    ? `Episodes ${episodes[0]}–${episodes[episodes.length - 1]}`
    : `Episodes ${episodes.join(', ')}`;
}

function editionBadgeText(info: WadInfo): string {
  if (info.isFreedoom && info.gameMode === 'retail') return 'Freedoom · Retail';
  switch (info.gameMode) {
    case 'retail': return 'Ultimate DOOM';
    case 'registered': return 'Registered';
    case 'commercial': return 'DOOM II';
    default: return 'Shareware';
  }
}

export function wireWadUI(
  canvas: HTMLCanvasElement,
  controller: WadUIController,
  env?: WadUIEnv,
): WadUIHandle {
  const doc = env?.document ?? document;
  const win = env?.window ?? window;

  let button = doc.querySelector<HTMLButtonElement>('#wad-btn');
  let createdButton = false;
  if (!button) {
    button = doc.createElement('button');
    button.type = 'button';
    button.id = 'wad-btn';
    button.className = 'c-wad';

    const toolbar = doc.querySelector('#toolbar');
    if (toolbar) {
      const controlsBtn = toolbar.querySelector('#controls-btn');
      if (controlsBtn) toolbar.insertBefore(button, controlsBtn);
      else toolbar.appendChild(button);
    } else {
      button.classList.add('wad-floating');
      doc.body.appendChild(button);
    }
    createdButton = true;
  }

  button.setAttribute('aria-expanded', 'false');
  button.setAttribute('aria-controls', 'wad-panel');

  const btnLabel = doc.createElement('span');
  btnLabel.id = 'wad-btn-label';
  const btnCaret = doc.createElement('span');
  btnCaret.className = 'ctrl-caret';
  btnCaret.setAttribute('aria-hidden', 'true');
  btnCaret.textContent = '▾';
  button.replaceChildren(btnLabel, doc.createTextNode(' '), btnCaret);

  const existingPanel = doc.querySelector('#wad-panel');
  if (existingPanel?.parentNode) existingPanel.parentNode.removeChild(existingPanel);
  const existingOverlay = doc.querySelector('#wad-drop-overlay');
  if (existingOverlay?.parentNode) existingOverlay.parentNode.removeChild(existingOverlay);

  // Popover dialog
  const panel = doc.createElement('div');
  panel.id = 'wad-panel';
  panel.className = 'ctrl-panel wad-panel';
  panel.setAttribute('role', 'dialog');
  panel.setAttribute('aria-label', 'WAD file loader');
  panel.hidden = true;

  const header = doc.createElement('div');
  header.className = 'ctrl-header';

  const titleEl = doc.createElement('span');
  titleEl.className = 'ctrl-title';
  titleEl.textContent = 'WAD File';

  const headerActions = doc.createElement('div');
  headerActions.className = 'ctrl-header-actions';

  const resetBtn = doc.createElement('button');
  resetBtn.type = 'button';
  resetBtn.id = 'wad-reset-btn';
  resetBtn.className = 'ctrl-btn';
  resetBtn.textContent = 'Reset to Shareware';

  const closeBtn = doc.createElement('button');
  closeBtn.type = 'button';
  closeBtn.id = 'wad-close-btn';
  closeBtn.className = 'ctrl-btn ctrl-close';
  closeBtn.setAttribute('aria-label', 'Close WAD panel');
  closeBtn.textContent = '×';

  headerActions.appendChild(resetBtn);
  headerActions.appendChild(closeBtn);
  header.appendChild(titleEl);
  header.appendChild(headerActions);
  panel.appendChild(header);

  // Section 1: Active WAD status
  const activeSection = doc.createElement('div');
  activeSection.className = 'ctrl-section';

  const activeHeading = doc.createElement('div');
  activeHeading.className = 'ctrl-section-title';
  activeHeading.textContent = 'Active Game Data';
  activeSection.appendChild(activeHeading);

  const card = doc.createElement('div');
  card.className = 'wad-active-card';

  const cardTop = doc.createElement('div');
  cardTop.className = 'wad-active-top';

  const activeNameEl = doc.createElement('span');
  activeNameEl.id = 'wad-active-name';
  activeNameEl.className = 'wad-active-name';

  const editionBadge = doc.createElement('span');
  editionBadge.id = 'wad-edition-badge';
  editionBadge.className = 'wad-badge';

  cardTop.appendChild(activeNameEl);
  cardTop.appendChild(editionBadge);

  const activeMetaEl = doc.createElement('div');
  activeMetaEl.id = 'wad-active-meta';
  activeMetaEl.className = 'wad-active-meta';

  const pwadRow = doc.createElement('div');
  pwadRow.id = 'wad-pwad-row';
  pwadRow.className = 'wad-pwad-row';
  pwadRow.hidden = true;

  const pwadListEl = doc.createElement('span');
  pwadListEl.id = 'wad-pwad-list';
  pwadListEl.className = 'wad-pwad-list';

  const clearPwadsBtn = doc.createElement('button');
  clearPwadsBtn.type = 'button';
  clearPwadsBtn.id = 'wad-clear-pwads-btn';
  clearPwadsBtn.className = 'ctrl-btn';
  clearPwadsBtn.textContent = 'Clear PWADs';

  pwadRow.appendChild(pwadListEl);
  pwadRow.appendChild(clearPwadsBtn);

  card.appendChild(cardTop);
  card.appendChild(activeMetaEl);
  card.appendChild(pwadRow);
  activeSection.appendChild(card);
  panel.appendChild(activeSection);

  // Section 2: Load WAD (file picker + drop zone)
  const loadSection = doc.createElement('div');
  loadSection.className = 'ctrl-section';

  const loadHeading = doc.createElement('div');
  loadHeading.className = 'ctrl-section-title';
  loadHeading.textContent = 'Bring Your Own WAD';
  loadSection.appendChild(loadHeading);

  const fileInput = doc.createElement('input');
  fileInput.type = 'file';
  fileInput.id = 'wad-file-input';
  fileInput.accept = '.wad,.WAD';
  fileInput.hidden = true;

  const dropZone = doc.createElement('div');
  dropZone.id = 'wad-dropzone';
  dropZone.className = 'wad-dropzone';

  const loadBtn = doc.createElement('button');
  loadBtn.type = 'button';
  loadBtn.id = 'wad-load-btn';
  loadBtn.className = 'wad-primary-btn';
  loadBtn.textContent = 'Load WAD (DOOM.WAD)…';

  const dropHint = doc.createElement('div');
  dropHint.className = 'wad-drop-hint';
  dropHint.textContent = 'Or drag & drop any .WAD file anywhere on the viewport';

  dropZone.appendChild(loadBtn);
  dropZone.appendChild(dropHint);
  dropZone.appendChild(fileInput);
  loadSection.appendChild(dropZone);

  const statusEl = doc.createElement('div');
  statusEl.id = 'wad-status';
  statusEl.className = 'wad-status';
  statusEl.setAttribute('aria-live', 'polite');
  statusEl.hidden = true;
  loadSection.appendChild(statusEl);

  const infoNote = doc.createElement('p');
  infoNote.className = 'wad-note';
  infoNote.textContent =
    'Load your own legally owned Ultimate DOOM (DOOM.WAD from Steam/GOG/Bethesda) or Freedoom: Phase 1 to unlock Episodes 1–4 and the updated E1M1 courtyard switch. Drop a PWAD to overlay custom maps. Saved locally in IndexedDB — never uploaded.';
  loadSection.appendChild(infoNote);

  panel.appendChild(loadSection);
  doc.body.appendChild(panel);

  // Viewport drag-and-drop overlay
  const dropOverlay = doc.createElement('div');
  dropOverlay.id = 'wad-drop-overlay';
  dropOverlay.className = 'wad-drop-overlay';
  dropOverlay.hidden = true;

  const dropBox = doc.createElement('div');
  dropBox.className = 'wad-drop-overlay-box';

  const dropTitle = doc.createElement('div');
  dropTitle.className = 'wad-drop-overlay-title';
  dropTitle.textContent = 'Drop .WAD file to load';

  const dropSub = doc.createElement('div');
  dropSub.className = 'wad-drop-overlay-sub';
  dropSub.textContent = 'Supports Ultimate DOOM (DOOM.WAD), Registered DOOM, Freedoom: Phase 1, and PWADs';

  dropBox.appendChild(dropTitle);
  dropBox.appendChild(dropSub);
  dropOverlay.appendChild(dropBox);
  const stage = doc.querySelector('#stage');
  (stage ?? doc.body).appendChild(dropOverlay);

  const focusCanvas = (): void => {
    try { canvas.focus({ preventScroll: true }); } catch { canvas.focus(); }
  };

  const positionPanel = (): void => {
    if (panel.hidden) return;
    const vw = Math.max(240, win.innerWidth || 960);
    const vh = Math.max(180, win.innerHeight || 600);
    const rect = button!.getBoundingClientRect?.() ?? {
      left: vw - 220, right: vw - 110, top: 6, bottom: 34, width: 110, height: 28,
    };
    const hasRect = rect.width > 0 || rect.height > 0 || rect.bottom > 0;
    const top = Math.max(8, Math.round((hasRect ? rect.bottom : 36) + 6));
    const maxHeight = Math.max(120, Math.round(vh - top - 8));
    panel.style.top = `${top}px`;
    panel.style.maxHeight = `${maxHeight}px`;

    const measuredW = panel.getBoundingClientRect?.().width || 0;
    const panelWidth = measuredW > 0 ? measuredW : Math.min(360, vw - 16);
    const btnCenter = hasRect ? (rect.left + rect.right) / 2 : vw - 140;
    let left = btnCenter > vw / 2
      ? (hasRect ? rect.right : vw - 12) - panelWidth
      : (hasRect ? rect.left : 12);
    const maxLeft = Math.max(8, vw - panelWidth - 8);
    left = Math.max(8, Math.min(maxLeft, Math.round(left)));
    panel.style.left = `${left}px`;
  };

  const setStatus = (message: string, kind: 'info' | 'error' | 'success' = 'info'): void => {
    if (!message) {
      statusEl.textContent = '';
      statusEl.hidden = true;
      delete statusEl.dataset.kind;
      return;
    }
    statusEl.textContent = message;
    statusEl.dataset.kind = kind;
    statusEl.hidden = false;
  };

  const sync = (): void => {
    const info = controller.getInfo();
    const isCustom = info.source === 'custom' || info.pwadNames.length > 0;
    btnLabel.textContent = `WAD: ${info.shortLabel}`;
    button!.title = `${info.title} — click to load DOOM.WAD or drop a .wad file`;
    button!.dataset.mode = info.gameMode;
    if (isCustom) button!.dataset.custom = 'true';
    else delete button!.dataset.custom;

    activeNameEl.textContent = info.title;
    editionBadge.textContent = editionBadgeText(info);
    editionBadge.dataset.mode = info.gameMode;

    const storageText = info.source === 'custom' ? 'Saved in IndexedDB' : 'Bundled default';
    activeMetaEl.textContent = `${formatEpisodeSummary(info.episodes)} · ${formatWadSize(info.byteLength)} · ${storageText}`;

    if (info.pwadNames.length > 0) {
      pwadListEl.textContent = `PWADs: ${info.pwadNames.join(', ')}`;
      pwadRow.hidden = false;
    } else {
      pwadListEl.textContent = '';
      pwadRow.hidden = true;
    }

    resetBtn.disabled = !isCustom;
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
    if (!panel.hidden) panel.hidden = true;
    button!.setAttribute('aria-expanded', 'false');
    button!.classList.remove('is-open');
    const active = doc.activeElement as HTMLElement | null;
    if (active && (panel.contains(active) || active === button)) {
      active.blur?.();
    }
    if (returnFocus) focusCanvas();
  };

  let busy = false;
  const handleSelectedFile = async (file: File | null | undefined): Promise<void> => {
    if (!file || busy) return;
    busy = true;
    loadBtn.disabled = true;
    resetBtn.disabled = true;
    setStatus(`Loading ${file.name}…`, 'info');
    try {
      const res = await controller.loadFile(file);
      if (!res.ok) {
        if (panel.hidden) open();
        setStatus(res.error, 'error');
        sync();
        return;
      }
      setStatus(`Loaded ${res.info.title} — reloading…`, 'success');
      sync();
    } catch (err) {
      if (panel.hidden) open();
      setStatus(err instanceof Error ? err.message : 'Failed to load WAD file.', 'error');
      sync();
    } finally {
      busy = false;
      loadBtn.disabled = false;
      sync();
    }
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

  const onLoadBtnClick = (e: MouseEvent): void => {
    e.stopPropagation();
    fileInput.value = '';
    fileInput.click();
  };

  const onFileChange = (): void => {
    const file = fileInput.files?.[0];
    if (file) void handleSelectedFile(file);
  };

  const onResetClick = (e: MouseEvent): void => {
    e.stopPropagation();
    if (busy) return;
    busy = true;
    resetBtn.disabled = true;
    setStatus('Resetting to Shareware doom1.wad…', 'info');
    void controller.resetToShareware().finally(() => {
      busy = false;
      sync();
    });
  };

  const onClearPwadsClick = (e: MouseEvent): void => {
    e.stopPropagation();
    if (busy) return;
    busy = true;
    clearPwadsBtn.disabled = true;
    setStatus('Clearing PWAD overlays…', 'info');
    void controller.clearPwads().finally(() => {
      busy = false;
      clearPwadsBtn.disabled = false;
      sync();
    });
  };

  // Drag-and-drop across the whole viewport
  let dragDepth = 0;
  const hasFileDrag = (e: DragEvent): boolean => {
    const types = e.dataTransfer?.types;
    if (!types) return false;
    return Array.from(types).includes('Files');
  };

  const onDragEnter = (e: DragEvent): void => {
    if (!hasFileDrag(e)) return;
    e.preventDefault();
    dragDepth++;
    dropOverlay.hidden = false;
    dropZone.classList.add('is-dragover');
  };

  const onDragOver = (e: DragEvent): void => {
    if (!hasFileDrag(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = 'copy';
  };

  const onDragLeave = (e: DragEvent): void => {
    if (!hasFileDrag(e)) return;
    e.preventDefault();
    dragDepth = Math.max(0, dragDepth - 1);
    if (dragDepth === 0) {
      dropOverlay.hidden = true;
      dropZone.classList.remove('is-dragover');
    }
  };

  const onDrop = (e: DragEvent): void => {
    if (!hasFileDrag(e)) return;
    e.preventDefault();
    e.stopPropagation();
    dragDepth = 0;
    dropOverlay.hidden = true;
    dropZone.classList.remove('is-dragover');
    const files = e.dataTransfer?.files;
    if (!files || files.length === 0) return;
    const wadFile = Array.from(files).find((f) => /\.wad$/i.test(f.name)) ?? files[0];
    if (wadFile) void handleSelectedFile(wadFile);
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
    if (doc.pointerLockElement === canvas && !panel.hidden) close(false);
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
  button.addEventListener('keydown', onPanelKeyDown);

  button.addEventListener('click', onButtonClick);
  closeBtn.addEventListener('click', onCloseClick);
  loadBtn.addEventListener('click', onLoadBtnClick);
  fileInput.addEventListener('change', onFileChange);
  resetBtn.addEventListener('click', onResetClick);
  clearPwadsBtn.addEventListener('click', onClearPwadsClick);

  doc.addEventListener('pointerdown', onDocPointerDown);
  doc.addEventListener('pointerlockchange', onDocPointerLockChange);
  doc.addEventListener('dragenter', onDragEnter);
  doc.addEventListener('dragover', onDragOver);
  doc.addEventListener('dragleave', onDragLeave);
  doc.addEventListener('drop', onDrop);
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
    button!.removeEventListener('keydown', onPanelKeyDown);
    button!.removeEventListener('click', onButtonClick);
    closeBtn.removeEventListener('click', onCloseClick);
    loadBtn.removeEventListener('click', onLoadBtnClick);
    fileInput.removeEventListener('change', onFileChange);
    resetBtn.removeEventListener('click', onResetClick);
    clearPwadsBtn.removeEventListener('click', onClearPwadsClick);
    doc.removeEventListener('pointerdown', onDocPointerDown);
    doc.removeEventListener('pointerlockchange', onDocPointerLockChange);
    doc.removeEventListener('dragenter', onDragEnter);
    doc.removeEventListener('dragover', onDragOver);
    doc.removeEventListener('dragleave', onDragLeave);
    doc.removeEventListener('drop', onDrop);
    win.removeEventListener('keydown', onWinKeyDownCapture, true);
    win.removeEventListener('resize', onWinResize);
    if (panel.parentNode) panel.parentNode.removeChild(panel);
    if (dropOverlay.parentNode) dropOverlay.parentNode.removeChild(dropOverlay);
    if (createdButton && button!.parentNode) button!.parentNode.removeChild(button!);
  };

  return {
    button,
    panel,
    fileInput,
    dropOverlay,
    open,
    close,
    isOpen,
    setStatus,
    sync,
    destroy,
  };
}
