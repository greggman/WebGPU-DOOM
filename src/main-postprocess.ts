// WebGPU + post-processing entry point (index-postprocess.html). Same core as
// main.ts, but the backend is built with the G-buffer + filter enabled, and a
// full-width toolbar (dropdown + src/author/license links, ?pp=<name>) chooses
// the effect at runtime. Modelled on greggman/pico-8-post-processing.

import { loadInitialWad } from './wad-store.js';
import { runGame } from './game.js';
import { createWebGPUBackend } from './webgpu/backend.js';
import { createPostProcess } from './webgpu/postprocess.js';
import { wirePostProcessToolbar } from './postprocess-toolbar.js';
import { wirePostProcessEditor } from './postprocess-editor.js';
import { isWebGPUUnavailable, showWebGPUFallback } from './webgpu-fallback.js';

async function main(): Promise<void> {
  if (!navigator.gpu) throw new Error('WebGPU not available in this browser');
  const canvas = document.querySelector<HTMLCanvasElement>('#screen')!;
  const { wad, info } = await loadInitialWad();
  const renderer = await createWebGPUBackend(canvas, wad, { postProcessFactory: createPostProcess });
  wirePostProcessToolbar(canvas, renderer.postProcess!);
  wirePostProcessEditor(canvas, renderer.postProcess!);
  await runGame(canvas, wad, renderer, { wadInfo: info });
}

main().catch((err) => {
  if (isWebGPUUnavailable(err)) { showWebGPUFallback('./index-postprocess-webgl2.html'); return; }
  const pre = document.createElement('pre');
  pre.style.cssText = 'color:#f44;padding:1rem;white-space:pre-wrap';
  pre.textContent = err instanceof Error ? err.message : String(err);
  document.body.replaceChildren(pre);
  console.error(err);
});
