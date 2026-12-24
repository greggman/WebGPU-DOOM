// Fast Node unit tests for the visual regression harness (PNG codec, 4:3 box
// resampler, RMSE/SSIM/heatmap comparison metrics, vanilla .lmp compiler, and
// native script serializer).

import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { parseDemoBytes } from '../../src/demo.js';
import {
  buildDiffHeatmap,
  buildSideBySideComposite,
  compareNormalizedImages,
  compareTelemetry,
  DEFAULT_THRESHOLDS,
  evaluateThresholds,
  normalizeFrame,
  NORM_HEIGHT,
  NORM_WIDTH,
  type FrameTelemetry,
} from './compare.js';
import {
  cleanHarnessOutput,
  validateOutputDir,
  validateSnapshotFrames,
} from './guards.js';
import {
  createSolidImage,
  decodePng,
  encodePng,
  fillRect,
  resizeBox,
} from './png.js';
import {
  angleTurnForDegrees,
  BT_ATTACK,
  compileVanillaLmp,
  KEY_TAB,
  serializeNativeScript,
  TimelineBuilder,
  weaponChangeButton,
} from './scenario-dsl.js';

test('PNG encode/decode round-trip preserves exact RGBA pixels', () => {
  const img = createSolidImage(16, 12, 12, 34, 56, 255);
  fillRect(img, 3, 2, 7, 5, 220, 80, 15, 255);
  const encoded = encodePng(img);
  const decoded = decodePng(encoded);
  assert.equal(decoded.width, 16);
  assert.equal(decoded.height, 12);
  assert.deepEqual(decoded.data, img.data);
});

test('resizeBox normalizes 320x200 and 640x480 onto identical 320x240 grid', () => {
  const doom320x200 = createSolidImage(320, 200, 40, 90, 140);
  fillRect(doom320x200, 0, 100, 320, 100, 200, 30, 10);

  const web640x480 = createSolidImage(640, 480, 40, 90, 140);
  fillRect(web640x480, 0, 240, 640, 240, 200, 30, 10);

  const n1 = normalizeFrame(doom320x200);
  const n2 = normalizeFrame(web640x480);
  assert.equal(n1.width, NORM_WIDTH);
  assert.equal(n1.height, NORM_HEIGHT);
  const m = compareNormalizedImages(n1, n2);
  assert.equal(m.full.rmse, 0);
  assert.equal(m.full.ssim, 1);
  assert.equal(m.full.mismatchPct, 0);

  // Also test arbitrary non-integer scaling preserves constant solid color
  const s = resizeBox(createSolidImage(17, 13, 77, 88, 99), 29, 21);
  assert.equal(s.data[0], 77);
  assert.equal(s.data[1], 88);
  assert.equal(s.data[2], 99);
});

test('compareNormalizedImages & thresholds pass identical frames and fail regressions', () => {
  const ref = createSolidImage(320, 240, 30, 30, 30);
  fillRect(ref, 40, 40, 120, 100, 180, 60, 40);
  fillRect(ref, 0, 202, 320, 38, 110, 110, 110);

  const same = normalizeFrame(ref);
  const mSame = compareNormalizedImages(ref, same);
  assert.equal(mSame.msSsim, 1);
  assert.equal(mSame.macroSsim, 1);
  assert.deepEqual(evaluateThresholds(mSame, DEFAULT_THRESHOLDS), []);

  // Perturb viewport strongly (simulating wrong camera angle / weapon mismatch)
  const broken = normalizeFrame(ref);
  fillRect(broken, 20, 20, 280, 160, 10, 210, 240);
  const mBroken = compareNormalizedImages(ref, broken);
  assert.ok(mBroken.msSsim < DEFAULT_THRESHOLDS.minMsSsim);
  assert.ok(mBroken.macroSsim < DEFAULT_THRESHOLDS.minMacroSsim);
  const failures = evaluateThresholds(mBroken, DEFAULT_THRESHOLDS);
  assert.ok(failures.length > 0, 'Expected visual regression threshold failure');

  // Diff heatmap and 3-panel composite encode cleanly as valid PNG
  const diff = buildDiffHeatmap(ref, broken);
  const comp = buildSideBySideComposite({
    title: 'UNIT-TEST | TIC 42',
    original: ref,
    actual: broken,
    diff,
    metrics: mBroken,
    passed: false,
  });
  const decoded = decodePng(encodePng(comp));
  assert.equal(decoded.width, comp.width);
  assert.equal(decoded.height, comp.height);
});

