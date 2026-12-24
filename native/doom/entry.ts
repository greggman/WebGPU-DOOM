// Native Porffor + Gecko zero-JS WebGPU-only bootstrapper for the unified
// `index.html` entry point (`about:webgpu-doom`).
//
// Imports ONLY `bootWebGPU` from `src/doom-webgpu.ts` so dead WebGL2 backend
// code (`src/doom-webgl2.ts`, `src/webgl2/*`) is never bundled into
// `libwebgpu_doom_porf.a`, while preserving 100% unchanged `src/` TypeScript
// parity for both web and native builds.

import { bootWebGPU } from '../../src/doom-webgpu.js';
import type { RendererMode } from '../../src/preferences.js';
import {
  showBootError,
  wireRendererSelector,
  type RendererController,
} from '../../src/renderer-select.js';

function markWebGLOptionUnavailable(select: HTMLSelectElement | null): void {
  if (!select) return;
  const opts = select.options;
  for (let i = 0; i < opts.length; i++) {
    const opt = opts[i];
    if (opt && opt.value === 'webgl') {
      opt.disabled = true;
      opt.textContent = 'WebGL (native: WebGPU only)';
    }
  }
}

async function main(): Promise<void> {
  let currentMode: RendererMode = 'auto';

  const syncAllSelectors = (): void => {
    selectorUi.sync(currentMode, 'webgpu');
    markWebGLOptionUnavailable(selectorUi.select);
    const ctrlSelect = document.querySelector<HTMLSelectElement>('#ctrl-renderer');
    if (ctrlSelect) {
      ctrlSelect.value = currentMode;
      ctrlSelect.dataset.mode = currentMode;
      ctrlSelect.dataset.backend = 'webgpu';
      markWebGLOptionUnavailable(ctrlSelect);
    }
  };

  const setNativeMode = (nextMode: RendererMode): boolean => {
    if (nextMode === 'webgl') {
      console.warn('[webgpu-doom-native] WebGL2 backend is not bundled in native WebGPU-only build; staying on Metal WebGPU.');
      syncAllSelectors();
      return false;
    }
    currentMode = nextMode;
    syncAllSelectors();
    return true;
  };

  const selectorUi = wireRendererSelector(
    { mode: currentMode, backend: 'webgpu' },
    setNativeMode,
  );
  markWebGLOptionUnavailable(selectorUi.select);

  // Controls -> Graphics creates `#ctrl-renderer` during `bootWebGPU()`; disable
  // its WebGL option on first open so users see native WebGPU-only status clearly.
  const controlsBtn = document.querySelector<HTMLButtonElement>('#controls-btn');
  controlsBtn?.addEventListener('click', () => {
    markWebGLOptionUnavailable(document.querySelector<HTMLSelectElement>('#ctrl-renderer'));
  });

  const controller: RendererController = {
    getMode: () => currentMode,
    getActiveBackend: () => 'webgpu',
    isFromUrl: () => false,
    setMode: setNativeMode,
    resetToAuto: async () => {
      currentMode = 'auto';
      syncAllSelectors();
      return { reloaded: false, nextBackend: 'webgpu' };
    },
  };

  await bootWebGPU(controller);
  markWebGLOptionUnavailable(document.querySelector<HTMLSelectElement>('#ctrl-renderer'));
}

main().catch((err) => {
  showBootError(err);
  console.error(err);
});
