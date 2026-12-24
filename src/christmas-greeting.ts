// DOOM-inspired customizable holiday greeting banner for the main menu.
//
// Security: query-parameter greetings (?greeting=, ?holidayGreeting=, ?message=)
// are strictly sanitized (control/bidi characters stripped, whitespace collapsed,
// capped to MAX_HOLIDAY_GREETING_LENGTH) and rendered exclusively via Canvas 2D
// fillText into a GPU HUD texture — zero DOM/HTML/SVG injection sinks.

import type { IndexedImage } from './patch.js';

export const HOLIDAY_BANNER_PATCH_NAME = '__HOLIDAY_BANNER__';
export const DEFAULT_HOLIDAY_GREETING = 'Happy Holidays!';
export const MAX_HOLIDAY_GREETING_LENGTH = 64;

/** Virtual 320x200 HUD rect replacing M_DOOM (y=2..60 sits cleanly above items at y=64). */
export const HOLIDAY_BANNER_VIRT_X = 32;
export const HOLIDAY_BANNER_VIRT_Y = 2;
export const HOLIDAY_BANNER_VIRT_W = 256;
export const HOLIDAY_BANNER_VIRT_H = 58;

const UPSCALE_FACTOR = 4;
export const HOLIDAY_BANNER_HD_W = HOLIDAY_BANNER_VIRT_W * UPSCALE_FACTOR; // 1024
export const HOLIDAY_BANNER_HD_H = HOLIDAY_BANNER_VIRT_H * UPSCALE_FACTOR; // 232

export type HolidayBannerStyle = 'retro' | 'upscaled';

export interface ParsedHolidayGreeting {
  /** Sanitized custom greeting when explicitly provided via URL, else null. */
  readonly greeting: string | null;
  /** True when the URL explicitly supplied a valid non-empty greeting parameter. */
  readonly explicit: boolean;
}

// Control chars (C0/C1) + zero-width / bidirectional spoofing controls.
const UNSAFE_CHARS_RE = /[\u0000-\u001F\u007F-\u009F\u200B-\u200F\u202A-\u202E\u2066-\u2069\uFEFF]/g;

const graphemeSegmenter: Intl.Segmenter | null =
  typeof Intl !== 'undefined' && typeof Intl.Segmenter === 'function'
    ? new Intl.Segmenter(undefined, { granularity: 'grapheme' })
    : null;

/**
 * Split text into user-perceived characters (grapheme clusters) so length caps and
 * line splits never cut an emoji's surrogate pair or detach a combining mark.
 * Falls back to Unicode code points where Intl.Segmenter is unavailable.
 */
export function splitGraphemes(text: string): string[] {
  if (graphemeSegmenter) return Array.from(graphemeSegmenter.segment(text), (s) => s.segment);
  return [...text];
}

/**
 * Sanitize an untrusted greeting string for safe Canvas 2D rendering.
 * Returns null if the sanitized string is empty.
 */
