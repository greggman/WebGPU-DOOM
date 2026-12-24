// Plain WebGL2 entry point (index-webgl2.html -> dist/doom-webgl2.js). Identical to
// the plain WebGPU entry (../main.ts, also built with `import.meta.LITE`) except for
// the backend it hands the shared game loop.

import { Wad } from '../wad.js';
import { runGame } from '../game.js';
import { createWebGL2Backend } from './backend.js';

async function main(): Promise<void> {
  const canvas = document.querySelector<HTMLCanvasElement>('#screen')!;
  const res = await fetch('./doom1.wad');
  if (!res.ok) throw new Error(`doom1.wad: ${res.status}`);
  const wad = new Wad(await res.arrayBuffer());
  const renderer = createWebGL2Backend(canvas, wad);
  await runGame(canvas, wad, renderer);
}

main().catch((err) => {
  const pre = document.createElement('pre');
  pre.style.cssText = 'color:#f44;padding:1rem;white-space:pre-wrap';
  pre.textContent = err instanceof Error ? err.message : String(err);
  document.body.replaceChildren(pre);
  console.error(err);
});
