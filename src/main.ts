// Tiny ESM bootstrapper for the unified index.html entry point.
//
// Does NOT statically import either the WebGPU or WebGL2 backend! Probes real
// browser capabilities against the persisted Renderer preference (Auto / WebGPU
// / WebGL, with ?renderer= URL override) and dynamically `await import(...)`s
// ONLY the selected backend chunk.

import { DEFAULT_RENDERER_MODE, type RendererMode } from './preferences.js';
import {
  applyRendererModeChange,
  isWebGL2Unavailable,
  isWebGPUUnavailable,
  probeWebGL2,
  probeWebGPU,
  resetRendererToAuto,
  resolveRendererBackend,
  showBootError,
  showRendererUnavailable,
  wireRendererSelector,
  type ActiveBackend,
  type RendererController,
} from './renderer-select.js';

async function main(): Promise<void> {
  const resolution = await resolveRendererBackend(location.search);

  let currentMode: RendererMode = resolution.mode;
  let activeBackend: ActiveBackend | null = resolution.backend;
  let fromUrl = resolution.fromUrl;

  const selectorUi = wireRendererSelector(resolution, (nextMode) => {
    applyRendererModeChange(nextMode);
  });

  if (!activeBackend) {
    showRendererUnavailable(resolution);
    return;
  }

  const controller: RendererController = {
    getMode: () => currentMode,
    getActiveBackend: () => activeBackend!,
    isFromUrl: () => fromUrl,
    setMode: (nextMode) => applyRendererModeChange(nextMode),
    resetToAuto: async () => {
      const result = await resetRendererToAuto(activeBackend!);
      if (!result.reloaded) {
        currentMode = DEFAULT_RENDERER_MODE;
        fromUrl = false;
        selectorUi.sync(currentMode, activeBackend);
      }
      return result;
    },
  };

  if (activeBackend === 'webgpu') {
    try {
      const { bootWebGPU } = await import('./doom-webgpu.js');
      await bootWebGPU(controller);
      return;
    } catch (err) {
      if (!isWebGPUUnavailable(err)) throw err;
      // Runtime WebGPU init failed (e.g. requestDevice rejected or context null).
      // In Auto mode, fall back seamlessly to WebGL2 without reloading; in
      // forced WebGPU mode, show the one-click recovery banner.
      const hasWebGL2 = probeWebGL2();
      if (currentMode === 'auto' && hasWebGL2) {
        activeBackend = 'webgl';
        selectorUi.sync(currentMode, activeBackend);
        const { bootWebGL2 } = await import('./doom-webgl2.js');
        await bootWebGL2(controller);
        return;
      }
      activeBackend = null;
      selectorUi.sync(currentMode, null);
      showRendererUnavailable({
        mode: currentMode,
        fromUrl,
        backend: null,
        unavailableReason: currentMode === 'webgpu' ? 'webgpu-unavailable' : 'none-available',
        capabilities: { webgpu: false, webgl2: hasWebGL2 },
      });
      return;
    }
  }

  // activeBackend === 'webgl'
  try {
    const { bootWebGL2 } = await import('./doom-webgl2.js');
    await bootWebGL2(controller);
  } catch (err) {
    if (!isWebGL2Unavailable(err)) throw err;
    const hasWebGPU = currentMode === 'webgl' ? await probeWebGPU() : false;
    activeBackend = null;
    selectorUi.sync(currentMode, null);
    showRendererUnavailable({
      mode: currentMode,
      fromUrl,
      backend: null,
      unavailableReason: currentMode === 'webgl' ? 'webgl-unavailable' : 'none-available',
      capabilities: { webgpu: hasWebGPU, webgl2: false },
    });
  }
}

main().catch((err) => {
  showBootError(err);
  console.error(err);
});
