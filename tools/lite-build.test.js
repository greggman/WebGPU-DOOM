// The plain WebGPU bundle (dist/doom.js) must not pull the optional extras back in.
//
//   npm run test:lite

import test from 'node:test';
import assert from 'node:assert/strict';
import * as esbuild from 'esbuild';

const EXTRAS = [
  'asset-fetch', 'christmas', 'christmas-greeting', 'controls-ui', 'crosshair', 'filter-config',
  'hud2d-packs', 'mobile-config-ui', 'pbr', 'pbr-lights', 'postprocess-editor', 'postprocess-toolbar',
  'render-pack-ui', 'render-packs', 'stbar_side', 'texture-bundle', 'touch-controls', 'touch-detect',
  'upscaled', 'wad-store', 'wad-ui', 'water-pbr', 'webgpu/packs', 'webgpu/postprocess',
].map((m) => `src/${m}.ts`);

/** Source modules that contribute code to the bundle. */
async function bundledModules(entry, lite) {
  const { metafile } = await esbuild.build({
    entryPoints: [entry],
    bundle: true,
    format: 'esm',
    target: 'es2022',
    minify: true,
    metafile: true,
    write: false,
    outfile: 'out.js',
    define: lite ? { 'import.meta.LITE': 'true' } : {},
  });
  const { inputs } = Object.values(metafile.outputs)[0];
  return new Set(Object.keys(inputs).filter((k) => inputs[k].bytesInOutput > 0));
}

test('doom.js contains none of the optional extras', async () => {
  const mods = await bundledModules('src/main.ts', true);
  assert.deepEqual(EXTRAS.filter((m) => mods.has(m)), []);
});

test('doom-postprocess.js contains all of them', async () => {
  const mods = await bundledModules('src/main-postprocess.ts', false);
  assert.deepEqual(EXTRAS.filter((m) => !mods.has(m)), []);
});
