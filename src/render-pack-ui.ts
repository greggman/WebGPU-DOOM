// Shared UI wiring for the extensible Render Pack selector across all 4 entry
// pages (index.html, index-webgl2.html, index-postprocess.html,
// index-postprocess-webgl2.html).
//
// - If a #render-pack <select> already exists in the page toolbar (post-process
//   pages), binds to it directly.
// - Otherwise, if the page has a #toolbar (index.html, index-webgl2.html),
//   inserts the same `.c-pack` toolbar markup the post-process pages ship, to
//   the left of the Controls ▾ button, so it takes part in the toolbar's flex
//   layout and never covers other toolbar controls.
// - Only when there is no #toolbar at all does it fall back to a compact,
//   self-styled floating HUD box (like controls-ui.ts' `.ctrl-floating`).
// - Dynamically updates options whenever new Render Packs are registered in
//   `packs.registry` (e.g. Retro PBR, Retro Upscaled PBR, Detailed Mesh Pack).
// - Restores the persisted Render Pack on load (explicit ?pack= still wins for
//   that page load) and persists the selection whenever the user picks a pack,
//   so it survives refreshes and return visits (see preferences.ts).
// - Never steals pointer lock or keyboard focus from gameplay.

import {
  RETRO_PACK_ID,
  type RenderPack,
  type RenderPackControl,
  type RenderPackState,
} from './render-packs.js';
import { loadWaterPbrPreference, resolveWaterPbrOverride } from './water-pbr.js';
import { AssetFetchGate, defaultAssetFetchGate } from './asset-fetch.js';
import {
  getDefaultPreferenceStorage,
  loadRenderPackPref,
  saveRenderPackPref,
  type PreferenceStorage,
} from './preferences.js';

/** Optional DOM injection for tests (defaults to the page's `document`). */
export interface RenderPackUIEnv {
  document?: Document;
  /** Asset-fetch gate consulted for the "rate limited" status (defaults to the page-wide gate). */
  assetGate?: AssetFetchGate;
  /** Preference storage for the saved Render Pack / Water PBR (defaults to the page's
   *  localStorage; pass null to disable persistence, e.g. in tests). */
  storage?: PreferenceStorage | null;
  /** Fired after the user picks a pack from the selector and it activated
   *  successfully (not for the startup restore or programmatic switches). */
  onUserSelect?: (packId: string) => void;
}

export const RATE_LIMITED_HINT = 'The server is rate limiting this visitor (HTTP 429); please try again in a minute.';

