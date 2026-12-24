// Lazy-loaded WebGL2 backend chunk (dynamically imported by src/main.ts only
// when WebGL2 is selected). Contains the WebGL2 renderer, GLSL post-processing,
// and shared game loop wiring.

import { loadInitialWad } from './wad-store.js';
import { runGame } from './game.js';
import { createWebGL2Backend } from './webgl2/backend.js';
import { createWebGL2PostProcess } from './webgl2/postprocess.js';
import { wirePostProcessToolbar } from './postprocess-toolbar.js';
import { wirePostProcessEditor } from './postprocess-editor.js';
import type { RendererController } from './renderer-select.js';

export async function bootWebGL2(rendererController: RendererController): Promise<void> {
  const canvas = document.querySelector<HTMLCanvasElement>('#screen')!;
  const { wad, info } = await loadInitialWad();
  const renderer = createWebGL2Backend(canvas, wad, { postProcessFactory: createWebGL2PostProcess });
  wirePostProcessToolbar(canvas, renderer.postProcess!);
  wirePostProcessEditor(canvas, renderer.postProcess!);
  await runGame(canvas, wad, renderer, { wadInfo: info, renderer: rendererController });
}
