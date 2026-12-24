// Mobile-friendly web settings sheet & compact top-right trigger on the unified
// WebGPU-DOOM entry page (with graceful single-pane fallback for minimal/headless
// test harnesses that omit #filter-panel).
//
// Design principles:
// - Zero new "mobile" heuristic: activates iff TouchDetector reports touch mode
//   (body.touch-active from PR #28) OR ordinary responsive CSS matches a compact
//   phone viewport ((max-width: 760px), (max-height: 500px)). Thus desktop
//   (>760px wide and >500px tall with mouse/keyboard) stays completely unchanged,
//   while a phone user who sets Touch Controls: Off still keeps the compact
//   settings trigger reachable.
// - Closed: collapses #toolbar out of flow (0px stolen from #stage) into a
//   single 44×44 safe-area-inset gear trigger pill at the top-right corner
//   (replacing the duplicate #touch-hud gear pill while active).
// - Open: presents a thumb-friendly modal/bottom sheet (single Settings view on
//   plain pages; Controls | Graphics tabs on post-process pages) that docks the
//   REAL existing DOM nodes (.c-pack / #render-pack, #controls-panel, and
//   #filter-panel) — preserving every ID, handler, and localStorage persistence
//   path from PR #27 without duplication. Restores every node cleanly to its
//   exact desktop slot when returning to desktop mode.
// - Gameplay safety: opening the sheet notifies the host (PauseController in
//   game.ts) to pause live play, clear held inputs, and block touch/canvas
//   input behind a dimmed scrim. Closing returns straight to live play.

import type { MediaQueryListLike } from './touch-detect.js';

export const MOBILE_CONFIG_MEDIA_QUERY = '(max-width: 760px), (max-height: 500px)';

export type MobileConfigTab = 'controls' | 'graphics';

export interface MobileConfigStatus {
  /** True when any Controls or Touch preference differs from default. */
  controlsCustomized: boolean;
  /** Count of active per-object/screen filters + Water PBR (0 on plain pages). */
  activeFilterCount: number;
  /** True when a non-retro Render Pack is selected. */
  nonDefaultPack: boolean;
  /** Render Pack load status ('ready' | 'loading' | 'error'). */
  packStatus: 'ready' | 'loading' | 'error';
  /** Short human label when packStatus !== 'ready' (e.g. 'Loading...', 'Unavailable'). */
  packStatusText?: string;
}

export interface MobileConfigBindings {
  isTouchActive(): boolean;
  onTouchActiveChange(cb: (active: boolean) => void): () => void;
  getStatus(): MobileConfigStatus;
  /** Sync controls panel inputs before presenting the sheet. */
  syncControls?(): void;
  /** Called whenever the modal sheet opens or closes (pauses/resumes play). */
  onOpenChange?(open: boolean): void;
  /** Called when switching between desktop toolbar and mobile sheet modes (triggers canvas resize). */
  onModeChange?(mobile: boolean): void;
}

export interface MobileConfigEnv {
  document?: Document;
  window?: Window;
  matchMedia?: (query: string) => MediaQueryListLike;
}

export interface MobileConfigHandle {
  readonly trigger: HTMLButtonElement;
  readonly backdrop: HTMLElement;
  readonly sheet: HTMLElement;
  isMobileMode(): boolean;
  isOpen(): boolean;
  getActiveTab(): MobileConfigTab;
  open(tab?: MobileConfigTab): void;
  close(returnFocus?: boolean): void;
  toggle(tab?: MobileConfigTab): void;
  setTab(tab: MobileConfigTab): void;
  syncStatus(): void;
  destroy(): void;
}

/** Pure decision rule: reuse #54's touch detection + ordinary responsive breakpoint. */
export function shouldUseMobileConfigLayout(
  touchActive: boolean,
  compactViewport: boolean,
  editingShader = false,
): boolean {
  if (editingShader) return false;
  return touchActive || compactViewport;
}