export function wireRenderPackSelector(
  canvas: HTMLCanvasElement,
  packs: RenderPackControl,
  onStatusMessage?: (msg: string) => void,
  env?: RenderPackUIEnv,
): HTMLSelectElement {
  const doc = env?.document ?? document;
  const assetGate = env?.assetGate ?? defaultAssetFetchGate;
  const storage = env?.storage === undefined ? getDefaultPreferenceStorage() : env.storage;
  let sel = doc.querySelector<HTMLSelectElement>('#render-pack');
  let statusEl = doc.querySelector<HTMLElement>('#render-pack-status');
  let container: HTMLElement | null = sel?.closest('.c-pack') ?? null;
  // Set only for the toolbar-less floating fallback, which paints its own box
  // colours; inside #toolbar the `#render-pack[data-state]` rules in style.css do.
  let floatingBox: HTMLElement | null = null;

  if (!sel) {
    sel = doc.createElement('select');
    sel.id = 'render-pack';
    sel.setAttribute('aria-label', 'Render Pack');

    statusEl = doc.createElement('span');
    statusEl.id = 'render-pack-status';
    statusEl.setAttribute('aria-live', 'polite');

    const toolbar = doc.querySelector<HTMLElement>('#toolbar');
    if (toolbar) {
      // Same markup as the static post-process toolbars, inserted just before
      // the Controls ▾ button (or at the end if the page has none). A fixed-
      // position box here used to sit exactly on top of Controls, making it
      // unclickable on index.html / index-webgl2.html.
      const wrap = doc.createElement('span');
      wrap.className = 'c-pack';
      wrap.appendChild(doc.createTextNode('render pack: '));
      wrap.appendChild(sel);
      wrap.appendChild(statusEl);
      toolbar.insertBefore(wrap, toolbar.querySelector('#controls-btn'));
      container = wrap;
    } else {
      const box = doc.createElement('div');
      box.id = 'render-pack-ui';
      box.style.cssText =
        'position:fixed;top:8px;right:8px;z-index:20;' +
        'display:inline-flex;align-items:center;gap:6px;' +
        'font:12px/1.3 monospace;color:#d8dce0;background:rgba(14,14,18,0.88);' +
        'border:1px solid #444;border-radius:5px;padding:4px 8px;' +
        'user-select:none;letter-spacing:0.01em;' +
        'transition:background 120ms,border-color 120ms;';
      // controls-ui.ts floats its own button at the same top-right corner when
      // there is no toolbar; stack below it instead of covering it.
      const floatingControls = doc.querySelector<HTMLElement>('#controls-btn.ctrl-floating');
      if (floatingControls) {
        box.style.top = `${Math.round(floatingControls.getBoundingClientRect().bottom) + 6}px`;
      }

      const label = doc.createElement('label');
      label.htmlFor = 'render-pack';
      label.textContent = 'Render Pack:';
      label.style.cssText = 'color:#aeb5bd;white-space:nowrap;';

      sel.style.cssText =
        'font:inherit;color:#fff;background:#24262b;border:1px solid #555;' +
        'border-radius:3px;padding:2px 6px;cursor:pointer;outline:none;';
      statusEl.style.cssText = 'font-size:11px;color:#9ecbff;white-space:nowrap;display:none;';

      box.appendChild(label);
      box.appendChild(sel);
      box.appendChild(statusEl);
      doc.body.appendChild(box);
      container = box;
      floatingBox = box;
    }
  }

  const populateOptions = (items: RenderPack[]): void => {
    const visible = items.filter((p) => !p.hidden);
    sel!.replaceChildren();
    for (const pack of visible) {
      const opt = doc.createElement('option');
      opt.value = pack.id;
      opt.textContent = pack.label;
      opt.title = pack.description;
      sel!.appendChild(opt);
    }
    const desired = packs.pendingId ?? packs.activeId;
    if (visible.some((p) => p.id === desired)) {
      sel!.value = desired;
    }
  };

  const applyState = (state: RenderPackState): void => {
    const displayId = state.pendingId ?? state.activeId;
    const hasOption = Array.from(sel!.options).some((o) => o.value === displayId);
    if (hasOption) sel!.value = displayId;

    sel!.dataset.state = state.status;
    sel!.dataset.pack = state.activeId;
    // A pack switch that failed while the edge is rate limiting us (asset-fetch breaker
    // open) is a transient, retryable condition — say so instead of a bare "Unavailable".
    const rateLimited = state.status === 'error' && assetGate.rateLimited;
    sel!.title = rateLimited && state.error ? `${state.error} — ${RATE_LIMITED_HINT}` : (state.error ?? state.activePack.description);

    if (statusEl) {
      if (state.status === 'loading') {
        statusEl.textContent = 'Loading...';
        statusEl.style.color = '#9ecbff';
        statusEl.style.display = '';
      } else if (state.status === 'error') {
        statusEl.textContent = rateLimited ? 'Rate limited' : 'Unavailable';
        statusEl.style.color = '#ff8b8b';
        statusEl.style.display = '';
      } else {
        statusEl.textContent = '';
        statusEl.style.display = 'none';
      }
    }

    if (floatingBox) {
      if (state.status === 'loading') {
        floatingBox.style.background = 'rgba(25,35,62,0.92)';
        floatingBox.style.borderColor = '#58a6ff';
      } else if (state.status === 'error') {
        floatingBox.style.background = 'rgba(85,24,24,0.92)';
        floatingBox.style.borderColor = '#f85149';
      } else if (state.activeId !== RETRO_PACK_ID) {
        floatingBox.style.background = 'rgba(18,62,36,0.92)';
        floatingBox.style.borderColor = '#3fb950';
      } else {
        floatingBox.style.background = 'rgba(14,14,18,0.88)';
        floatingBox.style.borderColor = '#444';
      }
    }
  };

  populateOptions(packs.registry.list({ includeHidden: true }));
  packs.registry.onChange(populateOptions);
  packs.onChange(applyState);
  applyState({
    activeId: packs.activeId,
    activePack: packs.activePack,
    pendingId: packs.pendingId,
    status: packs.status,
    error: packs.error,
  });

  // Prevent canvas mousedown / pointer-lock / keyboard handlers from firing while using the selector.
  const stopHost = container ?? sel;
  stopHost.addEventListener('mousedown', (e) => e.stopPropagation());
  stopHost.addEventListener('pointerdown', (e) => e.stopPropagation());
  stopHost.addEventListener('click', (e) => e.stopPropagation());
  const isDockedInMobileSheet = (): boolean =>
    typeof sel!.closest === 'function' && Boolean(sel!.closest('.mcfg-sheet'));

  sel.addEventListener('keydown', (e) => {
    if (isDockedInMobileSheet()) {
      if (e.key !== 'Escape') e.stopPropagation();
      return;
    }
    e.stopPropagation();
    if (e.key === 'Escape') {
      sel!.blur();
      canvas.focus();
    }
  });

  sel.addEventListener('change', () => {
    const chosen = sel!.value;
    if (!isDockedInMobileSheet()) {
      sel!.blur();
      canvas.focus();
    }
    // A deliberate pack change always gets one fresh network attempt, even while the
    // breaker is still open from an earlier rate-limited switch (one request, not 1,700).
    assetGate.reset();
    void packs.select(chosen).then((ok) => {
      if (ok) {
        onStatusMessage?.(`RENDER PACK: ${packs.activePack.label.toUpperCase()}`);
        // An explicit choice is a preference: remember it for the next visit.
        saveRenderPackPref(packs.activeId, storage);
        env?.onUserSelect?.(packs.activeId);
        const q = new URLSearchParams(location.search);
        q.delete('hd');
        q.delete('upscaled');
        if (packs.activeId === RETRO_PACK_ID) q.delete('pack');
        else q.set('pack', packs.activeId);
        const qs = q.toString();
        history.replaceState(null, '', qs ? `?${qs}` : location.pathname);
      } else {
        onStatusMessage?.(assetGate.rateLimited ? 'RENDER PACK RATE LIMITED - RETRY SHORTLY' : 'RENDER PACK UNAVAILABLE');
      }
    });
  });

  // Startup: explicit ?pack= (or legacy ?hd=) > saved preference > Retro. A saved
  // id that this build does not register falls back to Retro without an error,
  // and nothing is written back here — only a user pick persists.
  const initialId = packs.registry.resolveInitialPackId(location.search, RETRO_PACK_ID, loadRenderPackPref(storage));
  if (initialId !== packs.activeId) {
    // Water/Liquid PBR follows the same precedence (?waterPbr= > saved state >
    // the pack's default), so a manual OFF inside a PBR pack is restored as-is.
    const waterOverride = resolveWaterPbrOverride(location.search, loadWaterPbrPreference(storage));
    void packs.select(initialId, waterOverride !== null ? { waterPbrOverride: waterOverride } : undefined);
  }

  return sel;
}
