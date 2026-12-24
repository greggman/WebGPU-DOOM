// Aspect-normalized image comparison (RMSE, MAE, windowed SSIM, pixel mismatch %,
// regional 3D viewport vs Status Bar metrics) and 3-panel diff composite sheets.

import {
  blitImage,
  createSolidImage,
  drawBitmapText,
  fillRect,
  resizeBox,
  type RgbaImage,
} from './png.js';

/** Canonical 4:3 CRT-corrected comparison grid (320x200 stretched 1.2x -> 320x240). */
export const NORM_WIDTH = 320;
export const NORM_HEIGHT = 240;
/** Top of STBAR in 320x240 normalized coordinates (168 * 1.2 = 201.6 -> 202). */
export const NORM_STBAR_Y = 202;

export interface RegionMetrics {
  rmse: number;
  mae: number;
  ssim: number;
  mismatchPct: number;
  maxDelta: number;
  meanSignedDeltaR: number;
  meanSignedDeltaG: number;
  meanSignedDeltaB: number;
}

export interface ComparisonMetrics {
  full: RegionMetrics;
  viewport: RegionMetrics;
  statusBar: RegionMetrics;
  /** Multi-scale perceptual SSIM (0.25*full + 0.45*half + 0.30*quarter): robust to 1px software-vs-GPU edge jitter. */
  msSsim: number;
  /** Coarse 80x60 structural SSIM: insensitive to 1px column shifts, highly sensitive to angle/layout/weapon errors. */
  macroSsim: number;
}

export interface ComparisonThresholds {
  /** Per-pixel max-RGB-channel difference tolerance for mismatchPct (0..255). */
  pixelTolerance: number;
  /** Maximum allowed full-frame RMSE (0..255). */
  maxRmse: number;
  /** Minimum allowed fine 320x240 windowed SSIM (0..1). */
  minSsim: number;
  /** Minimum allowed multi-scale perceptual SSIM (0..1). */
  minMsSsim: number;
  /** Minimum allowed coarse 80x60 structural SSIM (0..1). */
  minMacroSsim: number;
  /** Maximum allowed full-frame mismatched pixel percentage (0..100). */
  maxMismatchPct: number;
  /** Optional stricter thresholds on the 3D viewport (rows 0..201). */
  maxViewportRmse?: number;
  minViewportSsim?: number;
  /** Optional stricter thresholds on the Status Bar (rows 202..239). */
  maxStatusBarRmse?: number;
  minStatusBarSsim?: number;
  /** Maximum allowed mean RGB channel bias (catches missing/wrong palette tints). */
  maxMeanChannelBias?: number;
}

export const DEFAULT_THRESHOLDS: ComparisonThresholds = {
  pixelTolerance: 24,
  maxRmse: 24,
  minSsim: 0.55,
  minMsSsim: 0.65,
  minMacroSsim: 0.70,
  maxMismatchPct: 25,
  maxStatusBarRmse: 22,
  minStatusBarSsim: 0.88,
  maxMeanChannelBias: 16,
};

export interface FrameTelemetry {
  kind: 'title' | 'level';
  map: string;
  levelTime: number;
  x: number;
  y: number;
  z: number;
  viewZ: number;
  angle: number;
  health: number;
  armorPoints: number;
  readyWeapon: number;
  weaponOwned: boolean[];
  ammo: number[];
  palette: number;
  extraLight: number;
  automapActive: boolean;
  prndIndex: number;
}

export interface TelemetryDiff {
  field: string;
  expected: string | number | boolean;
  actual: string | number | boolean;
}

export interface TelemetryCheckOptions {
  enabled?: boolean;
  checkPosition?: boolean;
  checkAngle?: boolean;
  checkHealthArmor?: boolean;
  checkWeapon?: boolean;
  checkPalette?: boolean;
  checkAutomap?: boolean;
  checkPrnd?: boolean;
}

export const DEFAULT_TELEMETRY_CHECKS: Required<TelemetryCheckOptions> = {
  enabled: true,
  checkPosition: true,
  checkAngle: true,
  checkHealthArmor: true,
  checkWeapon: true,
  checkPalette: true,
  checkAutomap: true,
  checkPrnd: true,
};

export function normalizeFrame(img: RgbaImage): RgbaImage {
  return resizeBox(img, NORM_WIDTH, NORM_HEIGHT);
}

function luma(r: number, g: number, b: number): number {
  return 0.299 * r + 0.587 * g + 0.114 * b;
}

