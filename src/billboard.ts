// Sprite billboards. Replaces linuxdoom-1.10/r_things.c (R_ProjectSprite /
// R_DrawVisSprite) and r_draw.c (R_DrawFuzzColumn), with optional realtime PBR
// shading + normal/ORM/emissive maps when a PBR Render Pack is active.
//
// The quad is expanded in the vertex shader from a per-instance point, so the
// only per-frame data is 24 bytes per thing: position, layer, flip, light.
// E1M1's 129 things come to ~3 KB a frame — nowhere near enough to justify
// mapped staging buffers over writeBuffer.
//
// Sprites are upright billboards: they rotate about the world Y axis to face
// the viewer but never tilt, which is what vanilla's column projection does
// implicitly (it has no pitch at all).
//
// Opaque sprites render first with depth writes enabled and no blending.
// MF_SHADOW (Spectre) sprites render in a dedicated pass after opaque world +
// opaque sprites with depthWriteEnabled = false, refracting and darkening a
// GPU snapshot of the opaque scene via vanilla's 50-entry R_DrawFuzzColumn
// table so they never clip/erase actors behind them.

import { FUZZ_DY, FUZZ_DARKEN } from './sprites.js';
import { WGSL_DOOM_SHADE_HELPERS } from './upscaled.js';
import { WGSL_PBR_CORE_HELPERS } from './pbr.js';

const commonHeader = (gb: boolean, withPbr: boolean): string => /* wgsl */ `
${import.meta.LITE ? '' : WGSL_DOOM_SHADE_HELPERS}
${!import.meta.LITE && withPbr ? WGSL_PBR_CORE_HELPERS : ''}
struct Globals {
  mvp         : mat4x4f,
  paletteRow  : u32,
  fixedMap    : i32,
  extralight  : f32,
  useUpscaled : u32,
  usePbr      : u32,   // 0 = classic DOOM shading, 1 = realtime PBR + normal/ORM/emissive maps
  useWaterPbr : u32,   // shared layout with render.ts
  holidayMode : u32,   // 1 when a Christmas Render Pack is active (festive Spectre shimmer)
  _p2         : u32,
};

struct Camera {
  right    : vec3f, // horizontal, normalised — the billboard's X axis
  fuzzTick : u32,   // 35Hz sim tic driving Spectre fuzz animation
};

@group(0) @binding(0) var<uniform> g : Globals;
@group(0) @binding(1) var palette  : texture_2d<f32>;
@group(0) @binding(2) var colormap : texture_2d<u32>;
@group(0) @binding(3) var atlas    : texture_2d_array<u32>;
@group(0) @binding(4) var<storage, read> texInfo : array<vec4f>;  // xy = size, zw = anchor
@group(0) @binding(5) var<uniform> cam : Camera;
${import.meta.LITE ? '' : `
@group(0) @binding(6) var hdAtlas   : texture_2d_array<f32>;
@group(0) @binding(7) var hdSampler : sampler;
@group(0) @binding(8) var<storage, read> hdInfo : array<HdEntry>;
`}
${!import.meta.LITE && withPbr ? `
@group(0) @binding(9) var pbrNormalAtlas : texture_2d_array<f32>;
@group(0) @binding(10) var pbrOrmAtlas    : texture_2d_array<f32>;
@group(0) @binding(11) var pbrEmiAtlas    : texture_2d_array<f32>;
@group(0) @binding(12) var<storage, read> pbrInfo : array<HdEntry>;
@group(0) @binding(13) var<uniform> pbr : PbrUniforms;
@group(0) @binding(14) var pbrAttrSampler : sampler;
@group(0) @binding(15) var pbrNormalSampler : sampler; // always linear+mips: albedo may be nearest (Christmas Retro)
` : ''}

struct VsIn {
  @builtin(vertex_index)   vi   : u32,
  @location(0) pos    : vec3f,   // thing position; y includes any grounded floor lift
  @location(1) layer  : f32,
  @location(2) flip   : f32,     // packed flags: bit0 mirror, bit1 MF_SHADOW, bits2-4 sid, bits5-7 rot, bits8-15 type
  @location(3) light  : f32,
};

struct VsOut {
  @builtin(position) clip : vec4f,
  @location(0) uv         : vec2f,
  @location(1) @interpolate(flat) lightIdx : f32,
  @location(2) viewDepth  : f32,
  @location(3) @interpolate(flat) layer    : u32,
  ${withPbr ? '@location(4) worldPos : vec3f, @location(5) @interpolate(flat) mirror : u32, @location(6) @interpolate(flat) fullbright : u32,' : ''}
  ${gb ? '@location(7) @interpolate(flat) normal : vec3f, @location(8) @interpolate(flat) flags : u32,' : ''}
};

// meta target (rgba16uint): .rg = uv * 65535, .b = mobj type, .a = category |
// flip<<3 | rotation<<4. Read point-sampled in post-process (iSpriteType etc).
${gb ? 'struct FsOut { @location(0) color : vec4f, @location(1) nd : vec4f, @location(2) mval : vec4u, };' : ''}

@vertex
fn vs(in : VsIn) -> VsOut {
  let info = texInfo[u32(in.layer)];
  let size = info.xy;
  let leftOffset = info.z;
  let topOffset  = info.w;

  // r_things.c: the sprite's top sits at thing.z + topoffset, its left edge at
  // -leftoffset from the thing's centre. Bounded floor-clipping lift for
  // grounded actors/corpses is applied on CPU (computeSpriteLift in sprites.ts)
  // so missiles, explosions, blood, puffs and ceiling sprites are never shifted.
  ${import.meta.LITE ? '' : `
  // Holiday sprites with tall hats/antlers/bows carry extra headroom above the
  // original top edge (hd.info.w / scaleX > size.y) while keeping feet locked!
  let hd = hdInfo[u32(in.layer)];
  var extraTop = 0.0;
  if (g.useUpscaled != 0u && hd.info.x >= 0.0 && size.x > 0.0) {
    let scaleX = hd.info.z / size.x;
    if (scaleX > 0.0) {
      let worldH = hd.info.w / scaleX;
      extraTop = max(0.0, worldH - size.y);
    }
  }
