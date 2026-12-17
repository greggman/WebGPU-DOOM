// The indexed pass: rg8uint (index, coverage) geometry resolved through
// COLORMAP then PLAYPAL. Replaces r_draw.c's per-pixel colormap lookup.
//
// Every wall, floor and ceiling in a level goes through this in ONE draw.
// DOOM's surfaces all shade identically and differ only by texture, so once the
// textures live in an array layer, there is nothing left to dispatch on: no
// per-material state, no sorting, no bind group churn. One pipeline, one bind
// group, one draw for the whole level.

import { vertexStride } from './level.js';
import { WGSL_DOOM_SHADE_HELPERS } from './upscaled.js';

const shader = (gb: boolean): string => /* wgsl */ `
${WGSL_DOOM_SHADE_HELPERS}
struct Globals {
  mvp         : mat4x4f,
  paletteRow  : u32,   // PLAYPAL index: damage/pickup/radsuit (vanilla swaps the palette outright)
  fixedMap    : i32,   // -1 = distance shading, >=0 = force COLORMAP row (32 = invulnerability)
  extralight  : f32,   // weapon flash / light-amp visor
  useUpscaled : u32,   // 0 = classic indexed WAD textures, 1 = AI-upscaled HD RGBA atlas
};

@group(0) @binding(0) var<uniform> g : Globals;
@group(0) @binding(1) var palette  : texture_2d<f32>;
@group(0) @binding(2) var colormap : texture_2d<u32>;
@group(0) @binding(3) var atlas    : texture_2d_array<u32>;
// vec4f: xy = real size, zw = sprite anchor (unused here; walls anchor at the
// corner). Shared with billboard.ts — keep the layout in step.
@group(0) @binding(4) var<storage, read> texInfo : array<vec4f>;
// Live sector light, 0..255, one entry per sector. Updated every frame so
// flickering lights animate without a geometry rebuild.
@group(0) @binding(5) var<storage, read> sectorLight : array<f32>;
// Per-layer redirect: a texture's layer resolves through this to whichever
// animation frame shows this tic (identity for non-animated layers). DOOM's
// flattranslation[]/texturetranslation[] — animates without a rebuild.
@group(0) @binding(6) var<storage, read> texTrans : array<u32>;
@group(0) @binding(7) var hdAtlas   : texture_2d_array<f32>;
@group(0) @binding(8) var hdSampler : sampler;
@group(0) @binding(9) var<storage, read> hdInfo : array<HdEntry>;

struct VsIn {
  @location(0) pos      : vec3f,
  @location(1) uv       : vec2f,
  @location(2) sector   : f32,   // sector index — light is resolved in the FS
  @location(3) layer    : f32,   // texture array layer
  @location(4) lightMod : f32,   // -1 E/W wall, 0 diag wall, +1 N/S wall, 2 flat (zlight)
  ${gb ? '@location(5) surface : f32,  // packed surface kind|flags (surfaceid.ts)' : ''}
};

struct VsOut {
  @builtin(position) clip : vec4f,
  @location(0) uv         : vec2f,
  @location(1) @interpolate(flat) sector   : u32,
  @location(2) viewDepth  : f32,
  @location(3) @interpolate(flat) layer    : u32,
  @location(4) @interpolate(flat) lightMod : i32,
  ${gb ? '@location(5) worldPos : vec3f,' : ''}
  ${gb ? '@location(6) @interpolate(flat) surface : u32,' : ''}
};

// meta target (rgba16uint): .rg = uv*65535, .b = surface kind|flags<<8
// (surfaceid.ts; the sprite passes put the mobj type here), .a = category.
${gb ? 'struct FsOut { @location(0) color : vec4f, @location(1) nd : vec4f, @location(2) mval : vec4u, };' : ''}

@vertex
fn vs(in : VsIn) -> VsOut {
  var out : VsOut;
  let clip = g.mvp * vec4f(in.pos, 1.0);
  out.clip = clip;
  out.uv = in.uv;
  out.sector = u32(in.sector);
  out.viewDepth = clip.w;   // perspective w == view-space depth
  out.layer = u32(in.layer);
  out.lightMod = i32(round(in.lightMod));
  ${gb ? 'out.worldPos = in.pos;' : ''}
  ${gb ? 'out.surface = u32(in.surface);' : ''}
  return out;
}

@fragment
fn fs(in : VsOut) -> ${gb ? 'FsOut' : '@location(0) vec4f'} {
  // Geometric normal from screen-space derivatives of world position — free, and
  // correct for walls and floors alike. WebGPU framebuffer Y points DOWN (unlike
  // WebGL's Y-up), so cross(dpdy, dpdx) produces outward wall normals and (0,+1,0)
  // upward floor normals, matching WebGL2 and billboard.ts. Computed before any
  // discard so it stays in uniform control flow, alongside continuous uv derivatives.
  ${gb ? 'let normal = normalize(cross(dpdy(in.worldPos), dpdx(in.worldPos)));' : ''}
  let duvdx = dpdx(in.uv);
  let duvdy = dpdy(in.uv);

  let layer = texTrans[in.layer];   // resolve the animation frame for this tic

  var row : i32;
  if (g.fixedMap >= 0) {
    row = g.fixedMap;
  } else {
    // r_segs.c R_StoreWallRange / r_plane.c R_DrawPlanes: snap sector light to
    // 16 buckets (>> LIGHTSEGSHIFT), add wall fake contrast (-1 E/W, +1 N/S,
    // 0 diagonal/flat) and weapon extralight (0..2), then clamp to 0..15 before
    // diminishing-light lookup.
    let isFlat   = in.lightMod == 2;
    let contrast = select(in.lightMod, 0, isFlat);
    let lightnum = clamp(i32(floor(sectorLight[in.sector] / 16.0)) + contrast + i32(round(g.extralight)), 0, 15);
    let startMap = (15 - lightnum) * 4;
    var brighten : i32;
    if (isFlat) {
      // r_main.c R_InitLightTables (zlight): 128-entry floor/ceiling curve.
      let j = i32(clamp(floor(in.viewDepth / 16.0), 0.0, 127.0));
      brighten = 80 / (j + 1);
    } else {
      // r_main.c R_ExecuteSetViewSize (scalelight): 48-entry 1/z wall curve.
      let j = i32(clamp(floor(2560.0 / max(in.viewDepth, 1.0)), 0.0, 47.0));
      brighten = j / 2;
    }
    row = clamp(startMap - brighten, 0, 31);
  }

  var rgb : vec3f;
  let hd = hdInfo[layer];
  if (g.useUpscaled != 0u && hd.info.x >= 0.0) {
    let tiled = fract(in.uv);
    let sampleUV = hd.rect.xy + tiled * hd.rect.zw;
    let hdTex = textureSampleGrad(hdAtlas, hdSampler, sampleUV, i32(hd.info.x), duvdx * hd.rect.zw, duvdy * hd.rect.zw);
    if (hdTex.a < 0.5) { discard; }
    rgb = applyDoomShade(hdTex.rgb, row, g.paletteRow);
  } else {
    // Wrap against the layer's REAL size, not the padded array size.
    // Clamp to size - 1: in IEEE-754 float32, fract(-1e-8) rounds to 1.0, which
    // would read padded texel size (coverage 0 -> discarded 1px hairline seam).
    let size = texInfo[layer].xy;
    let texel = clamp(vec2i(fract(in.uv) * size), vec2i(0), vec2i(size) - vec2i(1));
    let idx = textureLoad(atlas, texel, layer, 0);
    if (idx.g == 0u) { discard; }   // uncovered texel: grates, fences
    let remap = textureLoad(colormap, vec2i(i32(idx.r), row), 0).r;
    rgb = textureLoad(palette, vec2i(i32(remap), i32(g.paletteRow)), 0).rgb;
  }
  // meta: per-surface uv (wrapped to a tile), the packed surface kind|flags,
  // category = SID_WORLD (1).
  ${gb ? 'var o : FsOut; o.color = vec4f(rgb, 1.0); o.nd = vec4f(normal, in.viewDepth); let uvw = fract(in.uv); o.mval = vec4u(u32(uvw.x * 65535.0), u32(uvw.y * 65535.0), in.surface, 1u); return o;' : 'return vec4f(rgb, 1.0);'}
}
`;