export function sanitizeHolidayGreeting(raw: string | null | undefined): string | null {
  if (typeof raw !== 'string') return null;
  const cleaned = raw
    .replace(UNSAFE_CHARS_RE, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return null;
  const chars = splitGraphemes(cleaned);
  if (chars.length <= MAX_HOLIDAY_GREETING_LENGTH) return cleaned;
  return chars.slice(0, MAX_HOLIDAY_GREETING_LENGTH).join('').trimEnd() || null;
}

/**
 * Parse customizable greeting query parameters (?greeting=..., ?holidayGreeting=..., ?message=...).
 * Case-insensitive fallback handles ?holidaygreeting=... cleanly too.
 */
export function parseHolidayGreetingFromSearch(search: string): ParsedHolidayGreeting {
  const params = new URLSearchParams(search);
  let raw: string | null =
    params.get('greeting')
    ?? params.get('holidayGreeting')
    ?? params.get('message');

  if (raw === null) {
    params.forEach((v, k) => {
      if (raw !== null) return;
      const low = k.toLowerCase();
      if (low === 'greeting' || low === 'holidaygreeting' || low === 'message') {
        raw = v;
      }
    });
  }

  const sanitized = sanitizeHolidayGreeting(raw);
  if (!sanitized) return { greeting: null, explicit: false };
  return { greeting: sanitized, explicit: true };
}

/**
 * Resolve the effective menu greeting and whether the holiday banner should replace M_DOOM.
 * Shows the DOOM-styled banner whenever a Christmas pack is active OR ?greeting= is explicitly passed.
 */
export function resolveHolidayBannerState(
  isChristmasPack: boolean,
  customGreeting: string | null,
): { visible: boolean; text: string } {
  const clean = sanitizeHolidayGreeting(customGreeting);
  if (!isChristmasPack && !clean) {
    return { visible: false, text: DEFAULT_HOLIDAY_GREETING };
  }
  return { visible: true, text: clean ?? DEFAULT_HOLIDAY_GREETING };
}

/** Split a greeting into 1 or 2 balanced uppercase display lines for the banner. */
export function splitGreetingLines(text: string): string[] {
  const upper = (sanitizeHolidayGreeting(text) ?? DEFAULT_HOLIDAY_GREETING).toUpperCase();
  const glyphs = splitGraphemes(upper);
  if (glyphs.length <= 17) return [upper];

  const words = upper.split(' ').filter(Boolean);
  if (words.length <= 1) {
    const mid = Math.ceil(glyphs.length / 2);
    return [glyphs.slice(0, mid).join(''), glyphs.slice(mid).join('')];
  }

  const glyphLen = (s: string): number => splitGraphemes(s).length;
  let bestIdx = 1;
  let bestDiff = Infinity;
  for (let i = 1; i < words.length; i++) {
    const leftLen = glyphLen(words.slice(0, i).join(' '));
    const rightLen = glyphLen(words.slice(i).join(' '));
    const diff = Math.abs(leftLen - rightLen);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }
  return [words.slice(0, bestIdx).join(' '), words.slice(bestIdx).join(' ')];
}

/** Placeholder transparent patch registered in the HUD atlas so M_HOLIDAY has exact virtual metrics. */
export function createHolidayBannerPlaceholderPatch(): IndexedImage {
  return {
    width: HOLIDAY_BANNER_VIRT_W,
    height: HOLIDAY_BANNER_VIRT_H,
    leftOffset: 0,
    topOffset: 0,
    data: new Uint8Array(HOLIDAY_BANNER_VIRT_W * HOLIDAY_BANNER_VIRT_H * 2),
  };
}

/** Draw a decorative holly cluster (dark-emerald notched leaves + glossy ruby berries). */
function drawHollyCluster(
  ctx: CanvasRenderingContext2D,
  cx: number,
  cy: number,
  scale: number,
  flipX: number,
): void {
  ctx.save();
  ctx.translate(cx, cy);
  ctx.scale(flipX * scale, scale);

  const drawLeaf = (angle: number, len: number, wid: number): void => {
    ctx.save();
    ctx.rotate(angle);
    ctx.beginPath();
    ctx.moveTo(0, 0);
    ctx.quadraticCurveTo(len * 0.28, -wid * 1.15, len * 0.52, -wid * 0.55);
    ctx.quadraticCurveTo(len * 0.72, -wid * 0.95, len, 0);
    ctx.quadraticCurveTo(len * 0.72, wid * 0.95, len * 0.52, wid * 0.55);
    ctx.quadraticCurveTo(len * 0.28, wid * 1.15, 0, 0);
    ctx.closePath();

    const leafGrad = ctx.createLinearGradient(0, -wid, len, wid);
    leafGrad.addColorStop(0, '#125a24');
    leafGrad.addColorStop(0.5, '#1d8c37');
    leafGrad.addColorStop(1, '#0b3d17');
    ctx.fillStyle = leafGrad;
    ctx.fill();
    ctx.lineWidth = 2.6;
    ctx.strokeStyle = '#051a0a';
    ctx.stroke();

    // Central leaf vein highlight
    ctx.beginPath();
    ctx.moveTo(4, 0);
    ctx.lineTo(len * 0.85, 0);
    ctx.lineWidth = 1.6;
    ctx.strokeStyle = '#6fe07c';
    ctx.stroke();
    ctx.restore();
  };

  drawLeaf(-0.52, 40, 14);
  drawLeaf(0.42, 36, 13);
  drawLeaf(2.35, 32, 12);

  // Three glossy crimson holly berries
  const berries: Array<[number, number, number]> = [
    [-2, -2, 7.2],
    [7, 3, 6.6],
    [-6, 6, 6.2],
  ];
  for (const [bx, by, r] of berries) {
    const bg = ctx.createRadialGradient(bx - r * 0.3, by - r * 0.3, r * 0.15, bx, by, r);
    bg.addColorStop(0, '#ff9a8a');
    bg.addColorStop(0.35, '#e81818');
    bg.addColorStop(1, '#5e0404');
    ctx.beginPath();
    ctx.arc(bx, by, r, 0, Math.PI * 2);
    ctx.fillStyle = bg;
    ctx.fill();
    ctx.lineWidth = 2.0;
    ctx.strokeStyle = '#1f0202';
    ctx.stroke();
  }

  ctx.restore();
}

/**
 * Render a DOOM-logo-inspired metallic beveled greeting banner to an HTMLCanvasElement.
 *   - 'upscaled': crisp 1024x232 hi-res metallic display banner
 *   - 'retro':    crisp 256x58 pixel-art banner with hard cutout alpha & retro sheen
 */
export function renderDoomGreetingCanvas(
  rawText: string,
  style: HolidayBannerStyle = 'upscaled',
): HTMLCanvasElement {
  const text = sanitizeHolidayGreeting(rawText) ?? DEFAULT_HOLIDAY_GREETING;
  const lines = splitGreetingLines(text);

  const hi = document.createElement('canvas');
  hi.width = HOLIDAY_BANNER_HD_W;
  hi.height = HOLIDAY_BANNER_HD_H;
  const ctx = hi.getContext('2d')!;
  ctx.clearRect(0, 0, hi.width, hi.height);

  const padX = 56;
  const maxTextW = hi.width - padX * 2;
  const isTwoLine = lines.length > 1;
  const baseFontPx = isTwoLine ? 82 : 124;

  // Measure and fit font size so every line stays comfortably inside the banner.
  let fontPx = baseFontPx;
  const makeFont = (px: number): string =>
    `900 ${px}px "Impact", "Arial Narrow", "Arial Black", "Helvetica Neue", sans-serif`;
  ctx.font = makeFont(fontPx);
  let widest = 1;
  for (const line of lines) {
    widest = Math.max(widest, ctx.measureText(line).width);
  }
  if (widest > maxTextW) {
    fontPx = Math.max(28, Math.floor(fontPx * (maxTextW / widest)));
  }

  const lineGap = Math.round(fontPx * 1.04);
  const blockH = isTwoLine ? lineGap * 1.92 : fontPx * 0.96;
  const startY = Math.round((hi.height - blockH) * 0.5 + fontPx * 0.78);

  // Subtle dark translucent crimson-gold emblem backplate glow behind letters for readability
  // over bright scenes / TITLEPIC without hiding DOOM's background.
  ctx.save();
  const aura = ctx.createRadialGradient(
    hi.width * 0.5, hi.height * 0.48, 20,
    hi.width * 0.5, hi.height * 0.48, hi.width * 0.48,
  );
  aura.addColorStop(0, 'rgba(32, 6, 4, 0.48)');
  aura.addColorStop(0.65, 'rgba(18, 4, 2, 0.22)');
  aura.addColorStop(1, 'rgba(0, 0, 0, 0.0)');
  ctx.fillStyle = aura;
  ctx.fillRect(0, 0, hi.width, hi.height);
  ctx.restore();

  const drawStyledLine = (line: string, cy: number): number => {
    ctx.save();
    ctx.font = makeFont(fontPx);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'alphabetic';
    ctx.lineJoin = 'miter';
    ctx.miterLimit = 3;

    // Slight classic DOOM horizontal stretch + dramatic arched letter heights. The
    // per-letter arch only suits basic Latin: any other script is drawn as one run so
    // Canvas can shape it (Arabic joining, combining marks) and order it (RTL).
    const perLetter = /^[\x20-\x7E]*$/.test(line);
    const chars = perLetter ? [...line] : [line];
    const advances = chars.map((ch) => ctx.measureText(ch).width);
    const tracking = Math.max(2, fontPx * 0.035);
    const totalW = advances.reduce((a, b) => a + b, 0) + Math.max(0, chars.length - 1) * tracking;
    const scaleX = totalW > maxTextW ? maxTextW / totalW : 1;

    const localTopY = -fontPx * 0.78;
    const localBotY = fontPx * 0.04;
    const cxCenter = hi.width * 0.5;

    const renderPass = (
      dx: number,
      dy: number,
      fillStyle: string | CanvasGradient | null,
      strokeStyle: string | CanvasGradient | null,
      lineWidth: number,
      clipSnow = false,
    ): void => {
      let pen = cxCenter - (totalW * scaleX) * 0.5;
      for (let i = 0; i < chars.length; i++) {
        const ch = chars[i];
        const adv = advances[i] * scaleX;
        const charCx = pen + adv * 0.5;
        // Classic DOOM silhouette: outer letters flare subtly taller downward (V-arch)
        const normX = chars.length > 1 ? ((i / (chars.length - 1)) * 2 - 1) : 0;
        const flareY = 1.0 + normX * normX * (isTwoLine ? 0.08 : 0.14);
        const dropShift = normX * normX * (isTwoLine ? 4 : 9);

        ctx.save();
        ctx.translate(charCx + dx, cy + dy + dropShift);
        ctx.scale(scaleX, flareY);
        if (clipSnow) {
          ctx.beginPath();
          ctx.rect(-adv * 0.8 / scaleX, localTopY - fontPx * 0.10, (adv * 1.6) / scaleX, fontPx * 0.21);
          ctx.clip();
        }
        if (strokeStyle && lineWidth > 0) {
          ctx.strokeStyle = strokeStyle;
          ctx.lineWidth = lineWidth / Math.max(0.5, scaleX);
          ctx.strokeText(ch, 0, 0);
        }
        if (fillStyle) {
          ctx.fillStyle = fillStyle;
          ctx.fillText(ch, 0, 0);
        }
        ctx.restore();
        pen += adv + tracking * scaleX;
      }
    };

    // 1. Deep dark drop shadow
    renderPass(9, 13, 'rgba(0, 0, 0, 0.85)', 'rgba(0, 0, 0, 0.85)', Math.max(10, fontPx * 0.14));

    // 2. Stepped 3D cast-metal DOOM bevel extrusion
    const extrudeSteps = isTwoLine ? 7 : 10;
    for (let s = extrudeSteps; s >= 1; s--) {
      const shade = Math.round(28 + (extrudeSteps - s) * 7);
      const redTint = Math.round(shade * 1.45);
      const col = `rgb(${Math.min(130, redTint)}, ${Math.round(shade * 0.68)}, ${Math.round(shade * 0.42)})`;
      renderPass(s * 0.55, s * 1.15, col, '#120604', Math.max(6, fontPx * 0.085));
    }

    // 3. Heavy dark iron outline framing the metallic face
    renderPass(0, 0, null, '#090a12', Math.max(8, fontPx * 0.11));

    // 4. Authentic DOOM metallic steel-blue top -> molten gold/orange/crimson bottom gradient
    //    (defined in local glyph coords because renderPass translates to (charCx, cy)!)
    const faceGrad = ctx.createLinearGradient(0, localTopY, 0, localBotY);
    faceGrad.addColorStop(0.00, '#c8e4ff'); // icy chrome highlight
    faceGrad.addColorStop(0.14, '#5a94d8'); // classic DOOM cobalt steel-blue
    faceGrad.addColorStop(0.36, '#234c8c'); // deep brushed DOOM blue
    faceGrad.addColorStop(0.47, '#111d34'); // razor metallic horizon reflection line
    faceGrad.addColorStop(0.53, '#ffe052'); // molten holiday gold glint
    faceGrad.addColorStop(0.68, '#f06814'); // fiery DOOM molten orange
    faceGrad.addColorStop(0.86, '#d41a14'); // rich festive crimson
    faceGrad.addColorStop(1.00, '#780808'); // deep blood-crimson base
    renderPass(0, 0, faceGrad, null, 0);

    // 5. Crisp inner metallic bevel highlight rim
    const rimGrad = ctx.createLinearGradient(0, localTopY, 0, localBotY);
    rimGrad.addColorStop(0.00, 'rgba(255, 255, 255, 0.78)');
    rimGrad.addColorStop(0.42, 'rgba(130, 195, 255, 0.42)');
    rimGrad.addColorStop(0.54, 'rgba(255, 232, 118, 0.62)');
    rimGrad.addColorStop(1.00, 'rgba(255, 96, 48, 0.30)');
    renderPass(0, -1.5, null, rimGrad, Math.max(2.4, fontPx * 0.025));

    // 6. Delicate frosty snow-caps resting along the top crown of each letter
    const snowGrad = ctx.createLinearGradient(0, localTopY - fontPx * 0.04, 0, localTopY + fontPx * 0.14);
    snowGrad.addColorStop(0.00, 'rgba(255, 255, 255, 0.96)');
    snowGrad.addColorStop(0.55, 'rgba(224, 244, 255, 0.78)');
    snowGrad.addColorStop(1.00, 'rgba(140, 195, 240, 0.00)');
    renderPass(0, -1.5, snowGrad, 'rgba(255, 255, 255, 0.45)', Math.max(1.2, fontPx * 0.012), true);

    ctx.restore();
    return Math.min(maxTextW, totalW * scaleX);
  };

  let firstLineW = maxTextW;
  for (let i = 0; i < lines.length; i++) {
    const lw = drawStyledLine(lines[i], startY + i * lineGap);
    if (i === 0) firstLineW = lw;
  }

  // Festive holly & crimson berry accents hugging the upper corners of line 1
  const hollyOffset = Math.min(hi.width * 0.5 - 56, firstLineW * 0.5 + 10);
  const hollyY = Math.max(38, startY - fontPx * 0.72);
  drawHollyCluster(ctx, hi.width * 0.5 - hollyOffset, hollyY, isTwoLine ? 0.95 : 1.15, 1);
  drawHollyCluster(ctx, hi.width * 0.5 + hollyOffset, hollyY, isTwoLine ? 0.95 : 1.15, -1);

  if (style === 'upscaled') return hi;

  // Crisp retro pixel-art banner (256x58) with clean hard alpha edges matching 1993 DOOM HUD patches
  const retro = document.createElement('canvas');
  retro.width = HOLIDAY_BANNER_VIRT_W;
  retro.height = HOLIDAY_BANNER_VIRT_H;
  const rctx = retro.getContext('2d')!;
  rctx.imageSmoothingEnabled = true;
  rctx.imageSmoothingQuality = 'high';
  rctx.drawImage(hi, 0, 0, retro.width, retro.height);

  const img = rctx.getImageData(0, 0, retro.width, retro.height);
  const d = img.data;
  for (let i = 0; i < d.length; i += 4) {
    const a = d[i + 3];
    if (a < 108) {
      d[i] = 0; d[i + 1] = 0; d[i + 2] = 0; d[i + 3] = 0;
    } else {
      // Subtle 5-bit-per-channel color stepping gives authentic crisp VGA/DOOM pixel feel
      d[i + 0] = Math.min(255, Math.round(d[i + 0] / 8) * 8);
      d[i + 1] = Math.min(255, Math.round(d[i + 1] / 8) * 8);
      d[i + 2] = Math.min(255, Math.round(d[i + 2] / 8) * 8);
      d[i + 3] = 255;
    }
  }
  rctx.putImageData(img, 0, 0);
  return retro;
}
