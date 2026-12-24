// Backend-agnostic automap core, ported from linuxdoom-1.10/am_map.c and
// hu_stuff.c (level title). Both WebGPU (src/automap.ts) and WebGL2
// (src/webgl2/automap.ts) own only the GPU pipeline/buffer and delegate all
// state, controls, wall classification, clipping, vertex emission, and HUD
// overlay layout (marks + level title) to this module.

import type { PLine, PMobj } from './p_local.js';
import type { Quad } from './hud2d.js';
import type { IndexedImage } from './patch.js';
import { MT, S } from './info.js';
import { MAPBLOCKUNITS } from './map.js';
import { drawText } from './st_stuff.js';

// Linedef automap flags (doomdata.h ML_*).
export const ML_SECRET = 0x20;
export const ML_DONTDRAW = 0x80;
export const ML_MAPPED = 0x100;

// Automap RGB colours matched to vanilla DOOM's PLAYPAL indices (am_map.c):
//   WALLCOLORS=176, TELEPORT=184, FDWALLCOLORS=64, CDWALLCOLORS=231,
//   TSWALLCOLORS=96, ALLMAP=GRAYS+3=99, GRIDCOLORS=104, THINGCOLORS=112,
//   YOURCOLORS=white, XHAIRCOLORS=96.
export const AM_COLORS = {
  WALL: [1.0, 0.0, 0.0] as readonly [number, number, number],
  TELEPORT: [0.608, 0.0, 0.0] as readonly [number, number, number],
  FLOOR_DIFF: [0.749, 0.482, 0.294] as readonly [number, number, number],
  CEIL_DIFF: [1.0, 1.0, 0.0] as readonly [number, number, number],
  TWO_SIDED: [0.514, 0.514, 0.514] as readonly [number, number, number],
  UNSEEN: [0.435, 0.435, 0.435] as readonly [number, number, number],
  GRID: [0.31, 0.31, 0.31] as readonly [number, number, number],
  THING: [0.467, 1.0, 0.435] as readonly [number, number, number],
  PLAYER: [1.0, 1.0, 1.0] as readonly [number, number, number],
  CROSSHAIR: [0.514, 0.514, 0.514] as readonly [number, number, number],
} as const;

// Vanilla am_map.c player arrow (R = 8*PLAYERRADIUS/7) pointing +X.
const PR = (8 * 16) / 7;
const PLAYER_ARROW: ReadonlyArray<readonly [readonly [number, number], readonly [number, number]]> = [
  [[-PR + PR / 8, 0], [PR, 0]],
  [[PR, 0], [PR - PR / 2, PR / 4]],
  [[PR, 0], [PR - PR / 2, -PR / 4]],
  [[-PR + PR / 8, 0], [-PR - PR / 8, PR / 4]],
  [[-PR + PR / 8, 0], [-PR - PR / 8, -PR / 4]],
  [[-PR + (3 * PR) / 8, 0], [-PR + PR / 8, PR / 4]],
  [[-PR + (3 * PR) / 8, 0], [-PR + PR / 8, -PR / 4]],
];

// Vanilla am_map.c thintriangle_guy pointing +X, scaled by 16 map units.
const THING_RADIUS = 16;
const THING_TRIANGLE: ReadonlyArray<readonly [readonly [number, number], readonly [number, number]]> = [
  [[-0.5, -0.7], [1.0, 0.0]],
  [[1.0, 0.0], [-0.5, 0.7]],
  [[-0.5, 0.7], [-0.5, -0.7]],
];