`}
  let top    = in.pos.y + topOffset${import.meta.LITE ? '' : ' + extraTop'};
  let bottom = in.pos.y + topOffset - size.y;
  let left   = -leftOffset;
  let right  = left + size.x;

  // Two triangles: (0,1,2) (0,2,3) via an index pattern.
  var corner = array(vec2u(0u,0u), vec2u(1u,0u), vec2u(1u,1u),
                     vec2u(0u,0u), vec2u(1u,1u), vec2u(0u,1u));
  let c = corner[in.vi];

  let x = select(left, right, c.x == 1u);
  let y = select(top, bottom, c.y == 1u);

  let flags = u32(in.flip);
  var uv = vec2f(f32(c.x), f32(c.y));
  if ((flags & 1u) != 0u) { uv.x = 1.0 - uv.x; }

  let world = vec3f(in.pos.x, 0.0, in.pos.z) + cam.right * x + vec3f(0.0, y, 0.0);

  var out : VsOut;
  let clip = g.mvp * vec4f(world, 1.0);
  out.clip = clip;
  out.uv = uv;
  out.lightIdx = in.light;
  out.viewDepth = clip.w;
  out.layer = u32(in.layer);
  ${withPbr ? 'out.worldPos = world; out.mirror = flags & 1u; out.fullbright = select(0u, 1u, in.light < 0.0);' : ''}
  ${gb ? 'out.flags = flags;' : ''}
  // Billboard normal: horizontal, perpendicular to the sprite's world X axis
  // (cam.right), unit length. A consistent facing so show-normals / outline treat
  // sprites sanely.
  ${gb ? 'out.normal = normalize(cross(cam.right, vec3f(0.0, 1.0, 0.0)));' : ''}
  return out;
}
`;

