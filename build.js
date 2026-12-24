import * as esbuild from 'esbuild';
import { gzipSync } from 'node:zlib';
import { readFileSync } from 'node:fs';
import http from 'node:http';
import { generateTextureBundles } from './tools/gen-texture-bundles.js';

// Render Pack tiles (texture/**/manifest.json) are shipped as one archive per
// category (texture/**/bundles/<category>.bin, gitignored) so a pack switch is a
// handful of requests instead of ~1,700 — see tools/gen-texture-bundles.js.
console.log('texture bundles:');
for (const b of generateTextureBundles()) {
  console.log(`  ${b.path.padEnd(44)} ${String(b.files).padStart(5)} tiles ${(b.bytes / 1048576).toFixed(2).padStart(7)} MB${b.written ? '' : '  (unchanged)'}`);
}

// The plain pages (doom.js, doom-webgl2.js). `import.meta.LITE` compiles the optional
// extras (Render Packs, PBR, web settings UI, WAD loader, ...) out to keep them small;
// the post-process bundles ship them. See src/build-flags.d.ts.
const liteDefine = { 'import.meta.LITE': 'true' };

const opts = {
  entryPoints: ['src/main.ts'],
  define: liteDefine,
  bundle: true,
  format: 'esm',
  target: 'es2022',
  outfile: 'dist/doom.js',
  sourcemap: true,
  logLevel: 'info',
};

// The music synth runs in an AudioWorklet, which must be a separate script.
// IIFE (not ESM) so it loads as a plain worklet module in every browser.
const workletOpts = {
  entryPoints: ['src/music-worklet.ts'],
  bundle: true,
  format: 'iife',
  target: 'es2022',
  outfile: 'dist/music-worklet.js',
  sourcemap: true,
  logLevel: 'info',
};

// The alternative WebGL2 backend (index-webgl2.html). Shares every
// backend-agnostic module; only src/webgl2/* differs from the WebGPU build.
const webgl2Opts = {
  entryPoints: ['src/webgl2/main-webgl2.ts'],
  define: liteDefine,
  bundle: true,
  format: 'esm',
  target: 'es2022',
  outfile: 'dist/doom-webgl2.js',
  sourcemap: true,
  logLevel: 'info',
};

// WebGPU with the post-process G-buffer + filter (index.html).
const postprocessOpts = {
  entryPoints: ['src/main-postprocess.ts'],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  outfile: 'dist/doom-postprocess.js',
  sourcemap: true,
  logLevel: 'info',
};

// WebGL2 with the post-process G-buffer + filter (index-postprocess-webgl2.html, and
// index.html when WebGPU isn't available).
const postprocessWebgl2Opts = {
  entryPoints: ['src/webgl2/main-postprocess-webgl2.ts'],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  outfile: 'dist/doom-postprocess-webgl2.js',
  sourcemap: true,
  logLevel: 'info',
};

// The tiny loader of index.html: tests for WebGPU, then loads one of the two
// post-process bundles above.
const autoOpts = {
  entryPoints: ['src/main-auto.ts'],
  bundle: true,
  format: 'esm',
  target: 'es2022',
  outfile: 'dist/doom-auto.js',
  sourcemap: true,
  logLevel: 'info',
};

const arg = process.argv[2];

if (arg === '--watch') {
  for (const o of [opts, workletOpts, webgl2Opts, postprocessOpts, postprocessWebgl2Opts, autoOpts]) await (await esbuild.context(o)).watch();
} else if (arg === '--serve') {
  const ctx = await esbuild.context(opts);
  const wctx = await esbuild.context(workletOpts);
  const g2ctx = await esbuild.context(webgl2Opts);
  const ppctx = await esbuild.context(postprocessOpts);
  const pp2ctx = await esbuild.context(postprocessWebgl2Opts);
  const autoctx = await esbuild.context(autoOpts);
  await ctx.watch();
  await wctx.watch();
  await g2ctx.watch();
  await ppctx.watch();
  await pp2ctx.watch();
  await autoctx.watch();

  const { hosts, port } = await ctx.serve({ servedir: '.', host: '127.0.0.1', port: 8000 });
  // Proxy on 8080 that rewrites Host to something esbuild accepts
  const target = `127.0.0.1:${port}`
  const HOP = new Set(['connection','keep-alive','transfer-encoding','upgrade',
    'proxy-connection','te','trailer','proxy-authenticate','proxy-authorization'])

  http.createServer((req, res) => {
    const proxyReq = http.request(
      { host: '127.0.0.1', port, path: req.url, method: req.method,
        headers: { ...req.headers, host: target } },
      proxyRes => {
        const clean = {}
        for (const [k, v] of Object.entries(proxyRes.headers)) {
          if (!HOP.has(k.toLowerCase())) clean[k] = v
        }
        res.writeHead(proxyRes.statusCode ?? 502, clean)
        proxyRes.pipe(res, { end: true })
      }
    )
    proxyReq.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('proxy error') })
    req.pipe(proxyReq, { end: true })
  }).listen(8080, '127.0.0.1', () => console.log('proxy on 8080 ->', target));

} else {
  await esbuild.build({ ...opts, minify: true, sourcemap: false });
  await esbuild.build({ ...workletOpts, minify: true, sourcemap: false });
  await esbuild.build({ ...webgl2Opts, minify: true, sourcemap: false });
  await esbuild.build({ ...postprocessOpts, minify: true, sourcemap: false });
  await esbuild.build({ ...postprocessWebgl2Opts, minify: true, sourcemap: false });
  await esbuild.build({ ...autoOpts, minify: true, sourcemap: false });
  const kb = (n) => (n / 1024).toFixed(1).padStart(7) + ' KB';
  for (const f of ['dist/doom.js', 'dist/music-worklet.js', 'dist/doom-webgl2.js', 'dist/doom-postprocess.js', 'dist/doom-postprocess-webgl2.js', 'dist/doom-auto.js']) {
    const raw = readFileSync(f);
    const gz = gzipSync(raw, { level: 9 });
    console.log(`\n  ${f}\n  minified ${kb(raw.length)}\n  gzipped  ${kb(gz.length)}`);
  }
  console.log();
}