// Vanilla d_englsh.h HUSTR_E*M* level titles drawn at bottom-left on automap.
export const LEVEL_TITLES: Readonly<Record<string, string>> = {
  E1M1: 'E1M1: Hangar',
  E1M2: 'E1M2: Nuclear Plant',
  E1M3: 'E1M3: Toxin Refinery',
  E1M4: 'E1M4: Command Control',
  E1M5: 'E1M5: Phobos Lab',
  E1M6: 'E1M6: Central Processing',
  E1M7: 'E1M7: Computer Station',
  E1M8: 'E1M8: Phobos Anomaly',
  E1M9: 'E1M9: Military Base',
  E2M1: 'E2M1: Deimos Anomaly',
  E2M2: 'E2M2: Containment Area',
  E2M3: 'E2M3: Refinery',
  E2M4: 'E2M4: Deimos Lab',
  E2M5: 'E2M5: Command Center',
  E2M6: 'E2M6: Halls of the Damned',
  E2M7: 'E2M7: Spawning Vats',
  E2M8: 'E2M8: Tower of Babel',
  E2M9: 'E2M9: Fortress of Mystery',
  E3M1: 'E3M1: Hell Keep',
  E3M2: 'E3M2: Slough of Despair',
  E3M3: 'E3M3: Pandemonium',
  E3M4: 'E3M4: House of Pain',
  E3M5: 'E3M5: Unholy Cathedral',
  E3M6: 'E3M6: Mt. Erebus',
  E3M7: 'E3M7: Limbo',
  E3M8: 'E3M8: Dis',
  E3M9: 'E3M9: Warrens',
  E4M1: 'E4M1: Hell Beneath',
  E4M2: 'E4M2: Perfect Hatred',
  E4M3: 'E4M3: Sever The Wicked',
  E4M4: 'E4M4: Unruly Evil',
  E4M5: 'E4M5: They Will Repent',
  E4M6: 'E4M6: Against Thee Wickedly',
  E4M7: 'E4M7: And Hell Followed',
  E4M8: 'E4M8: Unto The Cruel',
  E4M9: 'E4M9: Fear',
};

export function levelTitle(mapName: string): string {
  return LEVEL_TITLES[mapName.toUpperCase()] ?? mapName;
}

/** Automap mark digit lumps (AMMNUM0..AMMNUM9) for the HUD patch atlas. */
export function automapLumps(): string[] {
  const out: string[] = [];
  for (let i = 0; i < 10; i++) out.push(`AMMNUM${i}`);
  return out;
}

// Viewport geometry: status bar occupies virtual rows 168..200 -> NDC -1..-0.68.
export const STBAR_TOP_NDC = 1.0 - (168 / 200) * 2.0; // -0.68
const INIT_ZOOM = 0.0016;       // NDC per map unit (~1050 units tall above STBAR)
const ZOOM_TIC_FACTOR = 1.025;  // smooth held zoom per 35Hz tic (am_map.c M_ZOOMIN ≈ 1.02)
const ZOOM_TAP_FACTOR = 1.05;   // immediate single-tap zoom response
const PAN_NDC_PER_TIC = 0.04;   // am_map.c F_PANINC = 4 virtual px / 100 half-height
const PLAYERRADIUS = 16;
const NUM_MARKS = 10;
const FALLBACK_MIN_ZOOM = 0.0001;

/**
 * Classify a linedef's automap colour following vanilla am_map.c AM_drawWalls:
 *   - Without iddt (`cheatLevel === 0`):
 *     - `ML_DONTDRAW` is NEVER drawn (even with Computer Area Map `pw_allmap`).
 *     - Unvisited (`!seen && !(flags & ML_MAPPED)`) lines draw grey iff `allmap`.
 *     - Visited `ML_SECRET` lines disguise themselves as solid 1-sided red walls.
 *     - Visited equal-height 2-sided lines are hidden (no light/trigger spoilers).
 *   - With iddt (`cheatLevel >= 1`):
 *     - Every line draws (including `ML_DONTDRAW` and unvisited), with equal-height
 *       2-sided lines shown in grey (`TWO_SIDED`).
 */
export function classifyAutomapLine(
  ld: PLine,
  allmap: boolean,
  cheatLevel: number,
): readonly [number, number, number] | null {
  const cheating = cheatLevel >= 1;
  const mapped = ld.seen || (ld.flags & ML_MAPPED) !== 0;

  if (!cheating) {
    if (ld.flags & ML_DONTDRAW) return null;
    if (!mapped) return allmap ? AM_COLORS.UNSEEN : null;
  }

  const front = ld.frontSector;
  const back = ld.backSector;
  if (!back || !front) return AM_COLORS.WALL;
  if (ld.special === 39) return AM_COLORS.TELEPORT;
  if (ld.flags & ML_SECRET) return AM_COLORS.WALL;
  if (back.floorHeight !== front.floorHeight) return AM_COLORS.FLOOR_DIFF;
  if (back.ceilingHeight !== front.ceilingHeight) return AM_COLORS.CEIL_DIFF;
  return cheating ? AM_COLORS.TWO_SIDED : null;
}

// Cohen-Sutherland 2D line clip to an axis-aligned NDC rectangle (am_map.c AM_clipMline).
const OUT_LEFT = 1;
const OUT_RIGHT = 2;
const OUT_BOTTOM = 4;
const OUT_TOP = 8;

