// Shared wiring for the post-process toolbar and expanded per-object filter
// panel on the unified index.html page (works identically on WebGPU & WebGL2).
//
// Clearly separates:
//   1. Screen Effect (whole-viewport post-processing: CRT, VHS, DOF, etc.)
//   2. Per-Object / Surface Effects ("All Surfaces" preset + independent
//      selectors per draw category: Walls, Floors & Ceilings, Liquids / Water,
//      Sky, Monsters, Items & Pickups, Props & Effects, Weapons, HUD)
//   3. Surface-specific options (Water / Liquid Realtime PBR toggle under
//      Liquids / Water, strictly OFF by default, persisted via ?waterPbr=1 +
//      localStorage)
//
// Persists filter preferences in localStorage (overridden by URL params
// ?pp=<name> or ?screen=...&obj=...) and keeps src/author/license attribution
// and cursor iMouse in sync. Only an explicit user interaction writes to
// storage, and each control writes only its own family (filters vs. Water
// PBR), so a URL-driven page load or a Render-Pack-driven Water PBR flip can
// never clobber a saved preference. Backend-agnostic: only touches
// PostProcessControl.

import type { PostProcessControl, PostEffectInfo } from './renderer.js';
import {
  NONE_EFFECT, CUSTOM_EFFECT,
  OBJECT_CATEGORIES, OBJECT_CATEGORY_GROUPS,
  getScreenEffects, getSurfaceEffects,
  summarizeObjectsFilter, countActiveObjectFilters, hasAnyActiveFilter,
  writeFilterConfigToParams,
  resolveInitialFilterConfig, saveFilterConfigPreference,
  type FilterConfig, type ObjectCategoryId,
} from './filter-config.js';
import {
  resolveInitialWaterPbrPreference,
  saveWaterPbrPreference,
  writeWaterPbrToParams,
} from './water-pbr.js';

function setLink(el: HTMLAnchorElement, href: string | undefined, text: string): void {
  el.textContent = href ? text : '';
  el.href = href ?? '';
  el.style.display = href ? '' : 'none';
  const wrap = el.closest<HTMLElement>('.c-info');
  if (wrap) wrap.hidden = !href;
}

function populateSelect(
  sel: HTMLSelectElement,
  items: readonly PostEffectInfo[],
  opts: { includeMixedOption?: boolean } = {},
): void {
  sel.replaceChildren();
  for (const info of items) {
    const o = document.createElement('option');
    o.value = info.name;
    o.textContent = info.name;
    sel.appendChild(o);
  }
  if (opts.includeMixedOption) {
    const mixed = document.createElement('option');
    mixed.value = CUSTOM_EFFECT;
    mixed.textContent = 'custom (mixed)';
    mixed.hidden = true;
    mixed.disabled = true;
    sel.appendChild(mixed);
  }
}

interface PanelRefs {
  root: HTMLElement;
  resetBtn: HTMLButtonElement;
  closeBtn: HTMLButtonElement;
  screenSelect: HTMLSelectElement;
  screenRow: HTMLElement;
  allSelect: HTMLSelectElement;
  allRow: HTMLElement;
  catSelects: Map<ObjectCategoryId, HTMLSelectElement>;
  catRows: Map<ObjectCategoryId, HTMLElement>;
  /** Liquids / Water -> Realtime PBR toggle (off by default). */
  waterPbrCheckbox: HTMLInputElement;
}