export const GLOBALS_SIZE = 96;

export interface Pass {
  pipeline: GPURenderPipeline;
  layout: GPUBindGroupLayout;
  globals: GPUBuffer;
}

export function createPass(device: GPUDevice, format: GPUTextureFormat, gbufferFormat?: GPUTextureFormat): Pass {
  const gb = !!gbufferFormat;
  const module = device.createShaderModule({ label: 'doom-indexed', code: shader(gb) });

  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint', viewDimension: '2d-array' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 8, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 9, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
    ],
  });

  const pipeline = device.createRenderPipeline({
    label: 'doom-indexed',
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    vertex: {
      module,
      entryPoint: 'vs',
      buffers: [{
        arrayStride: vertexStride(gb),
        attributes: [
          { shaderLocation: 0, offset: 0,  format: 'float32x3' },
          { shaderLocation: 1, offset: 12, format: 'float32x2' },
          { shaderLocation: 2, offset: 20, format: 'float32'   },
          { shaderLocation: 3, offset: 24, format: 'float32'   },
          { shaderLocation: 4, offset: 28, format: 'float32'   },
          ...(gb ? [{ shaderLocation: 5, offset: 32, format: 'float32' } as const] : []),
        ],
      }],
    },
    fragment: {
      module, entryPoint: 'fs',
      targets: gbufferFormat ? [{ format }, { format: gbufferFormat }, { format: 'rgba16uint' }] : [{ format }],
    },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
  });

  const globals = device.createBuffer({
    label: 'globals',
    size: GLOBALS_SIZE,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  return { pipeline, layout, globals };
}

const globalsScratch = new ArrayBuffer(GLOBALS_SIZE);
const globalsF32 = new Float32Array(globalsScratch, 0, 16);
const globalsView = new DataView(globalsScratch);

export function writeGlobals(
  device: GPUDevice,
  pass: Pass,
  mvp: Float32Array,
  paletteRow: number,
  fixedMap: number,
  extralight: number,
  useUpscaled = false,
): void {
  globalsF32.set(mvp);
  globalsView.setUint32(64, paletteRow, true);
  globalsView.setInt32(68, fixedMap, true);
  globalsView.setFloat32(72, extralight, true);
  globalsView.setUint32(76, useUpscaled ? 1 : 0, true);
  device.queue.writeBuffer(pass.globals, 0, globalsScratch);
}
