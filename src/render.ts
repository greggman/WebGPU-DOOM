// The indexed pass: rg8uint (index, coverage) geometry resolved through
// COLORMAP then PLAYPAL (classic / Retro Upscale), OR shaded via Cook-Torrance
// GGX realtime PBR when a PBR Render Pack ("Retro PBR" / "Retro Upscaled PBR")
// is active. Replaces r_draw.c's per-pixel colormap lookup.
//
// Every wall, floor and ceiling in a level goes through this in ONE draw.
// DOOM's surfaces all shade identically and differ only by texture, so once the
// textures live in an array layer, there is nothing left to dispatch on: no
// per-material state, no sorting, no bind group churn. One pipeline, one bind
// group, one draw for the whole level.

import { vertexStride } from './level.js';
import { WGSL_DOOM_SHADE_HELPERS } from './upscaled.js';
import { WGSL_PBR_CORE_HELPERS, WGSL_PBR_LIQUID_HELPERS } from './pbr.js';

const GLOBALS_STRUCT = /* wgsl */ `
struct Globals {
  mvp         : mat4x4f,
  paletteRow  : u32,   // PLAYPAL index: damage/pickup/radsuit (vanilla swaps the palette outright)
  fixedMap    : i32,   // -1 = distance shading, >=0 = force COLORMAP row (32 = invulnerability)
  extralight  : f32,   // weapon flash / light-amp visor
  useUpscaled : u32,   // 0 = classic indexed WAD textures, 1 = AI-upscaled HD RGBA atlas
  usePbr      : u32,   // 0 = classic DOOM shading, 1 = realtime PBR + normal/ORM/emissive maps
  useWaterPbr : u32,   // 0 = standard liquid flat/PBR, 1 = deferred to post-process Water/Liquid PBR pass
  holidayMode : u32,   // 1 when a Christmas Render Pack is active (enables festive Spectre fuzz sheen)
  _p2         : u32,
};
`;

const COMMON_BINDINGS = /* wgsl */ `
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
${import.meta.LITE ? '' : `
@group(0) @binding(7) var hdAtlas   : texture_2d_array<f32>;
@group(0) @binding(8) var hdSampler : sampler;
@group(0) @binding(9) var<storage, read> hdInfo : array<HdEntry>;
`}
`;

const PBR_BINDINGS = /* wgsl */ `
@group(0) @binding(10) var pbrNormalAtlas : texture_2d_array<f32>;
@group(0) @binding(11) var pbrOrmAtlas    : texture_2d_array<f32>;
@group(0) @binding(12) var pbrEmiAtlas    : texture_2d_array<f32>;
@group(0) @binding(13) var<storage, read> pbrInfo : array<HdEntry>;
@group(0) @binding(14) var<uniform> pbr : PbrUniforms;
@group(0) @binding(15) var pbrAttrSampler : sampler;
@group(0) @binding(16) var pbrNormalSampler : sampler; // always linear+mips: albedo may be nearest (Christmas Retro)
`;

const makeVsBlock = (gb: boolean, needWorldPos: boolean): string => /* wgsl */ `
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
  ${needWorldPos ? '@location(5) worldPos : vec3f,' : ''}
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
  ${needWorldPos ? 'out.worldPos = in.pos;' : ''}
  ${gb ? 'out.surface = u32(in.surface);' : ''}
  return out;
}
`;

const ROW_COMPUTE = /* wgsl */ `
  let isFlat = in.lightMod == 2;
  var row : i32;
  if (g.fixedMap >= 0) {
    row = g.fixedMap;
  } else {
    // r_segs.c R_StoreWallRange / r_plane.c R_DrawPlanes: snap sector light to
    // 16 buckets (>> LIGHTSEGSHIFT), add wall fake contrast (-1 E/W, +1 N/S,
    // 0 diagonal/flat) and weapon extralight (0..2), then clamp to 0..15 before
    // diminishing-light lookup.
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
`;

