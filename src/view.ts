// Viewport layout, CRT aspect correction, weapon psprite shading/offset,
// vanilla ST_doPaletteStuff tinting, and flat linear sky row mapping.
// Kept pure (no DOM/WebGPU/WebGL dependencies) so both backends and Node unit
// tests share the exact same math.

import { states } from './info.js';
import { FRACUNIT } from './m_fixed.js';

export const VIRT_W = 320;
export const VIRT_H = 200;
/** Top of STBAR in 320x200 virtual space (200 - 32). */
export const STBAR_Y = 168;
/** Vanilla BASEYCENTER (SCREENHEIGHT / 2). */
export const BASE_YCENTER = 100;
/** Original 320x200 on 4:3 CRT: each pixel is 1.2x taller than wide. */
export const CRT_PIXEL_ASPECT = 1.2;
export const CRT_DISPLAY_ASPECT = 4 / 3;
/** Vanilla skytexturemid: texture row 100 of 128 sits at the horizon. */
export const SKY_TEXTURE_MID = 100;

/**
 * Vanilla st_stuff.c ST_doPaletteStuff():
 *   - Pain + Berserk red tint -> PLAYPAL rows 2..8 (STARTREDPALS = 1, NUMREDPALS = 8)
 *   - Berserk fades over ~22s: bzc = 12 - (powers[1] >> 6); if (bzc > cnt) cnt = bzc
 *   - Pickup gold flash -> PLAYPAL rows 10..12 (STARTBONUSPALS = 9, NUMBONUSPALS = 4)
 *   - Radsuit green tint -> PLAYPAL row 13, flickering during final 128 tics
 */
export function computePaletteRow(p: {
  damageCount: number;
  bonusCount: number;
  powers: ArrayLike<number>;
}): number {
  let cnt = p.damageCount;
  const strength = p.powers[1 /* pw_strength */] | 0;
  if (strength > 0) {
    const bzc = 12 - (strength >> 6);
    if (bzc > cnt) cnt = bzc;
  }

  if (cnt > 0) {
    let pal = (cnt + 7) >> 3;
    if (pal >= 8 /* NUMREDPALS */) pal = 7;
    return pal + 1 /* STARTREDPALS */;
  }

  if (p.bonusCount > 0) {
    let pal = (p.bonusCount + 7) >> 3;
    if (pal >= 4 /* NUMBONUSPALS */) pal = 3;
    return pal + 9 /* STARTBONUSPALS */;
  }

  const ironfeet = p.powers[3 /* pw_ironfeet */] | 0;
  if (ironfeet > 4 * 32 || (ironfeet > 0 && (ironfeet & 8) !== 0)) {
    return 13 /* RADIATIONPAL */;
  }

  return 0;
}

export interface ViewportLayout {
  /** 3D viewport in canvas pixels, top-left origin (y down). */
  vpX: number;
  vpY: number;
  vpW: number;
  vpH: number;
  /** Physical width / height of the 3D viewport. */
  vpAspect: number;
  /** tan(halfFovX) and tan(halfFovY) with 1.2x CRT pixel aspect correction. */
  tanHalfX: number;
  tanHalfY: number;
  /** Centered 4:3 HUD scale in full-canvas NDC [-1, 1]. */
  hudScaleX: number;
  hudScaleY: number;
  /** Normalized top-down 3D viewport vertical range for post-process iWorldPos. */
  viewOffsetY: number;
  viewScaleY: number;
}

/**
 * Compute status-bar-aware 3D viewport, 1.2x CRT pixel-aspect projection
 * tangents, and centered 4:3 UI framing.
 *
 * - Landscape / widescreen (canvasAspect >= 4:3): Hor+ widescreen 3D filling
 *   full canvas width (top 168/200 when statusBarVisible, 200/200 otherwise),
 *   with centered 4:3 HUD/UI (zero horizontal stretch).
 * - Narrow / portrait (canvasAspect < 4:3): cleanly letterboxed 4:3 frame so
 *   STBAR stays flush under the 3D view and FOV stays 90 deg horizontal.
 */
