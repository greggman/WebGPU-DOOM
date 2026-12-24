// Centered visual crosshair overlay.
//
// Rendered through the existing 2D HUD pass (so WebGPU, WebGL2, post-process,
// and screen-melt paths all work identically with zero extra pipelines) as a
// synthetic indexed-palette patch, aspect-compensated to remain perfectly
// square and centered on NDC (0, 0) — the exact 3D camera ray / weapon aim
// center — at any viewport aspect ratio.

import type { IndexedImage } from './patch.js';
import type { Quad } from './hud2d.js';
import { VIRT_W, VIRT_H } from './view.js';
import { SID_HUD } from './spriteid.js';

export const CROSSHAIR_PATCH_NAME = '__CROSSHAIR';
export const CROSSHAIR_SIZE = 11;
/** Height of the crosshair in 320x200 virtual HUD units (~4% of screen height). */
export const CROSSHAIR_VIRTUAL_HEIGHT = 8;

// PLAYPAL indices: 112 = bright DOOM green (119, 255, 111), 0 = pure black outline.
const PAL_OUTLINE = 0;
const PAL_FILL = 112;

// 11x11 symmetric high-contrast FPS crosshair with exact center at (5, 5).
const PATTERN = [
  '....OOO....',
  '....OGO....',
  '....OGO....',
  '....OOO....',
  'OOOO...OOOO',
  'OGGO.G.OGGO',
  'OOOO...OOOO',
  '....OOO....',
  '....OGO....',
  '....OGO....',
  '....OOO....',
];

/** Build the synthetic rg8uint [paletteIndex, coverage] crosshair patch. */
export function createCrosshairPatch(): IndexedImage {
  const w = CROSSHAIR_SIZE;
  const h = CROSSHAIR_SIZE;
  const data = new Uint8Array(w * h * 2);
  for (let y = 0; y < h; y++) {
    const row = PATTERN[y];
    for (let x = 0; x < w; x++) {
      const ch = row[x];
      if (ch === '.') continue;
      const o = (y * w + x) * 2;
      data[o + 0] = ch === 'G' ? PAL_FILL : PAL_OUTLINE;
      data[o + 1] = 255;
    }
  }
  return {
    width: w,
    height: h,
    data,
    // Half-size anchor centers texel (5, 5) strictly on (q.x, q.y).
    leftOffset: w / 2,
    topOffset: h / 2,
  };
}

/**
 * Build an aspect-ratio-corrected crosshair HUD quad centered exactly on the
 * 3D view center — (160, 100) by default, or the center of the live view rect
 * (e.g. (160, 84) above the status bar, or a bordered screen-size view).
 */
export function buildCrosshairQuad(canvasAspect: number, centerX = VIRT_W / 2, centerY = VIRT_H / 2): Quad {
  const safeAspect = canvasAspect > 0 && Number.isFinite(canvasAspect) ? canvasAspect : VIRT_W / VIRT_H;
  const h = CROSSHAIR_VIRTUAL_HEIGHT;
  const w = h * ((VIRT_W / VIRT_H) / safeAspect);
  return {
    name: CROSSHAIR_PATCH_NAME,
    x: centerX,
    y: centerY,
    w,
    h,
    sid: SID_HUD,
  };
}

export interface CrosshairVisibilityState {
  enabled: boolean;
  mode: string;
  menuActive: boolean;
  automapActive: boolean;
  consoleOpen: boolean;
  freeCamActive: boolean;
  playerDead: boolean;
}

/** Crosshair only appears during active live first-person gameplay. */
export function shouldDrawCrosshair(state: CrosshairVisibilityState): boolean {
  return (
    state.enabled &&
    state.mode === 'play' &&
    !state.menuActive &&
    !state.automapActive &&
    !state.consoleOpen &&
    !state.freeCamActive &&
    !state.playerDead
  );
}
