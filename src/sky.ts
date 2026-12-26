// Sky. Ported from linuxdoom-1.10/r_sky.c and r_plane.c's sky column path.
//
// Vanilla picks a sky column per screen column with
//   angle = (viewangle + xtoviewangle[x]) >> ANGLETOSKYSHIFT   (shift = 22)
// viewangle is a 32-bit BAM, so >>22 yields 1024 columns per revolution across
// a 256-wide sky: the sky repeats 4x per 360 degrees. skytexturemid = 100 puts
// texture row 100 of 128 at the horizon with flat linear vertical mapping
//   tex_y = 100 + (screen_y - centery)
// so cloud bands stay straight across wide FOVs without spherical bending.
//
// Sky draws in two depth-tested sub-passes after level geometry:
//   1. polyPipeline: F_SKY1 ceiling/floor polygons and sky-both-sides upper
//      steps (depthCompare: 'less', depthWrite: true, cullMode: 'back') so sky
//      overwrites and occludes tall indoor rooms behind low outdoor walls.
//   2. bgPipeline: far-plane full-screen backdrop at clip.z = 1.0
//      (depthCompare: 'less-equal', depthWrite: false) as a fallback for any
//      uncovered void pixels (e.g. freecam outside the map).
//
// Sky is always drawn full bright (exempt from COLORMAP and Invulnerability
// fixedMap == 32), while still respecting PLAYPAL paletteRow tints (pain,
// berserk, pickup, radsuit).

import { WGSL_DOOM_SHADE_HELPERS } from './upscaled.js';

const shader = (gb: boolean): string => /* wgsl */ `
${import.meta.LITE ? '' : WGSL_DOOM_SHADE_HELPERS}
struct SkyGlobals {
  mvp         : mat4x4f,
  right       : vec3f,
  tanHalfX    : f32,
  forward     : vec3f,
  tanHalfY    : f32,
  vpRect      : vec4f,   // x, y, w, h of the 3D viewport in canvas pixels (top-left origin)
  layer       : u32,
  paletteRow  : u32,
  useUpscaled : u32,
  _p1         : u32,
};

@group(0) @binding(0) var<uniform> s : SkyGlobals;
@group(0) @binding(1) var palette : texture_2d<f32>;
@group(0) @binding(2) var atlas   : texture_2d_array<u32>;
// vec4f: xy = real size, zw = sprite anchor (unused here). Shared layout with
// render.ts and billboard.ts.
@group(0) @binding(3) var<storage, read> texInfo : array<vec4f>;
${import.meta.LITE ? '' : `
@group(0) @binding(4) var hdAtlas   : texture_2d_array<f32>;
@group(0) @binding(5) var hdSampler : sampler;
@group(0) @binding(6) var<storage, read> hdInfo : array<HdEntry>;
`}

struct VsOut {
  @builtin(position) clip : vec4f,
};

// Depth-tested sky polygon (F_SKY1 ceiling/floor or sky-both-sides height step).
@vertex
fn vsPoly(@location(0) pos : vec3f) -> VsOut {
  var out : VsOut;
  out.clip = s.mvp * vec4f(pos, 1.0);
  return out;
}

// Far-plane full-screen triangle fallback (clip.z = 1.0, draws only where nothing else did).
@vertex
fn vsBg(@builtin(vertex_index) i : u32) -> VsOut {
  var p = array(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var out : VsOut;
  out.clip = vec4f(p[i], 1.0, 1.0);
  return out;
}

const PI = 3.14159265359;

// meta target (rgba16uint): .rg = uv*65535, .b = 0, .a = 0 (sky: no category).
${gb ? 'struct FsOut { @location(0) color : vec4f, @location(1) nd : vec4f, @location(2) mval : vec4u, };' : ''}

@fragment
fn fs(in : VsOut) -> ${gb ? 'FsOut' : '@location(0) vec4f'} {
  let uvVp = (in.clip.xy - s.vpRect.xy) / s.vpRect.zw;
  let ndc = vec2f(uvVp.x * 2.0 - 1.0, 1.0 - uvVp.y * 2.0);

  let size = texInfo[s.layer].xy;

  // 4 repeats per revolution (ANGLETOSKYSHIFT). Normalize horizontal forward so
  // sky horizontal scale stays constant even if freecam pitches.
  let fwdXZ = vec3f(s.forward.x, 0.0, s.forward.z);
  let fwdH = fwdXZ / max(length(fwdXZ), 1e-5);
  let horiz = fwdH + s.right * (ndc.x * s.tanHalfX);
  let yaw = atan2(-horiz.z, horiz.x);
  let u = fract(yaw / (2.0 * PI) * 4.0);

  // Vanilla flat linear vertical row mapping: tex_y = 100 + (screen_y - centery),
  // where centery - screen_y = ndc.y * 160 * tanHalfY (84 with status bar, 100 fullscreen).
  let texY = 100.0 - (ndc.y * 160.0 * s.tanHalfY + 128.0 * s.forward.y);
  let rawV = texY / size.y;
  let v = clamp(rawV, 0.0, 1.0);

  var rgb : vec3f;
  ${import.meta.LITE ? '' : `
  let hd = hdInfo[s.layer];
  if (s.useUpscaled != 0u && hd.info.x >= 0.0) {
    let sampleUV = hd.rect.xy + vec2f(u, v) * hd.rect.zw;
    let hdRgb = textureSampleLevel(hdAtlas, hdSampler, sampleUV, i32(hd.info.x), 0.0).rgb;
    rgb = applyDoomPaletteTint(hdRgb, s.paletteRow);
  } else `}{
    // Clamp texel coordinates strictly to [0, size - 1] so v = 1.0 never reads
    // out-of-bounds black row 128.
    let maxTexel = vec2i(size) - vec2i(1);
    let texel = clamp(vec2i(i32(floor(u * size.x)), i32(floor(texY))), vec2i(0), maxTexel);
    let idx = textureLoad(atlas, texel, s.layer, 0);

    // Full bright (no COLORMAP / exempt from Invulnerability fixedMap), tinted by PLAYPAL row.
    rgb = textureLoad(palette, vec2i(i32(idx.r), i32(s.paletteRow)), 0).rgb;
    // Smooth sky-dome cap when pitching steeply upward past row 0 so the top row
    // doesn't stretch into radial zenith streaks.
    if (rawV < 0.08) {
      var cap = vec3f(0.0);
      for (var k = 0; k < 8; k++) {
        let ci = textureLoad(atlas, vec2i(i32((f32(k) + 0.5) * 0.125 * size.x), 0), s.layer, 0);
        cap += textureLoad(palette, vec2i(i32(ci.r), i32(s.paletteRow)), 0).rgb;
      }
      rgb = mix(rgb, cap * 0.125, smoothstep(0.08, -0.08, rawV));
    }
  }
  ${gb ? 'var o : FsOut; o.color = vec4f(rgb, 1.0); o.nd = vec4f(0.0, 0.0, 0.0, 20000.0); o.mval = vec4u(u32(u * 65535.0), u32(v * 65535.0), 0u, 0u); return o;' : 'return vec4f(rgb, 1.0);'}
}
`;

