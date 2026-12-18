import * as esbuild from 'esbuild';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const testsDir = path.resolve('tests');
const entries = fs.readdirSync(testsDir)
  .filter((name) => name.endsWith('.test.ts'))
  .sort()
  .map((name) => path.join(testsDir, name));

if (entries.length === 0) {
  console.error('No *.test.ts files found in tests/');
  process.exit(1);
}

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'webgpu-doom-tests-'));
try {
  const built = [];
  for (const entry of entries) {
    const outFile = path.join(tmpDir, path.basename(entry, '.ts') + '.mjs');
    await esbuild.build({
      entryPoints: [entry],
      bundle: true,
      platform: 'node',
      format: 'esm',
      target: 'es2022',
      outfile: outFile,
      logLevel: 'error',
    });
    built.push(outFile);
  }
  execFileSync(process.execPath, ['--test', ...built], { stdio: 'inherit' });
} finally {
  fs.rmSync(tmpDir, { recursive: true, force: true });
}
