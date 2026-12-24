// Lightweight, DOM-safe GPU renderer feature detection, backend resolution,
// toolbar/recovery UI wiring, and refresh-on-change persistence.
//
// Imported by the tiny ESM bootstrapper (src/main.ts) BEFORE any WebGPU or
// WebGL2 backend code is dynamically loaded, keeping initial load tiny and
// ensuring unused backend bundles are never fetched.

import {
  DEFAULT_RENDERER_MODE,
  getDefaultPreferenceStorage,
  loadRendererModePref,
  parseRendererMode,
  saveRendererModePref,
  type PreferenceReader,
  type PreferenceStorage,
  type RendererMode,
} from './preferences.js';

export type ActiveBackend = 'webgpu' | 'webgl';

export type RendererUnavailableReason =
  | 'webgpu-unavailable'
  | 'webgl-unavailable'
  | 'none-available';

export interface RendererCapabilities {
  /** True/false when probed; null when probing was skipped (not needed for this mode). */
  webgpu: boolean | null;
  /** True/false when probed; null when probing was skipped (not needed for this mode). */
  webgl2: boolean | null;
}

export interface RendererResolution {
  /** Requested mode for this page load (URL ?renderer= override or saved preference). */
  mode: RendererMode;
  /** True when `mode` came from `?renderer=` rather than localStorage/default. */
  fromUrl: boolean;
  /** Resolved GPU backend to dynamically import, or null if unavailable. */
  backend: ActiveBackend | null;
  /** Populated when `backend === null`. */
  unavailableReason: RendererUnavailableReason | null;
  /** Feature-probe results performed during resolution. */
  capabilities: RendererCapabilities;
}

export interface RendererController {
  getMode(): RendererMode;
  getActiveBackend(): ActiveBackend;
  isFromUrl(): boolean;
  setMode(mode: RendererMode): boolean;
  resetToAuto(): Promise<{ reloaded: boolean; nextBackend: ActiveBackend | null }>;
}

/** Injectable feature-probe environment for headless Node unit tests. */
export interface RendererProbeEnv {
  navigator?: { gpu?: { requestAdapter?: () => Promise<unknown> } } | undefined;
  WebGL2RenderingContext?: unknown;
  createCanvas?: () => { getContext(id: string, attrs?: unknown): unknown } | null;
  probeWebGPU?: () => Promise<boolean>;
  probeWebGL2?: () => boolean;
}

export interface RendererSelectEnv extends RendererProbeEnv {
  storage?: PreferenceReader | null;
}

export interface RendererLocationLike {
  pathname: string;
  search: string;
  hash: string;
  reload(): void;
  replace(url: string): void;
}

export interface RendererHistoryLike {
  replaceState(data: unknown, unused: string, url?: string | URL | null): void;
}

export interface RendererReloadEnv {
  storage?: PreferenceStorage | null;
  location?: RendererLocationLike;
  history?: RendererHistoryLike;
}

export interface RendererUIEnv extends RendererReloadEnv {
  document?: Document;
  canvas?: HTMLCanvasElement | null;
}

export interface RendererSelectorHandle {
  readonly select: HTMLSelectElement | null;
  sync(mode: RendererMode, activeBackend: ActiveBackend | null): void;
  destroy(): void;
}

export const SHADER_DOC_URLS: Readonly<Record<ActiveBackend, { href: string; title: string }>> = Object.freeze({
  webgpu: {
    href: 'https://github.com/greggman/WebGPU-DOOM/blob/main/docs/post-process-wgsl.md',
    title: 'Shader inputs & docs (WGSL)',
  },
  webgl: {
    href: 'https://github.com/greggman/WebGPU-DOOM/blob/main/docs/post-process-glsl.md',
    title: 'Shader inputs & docs (GLSL)',
  },
});

// ---- Real feature probes ---------------------------------------------------

/**
 * Real WebGPU capability probe: verifies `navigator.gpu` exists AND
 * `await navigator.gpu.requestAdapter()` resolves to a non-null adapter.
 * Swallows thrown errors cleanly so browsers exposing `navigator.gpu` without
 * a working adapter automatically fall back to WebGL2 in Auto mode.
 */
export async function probeWebGPU(env?: RendererProbeEnv): Promise<boolean> {
  if (env?.probeWebGPU) return env.probeWebGPU();
  const nav = env && 'navigator' in env
    ? env.navigator
    : (typeof navigator !== 'undefined' ? (navigator as unknown as RendererProbeEnv['navigator']) : undefined);
  const gpu = nav?.gpu;
  if (!gpu || typeof gpu.requestAdapter !== 'function') return false;
  try {
    const adapter = await gpu.requestAdapter();
    return Boolean(adapter);
  } catch {
    return false;
  }
}