export const SKY_GLOBALS_SIZE = 128;

export interface SkyPass {
  polyPipeline: GPURenderPipeline;
  bgPipeline: GPURenderPipeline;
  layout: GPUBindGroupLayout;
  globals: GPUBuffer;
}

export function createSkyPass(device: GPUDevice, format: GPUTextureFormat, gbufferFormat?: GPUTextureFormat): SkyPass {
  const module = device.createShaderModule({ label: 'doom-sky', code: shader(!!gbufferFormat) });

  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint', viewDimension: '2d-array' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      ...(import.meta.LITE ? [] : [
        { binding: 4, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 5, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 6, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      ] satisfies GPUBindGroupLayoutEntry[]),
    ],
  });
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
  const targets: GPUColorTargetState[] = gbufferFormat
    ? [{ format }, { format: gbufferFormat }, { format: 'rgba16uint' }]
    : [{ format }];

  const polyPipeline = device.createRenderPipeline({
    label: 'doom-sky-poly',
    layout: pipelineLayout,
    vertex: {
      module,
      entryPoint: 'vsPoly',
      buffers: [{
        arrayStride: 12,
        attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
      }],
    },
    fragment: { module, entryPoint: 'fs', targets },
    primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
  });

  const bgPipeline = device.createRenderPipeline({
    label: 'doom-sky-bg',
    layout: pipelineLayout,
    vertex: { module, entryPoint: 'vsBg' },
    fragment: { module, entryPoint: 'fs', targets },
    primitive: { topology: 'triangle-list' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less-equal' },
  });

  const globals = device.createBuffer({
    label: 'sky-globals',
    size: SKY_GLOBALS_SIZE,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  return { polyPipeline, bgPipeline, layout, globals };
}

const scratch = new ArrayBuffer(SKY_GLOBALS_SIZE);
const f32 = new Float32Array(scratch);
const u32 = new Uint32Array(scratch);

export function writeSkyGlobals(
  device: GPUDevice,
  pass: SkyPass,
  mvp: Float32Array,
  right: number[],
  forward: number[],
  tanHalfX: number,
  tanHalfY: number,
  vpX: number,
  vpY: number,
  vpW: number,
  vpH: number,
  layer: number,
  paletteRow: number,
  useUpscaled = false,
): void {
  f32.set(mvp, 0);
  f32.set(right, 16);   f32[19] = tanHalfX;
  f32.set(forward, 20); f32[23] = tanHalfY;
  f32[24] = vpX; f32[25] = vpY; f32[26] = vpW; f32[27] = vpH;
  u32[28] = layer;
  u32[29] = paletteRow;
  u32[30] = useUpscaled ? 1 : 0;
  device.queue.writeBuffer(pass.globals, 0, scratch);
}
