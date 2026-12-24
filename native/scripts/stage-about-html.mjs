#!/usr/bin/env node
// Generate Gecko's zero-JS `about:webgpu-doom` HTML directly from the single
// unified root `index.html` (no duplicated HTML entry point to drift!).
//
// Transformations applied:
//   1. Injects the offline zero-JS Content-Security-Policy (`script-src 'none'`).
//   2. Rewrites `style.css` -> `chrome://global/content/webgpu-doom/style.css`.
//   3. Replaces the web `<script type="module">` tags with the `#canary` element
//      and 2 canary `<script>` traps that prove SpiderMonkey never executes JS.
//
// Usage:
//   node native/scripts/stage-about-html.mjs <src-index.html> <dst-about-index.html>

import fs from 'node:fs';
import path from 'node:path';

const [srcArg, dstArg] = process.argv.slice(2);
if (!srcArg || !dstArg) {
  console.error('Usage: node native/scripts/stage-about-html.mjs <src-index.html> <dst-about-index.html>');
  process.exit(1);
}

const srcPath = path.resolve(srcArg);
const dstPath = path.resolve(dstArg);
const raw = fs.readFileSync(srcPath, 'utf8');

const CSP_META =
  '<meta http-equiv="Content-Security-Policy" content="default-src \'none\'; script-src \'none\'; style-src chrome: \'unsafe-inline\'; object-src \'none\'">';

const CANARY_BLOCK = `<div id="canary" hidden>JS_CANARY_UNTOUCHED</div>
<!-- Canary scripts: MUST NEVER EXECUTE in about:webgpu-doom zero-JS mode -->
<script>
  document.getElementById("canary").textContent = "FAIL: CLASSIC SCRIPT EXECUTED!";
  throw new Error("FATAL: SpiderMonkey executed classic script on about:webgpu-doom");
</script>
<script type="module">
  document.getElementById("canary").textContent = "FAIL: MODULE SCRIPT EXECUTED!";
  throw new Error("FATAL: SpiderMonkey executed module script on about:webgpu-doom");
</script>`;

let html = raw;

if (!html.includes('<head>')) {
  throw new Error(`Unexpected index.html format (missing <head>): ${srcPath}`);
}
html = html.replace('<head>', `<head>\n${CSP_META}`);

if (!html.includes('href="style.css"')) {
  throw new Error(`Unexpected index.html format (missing href="style.css"): ${srcPath}`);
}
html = html.replace(
  'href="style.css"',
  'href="chrome://global/content/webgpu-doom/style.css"',
);

// Strip all web <script>...</script> tags and insert the 2 zero-JS canary traps.
const withoutScripts = html.replace(/\s*<script\b[^>]*>[\s\S]*?<\/script>/gi, '');
if (!withoutScripts.includes('</body>')) {
  throw new Error(`Unexpected index.html format (missing </body>): ${srcPath}`);
}
html = withoutScripts.replace('</body>', `\n${CANARY_BLOCK}\n</body>`);

fs.mkdirSync(path.dirname(dstPath), { recursive: true });
fs.writeFileSync(dstPath, html, 'utf8');
console.log(`[stage-about-html] Generated ${dstPath} from single unified ${path.basename(srcPath)} (${html.length} bytes)`);
