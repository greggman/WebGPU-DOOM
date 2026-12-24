// Single-command visual regression test runner:
//   npm run test:visual
//
// Builds (if needed) the headless native Original DOOM runner (Chocolate Doom 3.1.1)
// and WebGPU-DOOM bundles, runs every deterministic scenario in BOTH engines,
// compares normalized 4:3 frames + playsim telemetry, writes side-by-side diff
// sheets + HTML/JSON reports, and exits 0 on pass / 1 on failure.

import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import {
  buildDiffHeatmap,
  buildSideBySideComposite,
  compareNormalizedImages,
  compareTelemetry,
  DEFAULT_THRESHOLDS,
  evaluateThresholds,
  normalizeFrame,
  type ComparisonThresholds,
  type FrameTelemetry,
} from './compare.js';
import { cleanHarnessOutput, validateOutputDir, validateSnapshotFrames } from './guards.js';
import { runNativeScenario, type NativeCapturedFrame } from './native-runner.js';
import { readPngFile, writePngFile } from './png.js';
import { writeReports, type FrameReportEntry, type ScenarioReportEntry, type VisualRegressionReport } from './report.js';
import { getScenarioCaptureTics, getScenarioFrameLabel, type VisualScenario } from './scenario-dsl.js';
import { SCENARIOS } from './scenarios.js';
import { ensureNativeDoomBinary } from './setup-native.js';
import { WebGpuDoomSession, type WebBackend } from './webgpu-runner.js';

interface CliOptions {
  scenarioFilters: string[];
  updateSnapshots: boolean;
  snapshotsOnly: boolean;
  backend: WebBackend;
  rebuildNative: boolean;
  skipBuild: boolean;
  outDir: string;
  snapshotsDir: string;
  injectAngleOffsetDeg: number;
  listOnly: boolean;
}

