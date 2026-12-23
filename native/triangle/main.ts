// Unchanged standard Web TypeScript WebGPU triangle program.
// Runs identically in any WebGPU-capable browser (via <script type="module">)
// AND when compiled AOT by Porffor to native ARM64 and statically linked into
// Gecko's zero-JS `about:webgpu-doom` mode.

const WGSL_TRIANGLE_SHADER = /* wgsl */ `
struct VertexOut {
  @builtin(position) position: vec4<f32>,
  @location(0) color: vec3<f32>,
};

@vertex
fn vs_main(@builtin(vertex_index) vertexIndex: u32) -> VertexOut {
  var pos = array<vec2<f32>, 3>(
    vec2<f32>( 0.0,  0.68),
    vec2<f32>(-0.68, -0.58),
    vec2<f32>( 0.68, -0.58)
  );
  var col = array<vec3<f32>, 3>(
    vec3<f32>(1.0, 0.22, 0.24),
    vec3<f32>(0.18, 0.94, 0.42),
    vec3<f32>(0.22, 0.54, 1.0)
  );
  var out: VertexOut;
  out.position = vec4<f32>(pos[vertexIndex], 0.0, 1.0);
  out.color = col[vertexIndex];
  return out;
}

@fragment
fn fs_main(in: VertexOut) -> @location(0) vec4<f32> {
  return vec4<f32>(in.color, 1.0);
}
`;

function setStatus(text: string): void {
  const el = document.getElementById('status');
  if (el) {
    el.textContent = text;
  }
}

async function main(): Promise<void> {
  const entryReadyState = document.readyState;
  console.log('[webgpu-triangle] entry invoked, document.readyState=' + entryReadyState);
  setStatus('Native entry invoked at readyState=' + entryReadyState + ' — creating <canvas>...');

  const canvas = document.createElement('canvas');
  canvas.width = 640;
  canvas.height = 480;
  document.body.appendChild(canvas);

  const ctx = canvas.getContext('webgpu');
  if (!ctx) {
    const msg = 'Failed to acquire WebGPU canvas context';
    console.error('[webgpu-triangle] ' + msg);
    setStatus('ERROR: ' + msg);
    return;
  }

  if (!navigator.gpu) {
    const msg = 'navigator.gpu is unavailable';
    console.error('[webgpu-triangle] ' + msg);
    setStatus('ERROR: ' + msg);
    return;
  }

  const adapter = await navigator.gpu.requestAdapter();
  if (!adapter) {
    const msg = 'navigator.gpu.requestAdapter() returned null';
    console.error('[webgpu-triangle] ' + msg);
    setStatus('ERROR: ' + msg);
    return;
  }

  const device = await adapter.requestDevice();
  const format = navigator.gpu.getPreferredCanvasFormat();

  ctx.configure({
    device,
    format,
    alphaMode: 'opaque',
  });

  const shaderModule = device.createShaderModule({
    label: 'webgpu-triangle-shader',
    code: WGSL_TRIANGLE_SHADER,
  });

  const pipeline = device.createRenderPipeline({
    label: 'webgpu-triangle-pipeline',
    layout: 'auto',
    vertex: {
      module: shaderModule,
      entryPoint: 'vs_main',
    },
    fragment: {
      module: shaderModule,
      entryPoint: 'fs_main',
      targets: [{ format }],
    },
    primitive: {
      topology: 'triangle-list',
    },
  });

  let frameCount = 0;

  function renderFrame(): void {
    const textureView = ctx!.getCurrentTexture().createView();
    const encoder = device.createCommandEncoder({
      label: 'webgpu-triangle-encoder',
    });

    const pass = encoder.beginRenderPass({
      colorAttachments: [
        {
          view: textureView,
          clearValue: { r: 0.06, g: 0.08, b: 0.14, a: 1.0 },
          loadOp: 'clear',
          storeOp: 'store',
        },
      ],
    });

    pass.setPipeline(pipeline);
    pass.draw(3, 1, 0, 0);
    pass.end();

    device.queue.submit([encoder.finish()]);
    frameCount += 1;

    if (frameCount === 1) {
      console.log(
        '[webgpu-triangle] first frame rendered! format=' +
          format +
          ' size=' +
          canvas.width +
          'x' +
          canvas.height +
          ' readyState=' +
          entryReadyState
      );
      setStatus(
        'WebGPU triangle active (' +
          canvas.width +
          'x' +
          canvas.height +
          ', ' +
          format +
          ', entry readyState=' +
          entryReadyState +
          ')'
      );
    }

    if (frameCount < 120) {
      requestAnimationFrame(renderFrame);
    } else if (frameCount === 120) {
      console.log('[webgpu-triangle] steady-state rAF loop verified (' + frameCount + ' frames)');
      requestAnimationFrame(renderFrame);
    } else {
      requestAnimationFrame(renderFrame);
    }
  }

  renderFrame();
}

main();
