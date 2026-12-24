// WebGL2 entry point. Identical to the WebGPU entry except for the backend it
// hands the shared game loop.

import { loadInitialWad } from '../wad-store.js';
import { runGame } from '../game.js';
import { createWebGL2Backend } from './backend.js';

async function main(): Promise<void> {
  const canvas = document.querySelector<HTMLCanvasElement>('#screen')!;
  const { wad, info } = await loadInitialWad();
  const renderer = createWebGL2Backend(canvas, wad);
  await runGame(canvas, wad, renderer, { wadInfo: info });
}

main().catch((err) => {
  const pre = document.createElement('pre');
  pre.style.cssText = 'color:#f44;padding:1rem;white-space:pre-wrap';
  pre.textContent = err instanceof Error ? err.message : String(err);
  document.body.replaceChildren(pre);
  console.error(err);
});
