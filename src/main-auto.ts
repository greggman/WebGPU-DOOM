// Entry point of index.html: picks the WebGPU or the WebGL2 post-processing build.
//
// It creates a throwaway WebGPU device. If that works it loads the WebGPU bundle,
// otherwise the WebGL2 one, so nobody downloads both. This is the only place that
// decides: an error later on, inside the WebGPU build, is shown and never switches
// to WebGL2.

async function canCreateWebGPUDevice(): Promise<boolean> {
  try {
    const adapter = await navigator.gpu?.requestAdapter();
    const device = await adapter?.requestDevice();
    device?.destroy();
    return Boolean(device);
  } catch (err) {
    console.warn('could not create a WebGPU device:', err);
    return false;
  }
}

async function main(): Promise<void> {
  const webgpu = await canCreateWebGPUDevice();
  if (!webgpu) {
    console.info('WebGPU is not available, using WebGL2');
    document.title = 'WebGL2 Doom';
    const help = document.querySelector<HTMLAnchorElement>('#help');
    if (help) help.href = help.href.replace('post-process-wgsl', 'post-process-glsl');
  }
  // Not a literal, so esbuild leaves the bundles as separate files. They start themselves.
  const bundle = webgpu ? './doom-postprocess.js' : './doom-postprocess-webgl2.js';
  await import(new URL(bundle, import.meta.url).href);
}

main().catch((err) => {
  const pre = document.createElement('pre');
  pre.style.cssText = 'color:#f44;padding:1rem;white-space:pre-wrap';
  pre.textContent = err instanceof Error ? err.message : String(err);
  document.body.replaceChildren(pre);
  console.error(err);
});
