// Lazy-loaded WebGPU backend chunk (dynamically imported by src/main.ts only
// when WebGPU is selected). Contains the WebGPU renderer, WGSL post-processing,
// and shared game loop wiring.

import { loadInitialWad } from './wad-store.js';
import { runGame } from './game.js';
import { createWebGPUBackend } from './webgpu/backend.js';
import { createPostProcess } from './webgpu/postprocess.js';
import { wirePostProcessToolbar } from './postprocess-toolbar.js';
import { wirePostProcessEditor } from './postprocess-editor.js';
import type { RendererController } from './renderer-select.js';

export async function bootWebGPU(rendererController: RendererController): Promise<void> {
  if (!navigator.gpu) throw new Error('WebGPU not available in this browser');
  const canvas = document.querySelector<HTMLCanvasElement>('#screen')!;
  const { wad, info } = await loadInitialWad();
  const renderer = await createWebGPUBackend(canvas, wad, { postProcessFactory: createPostProcess });
  wirePostProcessToolbar(canvas, renderer.postProcess!);
  wirePostProcessEditor(canvas, renderer.postProcess!);
  await runGame(canvas, wad, renderer, { wadInfo: info, renderer: rendererController });
}