export function computeViewportLayout(
  canvasW: number,
  canvasH: number,
  statusBarVisible: boolean,
): ViewportLayout {
  const w = Math.max(1, canvasW);
  const h = Math.max(1, canvasH);
  const canvasAspect = w / h;
  const viewVirtH = statusBarVisible ? STBAR_Y : VIRT_H;
  const viewFrac = viewVirtH / VIRT_H;

  let hudW: number;
  let hudH: number;
  let hudY: number;
  if (canvasAspect >= CRT_DISPLAY_ASPECT) {
    hudH = h;
    hudW = h * CRT_DISPLAY_ASPECT;
    hudY = 0;
  } else {
    hudW = w;
    hudH = w / CRT_DISPLAY_ASPECT;
    hudY = (h - hudH) * 0.5;
  }

  const vpX = 0;
  const vpY = Math.max(0, Math.min(h - 1, Math.round(hudY)));
  const vpW = w;
  const vpH = Math.max(1, Math.min(h - vpY, Math.round(hudH * viewFrac)));
  const vpAspect = vpW / vpH;

  // Authentic 320x200 on 4:3 CRT: projection = 160 in logical pixels.
  // Vertical half-FOV spans viewVirtH/2 logical pixels -> (viewVirtH/2) / 160
  // (0.525 with status bar, 0.625 fullscreen). Scaling horizontal tangent by
  // vpAspect * 1.2 gives exact 90 deg HFOV at 4:3 and Hor+ widescreen on 16:9
  // while keeping every world unit 1.2x taller physically than wide.
  const tanHalfY = (viewVirtH * 0.5) / (VIRT_W * 0.5);
  const tanHalfX = tanHalfY * vpAspect * CRT_PIXEL_ASPECT;

  return {
    vpX,
    vpY,
    vpW,
    vpH,
    vpAspect,
    tanHalfX,
    tanHalfY,
    hudScaleX: hudW / w,
    hudScaleY: hudH / h,
    viewOffsetY: vpY / h,
    viewScaleY: vpH / h,
  };
}

export interface SidePanelRect {
  side: 'left' | 'right';
  x: number;
  y: number;
  w: number;
  h: number;
}

/**
 * Compute repeatable side-panel tile rects flanking the centered 320x32 STBAR
 * in 320x200 virtual coordinates when statusBarVisible is true and the canvas
 * is wider than 4:3 (hudScaleX < 1). Tiles anchor flush at STBAR's outer edges
 * (x = 0 and x = VIRT_W) so adjacent edges share bit-identical clip-space X.
 */
export function computeStatusBarSidePanels(
  hudScaleX: number,
  statusBarVisible: boolean,
  tileWidth: number,
  tileHeight = VIRT_H - STBAR_Y,
): SidePanelRect[] {
  if (!statusBarVisible || tileWidth <= 0 || tileHeight <= 0 || hudScaleX >= 1 - 1e-6) {
    return [];
  }
  const wingVirtW = (VIRT_W * 0.5) * (1 / Math.max(1e-4, hudScaleX) - 1);
  const tilesPerSide = Math.ceil((wingVirtW + 1e-3) / tileWidth);
  const panels: SidePanelRect[] = [];
  for (let i = 0; i < tilesPerSide; i++) {
    panels.push({
      side: 'left',
      x: -(i + 1) * tileWidth,
      y: STBAR_Y,
      w: tileWidth,
      h: tileHeight,
    });
  }
  for (let i = 0; i < tilesPerSide; i++) {
    panels.push({
      side: 'right',
      x: VIRT_W + i * tileWidth,
      y: STBAR_Y,
      w: tileWidth,
      h: tileHeight,
    });
  }
  return panels;
}