/**
 * Real WebGL2 capability probe: checks `WebGL2RenderingContext` and requests a
 * WebGL2 context on a throwaway offscreen `<canvas>` (never touching `#screen`,
 * which would permanently lock `#screen`'s context type before backend init).
 */
export function probeWebGL2(env?: RendererProbeEnv): boolean {
  if (env?.probeWebGL2) return env.probeWebGL2();
  const ctor = env && 'WebGL2RenderingContext' in env
    ? env.WebGL2RenderingContext
    : (globalThis as { WebGL2RenderingContext?: unknown }).WebGL2RenderingContext;
  if (typeof ctor === 'undefined') return false;
  try {
    const canvas = env?.createCanvas
      ? env.createCanvas()
      : (typeof document !== 'undefined' ? document.createElement('canvas') : null);
    if (!canvas || typeof canvas.getContext !== 'function') return false;
    const gl = canvas.getContext('webgl2', { antialias: false, alpha: false }) as
      | { getExtension?: (name: string) => { loseContext?: () => void } | null }
      | null;
    if (!gl) return false;
    try {
      gl.getExtension?.('WEBGL_lose_context')?.loseContext?.();
    } catch {
      /* releasing probe context is best-effort */
    }
    return true;
  } catch {
    return false;
  }
}

/** True when a thrown WebGPU boot error indicates unavailable WebGPU (vs. a real bug). */
export function isWebGPUUnavailable(err: unknown, env?: RendererProbeEnv): boolean {
  const nav = env && 'navigator' in env
    ? env.navigator
    : (typeof navigator !== 'undefined' ? (navigator as unknown as RendererProbeEnv['navigator']) : undefined);
  return !nav?.gpu || /webgpu|adapter|requestdevice|gpuadapter/i.test(String(err));
}

/** True when a thrown WebGL2 boot error indicates unavailable WebGL2. */
export function isWebGL2Unavailable(err: unknown): boolean {
  return /webgl2?\s+not\s+available|webgl2?\s+context/i.test(String(err));
}

// ---- URL parsing & resolution ----------------------------------------------

/** Parse `?renderer=auto|webgpu|webgl` from a query string (null if absent or invalid). */
export function parseRendererModeFromSearch(search: string): RendererMode | null {
  try {
    const raw = new URLSearchParams(search).get('renderer');
    return parseRendererMode(raw);
  } catch {
    return null;
  }
}

/**
 * Precedence on page load: explicit `?renderer=` query parameter > saved
 * localStorage preference > `'auto'`. Never writes back to storage.
 */
export function resolveInitialRendererMode(
  search: string,
  storage: PreferenceReader | null = getDefaultPreferenceStorage(),
): { mode: RendererMode; fromUrl: boolean } {
  const fromSearch = parseRendererModeFromSearch(search);
  if (fromSearch !== null) return { mode: fromSearch, fromUrl: true };
  return { mode: loadRendererModePref(storage), fromUrl: false };
}

/**
 * Resolve which GPU backend to dynamically import for this page load.
 * Probes lazily so we avoid creating an unnecessary WebGL2 context when
 * WebGPU succeeds (and avoid touching `navigator.gpu` when forcing WebGL).
 */
export async function resolveRendererBackend(
  search: string,
  env?: RendererSelectEnv,
): Promise<RendererResolution> {
  const storage = env && 'storage' in env ? env.storage : getDefaultPreferenceStorage();
  const { mode, fromUrl } = resolveInitialRendererMode(search, storage);

  if (mode === 'webgpu') {
    const webgpu = await probeWebGPU(env);
    if (webgpu) {
      return {
        mode,
        fromUrl,
        backend: 'webgpu',
        unavailableReason: null,
        capabilities: { webgpu: true, webgl2: null },
      };
    }
    const webgl2 = probeWebGL2(env);
    return {
      mode,
      fromUrl,
      backend: null,
      unavailableReason: 'webgpu-unavailable',
      capabilities: { webgpu: false, webgl2 },
    };
  }

  if (mode === 'webgl') {
    const webgl2 = probeWebGL2(env);
    if (webgl2) {
      return {
        mode,
        fromUrl,
        backend: 'webgl',
        unavailableReason: null,
        capabilities: { webgpu: null, webgl2: true },
      };
    }
    const webgpu = await probeWebGPU(env);
    return {
      mode,
      fromUrl,
      backend: null,
      unavailableReason: 'webgl-unavailable',
      capabilities: { webgpu, webgl2: false },
    };
  }

  // mode === 'auto'
  const webgpu = await probeWebGPU(env);
  if (webgpu) {
    return {
      mode,
      fromUrl,
      backend: 'webgpu',
      unavailableReason: null,
      capabilities: { webgpu: true, webgl2: null },
    };
  }
  const webgl2 = probeWebGL2(env);
  if (webgl2) {
    return {
      mode,
      fromUrl,
      backend: 'webgl',
      unavailableReason: null,
      capabilities: { webgpu: false, webgl2: true },
    };
  }
  return {
    mode,
    fromUrl,
    backend: null,
    unavailableReason: 'none-available',
    capabilities: { webgpu: false, webgl2: false },
  };
}