const opaqueClassicShader = (gb: boolean): string => /* wgsl */ `
${commonHeader(gb, false)}

@fragment
fn fs(in : VsOut) -> ${gb ? 'FsOut' : '@location(0) vec4f'} {
  let duvdx = dpdx(in.uv);
  let duvdy = dpdy(in.uv);

  var row : i32;
  if (g.fixedMap >= 0) {
    row = g.fixedMap;
  } else if (in.lightIdx < 0.0) {
    row = 0;                       // fullbright state (bit 15 of the frame field)
  } else {
    // r_things.c R_AddSprites / R_ProjectSprite: scalelight[lightnum][j]
    let lightnum = clamp(i32(round(in.lightIdx)) + i32(round(g.extralight)), 0, 15);
    let startMap = (15 - lightnum) * 4;
    let j = i32(clamp(floor(2560.0 / max(in.viewDepth, 1.0)), 0.0, 47.0));
    row = clamp(startMap - (j / 2), 0, 31);
  }

  var rgb : vec3f;
  ${import.meta.LITE ? '' : `
  let hd = hdInfo[in.layer];
  let useHd = g.useUpscaled != 0u && hd.info.x >= 0.0;
  if (useHd) {
    let halfTexel = vec2f(0.5) / max(hd.info.zw, vec2f(1.0));
    let clampedUV = clamp(in.uv, halfTexel, vec2f(1.0) - halfTexel);
    let sampleUV = hd.rect.xy + clampedUV * hd.rect.zw;
    let hdTex = textureSampleGrad(hdAtlas, hdSampler, sampleUV, i32(hd.info.x), duvdx * hd.rect.zw, duvdy * hd.rect.zw);
    if (hdTex.a < 0.5) { discard; }
    rgb = applyDoomShade(hdTex.rgb, row, g.paletteRow);
  } else `}{
    let size = texInfo[in.layer].xy;
    let texel = vec2i(clamp(in.uv * size, vec2f(0.0), size - vec2f(1.0)));
    let idx = textureLoad(atlas, texel, in.layer, 0);
    if (idx.g == 0u) { discard; }   // sprite cut-out
    let remap = textureLoad(colormap, vec2i(i32(idx.r), row), 0).r;
    rgb = textureLoad(palette, vec2i(i32(remap), i32(g.paletteRow)), 0).rgb;
  }
  ${gb ? 'let _meta = vec4u(u32(clamp(in.uv.x, 0.0, 1.0) * 65535.0), u32(clamp(in.uv.y, 0.0, 1.0) * 65535.0), (in.flags >> 8u) & 255u, ((in.flags >> 2u) & 7u) | ((in.flags & 1u) << 3u) | (((in.flags >> 5u) & 7u) << 4u)); var o : FsOut; o.color = vec4f(rgb, 1.0); o.nd = vec4f(in.normal, in.viewDepth); o.mval = _meta; return o;' : 'return vec4f(rgb, 1.0);'}
}
`;