function buildFilterPanel(
  root: HTMLElement,
  screenEffects: readonly PostEffectInfo[],
  surfaceEffects: readonly PostEffectInfo[],
): PanelRefs {
  root.replaceChildren();

  // Header
  const header = document.createElement('div');
  header.className = 'fx-panel-header';
  const title = document.createElement('span');
  title.className = 'fx-panel-title';
  title.textContent = 'Graphical Filters';
  const actions = document.createElement('div');
  actions.className = 'fx-panel-actions';
  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.id = 'fx-reset-btn';
  resetBtn.className = 'fx-btn fx-btn-reset';
  resetBtn.textContent = 'reset all';
  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.id = 'fx-close-btn';
  closeBtn.className = 'fx-btn fx-btn-close';
  closeBtn.textContent = '\u00d7';
  closeBtn.setAttribute('aria-label', 'Close filter panel');
  actions.append(resetBtn, closeBtn);
  header.append(title, actions);
  root.appendChild(header);

  // Section 1: Whole-Screen Post-Processing
  const screenSection = document.createElement('section');
  screenSection.className = 'fx-section';
  screenSection.dataset.fxSection = 'screen';
  const screenHeader = document.createElement('div');
  screenHeader.className = 'fx-section-header';
  const screenTitle = document.createElement('span');
  screenTitle.className = 'fx-section-title';
  screenTitle.textContent = 'Screen Effect';
  const screenHint = document.createElement('span');
  screenHint.className = 'fx-section-hint';
  screenHint.textContent = 'whole viewport';
  screenHeader.append(screenTitle, screenHint);

  const screenRow = document.createElement('div');
  screenRow.className = 'fx-row';
  screenRow.dataset.fxTarget = 'screen';
  const screenLabel = document.createElement('label');
  screenLabel.className = 'fx-label';
  screenLabel.htmlFor = 'fx-select-screen';
  screenLabel.textContent = 'Display';
  const screenControls = document.createElement('div');
  screenControls.className = 'fx-controls';
  const screenSelect = document.createElement('select');
  screenSelect.id = 'fx-select-screen';
  screenSelect.className = 'fx-select';
  populateSelect(screenSelect, screenEffects);
  screenControls.appendChild(screenSelect);
  screenRow.append(screenLabel, screenControls);
  screenSection.append(screenHeader, screenRow);
  root.appendChild(screenSection);

  // Section 2: Per-Object / Surface Effects
  const objSection = document.createElement('section');
  objSection.className = 'fx-section';
  objSection.dataset.fxSection = 'objects';
  const objHeader = document.createElement('div');
  objHeader.className = 'fx-section-header';
  const objTitle = document.createElement('span');
  objTitle.className = 'fx-section-title';
  objTitle.textContent = 'Per-Object / Surface Effects';
  const objHint = document.createElement('span');
  objHint.className = 'fx-section-hint';
  objHint.textContent = 'by draw category';
  objHeader.append(objTitle, objHint);

  // "All Surfaces" preset row
  const allRow = document.createElement('div');
  allRow.className = 'fx-row fx-row-preset';
  allRow.dataset.fxTarget = 'all';
  const allLabel = document.createElement('label');
  allLabel.className = 'fx-label';
  allLabel.htmlFor = 'fx-select-all';
  allLabel.textContent = 'All Surfaces';
  const allControls = document.createElement('div');
  allControls.className = 'fx-controls';
  const allSelect = document.createElement('select');
  allSelect.id = 'fx-select-all';
  allSelect.className = 'fx-select';
  populateSelect(allSelect, surfaceEffects, { includeMixedOption: true });
  allControls.appendChild(allSelect);
  allRow.append(allLabel, allControls);
  objSection.append(objHeader, allRow);

  // Grouped object category rows
  const catSelects = new Map<ObjectCategoryId, HTMLSelectElement>();
  const catRows = new Map<ObjectCategoryId, HTMLElement>();
  let waterPbrCheckbox!: HTMLInputElement;

  for (const grp of OBJECT_CATEGORY_GROUPS) {
    const groupEl = document.createElement('div');
    groupEl.className = 'fx-group';
    groupEl.dataset.fxGroup = grp.id;
    const groupLabel = document.createElement('div');
    groupLabel.className = 'fx-group-label';
    groupLabel.textContent = grp.label;
    groupEl.appendChild(groupLabel);

    for (const cat of OBJECT_CATEGORIES) {
      if (cat.group !== grp.id) continue;
      const row = document.createElement('div');
      row.className = 'fx-row';
      row.dataset.fxCategory = cat.id;

      const label = document.createElement('label');
      label.className = 'fx-label';
      label.htmlFor = `fx-cat-${cat.id}`;
      label.textContent = cat.label;

      const controls = document.createElement('div');
      controls.className = 'fx-controls';
      const select = document.createElement('select');
      select.id = `fx-cat-${cat.id}`;
      select.className = 'fx-select';
      select.dataset.fxCategory = cat.id;
      populateSelect(select, surfaceEffects);
      controls.appendChild(select);

      row.append(label, controls);
      groupEl.appendChild(row);
      catSelects.set(cat.id, select);
      catRows.set(cat.id, row);

      // Liquids / Water gets an extra opt-in: realtime PBR shading on nukage,
      // water, lava, blood & slime (off = classic flat animated texture).
      if (cat.id === 'liquids') {
        const extras = document.createElement('div');
        extras.className = 'fx-row-extras';
        extras.dataset.fxCategoryExtras = 'liquids';
        const toggleLabel = document.createElement('label');
        toggleLabel.className = 'fx-toggle';
        waterPbrCheckbox = document.createElement('input');
        waterPbrCheckbox.type = 'checkbox';
        waterPbrCheckbox.id = 'fx-water-pbr';
        const toggleText = document.createElement('span');
        toggleText.textContent = 'Realtime PBR';
        toggleLabel.append(waterPbrCheckbox, toggleText);
        const hint = document.createElement('span');
        hint.textContent = 'off = classic flat';
        extras.append(toggleLabel, hint);
        groupEl.appendChild(extras);
      }
    }

    objSection.appendChild(groupEl);
  }

  root.appendChild(objSection);

  return {
    root, resetBtn, closeBtn, screenSelect, screenRow, allSelect, allRow, catSelects, catRows, waterPbrCheckbox,
  };
}