// Minimal opaque depth-only pre-pass (writeMask = 0 on all color targets).
const depthPrepassShader = (gb: boolean): string => /* wgsl */ `
${GLOBALS_STRUCT}
@group(0) @binding(0) var<uniform> g : Globals;
${gb ? 'struct FsOut { @location(0) color : vec4f, @location(1) nd : vec4f, @location(2) mval : vec4u, };' : ''}

@vertex
fn vsDepth(@location(0) pos : vec3f) -> @builtin(position) vec4f {
  return g.mvp * vec4f(pos, 1.0);
}

@fragment
fn fsDepth() -> ${gb ? 'FsOut' : '@location(0) vec4f'} {
  ${gb ? 'var o : FsOut; o.color = vec4f(0.0); o.nd = vec4f(0.0); o.mval = vec4u(0u); return o;' : 'return vec4f(0.0);'}
}
`;

// Classic + Retro Upscale world shader (zero PBR / liquid register footprint).
// Opaque variant omits discard so hardware Early-Z and TBDR HSR stay active.
const classicShader = (gb: boolean, masked: boolean): string => /* wgsl */ `
${import.meta.LITE ? '' : WGSL_DOOM_SHADE_HELPERS}
${GLOBALS_STRUCT}
${COMMON_BINDINGS}
${makeVsBlock(gb, gb)}

@fragment
fn fs(in : VsOut) -> ${gb ? 'FsOut' : '@location(0) vec4f'} {
  let duvdx = dpdx(in.uv);
  let duvdy = dpdy(in.uv);
  ${gb ? 'let dPdx = dpdx(in.worldPos); let dPdy = dpdy(in.worldPos); let normal = normalize(cross(dPdy, dPdx));' : ''}

  let layer = texTrans[in.layer];
  ${ROW_COMPUTE}

  let tiled = fract(in.uv);
  var rgb : vec3f;
  ${import.meta.LITE ? '' : `
  let hd = hdInfo[layer];
  let useHd = g.useUpscaled != 0u && hd.info.x >= 0.0;
  if (useHd) {
    let sampleUV = hd.rect.xy + tiled * hd.rect.zw;
    let hdTex = textureSampleGrad(hdAtlas, hdSampler, sampleUV, i32(hd.info.x), duvdx * hd.rect.zw, duvdy * hd.rect.zw);
    ${masked ? 'if (hdTex.a < 0.5) { discard; }' : ''}
    rgb = applyDoomShade(hdTex.rgb, row, g.paletteRow);
  } else `}{
    let size = texInfo[layer].xy;
    let texel = clamp(vec2i(fract(in.uv) * size), vec2i(0), vec2i(size) - vec2i(1));
    let idx = textureLoad(atlas, texel, layer, 0);
    ${masked ? 'if (idx.g == 0u) { discard; }' : ''}
    let remap = textureLoad(colormap, vec2i(i32(idx.r), row), 0).r;
    rgb = textureLoad(palette, vec2i(i32(remap), i32(g.paletteRow)), 0).rgb;
  }
  ${gb ? 'var o : FsOut; o.color = vec4f(rgb, 1.0); o.nd = vec4f(normal, in.viewDepth); o.mval = vec4u(u32(tiled.x * 65535.0), u32(tiled.y * 65535.0), in.surface, 1u); return o;' : 'return vec4f(rgb, 1.0);'}
}
`;