const opaquePbrShader = (gb: boolean): string => /* wgsl */ `
${commonHeader(gb, true)}

@fragment
fn fs(in : VsOut) -> ${gb ? 'FsOut' : '@location(0) vec4f'} {
  let duvdx = dpdx(in.uv);
  let duvdy = dpdy(in.uv);

  var row : i32;
  if (g.fixedMap >= 0) {
    row = g.fixedMap;
  } else if (in.lightIdx < 0.0) {
    row = 0;
  } else {
    let lightnum = clamp(i32(round(in.lightIdx)) + i32(round(g.extralight)), 0, 15);
    let startMap = (15 - lightnum) * 4;
    let j = i32(clamp(floor(2560.0 / max(in.viewDepth, 1.0)), 0.0, 47.0));
    row = clamp(startMap - (j / 2), 0, 31);
  }

  let hd = hdInfo[in.layer];
  let useHd = g.useUpscaled != 0u && hd.info.x >= 0.0;
  var baseAlbedo : vec3f;
  if (useHd) {
    let halfTexel = vec2f(0.5) / max(hd.info.zw, vec2f(1.0));
    let clampedUV = clamp(in.uv, halfTexel, vec2f(1.0) - halfTexel);
    let sampleUV = hd.rect.xy + clampedUV * hd.rect.zw;
    let hdTex = textureSampleGrad(hdAtlas, hdSampler, sampleUV, i32(hd.info.x), duvdx * hd.rect.zw, duvdy * hd.rect.zw);
    if (hdTex.a < 0.5) { discard; }
    baseAlbedo = hdTex.rgb;
  } else {
    let size = texInfo[in.layer].xy;
    let texel = vec2i(clamp(in.uv * size, vec2f(0.0), size - vec2f(1.0)));
    let idx = textureLoad(atlas, texel, in.layer, 0);
    if (idx.g == 0u) { discard; }
    baseAlbedo = textureLoad(palette, vec2i(i32(idx.r), 0), 0).rgb;
  }

  let pe = pbrInfo[in.layer];
  var nSample = vec3f(0.5, 0.5, 1.0);
  var pbrOrm = vec3f(1.0, 0.72, 0.0);
  var pbrEmi = vec3f(0.0);
  if (pe.info.x >= 0.0) {
    let page = i32(pe.info.x);
    let halfTexel = vec2f(0.5) / max(pe.info.zw, vec2f(1.0));
    let clampedPbrUV = clamp(in.uv, halfTexel, vec2f(1.0) - halfTexel);
    let pUv = pe.rect.xy + clampedPbrUV * pe.rect.zw;
    let pDx = duvdx * pe.rect.zw;
    let pDy = duvdy * pe.rect.zw;
    nSample = textureSampleGrad(pbrNormalAtlas, pbrNormalSampler, pUv, page, pDx, pDy).rgb;
    pbrOrm = textureSampleGrad(pbrOrmAtlas, pbrAttrSampler, pUv, page, pDx, pDy).rgb;
    if ((u32(pe.info.y) & PBR_FLAG_EMISSIVE) != 0u) {
      pbrEmi = textureSampleGrad(pbrEmiAtlas, pbrAttrSampler, pUv, page, pDx, pDy).rgb;
    }
  }
  let pbrN = perturbNormalSprite(cam.right, pbr.camPos.xyz - in.worldPos, in.mirror, nSample);
  let isFb = in.fullbright != 0u || g.fixedMap == 1;
  let rgb = shadeDoomPbr(baseAlbedo, pbrN, in.worldPos, pbrOrm, pbrEmi, row, g.paletteRow, isFb);
  ${gb ? 'let _meta = vec4u(u32(clamp(in.uv.x, 0.0, 1.0) * 65535.0), u32(clamp(in.uv.y, 0.0, 1.0) * 65535.0), (in.flags >> 8u) & 255u, ((in.flags >> 2u) & 7u) | ((in.flags & 1u) << 3u) | (((in.flags >> 5u) & 7u) << 4u)); var o : FsOut; o.color = vec4f(rgb, 1.0); o.nd = vec4f(in.normal, in.viewDepth); o.mval = _meta; return o;' : 'return vec4f(rgb, 1.0);'}
}
`;