function parseCli(argv: string[], repoRoot: string): CliOptions {
  const opts: CliOptions = {
    scenarioFilters: [],
    updateSnapshots: false,
    snapshotsOnly: false,
    backend: 'webgpu',
    rebuildNative: false,
    skipBuild: false,
    outDir: join(repoRoot, 'test-results', 'visual-regression'),
    snapshotsDir: join(repoRoot, 'test-results', 'visual-regression-snapshots'),
    injectAngleOffsetDeg: 0,
    listOnly: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--scenario' || arg === '--filter' || arg === '-s') {
      const val = argv[++i];
      if (val) opts.scenarioFilters.push(val);
    } else if (arg.startsWith('--scenario=')) {
      opts.scenarioFilters.push(arg.slice('--scenario='.length));
    } else if (arg.startsWith('--filter=')) {
      opts.scenarioFilters.push(arg.slice('--filter='.length));
    } else if (arg === '--update-snapshots' || arg === '-u') {
      opts.updateSnapshots = true;
    } else if (arg === '--snapshots-only') {
      opts.snapshotsOnly = true;
    } else if (arg === '--backend' && argv[i + 1]) {
      const b = argv[++i];
      if (b !== 'webgpu' && b !== 'webgl2') throw new Error(`Invalid --backend: ${b}`);
      opts.backend = b;
    } else if (arg.startsWith('--backend=')) {
      const b = arg.slice('--backend='.length);
      if (b !== 'webgpu' && b !== 'webgl2') throw new Error(`Invalid --backend: ${b}`);
      opts.backend = b;
    } else if (arg === '--rebuild-native') {
      opts.rebuildNative = true;
    } else if (arg === '--skip-build') {
      opts.skipBuild = true;
    } else if (arg === '--out' && argv[i + 1]) {
      opts.outDir = resolve(argv[++i]);
    } else if (arg === '--snapshots-dir' && argv[i + 1]) {
      opts.snapshotsDir = resolve(argv[++i]);
    } else if (arg === '--inject-angle-offset' && argv[i + 1]) {
      opts.injectAngleOffsetDeg = Number(argv[++i]);
    } else if (arg.startsWith('--inject-angle-offset=')) {
      opts.injectAngleOffsetDeg = Number(arg.slice('--inject-angle-offset='.length));
    } else if (arg === '--list') {
      opts.listOnly = true;
    } else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: npm run test:visual -- [options]

Options:
  --scenario, --filter <str>    Run only scenarios whose id matches <str> (repeatable)
  --update-snapshots, -u        Save/update reference snapshots in --snapshots-dir
  --snapshots-only              Compare WebGPU-DOOM against saved snapshots (skip native DOOM)
  --backend webgpu|webgl2       Browser render backend (default: webgpu)
  --rebuild-native              Force rebuild of headless Chocolate Doom binary
  --skip-build                  Skip rebuilding dist/ bundles before running
  --out <dir>                   Output directory (default: test-results/visual-regression)
  --snapshots-dir <dir>         Snapshot directory (default: test-results/visual-regression-snapshots)
  --inject-angle-offset <deg>   Self-test: perturb WebGPU-DOOM camera angle by <deg> degrees
  --list                        List available scenarios and exit
`);
      process.exit(0);
    }
  }
  return opts;
}

function selectScenarios(filters: string[]): VisualScenario[] {
  if (filters.length === 0) return [...SCENARIOS];
  const matched = SCENARIOS.filter((s) =>
    filters.some((f) => s.id === f || s.id.toLowerCase().includes(f.toLowerCase())),
  );
  if (matched.length === 0) {
    throw new Error(
      `No scenarios matched [${filters.join(', ')}]. Available: ${SCENARIOS.map((s) => s.id).join(', ')}`,
    );
  }
  return matched;
}

function resolveFrameThresholds(scenario: VisualScenario, tic: number): ComparisonThresholds {
  const frameOverride =
    scenario.kind === 'builtin-demo'
      ? scenario.frames.find((f) => f.tic === tic)?.thresholds
      : undefined;
  return {
    ...DEFAULT_THRESHOLDS,
    ...scenario.thresholds,
    ...frameOverride,
  };
}

function resolveFrameTelemetryChecks(scenario: VisualScenario, tic: number) {
  const frameOverride =
    scenario.kind === 'builtin-demo'
      ? scenario.frames.find((f) => f.tic === tic)?.telemetryChecks
      : undefined;
  return {
    ...scenario.telemetryChecks,
    ...frameOverride,
  };
}

function loadSavedNativeSnapshots(snapshotsDir: string, scenario: VisualScenario): {
  engine: string;
  frames: NativeCapturedFrame[];
} {
  const dir = join(snapshotsDir, scenario.id);
  const metaPath = join(dir, 'native-manifest.json');
  if (!existsSync(metaPath)) {
    throw new Error(
      `Missing saved snapshots for "${scenario.id}" at ${metaPath}. Run \`npm run test:visual -- --update-snapshots\` first.`,
    );
  }
  const meta = JSON.parse(readFileSync(metaPath, 'utf8')) as {
    engine: string;
    scenarioId?: string;
    pageName?: string;
    frames?: Array<{ tic: number; file: string; telemetry: FrameTelemetry }>;
  };
  if (meta.scenarioId !== scenario.id) {
    throw new Error(`Saved snapshot manifest ${metaPath} is for "${meta.scenarioId}", not "${scenario.id}".`);
  }
  if (scenario.kind === 'title' && meta.pageName !== (scenario.pageName ?? 'TITLEPIC')) {
    throw new Error(
      `Saved snapshots for "${scenario.id}" show page ${meta.pageName ?? '(unknown)'}, but the scenario now shows ${scenario.pageName ?? 'TITLEPIC'}. Re-run with \`npm run test:visual -- --update-snapshots\`.`,
    );
  }
  const savedFrames = Array.isArray(meta.frames) ? meta.frames : [];
  validateSnapshotFrames(scenario.id, getScenarioCaptureTics(scenario), savedFrames.map((f) => f.tic));
  return {
    engine: `${meta.engine} (snapshot)`,
    frames: savedFrames.map((f) => {
      const pngPath = join(dir, f.file);
      return {
        tic: f.tic,
        pngPath,
        image: readPngFile(pngPath),
        telemetry: f.telemetry,
      };
    }),
  };
}

