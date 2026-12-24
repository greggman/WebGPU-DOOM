// Shown when WebGPU can't initialise — no `navigator.gpu`, no adapter, null
// canvas context, or `requestDevice` rejected. Points the visitor at the WebGL2
// build, which runs the same game without WebGPU. Used by the two WebGPU entry
// points (main.ts, main-postprocess.ts); the WebGL2 pages need no such fallback.

/** True when `err` looks like a WebGPU-availability failure (vs. a real bug). */
export function isWebGPUUnavailable(err: unknown): boolean {
  return !navigator.gpu || /webgpu|adapter|requestdevice|gpuadapter/i.test(String(err));
}

/** Build the WebGL2 fallback URL preserving all query params (?pp=, ?pack=, ?touch=, etc.) and hash. */
export function buildWebGL2FallbackHref(
  webgl2Href: string,
  search = typeof location !== 'undefined' ? location.search : '',
  hash = typeof location !== 'undefined' ? location.hash : '',
): string {
  const cleanSearch = search && search !== '?' ? (search.startsWith('?') ? search : `?${search}`) : '';
  const cleanHash = hash && hash !== '#' ? (hash.startsWith('#') ? hash : `#${hash}`) : '';
  return `${webgl2Href}${cleanSearch}${cleanHash}`;
}

function hasWebGL2Support(): boolean {
  try {
    const probe = document.createElement('canvas');
    return Boolean(probe.getContext('webgl2'));
  } catch {
    return false;
  }
}

/** Replace the page with a friendly, mobile-safe "no WebGPU, try WebGL2" message + button. */
export function showWebGPUFallback(webgl2Href: string): void {
  const href = buildWebGL2FallbackHref(webgl2Href);
  const webgl2Ready = hasWebGL2Support();
  const detail = webgl2Ready
    ? 'This browser doesn\u2019t support WebGPU yet, but WebGL2 is ready to run the full game.'
    : 'Looks like your browser or device doesn\u2019t support WebGPU yet.';

  const wrap = document.createElement('div');
  wrap.id = 'webgpu-fallback';
  wrap.style.cssText =
    'position:fixed;inset:0;display:flex;align-items:center;justify-content:center;' +
    'height:100dvh;box-sizing:border-box;background:#111;color:#ddd;' +
    'font:16px/1.5 system-ui,-apple-system,sans-serif;text-align:center;' +
    'padding:max(1.5rem,env(safe-area-inset-top)) max(1.5rem,env(safe-area-inset-right)) ' +
    'max(1.5rem,env(safe-area-inset-bottom)) max(1.5rem,env(safe-area-inset-left));';

  const card = document.createElement('div');
  card.style.cssText = 'max-width:30rem;width:100%';

  const title = document.createElement('h1');
  title.style.cssText = 'font-size:1.4rem;margin:0 0 .75rem;color:#fff';
  title.textContent = "WebGPU isn't available";

  const p = document.createElement('p');
  p.style.cssText = 'margin:0 0 1.4rem;color:#ccc';
  p.textContent = detail;

  const actions = document.createElement('p');
  actions.style.cssText = 'margin:0';

  const link = document.createElement('a');
  link.href = href;
  link.style.cssText =
    'display:inline-flex;align-items:center;justify-content:center;min-height:48px;' +
    'padding:.75rem 1.35rem;border-radius:8px;background:#2b63eb;color:#fff;' +
    'text-decoration:none;font-weight:600;font-size:1rem;box-sizing:border-box;';
  link.textContent = 'Play the WebGL2 version \u2192';

  actions.appendChild(link);
  card.append(title, p, actions);
  wrap.appendChild(card);
  document.body.replaceChildren(wrap);
}