// Realtime PBR world shader (analytical 2.5D TBN, trilinear ORM/emissive sampler,
// zero liquid-noise register footprint). Opaque variant omits discard so Early-Z/HSR stay active.
const pbrShader = (gb: boolean, masked: boolean): string => /* wgsl */ `
${WGSL_DOOM_SHADE_HELPERS}
${WGSL_PBR_CORE_HELPERS}
${GLOBALS_STRUCT}
${COMMON_BINDINGS}
${PBR_BINDINGS}
${makeVsBlock(gb, true)}

@fragment
fn fs(in : VsOut) -> ${gb ? 'FsOut' : '@location(0) vec4f'} {
  let dPdx = dpdx(in.worldPos);
  let dPdy = dpdy(in.worldPos);
  let duvdx = dpdx(in.uv);
  let duvdy = dpdy(in.uv);
  let geoN = cross(dPdy, dPdx);
  ${gb ? 'let normal = normalize(geoN);' : ''}

  let layer = texTrans[in.layer];
  ${ROW_COMPUTE}

  let tiled = fract(in.uv);
  let hd = hdInfo[layer];
  let useHd = g.useUpscaled != 0u && hd.info.x >= 0.0;
  var baseAlbedo : vec3f;
  if (useHd) {
    let sampleUV = hd.rect.xy + tiled * hd.rect.zw;
    let hdTex = textureSampleGrad(hdAtlas, hdSampler, sampleUV, i32(hd.info.x), duvdx * hd.rect.zw, duvdy * hd.rect.zw);
    ${masked ? 'if (hdTex.a < 0.5) { discard; }' : ''}
    baseAlbedo = hdTex.rgb;
  } else {
    let size = texInfo[layer].xy;
    let texel = clamp(vec2i(fract(in.uv) * size), vec2i(0), vec2i(size) - vec2i(1));
    let idx = textureLoad(atlas, texel, layer, 0);
    ${masked ? 'if (idx.g == 0u) { discard; }' : ''}
    baseAlbedo = textureLoad(palette, vec2i(i32(idx.r), 0), 0).rgb;
  }

  let pe = pbrInfo[layer];
  var nSample = vec3f(0.5, 0.5, 1.0);
  var ormSample = vec3f(1.0, 0.72, 0.0);
  var emiSample = vec3f(0.0);
  if (pe.info.x >= 0.0) {
    let page = i32(pe.info.x);
    let pUv = pe.rect.xy + tiled * pe.rect.zw;
    let pDx = duvdx * pe.rect.zw;
    let pDy = duvdy * pe.rect.zw;
    nSample = textureSampleGrad(pbrNormalAtlas, pbrNormalSampler, pUv, page, pDx, pDy).rgb;
    ormSample = textureSampleGrad(pbrOrmAtlas, pbrAttrSampler, pUv, page, pDx, pDy).rgb;
    if ((u32(pe.info.y) & PBR_FLAG_EMISSIVE) != 0u) {
      emiSample = textureSampleGrad(pbrEmiAtlas, pbrAttrSampler, pUv, page, pDx, pDy).rgb;
    }
  }
  let N = perturbNormalDoom25D(isFlat, geoN, pbr.camPos.xyz - in.worldPos, nSample);
  let rgb = shadeDoomPbr(baseAlbedo, N, in.worldPos, ormSample, emiSample, row, g.paletteRow, g.fixedMap == 1);
  ${gb ? 'var o : FsOut; o.color = vec4f(rgb, 1.0); o.nd = vec4f(normal, in.viewDepth); o.mval = vec4u(u32(tiled.x * 65535.0), u32(tiled.y * 65535.0), in.surface, 1u); return o;' : 'return vec4f(rgb, 1.0);'}
}
`;