async function main(): Promise<void> {
  const repoRoot = process.cwd();
  const opts = parseCli(process.argv.slice(2), repoRoot);

  if (opts.listOnly) {
    for (const s of SCENARIOS) {
      console.log(`  ${s.id.padEnd(32)} [${s.kind}] ${s.name}`);
    }
    return;
  }

  const tStart = performance.now();
  const scenarios = selectScenarios(opts.scenarioFilters);
  validateOutputDir(opts.outDir, { repoRoot, snapshotsDir: opts.snapshotsDir });
  const wadPath = join(repoRoot, 'doom1.wad');
  if (!existsSync(wadPath)) {
    throw new Error(`Missing doom1.wad at ${wadPath}`);
  }

  // 1. Ensure WebGPU-DOOM dist bundles are fresh.
  if (!opts.skipBuild || !existsSync(join(repoRoot, 'dist', 'doom.js'))) {
    console.log('[visual-regression] Building WebGPU-DOOM bundles...');
    execFileSync(process.execPath, [join(repoRoot, 'build.js')], {
      cwd: repoRoot,
      stdio: 'inherit',
    });
  }

  // 2. Ensure headless Native Original DOOM (Chocolate Doom 3.1.1) binary is built.
  let nativeBinPath = '';
  if (!opts.snapshotsOnly) {
    nativeBinPath = await ensureNativeDoomBinary({
      repoRoot,
      forceRebuild: opts.rebuildNative,
    });
  }

  // 3. Prepare clean artifact directories (removing only what earlier runs wrote).
  cleanHarnessOutput(opts.outDir);
  const nativeOutRoot = join(opts.outDir, 'native');
  const webOutRoot = join(opts.outDir, 'webgpu');
  const diffOutRoot = join(opts.outDir, 'diff');
  const compOutRoot = join(opts.outDir, 'composites');
  for (const d of [opts.outDir, nativeOutRoot, webOutRoot, diffOutRoot, compOutRoot]) {
    mkdirSync(d, { recursive: true });
  }

  console.log(
    `[visual-regression] Running ${scenarios.length} scenario(s) (mode=${opts.snapshotsOnly ? 'snapshots-only' : 'live'}, backend=${opts.backend}${opts.injectAngleOffsetDeg ? `, anglePerturb=${opts.injectAngleOffsetDeg}°` : ''})...`,
  );

  // 4. Launch isolated headless Chromium session for WebGPU-DOOM.
  const webSession = await WebGpuDoomSession.create({
    repoRoot,
    backend: opts.backend,
    width: 640,
    height: 480,
  });

  const scenarioReports: ScenarioReportEntry[] = [];
  let nativeEngineName = 'chocolate-doom-3.1.1';

  try {
    for (const scenario of scenarios) {
      let nativeFrames: NativeCapturedFrame[];
      let nativeMs = 0;

      if (opts.snapshotsOnly) {
        const snap = loadSavedNativeSnapshots(opts.snapshotsDir, scenario);
        nativeEngineName = snap.engine;
        nativeFrames = snap.frames;
      } else {
        const nativeRes = runNativeScenario({
          binaryPath: nativeBinPath,
          wadPath,
          scenario,
          workDir: nativeOutRoot,
        });
        nativeEngineName = nativeRes.engine;
        nativeFrames = nativeRes.frames;
        nativeMs = nativeRes.durationMs;
      }

      const webRes = await webSession.runScenario({
        scenario,
        workDir: webOutRoot,
        injectAngleOffsetDeg: opts.injectAngleOffsetDeg,
      });

      // Every frame the scenario captures must be compared: same count and tics on both sides.
      const expectedTics = getScenarioCaptureTics(scenario);
      validateSnapshotFrames(scenario.id, expectedTics, nativeFrames.map((f) => f.tic));
      if (webRes.frames.length !== expectedTics.length) {
        throw new Error(
          `WebGPU-DOOM captured ${webRes.frames.length}/${expectedTics.length} expected frames for ${scenario.id}`,
        );
      }

      if (opts.updateSnapshots) {
        const snapDir = join(opts.snapshotsDir, scenario.id);
        mkdirSync(snapDir, { recursive: true });
        const snapManifest = {
          engine: nativeEngineName,
          scenarioId: scenario.id,
          ...(scenario.kind === 'title' ? { pageName: scenario.pageName ?? 'TITLEPIC' } : {}),
          frames: nativeFrames.map((f) => {
            const fname = f.telemetry.kind === 'title'
              ? 'title.png'
              : `tic_${String(f.tic).padStart(6, '0')}.png`;
            writePngFile(join(snapDir, fname), f.image);
            return { tic: f.tic, file: fname, telemetry: f.telemetry };
          }),
        };
        writeFileSync(
          join(snapDir, 'native-manifest.json'),
          JSON.stringify(snapManifest, null, 2) + '\n',
          'utf8',
        );
      }

      const frameReports: FrameReportEntry[] = [];
      for (let i = 0; i < nativeFrames.length; i++) {
        const nf = nativeFrames[i];
        const wf = webRes.frames[i];
        if (!wf) {
          throw new Error(`Missing WebGPU-DOOM frame #${i} (tic ${nf.tic}) for ${scenario.id}`);
        }

        const normNative = normalizeFrame(nf.image);
        const normWeb = normalizeFrame(wf.image);
        const thresholds = resolveFrameThresholds(scenario, nf.tic);
        const metrics = compareNormalizedImages(normNative, normWeb, thresholds.pixelTolerance);
        const visualFailures = evaluateThresholds(metrics, thresholds, scenario.kind !== 'title');
        const telemetryDiffs = compareTelemetry(
          nf.telemetry,
          wf.telemetry,
          resolveFrameTelemetryChecks(scenario, nf.tic),
        );
        const passed = visualFailures.length === 0 && telemetryDiffs.length === 0;

        const baseName = `${scenario.id}_tic_${String(nf.tic).padStart(6, '0')}`;
        const diffImg = buildDiffHeatmap(normNative, normWeb, thresholds.pixelTolerance);
        const diffPath = join(diffOutRoot, `${baseName}_diff.png`);
        writePngFile(diffPath, diffImg);

        const label = getScenarioFrameLabel(scenario, nf.tic);
        const compositeImg = buildSideBySideComposite({
          title: `${scenario.id} | TIC ${nf.tic} | ${label}`,
          original: normNative,
          actual: normWeb,
          diff: diffImg,
          metrics,
          passed,
          rightLabel: opts.backend === 'webgl2' ? 'WEBGL2-DOOM (RETRO)' : 'WEBGPU-DOOM (RETRO)',
        });
        const compPath = join(compOutRoot, `${baseName}.png`);
        writePngFile(compPath, compositeImg);

        // Save normalized copies inside output dir when running snapshots-only so links resolve cleanly.
        let nativeLinkPath = nf.pngPath;
        if (opts.snapshotsOnly) {
          const copyDir = join(nativeOutRoot, scenario.id);
          mkdirSync(copyDir, { recursive: true });
          nativeLinkPath = join(copyDir, `${baseName}_native.png`);
          writePngFile(nativeLinkPath, nf.image);
        }

        const icon = passed ? 'PASS' : 'FAIL';
        console.log(
          `  [${icon}] ${scenario.id.padEnd(30)} tic=${String(nf.tic).padStart(4)}  ` +
            `RMSE=${metrics.full.rmse.toFixed(2).padStart(5)}  ` +
            `MS-SSIM=${metrics.msSsim.toFixed(4)}  ` +
            `Macro=${metrics.macroSsim.toFixed(4)}  ` +
            `DiffPx=${metrics.full.mismatchPct.toFixed(2).padStart(5)}%  ` +
            `STBAR=${metrics.statusBar.ssim.toFixed(3)}  ` +
            `(${label})`,
        );
        for (const f of visualFailures) {
          console.log(`         -> VISUAL FAIL: ${f}`);
        }
        for (const d of telemetryDiffs) {
          console.log(`         -> TELEMETRY FAIL: ${d.field}: original=${d.expected} vs webgpu=${d.actual}`);
        }

        frameReports.push({
          scenarioId: scenario.id,
          tic: nf.tic,
          label,
          passed,
          failures: visualFailures,
          telemetryDiffs,
          metrics,
          thresholds,
          nativeTelemetry: nf.telemetry,
          webTelemetry: wf.telemetry,
          compositeRelPath: relative(opts.outDir, compPath),
          nativeRelPath: relative(opts.outDir, nativeLinkPath),
          webRelPath: relative(opts.outDir, wf.pngPath),
          diffRelPath: relative(opts.outDir, diffPath),
        });
      }

      scenarioReports.push({
        id: scenario.id,
        name: scenario.name,
        description: scenario.description,
        kind: scenario.kind,
        passed: frameReports.every((f) => f.passed),
        nativeMs,
        webMs: webRes.durationMs,
        frames: frameReports,
      });
    }
  } finally {
    await webSession.close();
  }

  const totalFrames = scenarioReports.reduce((acc, s) => acc + s.frames.length, 0);
  const passedFrames = scenarioReports.reduce(
    (acc, s) => acc + s.frames.filter((f) => f.passed).length,
    0,
  );
  const passedScenarios = scenarioReports.filter((s) => s.passed).length;
  const allPassed = passedScenarios === scenarioReports.length && passedFrames === totalFrames;

  const report: VisualRegressionReport = {
    generatedAt: new Date().toISOString(),
    mode: opts.snapshotsOnly ? 'snapshots-only' : 'live',
    nativeEngine: nativeEngineName,
    webBackend: opts.backend,
    injectAngleOffsetDeg: opts.injectAngleOffsetDeg,
    passed: allPassed,
    totalScenarios: scenarioReports.length,
    passedScenarios,
    totalFrames,
    passedFrames,
    durationMs: performance.now() - tStart,
    scenarios: scenarioReports,
  };

  const { jsonPath, htmlPath } = writeReports(opts.outDir, report);
  console.log('');
  console.log(
    `[visual-regression] ${allPassed ? 'PASS' : 'FAIL'}: ${passedScenarios}/${scenarioReports.length} scenarios, ${passedFrames}/${totalFrames} frames in ${(report.durationMs / 1000).toFixed(2)}s`,
  );
  console.log(`[visual-regression] HTML report: ${htmlPath}`);
  console.log(`[visual-regression] JSON report: ${jsonPath}`);
  if (opts.updateSnapshots) {
    console.log(`[visual-regression] Updated snapshots in: ${opts.snapshotsDir}`);
  }

  if (!allPassed) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error('[visual-regression] Fatal error:', err);
  process.exit(1);
});