/** Allow-list safe external/relative URLs when mirroring shader attribution links. */
export function isSafeLinkHref(href: string | null | undefined): boolean {
  if (!href) return false;
  const trimmed = href.trim();
  if (!trimmed || trimmed === '#') return false;
  return /^https?:\/\//i.test(trimmed) || trimmed.startsWith('./') || trimmed.startsWith('/');
}

const SVG_NS = 'http://www.w3.org/2000/svg';
const ICON_GEAR_PATHS = [
  'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6z',
  'M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 1 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 1 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 1 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 1 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 1 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 1 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 1 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9c.26.6.85 1 1.51 1H21a2 2 0 1 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z',
];

function makeGearIcon(doc: Document): Element {
  if (typeof doc.createElementNS !== 'function') {
    const fallback = doc.createElement('span');
    fallback.className = 'mcfg-icon';
    fallback.setAttribute('aria-hidden', 'true');
    fallback.textContent = '\u2699';
    return fallback;
  }
  const svg = doc.createElementNS(SVG_NS, 'svg');
  svg.setAttribute('viewBox', '0 0 24 24');
  svg.setAttribute('fill', 'none');
  svg.setAttribute('stroke', 'currentColor');
  svg.setAttribute('stroke-width', '2');
  svg.setAttribute('stroke-linecap', 'round');
  svg.setAttribute('stroke-linejoin', 'round');
  svg.setAttribute('aria-hidden', 'true');
  svg.classList.add('mcfg-icon');
  for (const d of ICON_GEAR_PATHS) {
    const p = doc.createElementNS(SVG_NS, 'path');
    p.setAttribute('d', d);
    svg.appendChild(p);
  }
  return svg;
}

interface DockAnchor {
  node: HTMLElement;
  originalParent: Node;
  placeholder: Node;
}

const FOCUSABLE_SELECTOR =
  'button, [href], input, select, textarea, [tabindex]:not([tabindex="-1"])';

/** True if `el` is enabled and not inside a `hidden` ancestor (up to `root`) or otherwise unrendered. */
function isFocusableShown(el: HTMLElement, root: HTMLElement): boolean {
  if ((el as HTMLButtonElement).disabled) return false;
  for (let n: HTMLElement | null = el; n && n !== root; n = n.parentElement) {
    if (n.hidden) return false;
  }
  return typeof el.getClientRects !== 'function' || el.getClientRects().length > 0;
}

function createPlaceholder(doc: Document, label: string): Node {
  if (typeof doc.createComment === 'function') return doc.createComment(label);
  const span = doc.createElement('span');
  span.hidden = true;
  span.dataset.mcfgAnchor = label;
  return span;
}

function dockNode(doc: Document, node: HTMLElement | null, slot: HTMLElement, label: string): DockAnchor | null {
  if (!node || !node.parentNode) return null;
  const originalParent = node.parentNode;
  const placeholder = createPlaceholder(doc, label);
  originalParent.insertBefore(placeholder, node);
  slot.appendChild(node);
  return { node, originalParent, placeholder };
}

function undockNode(anchor: DockAnchor | null): void {
  if (!anchor) return;
  const { node, originalParent, placeholder } = anchor;
  if (placeholder.parentNode === originalParent) {
    originalParent.insertBefore(node, placeholder);
    originalParent.removeChild(placeholder);
  } else {
    originalParent.appendChild(node);
  }
}