// ---- Persistence + refresh helpers -----------------------------------------

/**
 * Return the current URL with any `?renderer=` query parameter removed, or null
 * if `?renderer=` is not present.
 */
export function buildUrlWithoutRendererParam(
  loc: Pick<RendererLocationLike, 'pathname' | 'search' | 'hash'>,
): string | null {
  const params = new URLSearchParams(loc.search);
  if (!params.has('renderer')) return null;
  params.delete('renderer');
  const qs = params.toString();
  return `${loc.pathname}${qs ? `?${qs}` : ''}${loc.hash}`;
}

function buildUrlWithRendererParam(
  loc: Pick<RendererLocationLike, 'pathname' | 'search' | 'hash'>,
  mode: RendererMode,
): string {
  const params = new URLSearchParams(loc.search);
  if (mode === DEFAULT_RENDERER_MODE) params.delete('renderer');
  else params.set('renderer', mode);
  const qs = params.toString();
  return `${loc.pathname}${qs ? `?${qs}` : ''}${loc.hash}`;
}

/**
 * Persist a user-selected Renderer mode to localStorage, strip any conflicting
 * `?renderer=` query param from the URL, and reload so the bootstrapper imports
 * ONLY the chosen backend chunk. If localStorage is blocked, gracefully falls
 * back to carrying `?renderer=` in the replacement URL so switching still works.
 */
export function applyRendererModeChange(
  nextMode: RendererMode,
  env?: RendererReloadEnv,
): boolean {
  const clean = parseRendererMode(nextMode);
  if (clean === null) return false;

  const storage = env && 'storage' in env ? env.storage : getDefaultPreferenceStorage();
  const loc = env?.location ?? (typeof location !== 'undefined' ? location : undefined);
  const persisted = saveRendererModePref(clean, storage);

  if (loc) {
    if (!persisted) {
      // Storage blocked (e.g. sandboxed iframe): preserve the user's explicit
      // choice across reload via URL query parameter.
      loc.replace(buildUrlWithRendererParam(loc, clean));
      return true;
    }
    const withoutParam = buildUrlWithoutRendererParam(loc);
    if (withoutParam !== null) {
      loc.replace(withoutParam);
    } else {
      loc.reload();
    }
  }
  return true;
}

/**
 * Reset Renderer mode back to `'auto'` (persisted to localStorage and clearing
 * any `?renderer=` query param). Probes what `'auto'` resolves to and reloads
 * ONLY if the resolved backend differs from `activeBackend`.
 */
export async function resetRendererToAuto(
  activeBackend: ActiveBackend,
  env?: RendererSelectEnv & RendererReloadEnv,
): Promise<{ reloaded: boolean; nextBackend: ActiveBackend | null }> {
  const storage = env && 'storage' in env ? env.storage : getDefaultPreferenceStorage();
  const loc = env?.location ?? (typeof location !== 'undefined' ? location : undefined);
  const hist = env?.history ?? (typeof history !== 'undefined' ? history : undefined);

  saveRendererModePref(DEFAULT_RENDERER_MODE, storage);

  const webgpu = await probeWebGPU(env);
  const nextBackend: ActiveBackend | null = webgpu
    ? 'webgpu'
    : (probeWebGL2(env) ? 'webgl' : null);

  if (nextBackend !== null && nextBackend !== activeBackend) {
    if (loc) {
      const withoutParam = buildUrlWithoutRendererParam(loc);
      if (withoutParam !== null) loc.replace(withoutParam);
      else loc.reload();
    }
    return { reloaded: true, nextBackend };
  }

  // Same backend remains active — strip any stale ?renderer= without reloading.
  if (loc && hist) {
    const withoutParam = buildUrlWithoutRendererParam(loc);
    if (withoutParam !== null) {
      try {
        hist.replaceState(null, '', withoutParam);
      } catch {
        /* ignore SecurityError on opaque origins */
      }
    }
  }
  return { reloaded: false, nextBackend };
}

