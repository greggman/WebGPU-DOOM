// WebGL2 + post-processing entry (index-postprocess-webgl2.html, and index.html when
// WebGPU isn't available: main-auto.ts loads this bundle). The WebGL2 twin
// of main-postprocess.ts: same shared game loop and toolbar, GLSL effects.

import { loadInitialWad } from '../wad-store.js';
import { runGame } from '../game.js';
import { createWebGL2Backend } from './backend.js';
import { createWebGL2PostProcess } from './postprocess.js';
import { wirePostProcessToolbar } from '../postprocess-toolbar.js';
import { wirePostProcessEditor } from '../postprocess-editor.js';

async function main(): Promise<void> {
  const canvas = document.querySelector<HTMLCanvasElement>('#screen')!;
  const { wad, info } = await loadInitialWad();
  const renderer = createWebGL2Backend(canvas, wad, { postProcessFactory: createWebGL2PostProcess });
  wirePostProcessToolbar(canvas, renderer.postProcess!);
  wirePostProcessEditor(canvas, renderer.postProcess!);
  await runGame(canvas, wad, renderer, { wadInfo: info });
}

main().catch((err) => {
  const pre = document.createElement('pre');
  pre.style.cssText = 'color:#f44;padding:1rem;white-space:pre-wrap';
  pre.textContent = err instanceof Error ? err.message : String(err);
  document.body.replaceChildren(pre);
  console.error(err);
});