function computeRegionMetrics(
  a: RgbaImage,
  b: RgbaImage,
  yStart: number,
  yEnd: number,
  pixelTolerance: number,
): RegionMetrics {
  const w = a.width;
  const h = Math.max(1, yEnd - yStart);
  const pixelCount = w * h;

  let sqErrSum = 0;
  let absErrSum = 0;
  let mismatched = 0;
  let maxDelta = 0;
  let sumDr = 0;
  let sumDg = 0;
  let sumDb = 0;

  const lumA = new Float32Array(pixelCount);
  const lumB = new Float32Array(pixelCount);

  for (let y = yStart; y < yEnd; y++) {
    const rowOff = y * w * 4;
    const lumRow = (y - yStart) * w;
    for (let x = 0; x < w; x++) {
      const p = rowOff + x * 4;
      const dr = b.data[p] - a.data[p];
      const dg = b.data[p + 1] - a.data[p + 1];
      const db = b.data[p + 2] - a.data[p + 2];
      const adr = Math.abs(dr);
      const adg = Math.abs(dg);
      const adb = Math.abs(db);
      sqErrSum += dr * dr + dg * dg + db * db;
      absErrSum += adr + adg + adb;
      sumDr += dr;
      sumDg += dg;
      sumDb += db;

      const dMax = Math.max(adr, adg, adb);
      if (dMax > maxDelta) maxDelta = dMax;
      if (dMax > pixelTolerance) mismatched++;

      lumA[lumRow + x] = luma(a.data[p], a.data[p + 1], a.data[p + 2]);
      lumB[lumRow + x] = luma(b.data[p], b.data[p + 1], b.data[p + 2]);
    }
  }

  // 8x8 windowed SSIM (Wang et al. 2004, C1=(0.01*255)^2, C2=(0.03*255)^2)
  const C1 = (0.01 * 255) ** 2;
  const C2 = (0.03 * 255) ** 2;
  const win = 8;
  let ssimSum = 0;
  let winCount = 0;

  for (let by = 0; by + win <= h; by += win) {
    for (let bx = 0; bx + win <= w; bx += win) {
      let meanA = 0;
      let meanB = 0;
      const n = win * win;
      for (let dy = 0; dy < win; dy++) {
        const off = (by + dy) * w + bx;
        for (let dx = 0; dx < win; dx++) {
          meanA += lumA[off + dx];
          meanB += lumB[off + dx];
        }
      }
      meanA /= n;
      meanB /= n;

      let varA = 0;
      let varB = 0;
      let cov = 0;
      for (let dy = 0; dy < win; dy++) {
        const off = (by + dy) * w + bx;
        for (let dx = 0; dx < win; dx++) {
          const da = lumA[off + dx] - meanA;
          const db = lumB[off + dx] - meanB;
          varA += da * da;
          varB += db * db;
          cov += da * db;
        }
      }
      varA /= n;
      varB /= n;
      cov /= n;

      const num = (2 * meanA * meanB + C1) * (2 * cov + C2);
      const den = (meanA * meanA + meanB * meanB + C1) * (varA + varB + C2);
      ssimSum += den > 0 ? num / den : 1;
      winCount++;
    }
  }

  return {
    rmse: Math.sqrt(sqErrSum / (pixelCount * 3)),
    mae: absErrSum / (pixelCount * 3),
    ssim: winCount > 0 ? ssimSum / winCount : 1,
    mismatchPct: (mismatched / pixelCount) * 100,
    maxDelta,
    meanSignedDeltaR: sumDr / pixelCount,
    meanSignedDeltaG: sumDg / pixelCount,
    meanSignedDeltaB: sumDb / pixelCount,
  };
}

export function compareNormalizedImages(
  original: RgbaImage,
  actual: RgbaImage,
  pixelTolerance = DEFAULT_THRESHOLDS.pixelTolerance,
): ComparisonMetrics {
  if (original.width !== actual.width || original.height !== actual.height) {
    throw new Error(
      `Image size mismatch: ${original.width}x${original.height} vs ${actual.width}x${actual.height}`,
    );
  }
  const splitY = Math.min(original.height, NORM_STBAR_Y);
  const full = computeRegionMetrics(original, actual, 0, original.height, pixelTolerance);
  const viewport = computeRegionMetrics(original, actual, 0, splitY, pixelTolerance);
  const statusBar = computeRegionMetrics(original, actual, splitY, original.height, pixelTolerance);

  // Multi-scale perceptual SSIM on 1/2 and 1/4 area-downsampled grids
  const halfW = Math.max(8, original.width >> 1);
  const halfH = Math.max(8, original.height >> 1);
  const qtrW = Math.max(8, original.width >> 2);
  const qtrH = Math.max(8, original.height >> 2);
  const halfSsim = computeRegionMetrics(
    resizeBox(original, halfW, halfH),
    resizeBox(actual, halfW, halfH),
    0,
    halfH,
    pixelTolerance,
  ).ssim;
  const macroSsim = computeRegionMetrics(
    resizeBox(original, qtrW, qtrH),
    resizeBox(actual, qtrW, qtrH),
    0,
    qtrH,
    pixelTolerance,
  ).ssim;
  const msSsim = 0.25 * full.ssim + 0.45 * halfSsim + 0.30 * macroSsim;

  return { full, viewport, statusBar, msSsim, macroSsim };
}

