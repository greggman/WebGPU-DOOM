// Self-contained JSON & HTML visual regression report generator.
// All dynamic values are strictly HTML-escaped; report HTML uses static markup
// with a strict Content-Security-Policy and zero inline scripts.

import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type {
  ComparisonMetrics,
  ComparisonThresholds,
  FrameTelemetry,
  TelemetryDiff,
} from './compare.js';

export interface FrameReportEntry {
  scenarioId: string;
  tic: number;
  label: string;
  passed: boolean;
  failures: string[];
  telemetryDiffs: TelemetryDiff[];
  metrics: ComparisonMetrics;
  thresholds: ComparisonThresholds;
  nativeTelemetry: FrameTelemetry;
  webTelemetry: FrameTelemetry;
  /** Relative paths from the report directory. */
  compositeRelPath: string;
  nativeRelPath: string;
  webRelPath: string;
  diffRelPath: string;
  snapshotMetrics?: ComparisonMetrics;
}

export interface ScenarioReportEntry {
  id: string;
  name: string;
  description: string;
  kind: string;
  passed: boolean;
  nativeMs: number;
  webMs: number;
  frames: FrameReportEntry[];
}

export interface VisualRegressionReport {
  generatedAt: string;
  mode: 'live' | 'snapshots-only';
  nativeEngine: string;
  webBackend: string;
  injectAngleOffsetDeg: number;
  passed: boolean;
  totalScenarios: number;
  passedScenarios: number;
  totalFrames: number;
  passedFrames: number;
  durationMs: number;
  scenarios: ScenarioReportEntry[];
}

