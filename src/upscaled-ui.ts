// Shared UI toggle wiring for AI-upscaled HD textures across all 4 entry pages
// (index.html, index-webgl2.html, index-postprocess.html, index-postprocess-webgl2.html).
//
// - If a #hdbtn element already exists in the page toolbar (post-process pages),
//   binds to it directly.
// - Otherwise injects a compact, unobtrusive top-right HUD pill matching
//   WebGPU-DOOM's dark monospace style.
// - Never steals pointer lock or keyboard focus from gameplay.

import { shouldStartUpscaled, type UpscaledControl, type UpscaledStatus } from './upscaled.js';

export function wireUpscaledToggle(
  canvas: HTMLCanvasElement,
  upscaled: UpscaledControl,
  onStatusMessage?: (msg: string) => void,
): HTMLButtonElement {
  let btn = document.querySelector<HTMLButtonElement>('#hdbtn');
  const inToolbar = !!btn;

  if (!btn) {
    btn = document.createElement('button');
    btn.id = 'hdbtn';
    btn.type = 'button';
    btn.setAttribute('aria-label', 'Toggle HD Upscaled Textures');
    btn.style.cssText =
      'position:fixed;top:8px;right:8px;z-index:20;' +
      'font:12px/1.3 monospace;color:#fff;background:rgba(17,17,17,0.84);' +
      'border:1px solid #444;border-radius:4px;padding:5px 10px;cursor:pointer;' +
      'user-select:none;letter-spacing:0.02em;transition:background 120ms,border-color 120ms;';
    document.body.appendChild(btn);
  }

  const updateButton = (enabled: boolean, status: UpscaledStatus): void => {
    const label = inToolbar ? 'HD' : 'HD Textures';
    if (status === 'loading') {
      btn!.textContent = `${label}: Loading...`;
      btn!.setAttribute('aria-pressed', 'true');
      btn!.dataset.state = 'loading';
      if (!inToolbar) {
        btn!.style.background = 'rgba(40,40,70,0.9)';
        btn!.style.borderColor = '#58a6ff';
      }
    } else if (enabled && status === 'on') {
      btn!.textContent = `${label}: ON`;
      btn!.setAttribute('aria-pressed', 'true');
      btn!.dataset.state = 'on';
      if (!inToolbar) {
        btn!.style.background = 'rgba(20,90,45,0.9)';
        btn!.style.borderColor = '#3fb950';
      }
    } else if (status === 'error') {
      btn!.textContent = `${label}: Unavailable`;
      btn!.setAttribute('aria-pressed', 'false');
      btn!.dataset.state = 'error';
      if (!inToolbar) {
        btn!.style.background = 'rgba(95,25,25,0.9)';
        btn!.style.borderColor = '#f85149';
      }
    } else {
      btn!.textContent = `${label}: OFF`;
      btn!.setAttribute('aria-pressed', 'false');
      btn!.dataset.state = 'off';
      if (!inToolbar) {
        btn!.style.background = 'rgba(17,17,17,0.84)';
        btn!.style.borderColor = '#444';
      }
    }
  };

  upscaled.onChange(updateButton);
  updateButton(upscaled.enabled, upscaled.status);

  // Prevent canvas mousedown/pointer-lock handlers from firing when clicking the toggle.
  btn.addEventListener('mousedown', (e) => e.stopPropagation());
  btn.addEventListener('click', (e) => {
    e.stopPropagation();
    btn!.blur();
    canvas.focus();
    void upscaled.toggle().then((on) => {
      onStatusMessage?.(on ? 'HD TEXTURES ON' : 'ORIGINAL TEXTURES');
      const q = new URLSearchParams(location.search);
      if (on) q.set('hd', '1');
      else { q.delete('hd'); q.delete('upscaled'); }
      const qs = q.toString();
      history.replaceState(null, '', qs ? `?${qs}` : location.pathname);
    });
  });

  if (shouldStartUpscaled(location.search)) {
    void upscaled.setEnabled(true);
  }

  return btn;
}
