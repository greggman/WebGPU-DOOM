// Variable screen size viewport calculation & beveled frame (linuxdoom-1.10/r_main.c
// R_ExecuteSetViewSize + r_draw.c R_InitBuffer / R_FillBackScreen).
//
// Slider 0..8 maps to vanilla screenblocks 3..11:
//   3..9  — scaled viewport centered above the status bar, framed by tiled FLOOR7_2 + BRDR_*
//   10    — full width with status bar (no border)
//   11    — fullscreen (no border, no status bar)

import type { Quad } from './hud2d.js';
import type { IndexedImage } from './patch.js';

export interface ViewRect {
  screenblocks: number;
  x: number;
  y: number;
  w: number;
  h: number;
  bordered: boolean;
  statusBar: boolean;
}

export function borderLumps(): string[] {
  return ['BRDR_TL', 'BRDR_T', 'BRDR_TR', 'BRDR_L', 'BRDR_R', 'BRDR_BL', 'BRDR_B', 'BRDR_BR'];
}

export function borderFlats(): string[] {
  return ['FLOOR7_2', 'GRNROCK'];
}

/** Convert Options screenSize (0..8) to vanilla screenblocks (3..11) and 320x200 view rect. */
export function computeViewRect(screenSize: number): ViewRect {
  const clamped = Math.max(0, Math.min(8, Math.round(screenSize)));
  const screenblocks = clamped + 3;
  if (screenblocks >= 11) {
    return { screenblocks: 11, x: 0, y: 0, w: 320, h: 200, bordered: false, statusBar: false };
  }
  if (screenblocks === 10) {
    return { screenblocks: 10, x: 0, y: 0, w: 320, h: 168, bordered: false, statusBar: true };
  }
  const w = screenblocks * 32;
  const h = Math.floor((screenblocks * 168) / 10) & ~7;
  const x = (320 - w) >> 1;
  const y = (168 - h) >> 1;
  return { screenblocks, x, y, w, h, bordered: true, statusBar: true };
}

/** Build HUD quads for the tiled FLOOR7_2 background and beveled BRDR_* frame (screenblocks 3..9). */
export function buildViewBorder(rect: ViewRect, patchOf: Map<string, IndexedImage>, isDoom2 = false): Quad[] {
  if (!rect.bordered) return [];
  const quads: Quad[] = [];

  const flat = isDoom2 && patchOf.has('GRNROCK')
    ? 'GRNROCK'
    : patchOf.has('FLOOR7_2')
      ? 'FLOOR7_2'
      : 'GRNROCK';

  if (patchOf.has(flat)) {
    // 320x168 above the status bar; 3 rows of 64px cover 0..192 and STBAR paints over 168..200.
    for (let y = 0; y < 168; y += 64) {
      for (let x = 0; x < 320; x += 64) {
        quads.push({ name: flat, x, y });
      }
    }
  }

  for (let dx = 0; dx < rect.w; dx += 8) {
    quads.push({ name: 'BRDR_T', x: rect.x + dx, y: rect.y - 8 });
    quads.push({ name: 'BRDR_B', x: rect.x + dx, y: rect.y + rect.h });
  }
  for (let dy = 0; dy < rect.h; dy += 8) {
    quads.push({ name: 'BRDR_L', x: rect.x - 8, y: rect.y + dy });
    quads.push({ name: 'BRDR_R', x: rect.x + rect.w, y: rect.y + dy });
  }

  quads.push({ name: 'BRDR_TL', x: rect.x - 8, y: rect.y - 8 });
  quads.push({ name: 'BRDR_TR', x: rect.x + rect.w, y: rect.y - 8 });
  quads.push({ name: 'BRDR_BL', x: rect.x - 8, y: rect.y + rect.h });
  quads.push({ name: 'BRDR_BR', x: rect.x + rect.w, y: rect.y + rect.h });

  return quads;
}