export interface PspriteRenderParams {
  x: number;
  y: number;
  /** Virtual-space Y clip bottom (168 with status bar, 200 without). */
  clipBottom: number;
  /** COLORMAP row 0..32 (0 = fullbright, 32 = invulnerability, 1 = light-amp). */
  cmapRow: number;
  /** True when Partial Invisibility fuzz is active (with 128-tic expiry flicker). */
  fuzz: boolean;
}

/**
 * Vanilla r_things.c R_DrawPSprite / R_DrawPlayerSprites parameters for a
 * weapon or muzzle-flash overlay:
 *   - Vertical shift (centery - BASEYCENTER) = -16 when status bar is visible
 *   - Clean bottom clip at y = 168 (STBAR top) or 200
 *   - Invisibility fuzz when powers[pw_invisibility] > 128 || (powers[2] & 8)
 *   - Respects fixedMap (32 = invulnerability, 1 = light-amp)
 *   - Otherwise fullbright state -> row 0, else sector (lightLevel>>4)+extraLight
 *     through vanilla scalelight[lightnum][MAXLIGHTSCALE-1] (startmap - 23).
 */
export function computePspriteRenderParams(
  player: {
    extraLight: number;
    powers: ArrayLike<number>;
    mo: { sector?: { lightLevel: number } | null } | null;
  },
  psp: { state: number; sx: number; sy: number },
  statusBarVisible: boolean,
  fixedMap: number,
): PspriteRenderParams {
  const yOffset = statusBarVisible ? (STBAR_Y / 2 - BASE_YCENTER) : 0; // -16 or 0
  const clipBottom = statusBarVisible ? STBAR_Y : VIRT_H;

  const invis = player.powers[2 /* pw_invisibility */] | 0;
  const fuzz = invis > 4 * 32 || (invis > 0 && (invis & 8) !== 0);

  let cmapRow: number;
  if (fixedMap >= 0) {
    cmapRow = fixedMap;
  } else if (states[psp.state]?.fullbright) {
    cmapRow = 0;
  } else {
    const sectorLight = player.mo?.sector?.lightLevel ?? 255;
    const lightNum = Math.max(0, Math.min(15, (sectorLight >> 4) + player.extraLight));
    const startMap = (15 - lightNum) * 4;
    // Vanilla R_InitLightTables: scalelight[lightNum][MAXLIGHTSCALE-1], j=47 -> j/2 = 23.
    cmapRow = Math.max(0, Math.min(31, startMap - 23));
  }

  return {
    x: psp.sx / FRACUNIT,
    y: psp.sy / FRACUNIT + yOffset,
    clipBottom,
    cmapRow,
    fuzz,
  };
}

export interface ClippedQuad {
  x: number;
  y: number;
  w: number;
  h: number;
  vMax: number;
}

/** Clip a virtual-space HUD quad cleanly at clipBottom (e.g. y = 168 above STBAR). */
export function clipHudQuad(
  x: number,
  y: number,
  w: number,
  h: number,
  clipBottom?: number,
): ClippedQuad | null {
  if (w <= 0 || h <= 0) return null;
  if (clipBottom === undefined || y + h <= clipBottom) {
    return { x, y, w, h, vMax: 1 };
  }
  if (y >= clipBottom) return null;
  const clippedH = clipBottom - y;
  return { x, y, w, h: clippedH, vMax: clippedH / h };
}

/**
 * Vanilla flat linear vertical sky texel row mapping:
 *   tex_y = 100 + (screen_y - centery) = 100 - ndcY * (160 * tanHalfY)
 * extended linearly for freecam pitch via forwardY, and clamped strictly to
 * [0, texHeight - 1] so v = 1.0 never reads out-of-bounds row 128.
 */
export function computeSkyTexelY(
  ndcY: number,
  tanHalfY: number,
  forwardY: number,
  texHeight: number,
): number {
  const texY = SKY_TEXTURE_MID - (ndcY * (VIRT_W * 0.5) * tanHalfY + 128 * forwardY);
  return Math.max(0, Math.min(texHeight - 1, Math.floor(texY)));
}
