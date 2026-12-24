import * as esbuild from 'esbuild';
import { gzipSync } from 'node:zlib';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import http from 'node:http';
import { generateTextureBundles } from './tools/gen-texture-bundles.js';

// Render Pack tiles (texture/**/manifest.json) are shipped as one archive per
// category (texture/**/bundles/<category>.bin, gitignored) so a pack switch is a
// handful of requests instead of ~1,700 — see tools/gen-texture-bundles.js.
console.log('texture bundles:');
for (const b of generateTextureBundles()) {
  console.log(`  ${b.path.padEnd(44)} ${String(b.files).padStart(5)} tiles ${(b.bytes / 1048576).toFixed(2).padStart(7)} MB${b.written ? '' : '  (unchanged)'}`);
}

// Clean dist/ before emitting split ESM chunks so stale hashed chunks never linger.
rmSync('dist', { recursive: true, force: true });

// Unified entry point with ESM code-splitting:
//   dist/main.js         tiny feature-detecting bootstrapper (no GPU backend)
//   dist/doom-webgpu.js  lazy-loaded WebGPU + WGSL post-process chunk
//   dist/doom-webgl2.js  lazy-loaded WebGL2 + GLSL post-process chunk
//   dist/chunk-*.js      shared engine/game/UI chunks (flat in dist/ so
//                        sound.ts's import.meta.url resolves music-worklet.js)
const appOpts = {
  entryPoints: {
    main: 'src/main.ts',
    'doom-webgpu': 'src/doom-webgpu.ts',
    'doom-webgl2': 'src/doom-webgl2.ts',
  },
  bundle: true,
  splitting: true,
  format: 'esm',
  target: 'es2022',
  outdir: 'dist',
  chunkNames: 'chunk-[hash]',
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

const arg = process.argv[2];

if (arg === '--watch') {
  for (const o of [appOpts, workletOpts]) await (await esbuild.context(o)).watch();
} else if (arg === '--serve') {
  const ctx = await esbuild.context(appOpts);
  const wctx = await esbuild.context(workletOpts);
  await ctx.watch();
  await wctx.watch();

  const { port } = await ctx.serve({ servedir: '.', host: '127.0.0.1', port: 8000 });
  // Proxy on 8080 that rewrites Host to something esbuild accepts
  const target = `127.0.0.1:${port}`;
  const HOP = new Set(['connection', 'keep-alive', 'transfer-encoding', 'upgrade',
    'proxy-connection', 'te', 'trailer', 'proxy-authenticate', 'proxy-authorization']);

  http.createServer((req, res) => {
    const proxyReq = http.request(
      { host: '127.0.0.1', port, path: req.url, method: req.method,
        headers: { ...req.headers, host: target } },
      (proxyRes) => {
        const clean = {};
        for (const [k, v] of Object.entries(proxyRes.headers)) {
          if (!HOP.has(k.toLowerCase())) clean[k] = v;
        }
        res.writeHead(proxyRes.statusCode ?? 502, clean);
        proxyRes.pipe(res, { end: true });
      },
    );
    proxyReq.on('error', () => { if (!res.headersSent) res.writeHead(502); res.end('proxy error'); });
    req.pipe(proxyReq, { end: true });
  }).listen(8080, '127.0.0.1', () => console.log('proxy on 8080 ->', target));
} else {
  await esbuild.build({ ...appOpts, minify: true, sourcemap: false });
  await esbuild.build({ ...workletOpts, minify: true, sourcemap: false });
  const kb = (n) => (n / 1024).toFixed(1).padStart(7) + ' KB';
  const order = ['main.js', 'doom-webgpu.js', 'doom-webgl2.js', 'music-worklet.js'];
  const files = readdirSync('dist')
    .filter((f) => f.endsWith('.js'))
    .sort((a, b) => {
      const ia = order.indexOf(a), ib = order.indexOf(b);
      if (ia !== -1 && ib !== -1) return ia - ib;
      if (ia !== -1) return -1;
      if (ib !== -1) return 1;
      return a.localeCompare(b);
    });
  for (const name of files) {
    const f = `dist/${name}`;
    const raw = readFileSync(f);
    const gz = gzipSync(raw, { level: 9 });
    console.log(`\n  ${f}\n  minified ${kb(raw.length)}\n  gzipped  ${kb(gz.length)}`);
  }
  console.log();
}
