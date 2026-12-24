// Executes the headless native original DOOM runner (Chocolate Doom 3.1.1) for
// any VisualScenario and loads its captured 320x200 PNGs + per-tic telemetry.

import { spawnSync } from 'node:child_process';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { FrameTelemetry } from './compare.js';
import { readPngFile, type RgbaImage } from './png.js';
import {
  compileVanillaLmp,
  getScenarioCaptureTics,
  serializeNativeScript,
  type VisualScenario,
} from './scenario-dsl.js';

export interface NativeCapturedFrame {
  tic: number;
  pngPath: string;
  image: RgbaImage;
  telemetry: FrameTelemetry;
}

export interface NativeCaptureResult {
  engine: string;
  frames: NativeCapturedFrame[];
  durationMs: number;
}

interface NativeManifest {
  engine: string;
  width: number;
  height: number;
  frames: Array<FrameTelemetry & { file: string; gametic: number }>;
}

const SAFE_SCENARIO_ID = /^[a-z0-9_-]+$/i;

export function runNativeScenario(params: {
  binaryPath: string;
  wadPath: string;
  scenario: VisualScenario;
  workDir: string;
}): NativeCaptureResult {
  const { binaryPath, wadPath, scenario, workDir } = params;
  if (!SAFE_SCENARIO_ID.test(scenario.id)) {
    throw new Error(`Unsafe scenario id: ${scenario.id}`);
  }

  const outDir = join(workDir, scenario.id);
  rmSync(outDir, { recursive: true, force: true });
  mkdirSync(outDir, { recursive: true });

  const args: string[] = [
    '-iwad',
    wadPath,
    '-capture-out',
    outDir,
    '-screenblocks',
    String(scenario.screenblocks ?? 10),
  ];

  if (scenario.showMessages === false) {
    args.push('-nomessages');
  }

  const captureTics = getScenarioCaptureTics(scenario);

  if (scenario.kind === 'title') {
    const pageName = scenario.pageName ?? 'TITLEPIC';
    if (pageName !== 'TITLEPIC' && pageName !== 'CREDIT') {
      throw new Error(`Unsupported title page "${String(pageName)}" for ${scenario.id}`);
    }
    args.push('-capture-title', '-capture-page', pageName);
  } else if (scenario.kind === 'builtin-demo') {
    args.push('-playdemo', scenario.demo, '-capture-tics', captureTics.join(','));
  } else if (scenario.kind === 'custom-lmp') {
    const lmpPath = join(outDir, 'scenario.lmp');
    const lmpBytes = compileVanillaLmp({
      episode: scenario.episode,
      map: scenario.map,
      skill: scenario.skill,
      fastMonsters: scenario.fastMonsters,
      respawnMonsters: scenario.respawnMonsters,
      noMonsters: scenario.noMonsters,
      cmds: scenario.timeline.cmds,
    });
    writeFileSync(lmpPath, lmpBytes);
    args.push('-playdemo', lmpPath, '-capture-tics', captureTics.join(','));
  } else if (scenario.kind === 'scripted') {
    const scriptPath = join(outDir, 'scenario.doomscript');
    writeFileSync(scriptPath, serializeNativeScript(scenario.timeline), 'utf8');
    // Chocolate Doom -skill is 1-based (1..5), while internal skill_t is 0-based (0..4).
    const cliSkill = Math.max(1, Math.min(5, (scenario.skill ?? 2) + 1));
    args.push(
      '-warp',
      String(scenario.episode),
      String(scenario.map),
      '-skill',
      String(cliSkill),
      '-capture-script',
      scriptPath,
      '-capture-tics',
      captureTics.join(','),
    );
    if (scenario.noMonsters) args.push('-nomonsters');
    if (scenario.fastMonsters) args.push('-fast');
    if (scenario.respawnMonsters) args.push('-respawn');
  }

  const t0 = performance.now();
  const res = spawnSync(binaryPath, args, {
    encoding: 'utf8',
    timeout: 60_000,
    maxBuffer: 16 * 1024 * 1024,
  });
  const durationMs = performance.now() - t0;

  if (res.error) {
    throw new Error(`Native DOOM spawn error for ${scenario.id}: ${res.error.message}`);
  }
  if (res.status !== 0) {
    throw new Error(
      `Native DOOM exited with code ${res.status} for ${scenario.id}.\nSTDOUT:\n${res.stdout}\nSTDERR:\n${res.stderr}`,
    );
  }

  const manifestPath = join(outDir, 'manifest.json');
  const manifest = JSON.parse(readFileSync(manifestPath, 'utf8')) as NativeManifest;

  const frames: NativeCapturedFrame[] = manifest.frames.map((entry) => {
    const pngPath = join(outDir, entry.file);
    const { file: _file, gametic: _gametic, ...telemetry } = entry;
    return {
      tic: entry.kind === 'title' ? 0 : entry.levelTime,
      pngPath,
      image: readPngFile(pngPath),
      telemetry,
    };
  });

  if (frames.length !== captureTics.length) {
    throw new Error(
      `Native DOOM captured ${frames.length}/${captureTics.length} expected frames for ${scenario.id} (wanted tics: [${captureTics.join(', ')}], got: [${frames.map((f) => f.tic).join(', ')}])`,
    );
  }

  return {
    engine: manifest.engine,
    frames,
    durationMs,
  };
}