export function wirePostProcessToolbar(canvas: HTMLCanvasElement, pp: PostProcessControl): void {
  const screenSel = document.querySelector<HTMLSelectElement>('#pp-screen');
  const surfaceSel = document.querySelector<HTMLSelectElement>('#pp')!;
  const filtersBtn = document.querySelector<HTMLButtonElement>('#filters-btn');
  const filtersBadge = document.querySelector<HTMLElement>('#filters-badge');
  const panelRoot = document.querySelector<HTMLElement>('#filter-panel');
  const srcEl = document.querySelector<HTMLAnchorElement>('#src')!;
  const authorEl = document.querySelector<HTMLAnchorElement>('#author')!;
  const licenseEl = document.querySelector<HTMLAnchorElement>('#license')!;

  const byName = new Map<string, PostEffectInfo>();
  for (const info of pp.effects) byName.set(info.name, info);

  const screenEffects = getScreenEffects(pp.effects);
  const surfaceEffects = getSurfaceEffects(pp.effects);

  if (screenSel) populateSelect(screenSel, screenEffects);
  populateSelect(surfaceSel, surfaceEffects, { includeMixedOption: true });

  const panel = panelRoot ? buildFilterPanel(panelRoot, screenEffects, surfaceEffects) : null;

  const isDockedInMobileSheet = (): boolean =>
    Boolean(panel && typeof panel.root.closest === 'function' && panel.root.closest('.mcfg-sheet'));

  const focusCanvasIfDesktop = (): void => {
    if (isDockedInMobileSheet()) return;
    canvas.focus();
  };

  function showMeta(name: string): void {
    const info = byName.get(name);
    const authorHref = info?.authorUrl ?? (info?.author ? '#' : undefined);
    const licenseHref = info?.licenseUrl ?? (info?.license ? '#' : undefined);
    setLink(srcEl, info?.src, 'src');
    setLink(authorEl, authorHref, info?.author ?? '');
    setLink(licenseEl, licenseHref, info?.license ?? '');
    const sep = document.querySelector<HTMLElement>('#info-sep');
    if (sep) sep.hidden = !(info?.src || authorHref || licenseHref);
  }

  function setSelectValue(sel: HTMLSelectElement | null, value: string): void {
    if (!sel) return;
    // Allow hidden effects loaded via ?pp=<hidden> without crashing or dropping selection.
    if (!Array.from(sel.options).some((o) => o.value === value)) {
      const hiddenOpt = document.createElement('option');
      hiddenOpt.value = value;
      hiddenOpt.textContent = value;
      hiddenOpt.hidden = true;
      sel.appendChild(hiddenOpt);
    }
    sel.value = value;
  }

  function syncUrl(cfg: FilterConfig, waterPbr: boolean): void {
    const q = writeFilterConfigToParams(new URLSearchParams(location.search), cfg, pp.effects);
    writeWaterPbrToParams(q, waterPbr);
    const qs = q.toString();
    history.replaceState(null, '', location.pathname + (qs ? `?${qs}` : '') + location.hash);
  }

  interface SyncOptions {
    /** Persist the screen + per-object filter config (user touched a filter control). */
    persistFilters?: boolean;
    /** Persist the Water/Liquid PBR state (user touched the toggle or Reset). */
    persistWaterPbr?: boolean;
    updateUrl?: boolean;
    notifyEditor?: boolean;
  }

  function syncUI(opts: SyncOptions = {}): void {
    const cfg = pp.getFilterConfig();
    const waterPbr = pp.isWaterPbrEnabled();
    const objSummary = summarizeObjectsFilter(cfg, pp.effects);
    const activeObjCount = countActiveObjectFilters(cfg);
    // Water PBR counts as one active per-object effect on the badge unless the
    // Liquids row already carries a filter.
    const badgeCount = activeObjCount + (waterPbr && cfg.objects.liquids === NONE_EFFECT ? 1 : 0);
    const anyActive = hasAnyActiveFilter(cfg) || waterPbr;

    setSelectValue(screenSel, cfg.screen);
    setSelectValue(surfaceSel, objSummary);

    if (panel) {
      setSelectValue(panel.screenSelect, cfg.screen);
      panel.screenRow.classList.toggle('is-active', cfg.screen !== NONE_EFFECT);

      setSelectValue(panel.allSelect, objSummary);
      panel.allRow.classList.toggle('is-active', objSummary !== NONE_EFFECT);

      for (const cat of OBJECT_CATEGORIES) {
        const val = cfg.objects[cat.id];
        setSelectValue(panel.catSelects.get(cat.id) ?? null, val);
        const rowActive = val !== NONE_EFFECT || (cat.id === 'liquids' && waterPbr);
        panel.catRows.get(cat.id)?.classList.toggle('is-active', rowActive);
      }

      panel.waterPbrCheckbox.checked = waterPbr;
      panel.resetBtn.disabled = !anyActive;
    }

    if (filtersBtn) {
      filtersBtn.classList.toggle('has-active', badgeCount > 0);
    }
    if (filtersBadge) {
      if (badgeCount > 0) {
        filtersBadge.textContent = String(badgeCount);
        filtersBadge.hidden = false;
      } else {
        filtersBadge.textContent = '0';
        filtersBadge.hidden = true;
      }
    }

    showMeta(pp.current());

    if (opts.persistFilters) saveFilterConfigPreference(cfg);
    if (opts.persistWaterPbr) saveWaterPbrPreference(waterPbr);
    if (opts.updateUrl) syncUrl(cfg, waterPbr);
    if (opts.notifyEditor) {
      window.dispatchEvent(new CustomEvent('pp-filter-change', { detail: { effect: pp.current() } }));
    }
    window.dispatchEvent(new CustomEvent('pp-ui-sync', {
      detail: { badgeCount, anyActive, effect: pp.current() },
    }));
  }

  // Initial load: URL params take precedence over saved localStorage preferences;
  // default is clean vanilla DOOM (all 'none', Water/Liquid Realtime PBR OFF —
  // ?waterPbr=1 or a saved preference can opt in). Nothing is written back here.
  pp.setFilterConfig(resolveInitialFilterConfig(location.search, pp.effects));
  pp.setWaterPbrEnabled(resolveInitialWaterPbrPreference(location.search));
  syncUI();

  // Render Pack transitions (e.g. entering "Retro PBR") flip Water/Liquid PBR
  // programmatically; keep the panel, badge and URL in sync. Persistence is NOT
  // done here: the startup restore of a saved/URL pack must not write anything,
  // and a user-picked pack persists its resulting water state in game.ts.
  pp.onWaterPbrChange?.(() => {
    syncUI({ updateUrl: true });
  });

  // ---- Toolbar handlers ---------------------------------------------------

  screenSel?.addEventListener('change', () => {
    pp.setScreenEffect(screenSel.value);
    syncUI({ persistFilters: true, updateUrl: true, notifyEditor: true });
    canvas.focus();
  });

  surfaceSel.addEventListener('change', () => {
    if (surfaceSel.value === CUSTOM_EFFECT) return;
    pp.setAllObjectEffects(surfaceSel.value);
    syncUI({ persistFilters: true, updateUrl: true, notifyEditor: true });
    canvas.focus();
  });

  // ---- Expanded Per-Object Panel handlers ---------------------------------

  function setPanelOpen(open: boolean): void {
    if (!panel || !filtersBtn) return;
    panel.root.hidden = !open;
    filtersBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
    filtersBtn.classList.toggle('is-open', open);
  }

  filtersBtn?.addEventListener('click', () => {
    if (!panel) return;
    setPanelOpen(panel.root.hidden);
  });

  if (panel) {
    panel.closeBtn.addEventListener('click', () => {
      setPanelOpen(false);
      canvas.focus();
    });

    panel.resetBtn.addEventListener('click', () => {
      pp.resetFilters();
      pp.setWaterPbrEnabled(false);
      // Reset is an explicit choice: persist the defaults so a refresh does not
      // resurrect the old filters or a saved Water PBR ON.
      syncUI({ persistFilters: true, persistWaterPbr: true, updateUrl: true, notifyEditor: true });
      focusCanvasIfDesktop();
    });

    panel.screenSelect.addEventListener('change', () => {
      pp.setScreenEffect(panel.screenSelect.value);
      syncUI({ persistFilters: true, updateUrl: true, notifyEditor: true });
      focusCanvasIfDesktop();
    });

    panel.allSelect.addEventListener('change', () => {
      if (panel.allSelect.value === CUSTOM_EFFECT) return;
      pp.setAllObjectEffects(panel.allSelect.value);
      syncUI({ persistFilters: true, updateUrl: true, notifyEditor: true });
      focusCanvasIfDesktop();
    });

    for (const cat of OBJECT_CATEGORIES) {
      const sel = panel.catSelects.get(cat.id)!;
      sel.addEventListener('change', () => {
        pp.setObjectEffect(cat.id, sel.value);
        syncUI({ persistFilters: true, updateUrl: true, notifyEditor: true });
        focusCanvasIfDesktop();
      });
    }

    panel.waterPbrCheckbox.addEventListener('change', () => {
      pp.setWaterPbrEnabled(panel.waterPbrCheckbox.checked);
      syncUI({ persistWaterPbr: true, updateUrl: true });
    });

    // Keep dropdown keyboard navigation isolated from DOOM gameplay controls;
    // Escape inside the panel closes it cleanly (desktop popover mode).
    panel.root.addEventListener('keydown', (e) => {
      if (isDockedInMobileSheet()) {
        if (e.code !== 'Escape') e.stopPropagation();
        return;
      }
      if (e.code === 'Escape') {
        setPanelOpen(false);
        canvas.focus();
      }
      e.stopPropagation();
    });

    // Clicking the canvas to play / lock pointer dismisses the floating desktop panel.
    canvas.addEventListener('mousedown', () => {
      if (!panel.root.hidden && !isDockedInMobileSheet()) setPanelOpen(false);
    });
  }

  // Prevent arrow/space/enter keys inside toolbar controls from leaking into game input.
  const toolbar = document.querySelector<HTMLElement>('#toolbar');
  toolbar?.addEventListener('keydown', (e) => {
    const t = e.target as HTMLElement | null;
    if (t && (t.tagName === 'SELECT' || t.tagName === 'BUTTON' || t.tagName === 'INPUT')) {
      e.stopPropagation();
    }
  });

  // ---- iMouse: device-pixel cursor + button, for mouse and touch alike ----
  canvas.style.touchAction = 'none';
  const dpr = (): number => Math.min(window.devicePixelRatio, 2);
  let down = false;
  const move = (e: PointerEvent): void => {
    const r = canvas.getBoundingClientRect();
    pp.setMouse((e.clientX - r.left) * dpr(), (e.clientY - r.top) * dpr(), down);
  };
  const release = (e: PointerEvent): void => { down = false; move(e); };
  canvas.addEventListener('pointermove', move);
  canvas.addEventListener('pointerdown', (e) => {
    down = true;
    try { canvas.setPointerCapture(e.pointerId); } catch { /* not capturable */ }
    move(e);
  });
  canvas.addEventListener('pointerup', release);
  canvas.addEventListener('pointercancel', release);
}