function outcode(x: number, y: number, minX: number, maxX: number, minY: number, maxY: number): number {
  let c = 0;
  if (x < minX) c |= OUT_LEFT;
  else if (x > maxX) c |= OUT_RIGHT;
  if (y < minY) c |= OUT_BOTTOM;
  else if (y > maxY) c |= OUT_TOP;
  return c;
}

export function clipSegmentNDC(
  x0: number, y0: number, x1: number, y1: number,
  minX: number, maxX: number, minY: number, maxY: number,
): [number, number, number, number] | null {
  let c0 = outcode(x0, y0, minX, maxX, minY, maxY);
  let c1 = outcode(x1, y1, minX, maxX, minY, maxY);
  for (let iter = 0; iter < 8; iter++) {
    if ((c0 | c1) === 0) return [x0, y0, x1, y1];
    if ((c0 & c1) !== 0) return null;
    const out = c0 !== 0 ? c0 : c1;
    let x = 0, y = 0;
    const dx = x1 - x0;
    const dy = y1 - y0;
    if (out & OUT_TOP) {
      x = dy !== 0 ? x0 + (dx * (maxY - y0)) / dy : x0;
      y = maxY;
    } else if (out & OUT_BOTTOM) {
      x = dy !== 0 ? x0 + (dx * (minY - y0)) / dy : x0;
      y = minY;
    } else if (out & OUT_RIGHT) {
      y = dx !== 0 ? y0 + (dy * (maxX - x0)) / dx : y0;
      x = maxX;
    } else {
      y = dx !== 0 ? y0 + (dy * (minX - x0)) / dx : y0;
      x = minX;
    }
    if (out === c0) {
      x0 = x; y0 = y; c0 = outcode(x0, y0, minX, maxX, minY, maxY);
    } else {
      x1 = x; y1 = y; c1 = outcode(x1, y1, minX, maxX, minY, maxY);
    }
  }
  return null;
}

export interface AutomapMark {
  readonly x: number;
  readonly y: number;
}

export interface AutomapCore {
  readonly active: boolean;
  readonly followMode: boolean;
  readonly grid: boolean;
  readonly bigState: boolean;
  readonly reveal: number;
  readonly zoom: number;
  readonly minZoom: number;
  readonly maxZoom: number;
  readonly centerX: number;
  readonly centerY: number;
  readonly marks: ReadonlyArray<AutomapMark | null>;
  /** Interleaved float32 vertex buffer: [x, y, r, g, b] per vertex (5 floats). */
  readonly data: Float32Array<ArrayBuffer>;
  /** Number of vertices produced by the last prepare() call. */
  readonly vertexCount: number;

  toggle(): void;
  /** AM_Stop: close automap and clear held pan/zoom keys. */
  stop(): void;
  /** AM_LevelInit + AM_Stop: close automap and reset level-scoped state (marks, bounds, zoom, iddt). */
  resetLevel(): void;
  /** Restore a persisted Follow Mode preference silently (no HUD message, no sound). */
  setFollowMode(on: boolean): void;
  /** Restore a persisted Grid preference silently (no HUD message, no sound). */
  setGrid(on: boolean): void;
  /** iddt cheat cycle (only active while automap is open). Returns true if applied. */
  cheatCycle(): boolean;
  /** Handle keydown (down=true) or keyup (down=false). Returns true if consumed. */
  key(code: string, down?: boolean, repeat?: boolean): boolean;
  /** Release all held pan/zoom keys (e.g. on window blur). */
  clearHeldKeys(): void;
  /** Pan the automap by an NDC delta (display-only, for touch drag when Follow Mode is OFF). */
  panByNdc(dxNdc: number, dyNdc: number): void;
  /** Scale automap zoom smoothly by a multiplicative factor (display-only, for touch pinch). */
  zoomByFactor(factor: number): void;
  /** Advance smooth held-key zoom and panning at 35Hz (AM_Ticker). */
  tick(): void;
  /** Read and clear any pending HUD status message ("Follow Mode ON", etc.). */
  consumeMessage(): string;
  /** Rebuild clipped NDC line vertices for the current frame. Returns float count written to `data`. */
  prepare(
    lines: PLine[],
    player: PMobj,
    things: Iterable<PMobj>,
    aspect: number,
    allmap: boolean,
    statusBarVisible?: boolean,
    gridOriginX?: number,
    gridOriginY?: number,
  ): number;
  /** Build HUD quads for numbered marks (AMMNUM0..9) and the level title. */
  hudQuads(patchOf: Map<string, IndexedImage>, mapName: string, statusBarVisible?: boolean): Quad[];
}

