// Safety checks for the visual regression runner: output-directory ownership and
// saved-snapshot freshness.

import { existsSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, parse, relative, resolve } from 'node:path';

/** Files and directories the runner writes inside --out; the only things it deletes. */
export const HARNESS_OUTPUT_ENTRIES = [
  'native',
  'webgpu',
  'diff',
  'composites',
  'report.json',
  'report.html',
] as const;

/** True when `child` is `parent` or lies inside it. */
export function isSameOrInside(child: string, parent: string): boolean {
  const rel = relative(resolve(parent), resolve(child));
  return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
}

/**
 * Rejects --out directories that would let artifact cleanup touch the checkout,
 * the snapshot directory, the home directory, or a filesystem root.
 */
export function validateOutputDir(outDir: string, opts: { repoRoot: string; snapshotsDir: string }): void {
  const out = resolve(outDir);
  const problems: string[] = [];
  if (out === parse(out).root) problems.push('it is a filesystem root');
  if (isSameOrInside(resolve(homedir()), out)) problems.push('it contains the home directory');
  if (isSameOrInside(opts.repoRoot, out)) problems.push('it is or contains the repository checkout');
  if (isSameOrInside(opts.snapshotsDir, out) || isSameOrInside(out, opts.snapshotsDir)) {
    problems.push(`it overlaps the snapshot directory (${opts.snapshotsDir})`);
  }
  if (problems.length > 0) {
    throw new Error(`Refusing to use --out ${out}: ${problems.join('; ')}.`);
  }
}

/** Removes only the artifacts a previous run wrote into `outDir`. */
export function cleanHarnessOutput(outDir: string): void {
  for (const entry of HARNESS_OUTPUT_ENTRIES) {
    const p = join(outDir, entry);
    if (existsSync(p)) rmSync(p, { recursive: true, force: true });
  }
}

/**
 * Throws unless the saved snapshot frames are exactly the frames the scenario
 * captures now (same count and tic sequence). Catches empty and stale manifests.
 */
export function validateSnapshotFrames(
  scenarioId: string,
  expectedTics: readonly number[],
  savedTics: readonly number[],
): void {
  const same =
    savedTics.length > 0 &&
    savedTics.length === expectedTics.length &&
    savedTics.every((t, i) => t === expectedTics[i]);
  if (!same) {
    throw new Error(
      `Saved snapshots for "${scenarioId}" are stale: they capture tics [${savedTics.join(', ')}] ` +
        `but the scenario now captures [${expectedTics.join(', ')}]. ` +
        'Re-run with `npm run test:visual -- --update-snapshots`.',
    );
  }
}
