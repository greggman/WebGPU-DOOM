// Vanilla DOOM diminishing light & fake contrast math.
// Ported from linuxdoom-1.10/r_main.h, r_main.c (R_InitLightTables /
// R_ExecuteSetViewSize), r_segs.c (R_StoreWallRange), r_plane.c (R_DrawPlanes
// / R_MapPlane), and r_things.c (R_AddSprites / R_ProjectSprite).
//
// Both the WebGPU (render.ts, billboard.ts) and WebGL2 (webgl2/backend.ts)
// fragment shaders implement these exact integer/hyperbolic equations; this
// module shares the vertex lightMod encoding with level.ts and exposes the
// exact functions for automated parity tests against linuxdoom-1.10 tables.

/** r_main.h lighting constants. */
export const LIGHTLEVELS = 16;
export const LIGHTSEGSHIFT = 4;
export const NUMCOLORMAPS = 32;
export const MAXLIGHTSCALE = 48;
export const LIGHTSCALESHIFT = 12;
export const MAXLIGHTZ = 128;
export const LIGHTZSHIFT = 20;
/** r_main.c: #define DISTMAP 2 */
export const DISTMAP = 2;

/**
 * Full-width (320px, 90° FOV) scalelight numerator:
 *   (SCREENWIDTH / 2 * FRACUNIT) >> LIGHTSCALESHIFT = (160 * 65536) >> 12 = 2560.
 * For perpendicular depth z, xscale >> LIGHTSCALESHIFT == floor(2560 / z).
 */
export const SCALELIGHT_NUMERATOR = 2560;

/**
 * zlight brightening numerator from R_InitLightTables:
 *   scale = FixedDiv(160 * FRACUNIT, (j + 1) << LIGHTZSHIFT)
 *   brighten = (scale >> LIGHTSCALESHIFT) / DISTMAP
 *            = floor(160 / (j + 1)) / 2 == floor(80 / (j + 1)).
 */
export const ZLIGHT_NUMERATOR = 80;

/**
 * Per-vertex lighting modifier carried in world vertices (flat-interpolated).
 * Encodes both orthogonal fake contrast (r_segs.c) and flat vs wall curve
 * selection (zlight vs scalelight) in a single float attribute:
 *   -1 = East-West wall (v1.y === v2.y): scalelight, -1 light level (+4 colormap rows darker)
 *    0 = Diagonal wall:                  scalelight,  0 light delta
 *   +1 = North-South wall (v1.x === v2.x): scalelight, +1 light level (-4 colormap rows brighter)
 *   +2 = Floor / ceiling flat:           zlight,      0 light delta
 */
export const LIGHT_MOD_EW = -1;
export const LIGHT_MOD_DIAG = 0;
export const LIGHT_MOD_NS = 1;
export const LIGHT_MOD_FLAT = 2;

export type WallFakeContrast = typeof LIGHT_MOD_EW | typeof LIGHT_MOD_DIAG | typeof LIGHT_MOD_NS;
export type LightMod = WallFakeContrast | typeof LIGHT_MOD_FLAT;

/**
 * r_segs.c R_StoreWallRange / R_RenderMaskedSegRange fake contrast:
 *   if (curline->v1->y == curline->v2->y) lightnum--;
 *   else if (curline->v1->x == curline->v2->x) lightnum++;
 */
export function wallFakeContrast(x1: number, y1: number, x2: number, y2: number): WallFakeContrast {
  if (y1 === y2) return LIGHT_MOD_EW;
  if (x1 === x2) return LIGHT_MOD_NS;
  return LIGHT_MOD_DIAG;
}

const clampInt = (v: number, lo: number, hi: number): number => (v < lo ? lo : v > hi ? hi : v);

/**
 * Vanilla scalelight colormap row (0..31) for walls and 3D sprites.
 * Matches r_main.c R_ExecuteSetViewSize + r_segs.c / r_things.c.
 */
export function scaleLightRow(
  sectorLight: number,
  viewDepth: number,
  extralight = 0,
  fakeContrast = 0,
): number {
  const lightnum = clampInt(
    Math.floor(sectorLight / 16) + fakeContrast + Math.round(extralight),
    0,
    LIGHTLEVELS - 1,
  );
  const startMap = (LIGHTLEVELS - 1 - lightnum) * 4;
  const j = clampInt(Math.floor(SCALELIGHT_NUMERATOR / Math.max(viewDepth, 1)), 0, MAXLIGHTSCALE - 1);
  return clampInt(startMap - Math.trunc(j / DISTMAP), 0, NUMCOLORMAPS - 1);
}

/**
 * Vanilla zlight colormap row (0..31) for floors and ceilings.
 * Matches r_main.c R_InitLightTables + r_plane.c R_DrawPlanes / R_MapPlane.
 */
export function zLightRow(
  sectorLight: number,
  viewDepth: number,
  extralight = 0,
): number {
  const lightnum = clampInt(
    Math.floor(sectorLight / 16) + Math.round(extralight),
    0,
    LIGHTLEVELS - 1,
  );
  const startMap = (LIGHTLEVELS - 1 - lightnum) * 4;
  const j = clampInt(Math.floor(viewDepth / 16), 0, MAXLIGHTZ - 1);
  return clampInt(startMap - Math.trunc(ZLIGHT_NUMERATOR / (j + 1)), 0, NUMCOLORMAPS - 1);
}

/** Unified world-pass colormap row matching render.ts and webgl2/backend.ts. */
export function worldLightRow(
  sectorLight: number,
  viewDepth: number,
  lightMod: number,
  extralight = 0,
  fixedMap = -1,
): number {
  if (fixedMap >= 0) return fixedMap;
  const mod = Math.round(lightMod);
  if (mod === LIGHT_MOD_FLAT) return zLightRow(sectorLight, viewDepth, extralight);
  return scaleLightRow(sectorLight, viewDepth, extralight, mod);
}

/** 3D sprite-pass colormap row matching billboard.ts and webgl2/backend.ts. */
export function spriteLightRow(
  lightIdx: number,
  viewDepth: number,
  extralight = 0,
  fixedMap = -1,
): number {
  if (fixedMap >= 0) return fixedMap;
  if (lightIdx < 0) return 0; // FF_FULLBRIGHT
  const lightnum = clampInt(Math.round(lightIdx) + Math.round(extralight), 0, LIGHTLEVELS - 1);
  const startMap = (LIGHTLEVELS - 1 - lightnum) * 4;
  const j = clampInt(Math.floor(SCALELIGHT_NUMERATOR / Math.max(viewDepth, 1)), 0, MAXLIGHTSCALE - 1);
  return clampInt(startMap - Math.trunc(j / DISTMAP), 0, NUMCOLORMAPS - 1);
}
