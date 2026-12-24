#!/usr/bin/env node
// Compile a TypeScript/ESM entry point into Porffor AOT C (single file or split units)
// and optionally into an arm64 static archive (.a) ready to link into Gecko's XUL framework.
//
// Example (Stage 2 triangle):
//   node --import ./native/scripts/porffor-loader.mjs native/scripts/compile-porffor.mjs \
//     --entry native/triangle/main.ts \
//     --inject native/runtime/gecko-globals.ts \
//     --out native/build/triangle \
//     --archive native/build/libwebgpu_doom_porf.a
//
// Example (Stage 3 full WebGPU-DOOM, single unified entry point — WebGPU only):
//   node --import ./native/scripts/porffor-loader.mjs native/scripts/compile-porffor.mjs \
//     --entry native/doom/entry.ts \
//     --inject native/runtime/gecko-globals.ts \
//     --out native/build/doom \
//     --archive native/build/libwebgpu_doom_porf.a

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import * as esbuild from 'esbuild';

const PORFFOR_DIR = process.env.PORFFOR_DIR ?? path.join(os.homedir(), 'src', 'CanadaHonk+porffor');
const MOZBUILD_CLANG = path.join(os.homedir(), '.mozbuild', 'clang', 'bin', 'clang');
const DEFAULT_SDK = '/Library/Developer/CommandLineTools/SDKs/MacOSX27.2.sdk';
const FALLBACK_SDK = '/Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk';