test('TimelineBuilder compiles a valid vanilla Doom 1.9 .lmp readable by parseDemoBytes', () => {
  const tb = new TimelineBuilder();
  tb.idle(2)
    .moveForward(50, 5)
    .turnDegrees(90, 4)
    .fire(3)
    .selectWeapon(2, 1)
    .capture();

  const timeline = tb.build();
  assert.equal(timeline.cmds.length, 16);
  assert.deepEqual(timeline.captureTics, [16]);

  const lmp = compileVanillaLmp({ episode: 1, map: 3, skill: 3, cmds: timeline.cmds });
  const parsed = parseDemoBytes('TEST_CUSTOM', lmp);
  assert.equal(parsed.version, 109);
  assert.equal(parsed.episode, 1);
  assert.equal(parsed.map, 3);
  assert.equal(parsed.skill, 3);
  assert.equal(parsed.cmds.length, timeline.cmds.length);
  assert.equal(parsed.cmds[2].forwardMove, 50);
  assert.equal(parsed.cmds[11].buttons, BT_ATTACK);
  assert.equal(parsed.cmds[14].buttons, weaponChangeButton(2));
  assert.equal(angleTurnForDegrees(90), 64 << 8);
});

test('serializeNativeScript emits CHEAT, KEY, and CMD directives accurately', () => {
  const tb = new TimelineBuilder();
  tb.idle(1).cheat('idchoppers').selectWeapon(0, 2).toggleAutomap().idle(1).capture();
  const script = serializeNativeScript(tb.build());
  assert.match(script, /^CHEAT 1 idchoppers$/m);
  assert.match(script, new RegExp(`^KEY 4 ${KEY_TAB}$`, 'm'));
  assert.match(script, new RegExp(`^CMD 1 0 0 0 ${weaponChangeButton(0)}$`, 'm'));
});

test('compareTelemetry detects angle-lock divergence exactly', () => {
  const base: FrameTelemetry = {
    kind: 'level',
    map: 'E1M1',
    levelTime: 100,
    x: 1000,
    y: 2000,
    z: 0,
    viewZ: 2686976,
    angle: 1073741824,
    health: 100,
    armorPoints: 0,
    readyWeapon: 7,
    weaponOwned: [true, true, false, false, false, false, false, true, false],
    ammo: [50, 0, 0, 0],
    palette: 0,
    extraLight: 0,
    automapActive: false,
    prndIndex: 42,
  };
  assert.deepEqual(compareTelemetry(base, { ...base }), []);
  const snapped = { ...base, angle: 2147483648 };
  const diffs = compareTelemetry(base, snapped);
  assert.equal(diffs.length, 1);
  assert.equal(diffs[0].field, 'angle');
});

test('validateOutputDir rejects the checkout, its ancestors, and snapshot overlap', () => {
  const repoRoot = join(tmpdir(), 'vr-repo');
  const snapshotsDir = join(repoRoot, 'test-results', 'visual-regression-snapshots');
  const ok = (out: string) => validateOutputDir(out, { repoRoot, snapshotsDir });
  ok(join(repoRoot, 'test-results', 'visual-regression'));
  assert.throws(() => ok(repoRoot), /repository checkout/);
  assert.throws(() => ok(tmpdir()), /repository checkout/);
  assert.throws(() => ok('/'), /filesystem root/);
  assert.throws(() => ok(join(repoRoot, 'test-results')), /snapshot directory/);
  assert.throws(() => ok(join(snapshotsDir, 'out')), /snapshot directory/);
});

test('cleanHarnessOutput removes only harness artifacts', () => {
  const dir = mkdtempSync(join(tmpdir(), 'vr-out-'));
  try {
    mkdirSync(join(dir, 'native', 'x'), { recursive: true });
    writeFileSync(join(dir, 'report.json'), '{}');
    writeFileSync(join(dir, 'keep.txt'), 'mine');
    cleanHarnessOutput(dir);
    assert.equal(existsSync(join(dir, 'native')), false);
    assert.equal(existsSync(join(dir, 'report.json')), false);
    assert.equal(existsSync(join(dir, 'keep.txt')), true);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('validateSnapshotFrames requires a nonempty, exactly matching tic sequence', () => {
  validateSnapshotFrames('s', [10, 20], [10, 20]);
  assert.throws(() => validateSnapshotFrames('s', [10, 20], []), /stale/);
  assert.throws(() => validateSnapshotFrames('s', [10, 20, 30], [10, 20]), /stale/);
  assert.throws(() => validateSnapshotFrames('s', [10, 20], [10, 25]), /stale/);
  assert.throws(() => validateSnapshotFrames('s', [], []), /stale/);
});