// Dedicated opaque liquid PBR shader for non-G-buffer builds (no discard, no 24-light loop).
const pbrLiquidShader = (): string => /* wgsl */ `
${WGSL_DOOM_SHADE_HELPERS}
${WGSL_PBR_CORE_HELPERS}
${WGSL_PBR_LIQUID_HELPERS}
${GLOBALS_STRUCT}
${COMMON_BINDINGS}
@group(0) @binding(14) var<uniform> pbr : PbrUniforms;
${makeVsBlock(false, true)}

@fragment
fn fs(in : VsOut) -> @location(0) vec4f {
  let duvdx = dpdx(in.uv);
  let duvdy = dpdy(in.uv);
  let layer = texTrans[in.layer];
  ${ROW_COMPUTE}

  let tiled = fract(in.uv);
  let hd = hdInfo[layer];
  let useHd = g.useUpscaled != 0u && hd.info.x >= 0.0;
  var baseAlbedo : vec3f;
  if (useHd) {
    let sampleUV = hd.rect.xy + tiled * hd.rect.zw;
    baseAlbedo = textureSampleGrad(hdAtlas, hdSampler, sampleUV, i32(hd.info.x), duvdx * hd.rect.zw, duvdy * hd.rect.zw).rgb;
  } else {
    let size = texInfo[layer].xy;
    let texel = clamp(vec2i(fract(in.uv) * size), vec2i(0), vec2i(size) - vec2i(1));
    let idx = textureLoad(atlas, texel, layer, 0);
    baseAlbedo = textureLoad(palette, vec2i(i32(idx.r), 0), 0).rgb;
  }
  let rgb = shadeDoomLiquidPbr(baseAlbedo, in.worldPos, in.viewDepth, row, g.paletteRow);
  return vec4f(rgb, 1.0);
}
`;

export const GLOBALS_SIZE = 96;

/** Realtime PBR world pipelines, used while a PBR Render Pack is active. */
export interface PbrPipelines {
  depthPrepassPipeline: GPURenderPipeline;
  classicOpaqueEqPipeline: GPURenderPipeline | null;
  opaquePipeline: GPURenderPipeline;
  opaqueEqPipeline: GPURenderPipeline;
  liquidPipeline: GPURenderPipeline | null;
  liquidEqPipeline: GPURenderPipeline | null;
  maskedPipeline: GPURenderPipeline;
}

export interface Pass {
  classicOpaquePipeline: GPURenderPipeline;
  classicMaskedPipeline: GPURenderPipeline;
  /** null in the lite build. */
  pbr: PbrPipelines | null;
  layout: GPUBindGroupLayout;
  globals: GPUBuffer;
}