const fuzzShader = (gb: boolean): string => /* wgsl */ `
${commonHeader(gb, false)}

@group(1) @binding(0) var fuzzBg : texture_2d<f32>;

const FUZZ_DY = array<i32, 50>(${FUZZ_DY.join(', ')});
const FUZZ_DARKEN = array<f32, 50>(${FUZZ_DARKEN.join(', ')});

@fragment
fn fs(in : VsOut) -> ${gb ? 'FsOut' : '@location(0) vec4f'} {
  let duvdx = dpdx(in.uv);
  let duvdy = dpdy(in.uv);
  ${import.meta.LITE ? '' : `
  let hd = hdInfo[in.layer];
  // Holiday Spectres have taller billboards than their WAD patch, so only they cut out
  // with the upscaled alpha; every other pack keeps the original WAD silhouette.
  let useHdMask = g.holidayMode != 0u && g.useUpscaled != 0u && hd.info.x >= 0.0;
  if (useHdMask) {
    let halfTexel = vec2f(0.5) / max(hd.info.zw, vec2f(1.0));
    let clampedUV = clamp(in.uv, halfTexel, vec2f(1.0) - halfTexel);
    let sampleUV = hd.rect.xy + clampedUV * hd.rect.zw;
    let hdTex = textureSampleGrad(hdAtlas, hdSampler, sampleUV, i32(hd.info.x), duvdx * hd.rect.zw, duvdy * hd.rect.zw);
    if (hdTex.a < 0.5) { discard; }
  } else `}{
    let size = texInfo[in.layer].xy;
    let texel = vec2i(clamp(in.uv * size, vec2f(0.0), size - vec2f(1.0)));
    let idx = textureLoad(atlas, texel, in.layer, 0);
    if (idx.g == 0u) { discard; }   // sprite silhouette cut-out (Demon colors are ignored)
  }

  ${gb ? 'let _meta = vec4u(u32(clamp(in.uv.x, 0.0, 1.0) * 65535.0), u32(clamp(in.uv.y, 0.0, 1.0) * 65535.0), (in.flags >> 8u) & 255u, ((in.flags >> 2u) & 7u) | ((in.flags & 1u) << 3u) | (((in.flags >> 5u) & 7u) << 4u));' : ''}

  // Vanilla R_DrawFuzzColumn scaled to virtual 200-row DOOM resolution so fuzz
  // blocks stay crisp and consistent across DPR/window sizes.
  let texSize = vec2i(textureDimensions(fuzzBg));
  let cellSize = max(1.0, f32(texSize.y) / 200.0);
  let vx = u32(max(0.0, in.clip.x) / cellSize);
  let vy = u32(max(0.0, in.clip.y) / cellSize);
  let colHash = (vx * 1664525u + 1013904223u) ^ (cam.fuzzTick * 2246822519u);
  let phase = (colHash ^ (colHash >> 16u)) % 50u;
  let fuzzIdx = (vy + phase) % 50u;

  var fuzzDy = FUZZ_DY;
  var fuzzDark = FUZZ_DARKEN;
  let dyPx = i32(round(f32(fuzzDy[fuzzIdx]) * cellSize));
  let px = clamp(i32(in.clip.x), 0, texSize.x - 1);
  let py = clamp(i32(in.clip.y) + dyPx, 0, texSize.y - 1);
  let bg = textureLoad(fuzzBg, vec2i(px, py), 0).rgb;
  var rgb = bg * fuzzDark[fuzzIdx];
  ${import.meta.LITE ? '' : `
  if (g.holidayMode != 0u) {
    // Festive Spectre fuzz: subtle frosty silver/ruby/emerald holiday shimmer!
    let spark = f32((colHash ^ (vy * 2654435761u)) & 255u) / 255.0;
    let tint = select(
      select(vec3f(0.18, 0.42, 0.24), vec3f(0.48, 0.14, 0.16), spark > 0.66),
      vec3f(0.32, 0.44, 0.56),
      spark < 0.33,
    );
    rgb = clamp(rgb + tint * (0.20 + 0.22 * spark), vec3f(0.0), vec3f(1.0));
  }
`}
  ${gb ? 'var o : FsOut; o.color = vec4f(rgb, 1.0); o.nd = vec4f(in.normal, in.viewDepth); o.mval = _meta; return o;' : 'return vec4f(rgb, 1.0);'}
}
`;