// ---- Labels & Toolbar UI ---------------------------------------------------

export function backendDisplayName(backend: ActiveBackend): string {
  return backend === 'webgpu' ? 'WebGPU' : 'WebGL';
}

export function formatRendererOptionLabel(
  optionMode: RendererMode,
  activeBackend: ActiveBackend | null,
): string {
  if (optionMode === 'webgpu') return 'WebGPU';
  if (optionMode === 'webgl') return 'WebGL';
  return activeBackend ? `Auto (${backendDisplayName(activeBackend)})` : 'Auto';
}

export function updateRendererSelectOptions(
  select: HTMLSelectElement,
  mode: RendererMode,
  activeBackend: ActiveBackend | null,
  doc: Document = document,
): void {
  const modes: readonly RendererMode[] = ['auto', 'webgpu', 'webgl'];
  if (select.options.length !== modes.length) {
    select.replaceChildren();
    for (const m of modes) {
      const opt = doc.createElement('option');
      opt.value = m;
      opt.textContent = formatRendererOptionLabel(m, activeBackend);
      select.appendChild(opt);
    }
  } else {
    for (let i = 0; i < modes.length; i++) {
      const opt = select.options[i];
      opt.value = modes[i];
      opt.textContent = formatRendererOptionLabel(modes[i], activeBackend);
    }
  }
  select.value = mode;
  select.dataset.mode = mode;
  if (activeBackend) select.dataset.backend = activeBackend;
  else delete select.dataset.backend;
  const activeDesc = activeBackend ? backendDisplayName(activeBackend) : 'unavailable';
  const modeDesc = mode === 'auto' ? 'auto-detected' : 'manually selected';
  select.title = `Active renderer: ${activeDesc} (${modeDesc}). Changing reloads the page.`;
}

export function syncPageBackendMetadata(
  activeBackend: ActiveBackend | null,
  doc: Document = document,
): void {
  if (!activeBackend) return;
  doc.title = activeBackend === 'webgpu' ? 'WebGPU Doom' : 'WebGL2 Doom';
  const helpEl = doc.querySelector<HTMLAnchorElement>('#help');
  if (helpEl) {
    const info = SHADER_DOC_URLS[activeBackend];
    helpEl.href = info.href;
    helpEl.title = info.title;
  }
}

export function wireRendererSelector(
  resolution: Pick<RendererResolution, 'mode' | 'backend'>,
  onSelectMode: (mode: RendererMode) => void,
  env?: RendererUIEnv,
): RendererSelectorHandle {
  const doc = env?.document ?? document;
  const select = doc.querySelector<HTMLSelectElement>('#renderer-select');
  const container = select?.closest<HTMLElement>('.c-renderer') ?? select;
  const canvas = env?.canvas ?? doc.querySelector<HTMLCanvasElement>('#screen');

  const sync = (mode: RendererMode, activeBackend: ActiveBackend | null): void => {
    if (select) updateRendererSelectOptions(select, mode, activeBackend, doc);
    syncPageBackendMetadata(activeBackend, doc);
  };

  sync(resolution.mode, resolution.backend);

  const stopEvent = (e: Event): void => e.stopPropagation();
  const onKeyDown = (e: KeyboardEvent): void => {
    e.stopPropagation();
    if (e.key === 'Escape') {
      select?.blur();
      canvas?.focus();
    }
  };
  const onChange = (): void => {
    if (!select) return;
    const chosen = parseRendererMode(select.value);
    if (!chosen) return;
    select.blur();
    onSelectMode(chosen);
  };

  if (container) {
    container.addEventListener('mousedown', stopEvent);
    container.addEventListener('pointerdown', stopEvent);
    container.addEventListener('click', stopEvent);
  }
  if (select) {
    select.addEventListener('keydown', onKeyDown);
    select.addEventListener('change', onChange);
  }

  return {
    select,
    sync,
    destroy(): void {
      if (container) {
        container.removeEventListener('mousedown', stopEvent);
        container.removeEventListener('pointerdown', stopEvent);
        container.removeEventListener('click', stopEvent);
      }
      if (select) {
        select.removeEventListener('keydown', onKeyDown);
        select.removeEventListener('change', onChange);
      }
    },
  };
}