function escapeHtml(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function fmtAngleDeg(bam: number): string {
  const deg = (((bam >>> 0) / 4294967296) * 360) % 360;
  return `${deg.toFixed(1)}°`;
}

function renderFrameCard(frame: FrameReportEntry): string {
  const statusClass = frame.passed ? 'pass' : 'fail';
  const statusText = frame.passed ? 'PASS' : 'FAIL';
  const m = frame.metrics;

  const failureBlock =
    frame.failures.length > 0 || frame.telemetryDiffs.length > 0
      ? `<div class="failure-box">
          <strong>Discrepancies detected:</strong>
          <ul>
            ${frame.failures.map((f) => `<li>Visual: ${escapeHtml(f)}</li>`).join('')}
            ${frame.telemetryDiffs
              .map(
                (d) =>
                  `<li>Telemetry <code>${escapeHtml(d.field)}</code>: Original=<code>${escapeHtml(String(d.expected))}</code> vs WebGPU=<code>${escapeHtml(String(d.actual))}</code></li>`,
              )
              .join('')}
          </ul>
        </div>`
      : '';

  const nt = frame.nativeTelemetry;
  const wt = frame.webTelemetry;
  const telemetryRow =
    nt.kind === 'title'
      ? `<div class="meta-line">Screen: <code>TITLEPIC</code></div>`
      : `<div class="meta-line">
          Map <code>${escapeHtml(nt.map)}</code> ·
          Pos <code>(${nt.x >> 16}, ${nt.y >> 16})</code> vs <code>(${wt.x >> 16}, ${wt.y >> 16})</code> ·
          Angle <code>${fmtAngleDeg(nt.angle)}</code> vs <code>${fmtAngleDeg(wt.angle)}</code> ·
          HP <code>${nt.health}</code>/<code>${wt.health}</code> ·
          Weapon <code>${nt.readyWeapon}</code>/<code>${wt.readyWeapon}</code> ·
          Pal <code>${nt.palette}</code>/<code>${wt.palette}</code> ·
          PRND <code>${nt.prndIndex}</code>/<code>${wt.prndIndex}</code>
        </div>`;

  return `<article class="frame-card ${statusClass}">
    <header class="frame-header">
      <div class="frame-title">
        <span class="badge ${statusClass}">${statusText}</span>
        <strong>${escapeHtml(frame.label)}</strong>
        <span class="muted">tic ${frame.tic}</span>
      </div>
      <div class="metrics-pills">
        <span class="pill">RMSE <b>${m.full.rmse.toFixed(2)}</b> / ${frame.thresholds.maxRmse}</span>
        <span class="pill">MS-SSIM <b>${m.msSsim.toFixed(4)}</b> / ${frame.thresholds.minMsSsim}</span>
        <span class="pill">Macro <b>${m.macroSsim.toFixed(4)}</b> / ${frame.thresholds.minMacroSsim}</span>
        <span class="pill">DiffPx <b>${m.full.mismatchPct.toFixed(2)}%</b> / ${frame.thresholds.maxMismatchPct}%</span>
        <span class="pill">STBAR <b>${m.statusBar.ssim.toFixed(4)}</b></span>
      </div>
    </header>
    ${telemetryRow}
    ${failureBlock}
    <div class="composite-wrap">
      <a href="${escapeHtml(frame.compositeRelPath)}" target="_blank" rel="noopener noreferrer">
        <img src="${escapeHtml(frame.compositeRelPath)}" alt="${escapeHtml(frame.scenarioId)} tic ${frame.tic} comparison" loading="lazy" />
      </a>
    </div>
    <details class="frame-details">
      <summary>Regional metrics &amp; individual PNG links</summary>
      <table class="metrics-table">
        <thead>
          <tr><th>Region</th><th>RMSE</th><th>MAE</th><th>SSIM</th><th>Mismatch %</th><th>Max Δ</th></tr>
        </thead>
        <tbody>
          <tr>
            <td>Full Frame (320×240)</td>
            <td>${m.full.rmse.toFixed(2)}</td>
            <td>${m.full.mae.toFixed(2)}</td>
            <td>${m.full.ssim.toFixed(4)}</td>
            <td>${m.full.mismatchPct.toFixed(2)}%</td>
            <td>${m.full.maxDelta}</td>
          </tr>
          <tr>
            <td>3D Viewport (rows 0–201)</td>
            <td>${m.viewport.rmse.toFixed(2)}</td>
            <td>${m.viewport.mae.toFixed(2)}</td>
            <td>${m.viewport.ssim.toFixed(4)}</td>
            <td>${m.viewport.mismatchPct.toFixed(2)}%</td>
            <td>${m.viewport.maxDelta}</td>
          </tr>
          <tr>
            <td>Status Bar (rows 202–239)</td>
            <td>${m.statusBar.rmse.toFixed(2)}</td>
            <td>${m.statusBar.mae.toFixed(2)}</td>
            <td>${m.statusBar.ssim.toFixed(4)}</td>
            <td>${m.statusBar.mismatchPct.toFixed(2)}%</td>
            <td>${m.statusBar.maxDelta}</td>
          </tr>
        </tbody>
      </table>
      <div class="raw-links">
        <a href="${escapeHtml(frame.nativeRelPath)}">Original DOOM PNG</a> ·
        <a href="${escapeHtml(frame.webRelPath)}">WebGPU-DOOM PNG</a> ·
        <a href="${escapeHtml(frame.diffRelPath)}">Diff Heatmap PNG</a>
      </div>
    </details>
  </article>`;
}

export function writeReports(outDir: string, report: VisualRegressionReport): {
  jsonPath: string;
  htmlPath: string;
} {
  const jsonPath = join(outDir, 'report.json');
  const htmlPath = join(outDir, 'report.html');
  writeFileSync(jsonPath, JSON.stringify(report, null, 2) + '\n', 'utf8');

  const overallClass = report.passed ? 'pass' : 'fail';
  const overallText = report.passed ? 'ALL CHECKS PASSED' : 'REGRESSIONS DETECTED';
  const perturbBanner =
    report.injectAngleOffsetDeg !== 0
      ? `<div class="perturb-banner">Perturbation self-test active: WebGPU-DOOM camera angle offset by ${report.injectAngleOffsetDeg}°</div>`
      : '';

  const html = `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src 'self' data:; style-src 'self' 'unsafe-inline';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>WebGPU-DOOM Visual Regression Report</title>
<style>
  :root {
    --bg: #0d1117;
    --surface: #161b22;
    --border: #30363d;
    --text: #e6edf3;
    --muted: #8b949e;
    --pass: #2ea043;
    --pass-bg: rgba(46, 160, 67, 0.14);
    --fail: #f85149;
    --fail-bg: rgba(248, 81, 73, 0.15);
    --accent: #58a6ff;
  }
  * { box-sizing: border-box; }
  body {
    margin: 0;
    padding: 24px;
    background: var(--bg);
    color: var(--text);
    font: 14px/1.5 -apple-system, BlinkMacSystemFont, "Segoe UI", Helvetica, Arial, sans-serif;
  }
  .container { max-width: 1220px; margin: 0 auto; }
  header.top {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 16px;
    padding-bottom: 16px;
    border-bottom: 1px solid var(--border);
    margin-bottom: 20px;
  }
  h1 { margin: 0; font-size: 22px; }
  .subtitle { color: var(--muted); font-size: 13px; margin-top: 4px; }
  .summary-grid {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(180px, 1fr));
    gap: 12px;
    margin-bottom: 24px;
  }
  .stat {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 12px 16px;
  }
  .stat-label { font-size: 11px; text-transform: uppercase; letter-spacing: 0.06em; color: var(--muted); }
  .stat-value { font-size: 20px; font-weight: 700; margin-top: 4px; }
  .badge {
    display: inline-block;
    padding: 2px 9px;
    border-radius: 999px;
    font-size: 12px;
    font-weight: 700;
    letter-spacing: 0.04em;
  }
  .badge.pass { background: var(--pass-bg); color: #3fb950; border: 1px solid rgba(63, 185, 80, 0.4); }
  .badge.fail { background: var(--fail-bg); color: #ff7b72; border: 1px solid rgba(248, 81, 73, 0.45); }
  .perturb-banner {
    background: rgba(210, 153, 34, 0.16);
    border: 1px solid rgba(210, 153, 34, 0.5);
    color: #e3b341;
    border-radius: 8px;
    padding: 10px 14px;
    margin-bottom: 18px;
    font-weight: 600;
  }
  section.scenario {
    margin-bottom: 28px;
    padding: 16px;
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 10px;
  }
  .scenario-header {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: baseline;
    gap: 12px;
    margin-bottom: 8px;
  }
  .scenario-header h2 { margin: 0; font-size: 17px; display: flex; align-items: center; gap: 10px; }
  .scenario-desc { margin: 0 0 14px 0; color: var(--muted); font-size: 13px; }
  .frame-card {
    border: 1px solid var(--border);
    border-radius: 8px;
    background: #0f141b;
    padding: 12px;
    margin-bottom: 14px;
  }
  .frame-card.fail { border-color: rgba(248, 81, 73, 0.65); }
  .frame-header {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 8px;
    margin-bottom: 8px;
  }
  .frame-title { display: flex; align-items: center; gap: 8px; }
  .muted { color: var(--muted); font-size: 12px; }
  .metrics-pills { display: flex; flex-wrap: wrap; gap: 6px; }
  .pill {
    font-size: 12px;
    background: #1c222b;
    border: 1px solid #2d3540;
    padding: 2px 8px;
    border-radius: 5px;
    color: #c9d1d9;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .meta-line {
    font-size: 12px;
    color: var(--muted);
    margin-bottom: 8px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  code { color: #d2e6ff; }
  .failure-box {
    background: var(--fail-bg);
    border: 1px solid rgba(248, 81, 73, 0.5);
    border-radius: 6px;
    padding: 8px 12px;
    margin-bottom: 10px;
    color: #ffdcd7;
    font-size: 13px;
  }
  .failure-box ul { margin: 6px 0 0 18px; padding: 0; }
  .composite-wrap img {
    width: 100%;
    height: auto;
    display: block;
    border-radius: 6px;
    image-rendering: pixelated;
    border: 1px solid #222831;
  }
  details.frame-details { margin-top: 8px; font-size: 12px; color: var(--muted); }
  details.frame-details summary { cursor: pointer; color: var(--accent); }
  .metrics-table {
    width: 100%;
    border-collapse: collapse;
    margin: 8px 0;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
  }
  .metrics-table th, .metrics-table td {
    text-align: left;
    padding: 4px 8px;
    border-bottom: 1px solid #242b35;
  }
  .raw-links a { color: var(--accent); text-decoration: none; }
  .raw-links a:hover { text-decoration: underline; }
</style>
</head>
<body>
<div class="container">
  <header class="top">
    <div>
      <h1>Original DOOM vs WebGPU-DOOM — Visual Regression Report</h1>
      <div class="subtitle">
        Reference: <code>${escapeHtml(report.nativeEngine)}</code> ·
        Port: <code>WebGPU-DOOM (${escapeHtml(report.webBackend)}, pack=retro)</code> ·
        Mode: <code>${escapeHtml(report.mode)}</code> ·
        Generated: ${escapeHtml(report.generatedAt)}
      </div>
    </div>
    <span class="badge ${overallClass}" style="font-size: 14px; padding: 6px 14px;">${overallText}</span>
  </header>

  ${perturbBanner}

  <div class="summary-grid">
    <div class="stat">
      <div class="stat-label">Scenarios</div>
      <div class="stat-value">${report.passedScenarios} / ${report.totalScenarios}</div>
    </div>
    <div class="stat">
      <div class="stat-label">Frames Verified</div>
      <div class="stat-value">${report.passedFrames} / ${report.totalFrames}</div>
    </div>
    <div class="stat">
      <div class="stat-label">Total Runtime</div>
      <div class="stat-value">${(report.durationMs / 1000).toFixed(2)}s</div>
    </div>
    <div class="stat">
      <div class="stat-label">Comparison Grid</div>
      <div class="stat-value">320×240 (4:3)</div>
    </div>
  </div>

  ${report.scenarios
    .map(
      (sc) => `<section class="scenario">
    <div class="scenario-header">
      <h2>
        <span class="badge ${sc.passed ? 'pass' : 'fail'}">${sc.passed ? 'PASS' : 'FAIL'}</span>
        ${escapeHtml(sc.name)}
        <span class="muted">(${escapeHtml(sc.id)} · ${escapeHtml(sc.kind)})</span>
      </h2>
      <span class="muted">Native ${(sc.nativeMs).toFixed(0)}ms · Browser ${(sc.webMs).toFixed(0)}ms</span>
    </div>
    <p class="scenario-desc">${escapeHtml(sc.description)}</p>
    ${sc.frames.map(renderFrameCard).join('\n')}
  </section>`,
    )
    .join('\n')}
</div>
</body>
</html>
`;

  writeFileSync(htmlPath, html, 'utf8');
  return { jsonPath, htmlPath };
}