export function wireMobileConfigUI(
  canvas: HTMLCanvasElement,
  bindings: MobileConfigBindings,
  env?: MobileConfigEnv,
): MobileConfigHandle {
  const doc = env?.document ?? document;
  const win = env?.window ?? window;
  const matchMediaFn = env?.matchMedia
    ?? (typeof win !== 'undefined' && typeof win.matchMedia === 'function'
      ? (q: string) => win.matchMedia(q)
      : undefined);

  // Clean up any stale instance on hot re-wire.
  for (const staleId of ['config-trigger-wrap', 'mobile-config-backdrop']) {
    const stale = doc.querySelector(`#${staleId}`);
    if (stale?.parentNode) stale.parentNode.removeChild(stale);
  }

  const controlsPanel = doc.querySelector<HTMLElement>('#controls-panel');
  const filterPanel = doc.querySelector<HTMLElement>('#filter-panel');
  const packSel = doc.querySelector<HTMLElement>('#render-pack');
  const packWrap = (packSel && typeof packSel.closest === 'function' ? packSel.closest<HTMLElement>('.c-pack') : null)
    ?? doc.querySelector<HTMLElement>('#toolbar .c-pack');
  const controlsBtn = doc.querySelector<HTMLElement>('#controls-btn');
  const filtersBtn = doc.querySelector<HTMLElement>('#filters-btn');
  const helpAnchor = doc.querySelector<HTMLAnchorElement>('#help');
  const srcAnchor = doc.querySelector<HTMLAnchorElement>('#src');
  const authorAnchor = doc.querySelector<HTMLAnchorElement>('#author');
  const licenseAnchor = doc.querySelector<HTMLAnchorElement>('#license');

  const hasFilters = Boolean(filterPanel);

  // ---- 1. Compact floating top-right trigger (closed state) ---------------
  const triggerWrap = doc.createElement('div');
  triggerWrap.id = 'config-trigger-wrap';
  triggerWrap.className = 'mcfg-trigger-wrap';
  triggerWrap.hidden = true;

  const packChip = doc.createElement('span');
  packChip.id = 'config-pack-chip';
  packChip.className = 'mcfg-pack-chip';
  packChip.hidden = true;
  packChip.setAttribute('aria-live', 'polite');

  const trigger = doc.createElement('button');
  trigger.type = 'button';
  trigger.id = 'config-trigger';
  trigger.className = 'mcfg-trigger';
  trigger.setAttribute('aria-label', 'Open game settings');
  trigger.setAttribute('aria-expanded', 'false');
  trigger.setAttribute('aria-controls', 'mobile-config-sheet');
  trigger.appendChild(makeGearIcon(doc));

  const triggerBadge = doc.createElement('span');
  triggerBadge.id = 'config-trigger-badge';
  triggerBadge.className = 'mcfg-trigger-badge';
  triggerBadge.hidden = true;
  trigger.appendChild(triggerBadge);

  triggerWrap.appendChild(packChip);
  triggerWrap.appendChild(trigger);
  doc.body.appendChild(triggerWrap);

  // ---- 2. Modal backdrop + thumb-friendly config sheet --------------------
  const backdrop = doc.createElement('div');
  backdrop.id = 'mobile-config-backdrop';
  backdrop.className = 'mcfg-backdrop';
  backdrop.hidden = true;

  const sheet = doc.createElement('div');
  sheet.id = 'mobile-config-sheet';
  sheet.className = 'mcfg-sheet';
  sheet.setAttribute('role', 'dialog');
  sheet.setAttribute('aria-modal', 'true');
  sheet.setAttribute('aria-label', 'Game settings');

  // Sticky Header
  const header = doc.createElement('div');
  header.className = 'mcfg-header';

  let tabControlsBtn: HTMLButtonElement | null = null;
  let tabGraphicsBtn: HTMLButtonElement | null = null;
  let tabControlsDot: HTMLSpanElement | null = null;
  let tabGraphicsBadge: HTMLSpanElement | null = null;

  if (hasFilters) {
    const tablist = doc.createElement('div');
    tablist.className = 'mcfg-tabs';
    tablist.setAttribute('role', 'tablist');
    tablist.setAttribute('aria-label', 'Settings sections');

    tabControlsBtn = doc.createElement('button');
    tabControlsBtn.type = 'button';
    tabControlsBtn.id = 'mcfg-tab-controls';
    tabControlsBtn.className = 'mcfg-tab is-active';
    tabControlsBtn.setAttribute('role', 'tab');
    tabControlsBtn.setAttribute('aria-selected', 'true');
    tabControlsBtn.setAttribute('aria-controls', 'mcfg-pane-controls');
    tabControlsBtn.appendChild(doc.createTextNode('Controls'));
    tabControlsDot = doc.createElement('span');
    tabControlsDot.className = 'mcfg-tab-dot';
    tabControlsDot.hidden = true;
    tabControlsBtn.appendChild(tabControlsDot);

    tabGraphicsBtn = doc.createElement('button');
    tabGraphicsBtn.type = 'button';
    tabGraphicsBtn.id = 'mcfg-tab-graphics';
    tabGraphicsBtn.className = 'mcfg-tab';
    tabGraphicsBtn.setAttribute('role', 'tab');
    tabGraphicsBtn.setAttribute('aria-selected', 'false');
    tabGraphicsBtn.setAttribute('aria-controls', 'mcfg-pane-graphics');
    tabGraphicsBtn.appendChild(doc.createTextNode('Graphics'));
    tabGraphicsBadge = doc.createElement('span');
    tabGraphicsBadge.id = 'mcfg-graphics-badge';
    tabGraphicsBadge.className = 'mcfg-tab-badge';
    tabGraphicsBadge.hidden = true;
    tabGraphicsBtn.appendChild(tabGraphicsBadge);

    tablist.appendChild(tabControlsBtn);
    tablist.appendChild(tabGraphicsBtn);
    header.appendChild(tablist);
  } else {
    const titleEl = doc.createElement('span');
    titleEl.className = 'mcfg-title';
    titleEl.textContent = 'Settings';
    header.appendChild(titleEl);
  }

  const closeBtn = doc.createElement('button');
  closeBtn.type = 'button';
  closeBtn.id = 'mcfg-close';
  closeBtn.className = 'mcfg-done-btn';
  closeBtn.setAttribute('aria-label', 'Close settings and return to game');
  closeBtn.textContent = 'Done';
  header.appendChild(closeBtn);
  sheet.appendChild(header);

  // Scrollable body
  const bodyEl = doc.createElement('div');
  bodyEl.className = 'mcfg-body';

  // Render Pack card (lives in Graphics tab on post-process pages, or top of sheet on plain pages)
  const packCard = doc.createElement('section');
  packCard.className = 'mcfg-card mcfg-pack-card';
  packCard.setAttribute('aria-label', 'Render Pack');
  const packHeading = doc.createElement('div');
  packHeading.className = 'mcfg-card-header';
  const packLabel = doc.createElement('label');
  packLabel.className = 'mcfg-card-title';
  packLabel.htmlFor = 'render-pack';
  packLabel.textContent = 'Render Pack';
  packHeading.appendChild(packLabel);
  const packSlot = doc.createElement('div');
  packSlot.className = 'mcfg-pack-slot';
  packCard.appendChild(packHeading);
  packCard.appendChild(packSlot);

  const controlsSlot = doc.createElement('div');
  controlsSlot.className = 'mcfg-controls-slot';

  const filtersSlot = doc.createElement('div');
  filtersSlot.className = 'mcfg-filters-slot';

  // Optional shader attribution & docs card on post-process pages
  const metaCard = doc.createElement('section');
  metaCard.className = 'mcfg-card mcfg-meta-card';
  metaCard.hidden = true;

  const paneControls = doc.createElement('div');
  paneControls.id = 'mcfg-pane-controls';
  paneControls.className = 'mcfg-pane';
  if (hasFilters) paneControls.setAttribute('role', 'tabpanel');

  const paneGraphics = doc.createElement('div');
  paneGraphics.id = 'mcfg-pane-graphics';
  paneGraphics.className = 'mcfg-pane';
  if (hasFilters) {
    paneGraphics.setAttribute('role', 'tabpanel');
    paneGraphics.hidden = true;
  }

  if (hasFilters) {
    paneControls.appendChild(controlsSlot);
    paneGraphics.appendChild(packCard);
    paneGraphics.appendChild(filtersSlot);
    paneGraphics.appendChild(metaCard);
    bodyEl.appendChild(paneControls);
    bodyEl.appendChild(paneGraphics);
  } else {
    paneControls.appendChild(packCard);
    paneControls.appendChild(controlsSlot);
    bodyEl.appendChild(paneControls);
  }

  sheet.appendChild(bodyEl);
  backdrop.appendChild(sheet);
  doc.body.appendChild(backdrop);

  // ---- Internal runtime state ---------------------------------------------
  const mql = matchMediaFn ? matchMediaFn(MOBILE_CONFIG_MEDIA_QUERY) : null;
  let mobileMode = false;
  let openState = false;
  let activeTab: MobileConfigTab = 'controls';
  let packAnchor: DockAnchor | null = null;
  let controlsAnchor: DockAnchor | null = null;
  let filterAnchor: DockAnchor | null = null;
  let backdropPointerDown = false;
  /** Element focused before the sheet opened, restored when it closes. */
  let focusBeforeOpen: HTMLElement | null = null;
  /** A touch-mode switch to desktop arrived while the sheet was open; apply it on close. */
  let modeCheckDeferred = false;

  const focusCanvas = (): void => {
    try {
      canvas.focus({ preventScroll: true });
    } catch {
      canvas.focus();
    }
  };

  const focusEl = (el: HTMLElement): void => {
    try {
      el.focus({ preventScroll: true });
    } catch {
      el.focus();
    }
  };

  const focusableInSheet = (): HTMLElement[] => {
    if (typeof sheet.querySelectorAll !== 'function') return [];
    return Array.from(sheet.querySelectorAll<HTMLElement>(FOCUSABLE_SELECTOR))
      .filter((el) => isFocusableShown(el, sheet));
  };

  const syncMetaCard = (): void => {
    if (!hasFilters) return;
    metaCard.textContent = '';
    const links: Array<{ label: string; href: string }> = [];
    if (srcAnchor && isSafeLinkHref(srcAnchor.getAttribute('href'))) {
      links.push({ label: 'Shader Source', href: srcAnchor.getAttribute('href')! });
    }
    if (authorAnchor && authorAnchor.textContent?.trim() && isSafeLinkHref(authorAnchor.getAttribute('href'))) {
      links.push({ label: `Author: ${authorAnchor.textContent.trim()}`, href: authorAnchor.getAttribute('href')! });
    }
    if (licenseAnchor && licenseAnchor.textContent?.trim() && isSafeLinkHref(licenseAnchor.getAttribute('href'))) {
      links.push({ label: `License: ${licenseAnchor.textContent.trim()}`, href: licenseAnchor.getAttribute('href')! });
    }
    if (helpAnchor && isSafeLinkHref(helpAnchor.getAttribute('href'))) {
      links.push({ label: 'Shader Docs', href: helpAnchor.getAttribute('href')! });
    }
    if (links.length === 0) {
      metaCard.hidden = true;
      return;
    }
    metaCard.hidden = false;
    const row = doc.createElement('div');
    row.className = 'mcfg-meta-links';
    for (const item of links) {
      const a = doc.createElement('a');
      a.className = 'mcfg-meta-link';
      a.href = item.href;
      a.target = '_blank';
      a.rel = 'noopener noreferrer';
      a.textContent = item.label;
      row.appendChild(a);
    }
    metaCard.appendChild(row);
  };

  const syncPaneVisibility = (): void => {
    if (!mobileMode) return;
    if (hasFilters) {
      const showControls = activeTab === 'controls';
      const showGraphics = activeTab === 'graphics';
      paneControls.hidden = !showControls;
      paneGraphics.hidden = !showGraphics;
      tabControlsBtn?.classList.toggle('is-active', showControls);
      tabControlsBtn?.setAttribute('aria-selected', String(showControls));
      tabGraphicsBtn?.classList.toggle('is-active', showGraphics);
      tabGraphicsBtn?.setAttribute('aria-selected', String(showGraphics));
      if (controlsPanel) controlsPanel.hidden = !(openState && showControls);
      if (filterPanel) filterPanel.hidden = !(openState && showGraphics);
    } else {
      paneControls.hidden = false;
      if (controlsPanel) controlsPanel.hidden = !openState;
    }
  };

  const syncStatus = (): void => {
    const st = bindings.getStatus();
    const graphicsCount = st.activeFilterCount + (st.nonDefaultPack ? 1 : 0);
    const anyCustom = st.controlsCustomized || graphicsCount > 0;

    if (st.activeFilterCount > 0) {
      triggerBadge.textContent = String(st.activeFilterCount);
      triggerBadge.classList.remove('is-dot');
      triggerBadge.hidden = false;
    } else if (anyCustom) {
      triggerBadge.textContent = '';
      triggerBadge.classList.add('is-dot');
      triggerBadge.hidden = false;
    } else {
      triggerBadge.textContent = '';
      triggerBadge.classList.remove('is-dot');
      triggerBadge.hidden = true;
    }

    if (st.packStatus === 'loading' || st.packStatus === 'error') {
      packChip.textContent = st.packStatusText || (st.packStatus === 'loading' ? 'Loading pack...' : 'Pack error');
      packChip.dataset.state = st.packStatus;
      packChip.hidden = openState;
    } else {
      packChip.textContent = '';
      delete packChip.dataset.state;
      packChip.hidden = true;
    }

    if (tabControlsDot) {
      tabControlsDot.hidden = !st.controlsCustomized;
    }
    if (tabGraphicsBadge) {
      if (graphicsCount > 0) {
        tabGraphicsBadge.textContent = String(graphicsCount);
        tabGraphicsBadge.hidden = false;
      } else {
        tabGraphicsBadge.textContent = '';
        tabGraphicsBadge.hidden = true;
      }
    }

    syncMetaCard();
  };

  const open = (tab?: MobileConfigTab): void => {
    if (!mobileMode) return;
    if (tab && (tab === 'controls' || (tab === 'graphics' && hasFilters))) {
      activeTab = tab;
    }
    bindings.syncControls?.();
    const wasOpen = openState;
    openState = true;
    backdrop.hidden = false;
    doc.body?.classList.add('config-open');
    trigger.setAttribute('aria-expanded', 'true');
    trigger.classList.add('is-open');
    syncPaneVisibility();
    syncStatus();
    if (!wasOpen) {
      bodyEl.scrollTop = 0;
      // aria-modal dialog: move focus inside (restored on close).
      const prev = doc.activeElement as HTMLElement | null;
      focusBeforeOpen = prev && prev !== doc.body && !sheet.contains(prev) ? prev : null;
      const first = focusableInSheet()[0] ?? closeBtn;
      focusEl(first);
      bindings.onOpenChange?.(true);
    }
  };

  const close = (returnFocus = false): void => {
    const wasOpen = openState;
    openState = false;
    backdrop.hidden = true;
    doc.body?.classList.remove('config-open');
    trigger.setAttribute('aria-expanded', 'false');
    trigger.classList.remove('is-open');
    if (mobileMode) {
      if (controlsPanel) controlsPanel.hidden = true;
      if (filterPanel) filterPanel.hidden = true;
    }
    const active = doc.activeElement as HTMLElement | null;
    if (active && (sheet.contains(active) || active === trigger)) {
      active.blur?.();
    }
    syncStatus();
    if (wasOpen) {
      bindings.onOpenChange?.(false);
    }
    const restoreTo = focusBeforeOpen;
    focusBeforeOpen = null;
    if (modeCheckDeferred) evaluateMode();
    if (returnFocus) {
      // Back to whatever had focus before opening (e.g. the trigger), else the game canvas.
      if (wasOpen && restoreTo && restoreTo.isConnected !== false && (restoreTo !== trigger || mobileMode)) {
        focusEl(restoreTo);
      } else {
        focusCanvas();
      }
    }
  };

  const toggle = (tab?: MobileConfigTab): void => {
    if (openState) close(true);
    else open(tab);
  };

  const setTab = (tab: MobileConfigTab): void => {
    const next: MobileConfigTab = tab === 'graphics' && hasFilters ? 'graphics' : 'controls';
    if (activeTab === next) return;
    activeTab = next;
    bodyEl.scrollTop = 0;
    syncPaneVisibility();
    syncStatus();
  };

  const dock = (): void => {
    if (mobileMode) return;
    const wasFilterOpen = Boolean(filterPanel && !filterPanel.hidden);
    const wasControlsOpen = Boolean(controlsPanel && !controlsPanel.hidden);

    mobileMode = true;
    packAnchor = dockNode(doc, packWrap, packSlot, 'mcfg-pack');
    controlsAnchor = dockNode(doc, controlsPanel, controlsSlot, 'mcfg-controls');
    if (controlsPanel) {
      controlsPanel.style.top = '';
      controlsPanel.style.left = '';
      controlsPanel.style.maxHeight = '';
    }
    if (hasFilters) {
      filterAnchor = dockNode(doc, filterPanel, filtersSlot, 'mcfg-filters');
    }

    doc.body?.classList.add('config-mobile');
    triggerWrap.hidden = false;

    if (wasFilterOpen && hasFilters) {
      open('graphics');
    } else if (wasControlsOpen) {
      open('controls');
    } else {
      if (controlsPanel) controlsPanel.hidden = true;
      if (filterPanel) filterPanel.hidden = true;
      syncStatus();
    }
    bindings.onModeChange?.(true);
  };

  const undock = (): void => {
    if (!mobileMode) return;
    modeCheckDeferred = false;
    if (openState) close(false);
    mobileMode = false;

    undockNode(packAnchor);
    undockNode(controlsAnchor);
    undockNode(filterAnchor);
    packAnchor = null;
    controlsAnchor = null;
    filterAnchor = null;

    if (controlsPanel) controlsPanel.hidden = true;
    if (filterPanel) filterPanel.hidden = true;
    controlsBtn?.setAttribute('aria-expanded', 'false');
    controlsBtn?.classList.remove('is-open');
    filtersBtn?.setAttribute('aria-expanded', 'false');
    filtersBtn?.classList.remove('is-open');

    doc.body?.classList.remove('config-mobile');
    triggerWrap.hidden = true;
    bindings.onModeChange?.(false);
  };

  const evaluateMode = (deferWhileOpen = false): void => {
    modeCheckDeferred = false;
    const editing = Boolean(doc.body?.classList.contains('editing'));
    const wantMobile = shouldUseMobileConfigLayout(
      bindings.isTouchActive(),
      Boolean(mql?.matches),
      editing,
    );
    if (wantMobile && !mobileMode) {
      dock();
    } else if (!wantMobile && mobileMode) {
      // A key press on a tablet in Auto touch mode (Tab, or the Escape that should
      // close this sheet) switches touch mode off in TouchDetector's earlier
      // capture listener. Keep the open sheet until it closes so its own key
      // handling still sees it open and consumes that key.
      if (deferWhileOpen && openState) {
        modeCheckDeferred = true;
        return;
      }
      undock();
    }
  };

  // ---- Event wiring -------------------------------------------------------
  const stopEvent = (e: Event): void => e.stopPropagation();

  const onTriggerClick = (e: MouseEvent): void => {
    e.stopPropagation();
    toggle();
  };
  const onCloseClick = (e: MouseEvent): void => {
    e.stopPropagation();
    close(true);
  };
  const onTabControlsClick = (e: MouseEvent): void => {
    e.stopPropagation();
    setTab('controls');
  };
  const onTabGraphicsClick = (e: MouseEvent): void => {
    e.stopPropagation();
    setTab('graphics');
  };
  const onBackdropPointerDown = (e: Event): void => {
    e.stopPropagation();
    backdropPointerDown = e.target === backdrop;
  };
  const onBackdropClick = (e: Event): void => {
    e.stopPropagation();
    const shouldClose = backdropPointerDown && e.target === backdrop;
    backdropPointerDown = false;
    if (shouldClose) close(true);
  };
  const onSheetKeyDown = (e: KeyboardEvent): void => {
    if (e.code !== 'Escape') e.stopPropagation();
  };
  const onWinKeyDownCapture = (e: KeyboardEvent): void => {
    if (!openState) return;
    if (e.code === 'Escape') {
      close(true);
      e.preventDefault();
      e.stopImmediatePropagation();
      return;
    }
    if (e.key === 'Tab') {
      // Keep keyboard focus inside the modal sheet.
      const items = focusableInSheet();
      const first = items[0];
      const last = items[items.length - 1];
      const active = doc.activeElement as HTMLElement | null;
      let next: HTMLElement | null = null;
      if (!first || !last) next = closeBtn;
      else if (!active || !sheet.contains(active)) next = e.shiftKey ? last : first;
      else if (e.shiftKey && active === first) next = last;
      else if (!e.shiftKey && active === last) next = first;
      if (next) {
        e.preventDefault();
        e.stopPropagation();
        focusEl(next);
      }
    }
  };
  const onPpSync = (): void => syncStatus();

  for (const ev of ['mousedown', 'pointerdown'] as const) {
    triggerWrap.addEventListener(ev, stopEvent);
    sheet.addEventListener(ev, stopEvent);
  }
  trigger.addEventListener('click', onTriggerClick);
  closeBtn.addEventListener('click', onCloseClick);
  tabControlsBtn?.addEventListener('click', onTabControlsClick);
  tabGraphicsBtn?.addEventListener('click', onTabGraphicsClick);
  backdrop.addEventListener('pointerdown', onBackdropPointerDown);
  backdrop.addEventListener('mousedown', onBackdropPointerDown);
  backdrop.addEventListener('click', onBackdropClick);
  sheet.addEventListener('click', stopEvent);
  sheet.addEventListener('keydown', onSheetKeyDown);

  win.addEventListener('keydown', onWinKeyDownCapture, true);
  win.addEventListener('pp-ui-sync', onPpSync);

  const onMediaChange = (): void => evaluateMode();
  if (mql) {
    if (typeof mql.addEventListener === 'function') mql.addEventListener('change', onMediaChange);
    else if (typeof mql.addListener === 'function') mql.addListener(onMediaChange);
  }
  const unsubTouch = bindings.onTouchActiveChange(() => evaluateMode(true));
  // The shader editor toggles body.editing and then dispatches a window resize.
  const onWinResize = (): void => evaluateMode();
  win.addEventListener('resize', onWinResize);

  evaluateMode();
  syncStatus();

  const destroy = (): void => {
    undock();
    unsubTouch();
    if (mql) {
      if (typeof mql.removeEventListener === 'function') mql.removeEventListener('change', onMediaChange);
      else if (typeof mql.removeListener === 'function') mql.removeListener(onMediaChange);
    }
    for (const ev of ['mousedown', 'pointerdown'] as const) {
      triggerWrap.removeEventListener(ev, stopEvent);
      sheet.removeEventListener(ev, stopEvent);
    }
    trigger.removeEventListener('click', onTriggerClick);
    closeBtn.removeEventListener('click', onCloseClick);
    tabControlsBtn?.removeEventListener('click', onTabControlsClick);
    tabGraphicsBtn?.removeEventListener('click', onTabGraphicsClick);
    backdrop.removeEventListener('pointerdown', onBackdropPointerDown);
    backdrop.removeEventListener('mousedown', onBackdropPointerDown);
    backdrop.removeEventListener('click', onBackdropClick);
    sheet.removeEventListener('click', stopEvent);
    sheet.removeEventListener('keydown', onSheetKeyDown);
    win.removeEventListener('keydown', onWinKeyDownCapture, true);
    win.removeEventListener('pp-ui-sync', onPpSync);
    win.removeEventListener('resize', onWinResize);
    if (triggerWrap.parentNode) triggerWrap.parentNode.removeChild(triggerWrap);
    if (backdrop.parentNode) backdrop.parentNode.removeChild(backdrop);
  };

  return {
    trigger,
    backdrop,
    sheet,
    isMobileMode: () => mobileMode,
    isOpen: () => openState,
    getActiveTab: () => activeTab,
    open,
    close,
    toggle,
    setTab,
    syncStatus,
    destroy,
  };
}