// ---- Safe DOM Recovery / Error Banners (zero innerHTML) --------------------

/**
 * Display a clean, interactive recovery overlay inside `#stage` (keeping
 * `#toolbar` visible and functional) when the requested renderer — or all
 * renderers — cannot be initialized. Built strictly with safe DOM APIs.
 */
export function showRendererUnavailable(
  resolution: RendererResolution,
  env?: RendererUIEnv,
): HTMLElement {
  const doc = env?.document ?? document;
  doc.body?.classList?.add('renderer-unavailable');
  const host = doc.querySelector<HTMLElement>('#stage') ?? doc.body;
  const existing = doc.querySelector<HTMLElement>('#renderer-unavailable');
  if (existing && existing.parentNode) existing.parentNode.removeChild(existing);

  const overlay = doc.createElement('div');
  overlay.id = 'renderer-unavailable';
  overlay.className = 'renderer-fallback';
  overlay.setAttribute('role', 'alert');

  const card = doc.createElement('div');
  card.className = 'renderer-fallback-card';

  const heading = doc.createElement('h1');
  heading.className = 'renderer-fallback-title';

  const body = doc.createElement('p');
  body.className = 'renderer-fallback-msg';

  const actions = doc.createElement('div');
  actions.className = 'renderer-fallback-actions';

  const makeActionButton = (
    id: string,
    label: string,
    primary: boolean,
    onClick: () => void,
  ): HTMLButtonElement => {
    const btn = doc.createElement('button');
    btn.type = 'button';
    btn.id = id;
    btn.className = primary ? 'renderer-fallback-btn is-primary' : 'renderer-fallback-btn';
    btn.textContent = label;
    btn.addEventListener('click', onClick);
    return btn;
  };

  const reason = resolution.unavailableReason ?? 'none-available';

  if (reason === 'webgpu-unavailable') {
    heading.textContent = "WebGPU isn't available";
    body.textContent = resolution.capabilities.webgl2
      ? "WebGPU was requested, but this browser or device couldn't provide a WebGPU adapter. WebGL2 is available instead."
      : "WebGPU was requested, but this browser or device couldn't provide a WebGPU adapter.";
    actions.appendChild(
      makeActionButton('renderer-fallback-webgl', 'Switch to WebGL', true, () => {
        applyRendererModeChange('webgl', env);
      }),
    );
    actions.appendChild(
      makeActionButton('renderer-fallback-auto', 'Use Auto', false, () => {
        applyRendererModeChange('auto', env);
      }),
    );
  } else if (reason === 'webgl-unavailable') {
    heading.textContent = "WebGL2 isn't available";
    body.textContent = resolution.capabilities.webgpu
      ? "WebGL was requested, but this browser or device couldn't create a WebGL2 context. WebGPU is available instead."
      : "WebGL was requested, but this browser or device couldn't create a WebGL2 context.";
    actions.appendChild(
      makeActionButton('renderer-fallback-webgpu', 'Switch to WebGPU', true, () => {
        applyRendererModeChange('webgpu', env);
      }),
    );
    actions.appendChild(
      makeActionButton('renderer-fallback-auto', 'Use Auto', false, () => {
        applyRendererModeChange('auto', env);
      }),
    );
  } else {
    heading.textContent = "WebGPU & WebGL2 aren't available";
    body.textContent =
      'This game requires WebGPU or WebGL2, but neither could be initialized on this browser or device. ' +
      'Try enabling hardware acceleration or updating your browser.';
    actions.appendChild(
      makeActionButton('renderer-fallback-retry', 'Retry', true, () => {
        const loc = env?.location ?? (typeof location !== 'undefined' ? location : undefined);
        loc?.reload();
      }),
    );
  }

  card.appendChild(heading);
  card.appendChild(body);
  card.appendChild(actions);
  overlay.appendChild(card);
  host.appendChild(overlay);
  return overlay;
}

/** Safe DOM display for unexpected fatal boot errors (no innerHTML). */
export function showBootError(err: unknown, env?: { document?: Document }): HTMLElement {
  const doc = env?.document ?? document;
  const pre = doc.createElement('pre');
  pre.id = 'boot-error';
  pre.className = 'renderer-boot-error';
  const stack = err instanceof Error && err.stack ? `\n\n${err.stack}` : '';
  pre.textContent = `${String(err)}${stack}`;
  const host = doc.querySelector<HTMLElement>('#stage') ?? doc.body;
  host.replaceChildren(pre);
  return pre;
}
