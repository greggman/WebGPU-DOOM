// WebGPU entry point. Creates the WebGPU render backend and hands it to the
// shared game loop (game.ts). The WebGL2 entry (webgl2/main-webgl2.ts) is the
// same setup with a different backend.

import { loadInitialWad } from './wad-store.js';
import { runGame } from './game.js';
import { createWebGPUBackend } from './webgpu/backend.js';
import { isWebGPUUnavailable, showWebGPUFallback } from './webgpu-fallback.js';

async function main(): Promise<void> {
  if (!navigator.gpu) throw new Error('WebGPU not available in this browser');
  const canvas = document.querySelector<HTMLCanvasElement>('#screen')!;
  const { wad, info } = await loadInitialWad();
  const renderer = await createWebGPUBackend(canvas, wad);
  await runGame(canvas, wad, renderer, { wadInfo: info });
}

main().catch((err) => {
  if (isWebGPUUnavailable(err)) { showWebGPUFallback('./index-webgl2.html'); return; }
  const pre = document.createElement('pre');
  pre.style.cssText = 'color:#f44;padding:1rem;white-space:pre-wrap';
  pre.textContent = err instanceof Error ? err.message : String(err);
  document.body.replaceChildren(pre);
  console.error(err);
});