export function createAutomapCore(bufferBytes = 1 << 18): AutomapCore {
  const data = new Float32Array(bufferBytes / 4);
  let vertexCount = 0;

  let active = false;
  let followMode = true;
  let grid = false;
  let bigState = false;
  let reveal = 0;

  let zoom = INIT_ZOOM;
  let savedZoom = INIT_ZOOM;
  let savedCenterX = 0;
  let savedCenterY = 0;
  let centerX = 0;
  let centerY = 0;
  let centerInitialized = false;

  let boundsValid = false;
  let minX = -1024, maxX = 1024, minY = -1024, maxY = 1024;
  let lastAspect = 1.6;
  let lastStatusBar = true;

  const marks: Array<AutomapMark | null> = Array.from({ length: NUM_MARKS }, () => null);
  let nextMark = 0;

  let heldZoomIn = false;
  let heldZoomOut = false;
  let heldPanLeft = false;
  let heldPanRight = false;
  let heldPanUp = false;
  let heldPanDown = false;

  let pendingMessage = '';

  const viewMinY = (stbar: boolean): number => (stbar ? STBAR_TOP_NDC : -1.0);
  const viewHeightNdc = (stbar: boolean): number => 1.0 - viewMinY(stbar);
  const viewCenterY = (stbar: boolean): number => (viewMinY(stbar) + 1.0) * 0.5;

  function computeMaxZoom(): number {
    // Vanilla am_map.c: max_scale_mtof fits 2*PLAYERRADIUS across the viewport height.
    return viewHeightNdc(lastStatusBar) / (2 * PLAYERRADIUS);
  }

  function computeMinZoom(): number {
    const hi = computeMaxZoom();
    if (!boundsValid) return Math.min(FALLBACK_MIN_ZOOM, hi);
    const w = Math.max(1, maxX - minX);
    const h = Math.max(1, maxY - minY);
    const fitX = (1.9 * lastAspect) / w;
    const fitY = (0.95 * viewHeightNdc(lastStatusBar)) / h;
    return Math.min(hi, Math.max(1e-5, Math.min(fitX, fitY)));
  }

  function clampZoom(z: number): number {
    const lo = computeMinZoom();
    const hi = computeMaxZoom();
    if (!Number.isFinite(z)) return lo;
    return z < lo ? lo : z > hi ? hi : z;
  }

  function clampCenter(): void {
    if (!boundsValid) return;
    if (centerX < minX) centerX = minX;
    else if (centerX > maxX) centerX = maxX;
    if (centerY < minY) centerY = minY;
    else if (centerY > maxY) centerY = maxY;
  }

  function clearPanKeys(): void {
    heldPanLeft = heldPanRight = heldPanUp = heldPanDown = false;
  }

  function clearHeldKeys(): void {
    heldZoomIn = heldZoomOut = false;
    clearPanKeys();
  }

  function applyPan(dx: number, dy: number): void {
    if (dx === 0 && dy === 0) return;
    bigState = false;
    const stepX = (PAN_NDC_PER_TIC * lastAspect) / zoom;
    const stepY = PAN_NDC_PER_TIC / zoom;
    centerX += dx * stepX;
    centerY += dy * stepY;
    clampCenter();
  }

  function stop(): void {
    active = false;
    clearHeldKeys();
  }

  function resetLevel(): void {
    stop();
    marks.fill(null);
    nextMark = 0;
    bigState = false;
    boundsValid = false;
    centerInitialized = false;
    zoom = INIT_ZOOM;
    savedZoom = INIT_ZOOM;
    reveal = 0;
    vertexCount = 0;
  }

  return {
    get active() { return active; },
    get followMode() { return followMode; },
    get grid() { return grid; },
    get bigState() { return bigState; },
    get reveal() { return reveal; },
    get zoom() { return zoom; },
    get minZoom() { return computeMinZoom(); },
    get maxZoom() { return computeMaxZoom(); },
    get centerX() { return centerX; },
    get centerY() { return centerY; },
    get marks() { return marks; },
    get data() { return data; },
    get vertexCount() { return vertexCount; },

    toggle(): void {
      if (active) stop();
      else active = true;
    },

    stop,
    resetLevel,
    clearHeldKeys,

    panByNdc(dxNdc: number, dyNdc: number): void {
      if (!active || followMode) return;
      if (!Number.isFinite(dxNdc) || !Number.isFinite(dyNdc)) return;
      if (dxNdc === 0 && dyNdc === 0) return;
      bigState = false;
      centerX += (dxNdc * lastAspect) / zoom;
      centerY += dyNdc / zoom;
      clampCenter();
    },

    zoomByFactor(factor: number): void {
      if (!active) return;
      if (!Number.isFinite(factor) || factor <= 0) return;
      bigState = false;
      zoom = clampZoom(zoom * factor);
    },

    setFollowMode(on: boolean): void {
      followMode = Boolean(on);
      if (followMode) clearPanKeys();
    },

    setGrid(on: boolean): void {
      grid = Boolean(on);
    },

    cheatCycle(): boolean {
      // Vanilla am_map.c AM_Responder: iddt only triggers when automap is open.
      if (!active) return false;
      reveal = (reveal + 1) % 3;
      return true;
    },

    consumeMessage(): string {
      const m = pendingMessage;
      pendingMessage = '';
      return m;
    },

    key(code: string, down = true, repeat = false): boolean {
      if (!down) {
        if (code === 'Equal' || code === 'NumpadAdd') heldZoomIn = false;
        else if (code === 'Minus' || code === 'NumpadSubtract') heldZoomOut = false;
        else if (code === 'ArrowLeft') heldPanLeft = false;
        else if (code === 'ArrowRight') heldPanRight = false;
        else if (code === 'ArrowUp') heldPanUp = false;
        else if (code === 'ArrowDown') heldPanDown = false;
        return false;
      }

      if (!active) return false;

      if (code === 'Equal' || code === 'NumpadAdd') {
        if (!repeat && !heldZoomIn) {
          heldZoomIn = true;
          bigState = false;
          zoom = clampZoom(zoom * ZOOM_TAP_FACTOR);
        }
        return true;
      }
      if (code === 'Minus' || code === 'NumpadSubtract') {
        if (!repeat && !heldZoomOut) {
          heldZoomOut = true;
          bigState = false;
          zoom = clampZoom(zoom / ZOOM_TAP_FACTOR);
        }
        return true;
      }
      if (code === 'KeyF') {
        if (!repeat) {
          followMode = !followMode;
          if (followMode) clearPanKeys();
          pendingMessage = followMode ? 'Follow Mode ON' : 'Follow Mode OFF';
        }
        return true;
      }
      if (code === 'KeyG') {
        if (!repeat) {
          grid = !grid;
          pendingMessage = grid ? 'Grid ON' : 'Grid OFF';
        }
        return true;
      }
      if (code === 'KeyM') {
        if (!repeat) {
          marks[nextMark] = { x: centerX, y: centerY };
          pendingMessage = `Marked Spot ${nextMark}`;
          nextMark = (nextMark + 1) % NUM_MARKS;
        }
        return true;
      }
      if (code === 'KeyC') {
        if (!repeat) {
          marks.fill(null);
          nextMark = 0;
          pendingMessage = 'All Marks Cleared';
        }
        return true;
      }
      if (code === 'Digit0' || code === 'Numpad0') {
        if (!repeat) {
          bigState = !bigState;
          if (bigState) {
            savedZoom = zoom;
            savedCenterX = centerX;
            savedCenterY = centerY;
            zoom = computeMinZoom();
            if (boundsValid) {
              centerX = (minX + maxX) * 0.5;
              centerY = (minY + maxY) * 0.5;
            }
          } else {
            zoom = clampZoom(savedZoom);
            if (!followMode) {
              centerX = savedCenterX;
              centerY = savedCenterY;
              clampCenter();
            }
          }
        }
        return true;
      }

      if (!followMode) {
        if (code === 'ArrowLeft') {
          if (!repeat && !heldPanLeft) { heldPanLeft = true; applyPan(-1, 0); }
          return true;
        }
        if (code === 'ArrowRight') {
          if (!repeat && !heldPanRight) { heldPanRight = true; applyPan(1, 0); }
          return true;
        }
        if (code === 'ArrowUp') {
          if (!repeat && !heldPanUp) { heldPanUp = true; applyPan(0, 1); }
          return true;
        }
        if (code === 'ArrowDown') {
          if (!repeat && !heldPanDown) { heldPanDown = true; applyPan(0, -1); }
          return true;
        }
      }

      return false;
    },

    tick(): void {
      if (!active) return;
      if (heldZoomIn && !heldZoomOut) {
        bigState = false;
        zoom = clampZoom(zoom * ZOOM_TIC_FACTOR);
      } else if (heldZoomOut && !heldZoomIn) {
        bigState = false;
        zoom = clampZoom(zoom / ZOOM_TIC_FACTOR);
      }
      if (!followMode) {
        const dx = (heldPanRight ? 1 : 0) - (heldPanLeft ? 1 : 0);
        const dy = (heldPanUp ? 1 : 0) - (heldPanDown ? 1 : 0);
        if (dx !== 0 || dy !== 0) applyPan(dx, dy);
      }
    },

    prepare(
      lines: PLine[],
      player: PMobj,
      things: Iterable<PMobj>,
      aspect: number,
      allmap: boolean,
      statusBarVisible = true,
      gridOriginX = 0,
      gridOriginY = 0,
    ): number {
      lastAspect = aspect > 0 ? aspect : 1;
      lastStatusBar = statusBarVisible;

      // Compute map bounding box once per level (am_map.c AM_findMinMaxBoundaries).
      if (!boundsValid && lines.length > 0) {
        let loX = Infinity, hiX = -Infinity, loY = Infinity, hiY = -Infinity;
        for (const ld of lines) {
          const x1 = ld.v1x / 65536, y1 = ld.v1y / 65536;
          const x2 = ld.v2x / 65536, y2 = ld.v2y / 65536;
          if (x1 < loX) loX = x1; if (x1 > hiX) hiX = x1;
          if (x2 < loX) loX = x2; if (x2 > hiX) hiX = x2;
          if (y1 < loY) loY = y1; if (y1 > hiY) hiY = y1;
          if (y2 < loY) loY = y2; if (y2 > hiY) hiY = y2;
        }
        if (Number.isFinite(loX)) {
          minX = loX; maxX = hiX; minY = loY; maxY = hiY;
          boundsValid = true;
        }
      }

      zoom = bigState ? computeMinZoom() : clampZoom(zoom);

      const px = player.x / 65536;
      const py = player.y / 65536;
      if (bigState && boundsValid) {
        centerX = (minX + maxX) * 0.5;
        centerY = (minY + maxY) * 0.5;
      } else if (followMode || !centerInitialized) {
        centerX = px;
        centerY = py;
        centerInitialized = true;
      } else {
        clampCenter();
      }

      const clipMinY = viewMinY(statusBarVisible);
      const clipMaxY = 1.0;
      const cyNdc = viewCenterY(statusBarVisible);
      const sx = zoom / lastAspect;
      const sy = zoom;

      let n = 0;
      const emitNdc = (
        nx0: number, ny0: number, nx1: number, ny1: number,
        c: readonly [number, number, number],
      ): void => {
        if (n + 10 > data.length) return;
        const clipped = clipSegmentNDC(nx0, ny0, nx1, ny1, -1.0, 1.0, clipMinY, clipMaxY);
        if (!clipped) return;
        data[n] = clipped[0]; data[n + 1] = clipped[1];
        data[n + 2] = c[0]; data[n + 3] = c[1]; data[n + 4] = c[2];
        data[n + 5] = clipped[2]; data[n + 6] = clipped[3];
        data[n + 7] = c[0]; data[n + 8] = c[1]; data[n + 9] = c[2];
        n += 10;
      };

      const seg = (
        ax: number, ay: number, bx: number, by: number,
        c: readonly [number, number, number],
      ): void => {
        emitNdc(
          (ax - centerX) * sx, (ay - centerY) * sy + cyNdc,
          (bx - centerX) * sx, (by - centerY) * sy + cyNdc,
          c,
        );
      };

      // 1. Optional 128-unit blockmap-aligned grid (under walls).
      if (grid) {
        const visMinX = centerX - 1.0 / sx;
        const visMaxX = centerX + 1.0 / sx;
        const visMinY = centerY + (clipMinY - cyNdc) / sy;
        const visMaxY = centerY + (clipMaxY - cyNdc) / sy;
        let step = MAPBLOCKUNITS;
        // Guard against pathological custom maps zoomed way out.
        while ((visMaxX - visMinX) / step > 200 || (visMaxY - visMinY) / step > 200) step *= 2;
        const startX = gridOriginX + Math.ceil((visMinX - gridOriginX) / step) * step;
        for (let gx = startX; gx <= visMaxX; gx += step) {
          seg(gx, visMinY, gx, visMaxY, AM_COLORS.GRID);
        }
        const startY = gridOriginY + Math.ceil((visMinY - gridOriginY) / step) * step;
        for (let gy = startY; gy <= visMaxY; gy += step) {
          seg(visMinX, gy, visMaxX, gy, AM_COLORS.GRID);
        }
      }

      // 2. Map linedefs.
      for (const ld of lines) {
        const c = classifyAutomapLine(ld, allmap, reveal);
        if (!c) continue;
        seg(ld.v1x / 65536, ld.v1y / 65536, ld.v2x / 65536, ld.v2y / 65536, c);
      }

      // 3. Things (iddt level 2): oriented directional triangles pointing along mo.angle.
      if (reveal >= 2) {
        for (const mo of things) {
          if (mo.player) continue;
          if (mo.type === MT.MT_TELEPORTMAN || mo.state === S.S_NULL) continue;
          const ang = ((mo.angle >>> 0) / 4294967296) * Math.PI * 2;
          const ca = Math.cos(ang), sa = Math.sin(ang);
          const mx = mo.x / 65536, my = mo.y / 65536;
          for (const [[lx0, ly0], [lx1, ly1]] of THING_TRIANGLE) {
            seg(
              mx + (lx0 * ca - ly0 * sa) * THING_RADIUS,
              my + (lx0 * sa + ly0 * ca) * THING_RADIUS,
              mx + (lx1 * ca - ly1 * sa) * THING_RADIUS,
              my + (lx1 * sa + ly1 * ca) * THING_RADIUS,
              AM_COLORS.THING,
            );
          }
        }
      }

      // 4. Center crosshair when panning (followMode off), so M marks are aimed cleanly.
      if (!followMode) {
        const halfY = 0.025;
        const halfX = halfY / lastAspect;
        emitNdc(-halfX, cyNdc, halfX, cyNdc, AM_COLORS.CROSSHAIR);
        emitNdc(0, cyNdc - halfY, 0, cyNdc + halfY, AM_COLORS.CROSSHAIR);
      }

      // 5. Player arrow (vanilla feathered arrow pointing along player.angle).
      const ang = ((player.angle >>> 0) / 4294967296) * Math.PI * 2;
      const ca = Math.cos(ang), sa = Math.sin(ang);
      for (const [[lx0, ly0], [lx1, ly1]] of PLAYER_ARROW) {
        seg(
          px + (lx0 * ca - ly0 * sa), py + (lx0 * sa + ly0 * ca),
          px + (lx1 * ca - ly1 * sa), py + (lx1 * sa + ly1 * ca),
          AM_COLORS.PLAYER,
        );
      }

      vertexCount = n / 5;
      return n;
    },

    hudQuads(
      patchOf: Map<string, IndexedImage>,
      mapName: string,
      statusBarVisible = true,
    ): Quad[] {
      if (!active) return [];
      const quads: Quad[] = [];
      const viewVirtH = statusBarVisible ? 168 : 200;
      const cyNdc = viewCenterY(statusBarVisible);
      const sx = zoom / lastAspect;
      const sy = zoom;

      // Numbered marks (AMMNUM0..9) projected into 320x200 virtual HUD space.
      for (let i = 0; i < NUM_MARKS; i++) {
        const m = marks[i];
        if (!m) continue;
        const ndcX = (m.x - centerX) * sx;
        const ndcY = (m.y - centerY) * sy + cyNdc;
        const vx = (ndcX + 1.0) * 160.0;
        const vy = (1.0 - ndcY) * 100.0;
        if (vx >= 2 && vx <= 316 && vy >= 2 && vy <= viewVirtH - 6) {
          quads.push({ name: `AMMNUM${i}`, x: Math.round(vx - 2), y: Math.round(vy - 2) });
        }
      }

      // Level title at bottom-left above the status bar (hu_stuff.c HU_TITLEX/HU_TITLEY).
      const fontH = patchOf.get('STCFN065')?.height ?? 7;
      const titleY = (statusBarVisible ? 167 : 199) - fontH;
      quads.push(...drawText(patchOf, levelTitle(mapName), 0, titleY));
      return quads;
    },
  };
}