function parseArgs(argv) {
  const opts = {
    entry: null,
    inject: [],
    out: null,
    archive: null,
    singleFile: false,
    opt: '2',
    jobs: String(os.cpus().length),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--entry') opts.entry = argv[++i];
    else if (a === '--inject') opts.inject.push(argv[++i]);
    else if (a === '--out') opts.out = argv[++i];
    else if (a === '--archive') opts.archive = argv[++i];
    else if (a === '--single-file') opts.singleFile = true;
    else if (a === '--opt') opts.opt = argv[++i];
    else if (a === '-j' || a === '--jobs') opts.jobs = argv[++i];
    else if (a === '-h' || a === '--help') {
      console.log(
        'Usage: node --import native/scripts/porffor-loader.mjs native/scripts/compile-porffor.mjs \\\n' +
        '  --entry <file.ts> [--inject <globals.ts>] --out <dir-or-file.c> [--archive <lib.a>] [--single-file] [--opt 0|1|2|3]'
      );
      process.exit(0);
    } else {
      throw new Error(`Unknown argument: ${a}`);
    }
  }
  if (!opts.entry || !opts.out) {
    throw new Error('--entry and --out are required');
  }
  return opts;
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  const entryAbs = path.resolve(opts.entry);
  const outAbs = path.resolve(opts.out);
  const outDir = opts.singleFile ? path.dirname(outAbs) : outAbs;
  fs.mkdirSync(outDir, { recursive: true });

  const bundlePath = path.join(outDir, '.bundle.mjs');
  const t0 = performance.now();
  const buildResult = await esbuild.build({
    entryPoints: [entryAbs],
    bundle: true,
    format: 'esm',
    target: 'es2022',
    metafile: true,
    define: {
      'import.meta.url': '"about:webgpu-doom"',
    },
    inject: opts.inject.map((p) => path.resolve(p)),
    plugins: [
      {
        name: 'native-offline-zero-js',
        setup(build) {
          // Offline zero-JS native mode cannot load CDN CodeMirror via dynamic
          // `import(CM_URL)` / `import(LINT_URL)` (blocked by `script-src 'none'`).
          // Replace those CDN imports at native bundle time with rejected promises
          // so `postprocess-editor.ts` compiles cleanly via Porffor with zero edits
          // to `src/` and falls back cleanly to its built-in offline `<textarea>`.
          build.onLoad({ filter: /[/\\]src[/\\]postprocess-editor\.ts$/ }, (args) => {
            let contents = fs.readFileSync(args.path, 'utf8');
            contents = contents.replace(
              /\bimport\s*\(\s*(CM_URL|LINT_URL)\s*\)/g,
              'Promise.reject(new Error("CodeMirror CDN disabled in offline native zero-JS mode"))',
            );
            return { contents, loader: 'ts' };
          });
        },
      },
    ],
    outfile: bundlePath,
    logLevel: 'info',
  });
  const bundledInputs = Object.keys(buildResult.metafile?.inputs ?? {});
  const leakedWebGL = bundledInputs.filter((p) => /(?:^|[/\\])src[/\\](?:webgl2[/\\]|doom-webgl2\.ts$)/.test(p));
  if (leakedWebGL.length > 0) {
    throw new Error(
      `[compile-porffor] Refusing to bundle dead WebGL2 backend code into native WebGPU-only archive: ${leakedWebGL.join(', ')}`
    );
  }
  const bundleBytes = fs.statSync(bundlePath).size;
  console.log(
    `[compile-porffor] bundled ${opts.entry} -> ${bundlePath} (${(bundleBytes / 1024).toFixed(1)} KB, ${bundledInputs.length} inputs, 0 WebGL2 files in ${(performance.now() - t0).toFixed(0)}ms)`
  );

  // Invoke Porffor directly without Node's libuv/ada-url runtimeGlobals.
  const { default: compile } = await import(path.join(PORFFOR_DIR, 'compiler', 'index.js'));
  await import(path.join(PORFFOR_DIR, 'compiler', 'prefs.js'));

  const cTarget = opts.singleFile ? outAbs : outDir;
  globalThis.file = bundlePath;
  globalThis.Prefs.target = 'c';
  globalThis.Prefs.o = cTarget;

  const t1 = performance.now();
  const bundledSource = fs.readFileSync(bundlePath, 'utf8');
  compile(bundledSource, true, {
    file: bundlePath,
    runtimeImports: {},
    runtimeGlobals: {},
  });
  console.log(`[compile-porffor] Porffor AOT C emitted -> ${cTarget} (${(performance.now() - t1).toFixed(0)}ms)`);

  if (!opts.archive) return;

  const archiveAbs = path.resolve(opts.archive);
  fs.mkdirSync(path.dirname(archiveAbs), { recursive: true });

  const useMozClang = fs.existsSync(MOZBUILD_CLANG);
  const cc = process.env.CC ?? (useMozClang ? MOZBUILD_CLANG : 'clang');
  const sdk = process.env.SDKROOT ?? (useMozClang && fs.existsSync(DEFAULT_SDK) ? DEFAULT_SDK : FALLBACK_SDK);

  const cFiles = opts.singleFile
    ? [outAbs]
    : fs.readdirSync(outDir).filter((f) => f.endsWith('.c')).sort().map((f) => path.join(outDir, f));

  const cflags = [
    '-isysroot', sdk,
    `-O${opts.opt}`,
    '-ffp-contract=off',
    '-fno-exceptions',
    '-fno-unwind-tables',
    '-fno-asynchronous-unwind-tables',
    '-ffunction-sections',
    '-fdata-sections',
    '-DPORF_EMBED=1',
    '-Dmain=porf_embed_main',
    '-w',
  ];

  console.log(`[compile-porffor] compiling ${cFiles.length} C unit(s) with ${cc} (SDK: ${path.basename(sdk)}, -O${opts.opt}, -j${opts.jobs})...`);
  const t2 = performance.now();

  const oFiles = [];
  const queue = [...cFiles];
  const maxJobs = Math.max(1, Number(opts.jobs) || 1);

  // Use xargs for parallel compilation across CPU cores without blocking the event loop on huge files.
  const cmd = `${JSON.stringify(cc)} ${cflags.map((x) => JSON.stringify(x)).join(' ')} -c "$1" -o "\${1%.c}.o"`;
  const res = spawnSync('xargs', ['-0', '-P', String(maxJobs), '-n', '1', 'sh', '-c', cmd, '_'], {
    input: queue.join('\0'),
    stdio: ['pipe', 'inherit', 'inherit'],
  });
  if (res.status !== 0) {
    throw new Error(`C compilation failed with exit code ${res.status}`);
  }
  for (const cf of cFiles) oFiles.push(cf.replace(/\.c$/, '.o'));

  if (fs.existsSync(archiveAbs)) fs.rmSync(archiveAbs);
  execFileSync('ar', ['rcs', archiveAbs, ...oFiles], { stdio: 'inherit' });
  const aSize = fs.statSync(archiveAbs).size;
  console.log(`[compile-porffor] archived ${archiveAbs} (${(aSize / (1024 * 1024)).toFixed(2)} MB in ${((performance.now() - t2) / 1000).toFixed(1)}s)`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