export function createPass(device: GPUDevice, format: GPUTextureFormat, gbufferFormat?: GPUTextureFormat): Pass {
  const gb = !!gbufferFormat;

  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint', viewDimension: '2d-array' } },
      { binding: 4, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      ...(import.meta.LITE ? [] : [
        { binding: 7, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 8, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 9, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 10, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 11, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 12, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
        { binding: 13, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
        { binding: 14, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
        { binding: 15, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
        { binding: 16, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      ] satisfies GPUBindGroupLayoutEntry[]),
    ],
  });
  const pipelineLayout = device.createPipelineLayout({ bindGroupLayouts: [layout] });

  const stride = vertexStride(gb);
  const fullVertexBuffers: GPUVertexBufferLayout[] = [{
    arrayStride: stride,
    attributes: [
      { shaderLocation: 0, offset: 0,  format: 'float32x3' },
      { shaderLocation: 1, offset: 12, format: 'float32x2' },
      { shaderLocation: 2, offset: 20, format: 'float32'   },
      { shaderLocation: 3, offset: 24, format: 'float32'   },
      { shaderLocation: 4, offset: 28, format: 'float32'   },
      ...(gb ? [{ shaderLocation: 5, offset: 32, format: 'float32' } as const] : []),
    ],
  }];
  const targets: GPUColorTargetState[] = gbufferFormat
    ? [{ format }, { format: gbufferFormat }, { format: 'rgba16uint' }]
    : [{ format }];
  const makePipeline = (
    label: string,
    module: GPUShaderModule,
    cullMode: GPUCullMode,
    depthCompare: GPUCompareFunction = 'less',
    depthWriteEnabled = true,
  ): GPURenderPipeline => device.createRenderPipeline({
    label,
    layout: pipelineLayout,
    vertex: { module, entryPoint: 'vs', buffers: fullVertexBuffers },
    fragment: { module, entryPoint: 'fs', targets },
    primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode },
    depthStencil: { format: 'depth24plus', depthWriteEnabled, depthCompare },
  });

  const classicOpaqueMod = device.createShaderModule({ label: 'doom-classic-opaque', code: classicShader(gb, false) });
  const classicMaskedMod = device.createShaderModule({ label: 'doom-classic-masked', code: classicShader(gb, true) });
  const classicOpaquePipeline = makePipeline('doom-classic-opaque', classicOpaqueMod, 'back');
  const classicMaskedPipeline = makePipeline('doom-classic-masked', classicMaskedMod, 'none');

  let pbr: PbrPipelines | null = null;
  if (!import.meta.LITE) {
    const posOnlyBuffers: GPUVertexBufferLayout[] = [{
      arrayStride: stride,
      attributes: [{ shaderLocation: 0, offset: 0, format: 'float32x3' }],
    }];
    const depthOnlyTargets: GPUColorTargetState[] = gbufferFormat
      ? [{ format, writeMask: 0 }, { format: gbufferFormat, writeMask: 0 }, { format: 'rgba16uint', writeMask: 0 }]
      : [{ format, writeMask: 0 }];


    const depthMod = device.createShaderModule({ label: 'doom-depth-prepass', code: depthPrepassShader(gb) });
    const depthPrepassPipeline = device.createRenderPipeline({
      label: 'doom-depth-prepass',
      layout: pipelineLayout,
      vertex: { module: depthMod, entryPoint: 'vsDepth', buffers: posOnlyBuffers },
      fragment: { module: depthMod, entryPoint: 'fsDepth', targets: depthOnlyTargets },
      primitive: { topology: 'triangle-list', frontFace: 'ccw', cullMode: 'back' },
      depthStencil: { format: 'depth24plus', depthWriteEnabled: true, depthCompare: 'less', depthBias: 2 },
    });

    const pbrOpaqueMod = device.createShaderModule({ label: 'doom-pbr-opaque', code: pbrShader(gb, false) });
    const pbrMaskedMod = device.createShaderModule({ label: 'doom-pbr-masked', code: pbrShader(gb, true) });
    const pbrLiquidMod = gb ? null : device.createShaderModule({ label: 'doom-pbr-liquid', code: pbrLiquidShader() });
    pbr = {
      depthPrepassPipeline,
      classicOpaqueEqPipeline: gb
        ? makePipeline('doom-classic-opaque-eq', classicOpaqueMod, 'back', 'less-equal', false)
        : null,
      opaquePipeline: makePipeline('doom-pbr-opaque', pbrOpaqueMod, 'back', 'less', true),
      opaqueEqPipeline: makePipeline('doom-pbr-opaque-eq', pbrOpaqueMod, 'back', 'less-equal', false),
      liquidPipeline: pbrLiquidMod && makePipeline('doom-pbr-liquid', pbrLiquidMod, 'back', 'less', true),
      liquidEqPipeline: pbrLiquidMod && makePipeline('doom-pbr-liquid-eq', pbrLiquidMod, 'back', 'less-equal', false),
      maskedPipeline: makePipeline('doom-pbr-masked', pbrMaskedMod, 'none'),
    };
  }

  const globals = device.createBuffer({
    label: 'globals',
    size: GLOBALS_SIZE,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });

  return {
    classicOpaquePipeline,
    classicMaskedPipeline,
    pbr,
    layout,
    globals,
  };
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
  usePbr = false,
  useWaterPbr = false,
  holidayMode = false,
): void {
  globalsF32.set(mvp);
  globalsView.setUint32(64, paletteRow, true);
  globalsView.setInt32(68, fixedMap, true);
  globalsView.setFloat32(72, extralight, true);
  globalsView.setUint32(76, useUpscaled ? 1 : 0, true);
  globalsView.setUint32(80, usePbr ? 1 : 0, true);
  globalsView.setUint32(84, useWaterPbr ? 1 : 0, true);
  globalsView.setUint32(88, holidayMode ? 1 : 0, true);
  device.queue.writeBuffer(pass.globals, 0, globalsScratch);
}