export function evaluateThresholds(
  metrics: ComparisonMetrics,
  thresholds: ComparisonThresholds,
  includeStatusBar = true,
): string[] {
  const failures: string[] = [];
  if (metrics.full.rmse > thresholds.maxRmse) {
    failures.push(`full RMSE ${metrics.full.rmse.toFixed(2)} > ${thresholds.maxRmse}`);
  }
  if (metrics.full.ssim < thresholds.minSsim) {
    failures.push(`fine SSIM ${metrics.full.ssim.toFixed(4)} < ${thresholds.minSsim}`);
  }
  if (metrics.msSsim < thresholds.minMsSsim) {
    failures.push(`MS-SSIM ${metrics.msSsim.toFixed(4)} < ${thresholds.minMsSsim}`);
  }
  if (metrics.macroSsim < thresholds.minMacroSsim) {
    failures.push(`macro SSIM ${metrics.macroSsim.toFixed(4)} < ${thresholds.minMacroSsim}`);
  }
  if (metrics.full.mismatchPct > thresholds.maxMismatchPct) {
    failures.push(`full mismatch ${metrics.full.mismatchPct.toFixed(2)}% > ${thresholds.maxMismatchPct}%`);
  }
  if (thresholds.maxViewportRmse !== undefined && metrics.viewport.rmse > thresholds.maxViewportRmse) {
    failures.push(`viewport RMSE ${metrics.viewport.rmse.toFixed(2)} > ${thresholds.maxViewportRmse}`);
  }
  if (thresholds.minViewportSsim !== undefined && metrics.viewport.ssim < thresholds.minViewportSsim) {
    failures.push(`viewport SSIM ${metrics.viewport.ssim.toFixed(4)} < ${thresholds.minViewportSsim}`);
  }
  if (includeStatusBar) {
    if (thresholds.maxStatusBarRmse !== undefined && metrics.statusBar.rmse > thresholds.maxStatusBarRmse) {
      failures.push(`statusBar RMSE ${metrics.statusBar.rmse.toFixed(2)} > ${thresholds.maxStatusBarRmse}`);
    }
    if (thresholds.minStatusBarSsim !== undefined && metrics.statusBar.ssim < thresholds.minStatusBarSsim) {
      failures.push(`statusBar SSIM ${metrics.statusBar.ssim.toFixed(4)} < ${thresholds.minStatusBarSsim}`);
    }
  }
  if (thresholds.maxMeanChannelBias !== undefined) {
    const bias = Math.max(
      Math.abs(metrics.full.meanSignedDeltaR),
      Math.abs(metrics.full.meanSignedDeltaG),
      Math.abs(metrics.full.meanSignedDeltaB),
    );
    if (bias > thresholds.maxMeanChannelBias) {
      failures.push(`color cast bias ${bias.toFixed(2)} > ${thresholds.maxMeanChannelBias}`);
    }
  }
  return failures;
}

export function compareTelemetry(
  expected: FrameTelemetry,
  actual: FrameTelemetry,
  opts: TelemetryCheckOptions = {},
): TelemetryDiff[] {
  const cfg = { ...DEFAULT_TELEMETRY_CHECKS, ...opts };
  if (!cfg.enabled || expected.kind === 'title') return [];

  const diffs: TelemetryDiff[] = [];
  const check = (field: string, e: string | number | boolean, a: string | number | boolean): void => {
    if (e !== a) diffs.push({ field, expected: e, actual: a });
  };

  check('map', expected.map, actual.map);
  check('levelTime', expected.levelTime, actual.levelTime);
  if (cfg.checkPosition) {
    check('x', expected.x, actual.x);
    check('y', expected.y, actual.y);
    check('z', expected.z, actual.z);
  }
  if (cfg.checkAngle) {
    check('angle', expected.angle >>> 0, actual.angle >>> 0);
  }
  if (cfg.checkHealthArmor) {
    check('health', expected.health, actual.health);
    check('armorPoints', expected.armorPoints, actual.armorPoints);
  }
  if (cfg.checkWeapon) {
    check('readyWeapon', expected.readyWeapon, actual.readyWeapon);
  }
  if (cfg.checkPalette) {
    check('palette', expected.palette, actual.palette);
  }
  if (cfg.checkAutomap) {
    check('automapActive', expected.automapActive, actual.automapActive);
  }
  if (cfg.checkPrnd) {
    check('prndIndex', expected.prndIndex, actual.prndIndex);
  }
  return diffs;
}

