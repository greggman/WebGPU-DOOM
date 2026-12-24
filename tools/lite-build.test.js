// The plain bundles (dist/doom.js, dist/doom-webgl2.js) must not pull the optional extras back in.
//
//   npm run test:lite

import test from 'node:test';
import assert from 'node:assert/strict';
import * as esbuild from 'esbuild';

const EXTRAS = [
  'asset-fetch', 'christmas', 'christmas-greeting', 'controls-ui', 'crosshair', 'filter-config',
  'mobile-config-ui', 'pbr', 'pbr-lights', 'postprocess-editor', 'postprocess-toolbar',
  'render-pack-ui', 'render-packs', 'stbar_side', 'texture-bundle',
  'upscaled', 'wad-store', 'wad-ui', 'water-pbr',
].map((m) => `src/${m}.ts`);

/** Each plain entry, its full-featured counterpart, and the extras only that backend has. */
const PAGES = [
  { lite: 'src/main.ts', full: 'src/main-postprocess.ts', extras: ['src/hud2d-packs.ts', 'src/webgpu/packs.ts', 'src/webgpu/postprocess.ts'] },
  { lite: 'src/webgl2/main-webgl2.ts', full: 'src/webgl2/main-postprocess-webgl2.ts', extras: ['src/webgl2/packs.ts', 'src/webgl2/postprocess.ts'] },
];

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

for (const page of PAGES) {
  const extras = [...EXTRAS, ...page.extras];

  test(`${page.lite} (lite) contains touch controls but none of the optional extras`, async () => {
    const mods = await bundledModules(page.lite, true);
    assert.deepEqual(extras.filter((m) => mods.has(m)), []);
    assert.ok(mods.has('src/touch-controls.ts'));
  });

  test(`${page.full} contains all of them`, async () => {
    const mods = await bundledModules(page.full, false);
    assert.deepEqual(extras.filter((m) => !mods.has(m)), []);
  });
}