export const INSTANCE_STRIDE = 24; // pos(12) + layer(4) + flip(4) + light(4)

export interface BillboardPass {
  pipeline: GPURenderPipeline;
  getPbrPipeline(): GPURenderPipeline;
  fuzzPipeline: GPURenderPipeline;
  layout: GPUBindGroupLayout;
  fuzzLayout: GPUBindGroupLayout;
  camera: GPUBuffer;
}

export function createBillboardPass(device: GPUDevice, format: GPUTextureFormat, gbufferFormat?: GPUTextureFormat): BillboardPass {
  const gb = !!gbufferFormat;
  const opaqueModule = device.createShaderModule({ label: 'doom-sprites', code: opaqueClassicShader(gb) });
  const fuzzModule = device.createShaderModule({ label: 'doom-sprites-fuzz', code: fuzzShader(gb) });

  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint', viewDimension: '2d-array' } },
      { binding: 4, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      ...(import.meta.LITE ? [] : [
        { binding: 6, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 7, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 8, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 9, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 10, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 11, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 12, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 13, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 14, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 15, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      ] satisfies GPUBindGroupLayoutEntry[]),
    ],
  });

  const fuzzLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
    ],
  });

  const vertexBufferLayout: GPUVertexBufferLayout = {
    arrayStride: INSTANCE_STRIDE,
    stepMode: 'instance',
    attributes: [
      { shaderLocation: 0, offset: 0,  format: 'float32x3' },
      { shaderLocation: 1, offset: 12, format: 'float32'   },
      { shaderLocation: 2, offset: 16, format: 'float32'   },
      { shaderLocation: 3, offset: 20, format: 'float32'   },
    ],
  };

  const targets: GPUColorTargetState[] = gbufferFormat
    ? [{ format }, { format: gbufferFormat }, { format: 'rgba16uint' }]
    : [{ format }];

  const opaquePipeLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });
  const pipeline = device.createRenderPipeline({
    label: 'doom-sprites',
    layout: opaquePipeLayout,
    vertex: { module: opaqueModule, entryPoint: 'vs', buffers: [vertexBufferLayout] },
    fragment: { module: opaqueModule, entryPoint: 'fs', targets },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    // Depth-write on: the cut-out discards before the depth write, so masked
    // opaque sprites still occlude correctly without sorting.
    depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
  });

  const fuzzPipeline = device.createRenderPipeline({
    label: 'doom-sprites-fuzz',
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout, fuzzLayout] }),
    vertex: { module: fuzzModule, entryPoint: 'vs', buffers: [vertexBufferLayout] },
    fragment: { module: fuzzModule, entryPoint: 'fs', targets },
    primitive: { topology: 'triangle-list', cullMode: 'none' },
    // Depth-test on so walls/actors in front still occlude the Spectre, but
    // depth-write OFF so Spectres never erase actors behind them.
    depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'less' },
  });

  let pbrPipelineCached: GPURenderPipeline | null = null;
  const getPbrPipeline = (): GPURenderPipeline => {
    if (!import.meta.LITE && !pbrPipelineCached) {
      const pbrModule = device.createShaderModule({ label: 'doom-sprites-pbr', code: opaquePbrShader(gb) });
      pbrPipelineCached = device.createRenderPipeline({
        label: 'doom-sprites-pbr',
        layout: opaquePipeLayout,
        vertex: { module: pbrModule, entryPoint: 'vs', buffers: [vertexBufferLayout] },
        fragment: { module: pbrModule, entryPoint: 'fs', targets },
        primitive: { topology: 'triangle-list', cullMode: 'none' },
        depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less' },
      });
    }
    return pbrPipelineCached ?? pipeline; // the lite build has no PBR packs
  };

  const camera = device.createBuffer({
    label: 'billboard-camera',
    size: 16,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  return { pipeline, getPbrPipeline, fuzzPipeline, layout, fuzzLayout, camera };
}
