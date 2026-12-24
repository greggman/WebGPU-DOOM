// Node.js 25 ESM loader hook enabling `import ... with { type: 'text' }`
// required by CanadaHonk/porffor (alpha-28, which targets Node 26+ `--experimental-import-text`).
import { registerHooks } from 'node:module';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';

registerHooks({
  load(url, context, nextLoad) {
    if (context.importAttributes?.type === 'text') {
      const text = fs.readFileSync(fileURLToPath(url), 'utf8');
      return {
        format: 'module',
        shortCircuit: true,
        source: `export default ${JSON.stringify(text)};`,
      };
    }
    return nextLoad(url, context);
  },
});