/** Generate a visual diff heatmap highlighting pixel differences over a dimmed grayscale reference. */
export function buildDiffHeatmap(
  original: RgbaImage,
  actual: RgbaImage,
  pixelTolerance = DEFAULT_THRESHOLDS.pixelTolerance,
): RgbaImage {
  const w = original.width;
  const h = original.height;
  const out = new Uint8Array(w * h * 4);

  for (let i = 0; i < w * h * 4; i += 4) {
    const dr = Math.abs(actual.data[i] - original.data[i]);
    const dg = Math.abs(actual.data[i + 1] - original.data[i + 1]);
    const db = Math.abs(actual.data[i + 2] - original.data[i + 2]);
    const d = Math.max(dr, dg, db);
    const base = Math.round(luma(original.data[i], original.data[i + 1], original.data[i + 2]) * 0.25);

    if (d <= 8) {
      out[i] = base;
      out[i + 1] = base;
      out[i + 2] = base;
    } else if (d <= pixelTolerance) {
      // Minor subpixel/edge rasterization difference: muted cyan
      const t = (d - 8) / Math.max(1, pixelTolerance - 8);
      out[i] = Math.round(base * (1 - t));
      out[i + 1] = Math.round(base + (150 - base) * t);
      out[i + 2] = Math.round(base + (220 - base) * t);
    } else {
      // Significant discrepancy: bright yellow -> orange -> hot magenta/red
      const t = Math.min(1, (d - pixelTolerance) / 110);
      out[i] = 255;
      out[i + 1] = Math.round(230 * (1 - t * 0.9));
      out[i + 2] = Math.round(40 + t * 140);
    }
    out[i + 3] = 255;
  }

  return { width: w, height: h, data: out };
}

/**
 * Render a 3-panel side-by-side comparison sheet:
 *   [ Original DOOM (Chocolate Doom) | WebGPU-DOOM (Retro) | Diff Heatmap ]
 * with a clean header & footer showing scenario, tic, PASS/FAIL badge, and metrics.
 */
export function buildSideBySideComposite(params: {
  title: string;
  original: RgbaImage;
  actual: RgbaImage;
  diff: RgbaImage;
  metrics: ComparisonMetrics;
  passed: boolean;
  rightLabel?: string;
}): RgbaImage {
  const { title, original, actual, diff, metrics, passed, rightLabel = 'WEBGPU-DOOM (RETRO)' } = params;
  const pw = original.width;
  const ph = original.height;
  const pad = 12;
  const topBar = 36;
  const bottomBar = 28;
  const totalW = pw * 3 + pad * 4;
  const totalH = topBar + ph + bottomBar + pad;

  const sheet = createSolidImage(totalW, totalH, 16, 18, 22);

  // Header bar + PASS/FAIL pill
  fillRect(sheet, 0, 0, totalW, topBar - 2, 24, 27, 34);
  const badgeColor: [number, number, number] = passed ? [34, 168, 84] : [215, 58, 73];
  fillRect(sheet, pad, 7, 54, 18, badgeColor[0], badgeColor[1], badgeColor[2]);
  drawBitmapText(sheet, passed ? 'PASS' : 'FAIL', pad + 8, 12, [255, 255, 255], 1);
  drawBitmapText(sheet, title, pad + 64, 12, [235, 240, 248], 1);

  // Panel subtitles
  const x0 = pad;
  const x1 = pad * 2 + pw;
  const x2 = pad * 3 + pw * 2;
  const imgY = topBar + 2;

  // Panel borders
  const borderCol: [number, number, number] = passed ? [58, 66, 78] : [200, 62, 74];
  fillRect(sheet, x0 - 1, imgY - 1, pw + 2, ph + 2, 58, 66, 78);
  fillRect(sheet, x1 - 1, imgY - 1, pw + 2, ph + 2, borderCol[0], borderCol[1], borderCol[2]);
  fillRect(sheet, x2 - 1, imgY - 1, pw + 2, ph + 2, borderCol[0], borderCol[1], borderCol[2]);

  blitImage(sheet, original, x0, imgY);
  blitImage(sheet, actual, x1, imgY);
  blitImage(sheet, diff, x2, imgY);

  const labelY = imgY + ph + 7;
  drawBitmapText(sheet, 'ORIGINAL DOOM (CHOCOLATE 3.1.1)', x0, labelY, [180, 195, 215], 1);
  drawBitmapText(sheet, rightLabel, x1, labelY, [180, 195, 215], 1);
  drawBitmapText(
    sheet,
    `DIFF | RMSE=${metrics.full.rmse.toFixed(1)} MS=${metrics.msSsim.toFixed(3)} PX=${metrics.full.mismatchPct.toFixed(1)}%`,
    x2,
    labelY,
    passed ? [140, 225, 170] : [255, 130, 140],
    1,
  );

  return sheet;
}
