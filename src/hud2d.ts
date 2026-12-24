// 2D patch overlay: status bar, menus, messages, intermission, and weapon psprites.
//
// DOOM's UI is drawn in a fixed 320x200 virtual space centered in a 4:3 frame
// (preserving CRT 1.2x pixel aspect ratio without horizontal stretching on
// widescreen displays). Regular UI patches resolve directly through PLAYPAL;
// weapon psprites additionally support COLORMAP shading (sector light,
// fullbright muzzle flash, Invulnerability row 32, Light-Amp row 1), animated
// Partial Invisibility fuzz, and clean vertical clipping above STBAR. PBR Render
// Packs add realtime PBR shading on metallic HUD panels (STBAR/STARMS/STFB0) and
// first-person weapons via per-patch normal/ORM/emissive maps.

import { decodePatch, decodeFlat, type IndexedImage } from './patch.js';
import type { Wad } from './wad.js';
import { SID_HUD, SID_WEAPON } from './spriteid.js';
import { VIRT_W, VIRT_H, clipHudQuad } from './view.js';
import { createEmptyHdInfo, WGSL_DOOM_SHADE_HELPERS } from './upscaled.js';
import { WGSL_HUD_PBR_HELPER } from './pbr.js';
import { HOLIDAY_BANNER_PATCH_NAME } from './christmas-greeting.js';

export { VIRT_W, VIRT_H };

// paletteRow, cmapRow, and fuzz are PER-INSTANCE, not shared uniforms, so
// multiple HUD batches per frame (weapon, status bar, messages, menu) share
// one instance buffer without clobbering each other's state.
const shader = (gb: boolean): string => /* wgsl */ `
${WGSL_DOOM_SHADE_HELPERS}
${WGSL_HUD_PBR_HELPER}
struct HudGlobals {
  scale       : vec2f,   // centered 4:3 NDC scale (hudScaleX, hudScaleY)
  fuzzTick    : u32,     // 35Hz tic counter for animated Partial Invisibility fuzz
  useUpscaled : u32,     // 1 when Retro Upscale / HD HUD atlas is active
  usePbr      : u32,     // 1 when a PBR Render Pack shades metallic HUD panels + weapons
  yawRad      : f32,     // player yaw: rotates the HUD key light as you turn
  playerLight : f32,     // player sector light 0..1 (weapon psprites)
  extraLight  : f32,     // weapon flash extralight 0..2
  timeSec     : f32,
  _p0         : f32,
  _p1         : f32,
  _p2         : f32,
};

@group(0) @binding(0) var palette   : texture_2d<f32>;
@group(0) @binding(1) var atlas     : texture_2d_array<u32>;
@group(0) @binding(2) var<storage, read> sizes : array<vec2f>;
@group(0) @binding(3) var colormap  : texture_2d<u32>;
@group(0) @binding(4) var<uniform> hud : HudGlobals;
@group(0) @binding(5) var hdAtlas   : texture_2d_array<f32>;
@group(0) @binding(6) var hdSampler : sampler;
@group(0) @binding(7) var<storage, read> hdInfo : array<HdEntry>;
@group(0) @binding(8) var pbrNormalAtlas : texture_2d_array<f32>;
@group(0) @binding(9) var pbrOrmAtlas    : texture_2d_array<f32>;
@group(0) @binding(10) var pbrEmiAtlas   : texture_2d_array<f32>;
@group(0) @binding(11) var<storage, read> pbrInfo : array<HdEntry>;
@group(0) @binding(12) var pbrSampler : sampler; // always linear+mips: albedo may be nearest (Christmas Retro)

struct Inst {
  @location(0) rect : vec4f,  // clipped x, y, w, h in 320x200 virtual space
  @location(1) info : vec4f,  // x = layer|(sid<<16), y = palRow|(fuzz<<8), z = cmapRow (-1=none), w = vMax
};
struct VsOut {
  @builtin(position) clip : vec4f,
  @location(0) uv      : vec2f,
  @location(1) virtPos : vec2f,
  @location(2) @interpolate(flat) layer   : u32,
  @location(3) @interpolate(flat) palRow  : u32,
  @location(4) @interpolate(flat) sid     : u32,
  @location(5) @interpolate(flat) cmapRow : i32,
  @location(6) @interpolate(flat) fuzz    : u32,
};

@vertex
fn vs(@builtin(vertex_index) vi : u32, in : Inst) -> VsOut {
  var corner = array(vec2f(0,0), vec2f(1,0), vec2f(1,1),
                     vec2f(0,0), vec2f(1,1), vec2f(0,1));
  let c = corner[vi];
  let px = in.rect.x + c.x * in.rect.z;
  let py = in.rect.y + c.y * in.rect.w;
  // 320x200 -> centered 4:3 NDC space, y down.
  let ndcX = (px / ${VIRT_W}.0 * 2.0 - 1.0) * hud.scale.x;
  let ndcY = (1.0 - py / ${VIRT_H}.0 * 2.0) * hud.scale.y;
  var out : VsOut;
  out.clip = vec4f(ndcX, ndcY, 0.0, 1.0);
  out.uv = vec2f(c.x, c.y * in.info.w);
  out.virtPos = vec2f(px, py);
  let packedLayer = u32(in.info.x);
  let packedPal = u32(in.info.y);
  out.layer = packedLayer & 0xffffu;
  out.sid = packedLayer >> 16u;
  out.palRow = packedPal & 0xffu;
  out.fuzz = (packedPal >> 8u) & 1u;
  out.cmapRow = i32(in.info.z);
  return out;
}

// meta target (rgba16uint): .rg = uv*65535, .b = 0, .a = category (SID_HUD/HUDNUM/WEAPON).
${gb ? 'struct FsOut { @location(0) color : vec4f, @location(1) nd : vec4f, @location(2) mval : vec4u, };' : ''}

@fragment
fn fs(in : VsOut) -> ${gb ? 'FsOut' : '@location(0) vec4f'} {
  let duvdx = dpdx(in.uv);
  let duvdy = dpdy(in.uv);

  let hd = hdInfo[in.layer];
  let useHd = hud.useUpscaled != 0u && hd.info.x >= 0.0;
  // PBR Render Packs shade metallic panels + weapons; fuzzed (Partial Invisibility)
  // and Invulnerability (COLORMAP row 32) weapon frames keep the vanilla paths.
  let pe = pbrInfo[in.layer];
  let shadePbr = hud.usePbr != 0u && in.fuzz == 0u && in.cmapRow != 32 && pe.info.x >= 0.0
    && ((u32(pe.info.y) & PBR_FLAG_HUD_SHADE) != 0u);
  var rgb : vec3f;
  var alpha = 1.0;

  if (shadePbr) {
    var albedo0 : vec3f;
    if (useHd) {
      let halfTexel = vec2f(0.5) / max(hd.info.zw, vec2f(1.0));
      let sampleUV = hd.rect.xy + clamp(in.uv, halfTexel, vec2f(1.0) - halfTexel) * hd.rect.zw;
      let hdTex = textureSampleGrad(hdAtlas, hdSampler, sampleUV, i32(hd.info.x), duvdx * hd.rect.zw, duvdy * hd.rect.zw);
      if (hdTex.a < 0.5) { discard; }
      albedo0 = hdTex.rgb;
    } else {
      let size = sizes[in.layer];
      let texel = vec2i(clamp(in.uv * size, vec2f(0.0), size - vec2f(1.0)));
      let idx = textureLoad(atlas, texel, in.layer, 0);
      if (idx.g == 0u) { discard; }   // patch transparency
      albedo0 = textureLoad(palette, vec2i(i32(idx.r), 0), 0).rgb;
    }
    let page = i32(pe.info.x);
    let halfTexel = vec2f(0.5) / max(pe.info.zw, vec2f(1.0));
    let pUv = pe.rect.xy + clamp(in.uv, halfTexel, vec2f(1.0) - halfTexel) * pe.rect.zw;
    let pDx = duvdx * pe.rect.zw;
    let pDy = duvdy * pe.rect.zw;
    let nSample = textureSampleGrad(pbrNormalAtlas, pbrSampler, pUv, page, pDx, pDy).rgb;
    let ormSample = textureSampleGrad(pbrOrmAtlas, pbrSampler, pUv, page, pDx, pDy).rgb;
    var emiSample = vec3f(0.0);
    if ((u32(pe.info.y) & PBR_FLAG_EMISSIVE) != 0u) {
      emiSample = textureSampleGrad(pbrEmiAtlas, pbrSampler, pUv, page, pDx, pDy).rgb;
    }
    // Weapon psprites carry their exact vanilla COLORMAP row (fullbright flash
    // frames = row 0); map it onto the PBR key light instead of the sector uniform.
    let rowLight = select(hud.playerLight, 1.0 - f32(clamp(in.cmapRow, 0, 31)) / 31.0, in.cmapRow >= 0);
    rgb = shadeHudPbr(albedo0, nSample, ormSample, emiSample, in.uv, hud.yawRad, rowLight, hud.extraLight, in.sid == ${SID_WEAPON}u, in.palRow);
  } else if (useHd && in.fuzz == 0u) {
    let halfTexel = vec2f(0.5) / max(hd.info.zw, vec2f(1.0));
    let sampleUV = hd.rect.xy + clamp(in.uv, halfTexel, vec2f(1.0) - halfTexel) * hd.rect.zw;
    let hdTex = textureSampleGrad(hdAtlas, hdSampler, sampleUV, i32(hd.info.x), duvdx * hd.rect.zw, duvdy * hd.rect.zw);
    if (hdTex.a < 0.5) { discard; }
    if (in.cmapRow >= 0) {
      rgb = applyDoomShade(hdTex.rgb, in.cmapRow, in.palRow);
    } else {
      rgb = applyDoomPaletteTint(hdTex.rgb, in.palRow);
    }
  } else {
    let size = sizes[in.layer];
    let texel = vec2i(clamp(in.uv * size, vec2f(0.0), size - vec2f(1.0)));
    let idx = textureLoad(atlas, texel, in.layer, 0);
    if (idx.g == 0u) { discard; }   // patch transparency

    var palIdx = i32(idx.r);
    if (in.fuzz != 0u) {
      // Partial Invisibility animated fuzz quantized to DOOM's 320x200 virtual
      // pixel grid, advancing at 35Hz (hud.fuzzTick).
      let cell = vec2u(max(floor(in.virtPos), vec2f(0.0)));
      let h = (cell.x * 374761393u) ^ (cell.y * 668265263u) ^ (hud.fuzzTick * 2147483647u);
      let n = (h ^ (h >> 13u)) * 1274126177u;
      let grain = f32((n >> 24u) & 255u) / 255.0;
      let darkRow = clamp(18 + i32(grain * 14.0), 18, 31);
      palIdx = i32(textureLoad(colormap, vec2i(palIdx, darkRow), 0).r);
      alpha = 0.28 + grain * 0.56;
    } else if (in.cmapRow >= 0) {
      palIdx = i32(textureLoad(colormap, vec2i(palIdx, in.cmapRow), 0).r);
    }
    rgb = textureLoad(palette, vec2i(palIdx, i32(in.palRow)), 0).rgb;
  }
  ${gb ? 'var o : FsOut; o.color = vec4f(rgb, alpha); o.nd = vec4f(0.0, 0.0, 0.0, 0.0); o.mval = vec4u(u32(clamp(in.uv.x, 0.0, 1.0) * 65535.0), u32(clamp(in.uv.y, 0.0, 1.0) * 65535.0), 0u, in.sid); return o;' : 'return vec4f(rgb, alpha);'}
}
`;

const bannerShader = (gb: boolean): string => /* wgsl */ `
${WGSL_DOOM_SHADE_HELPERS}
struct BannerGlobals {
  rect   : vec4f, // x, y, w, h in 320x200 virtual space
  scale  : vec2f, // hudScaleX, hudScaleY
  palRow : u32,
  _pad   : u32,
};
@group(0) @binding(0) var<uniform> b : BannerGlobals;
@group(0) @binding(1) var bannerTex : texture_2d<f32>;
@group(0) @binding(2) var bannerSampler : sampler;

struct VsOut {
  @builtin(position) clip : vec4f,
  @location(0) uv         : vec2f,
};
${gb ? 'struct FsOut { @location(0) color : vec4f, @location(1) nd : vec4f, @location(2) mval : vec4u, };' : ''}

@vertex
fn vs(@builtin(vertex_index) vi : u32) -> VsOut {
  var corner = array(vec2f(0,0), vec2f(1,0), vec2f(1,1), vec2f(0,0), vec2f(1,1), vec2f(0,1));
  let c = corner[vi];
  let px = b.rect.x + c.x * b.rect.z;
  let py = b.rect.y + c.y * b.rect.w;
  var out : VsOut;
  out.clip = vec4f((px / ${VIRT_W}.0 * 2.0 - 1.0) * b.scale.x, (1.0 - py / ${VIRT_H}.0 * 2.0) * b.scale.y, 0.0, 1.0);
  out.uv = c;
  return out;
}

@fragment
fn fs(in : VsOut) -> ${gb ? 'FsOut' : '@location(0) vec4f'} {
  let tex = textureSample(bannerTex, bannerSampler, in.uv);
  if (tex.a < 0.02) { discard; }
  let rgb = applyDoomPaletteTint(tex.rgb, b.palRow);
  ${gb ? `var o : FsOut; o.color = vec4f(rgb, tex.a); o.nd = vec4f(0.0, 0.0, 0.0, 0.0); o.mval = vec4u(u32(in.uv.x * 65535.0), u32(in.uv.y * 65535.0), 0u, ${SID_HUD}u); return o;` : 'return vec4f(rgb, tex.a);'}
}
`;

const FLOATS = 8; // vec4f rect + vec4f meta
const INSTANCE_STRIDE = FLOATS * 4; // 32 bytes

export interface Hud2D {
  /** Layer index for a patch, by lump name. */
  layerOf: Map<string, number>;
  /** Ordered lump names matching layer indices 0..N-1. */
  patchNames: string[];
  /** Patch dimensions and anchor, by lump name (for right/centre alignment). */
  patchOf: Map<string, IndexedImage>;
  /** Update the centered 4:3 NDC scale and 35Hz fuzz tic counter. */
  setGlobals(scaleX: number, scaleY: number, fuzzTick: number): void;
  /** Toggle sampling from the upscaled HD HUD atlas. */
  setUpscaled(on: boolean, nearestFilter?: boolean): void;
  /** Bind a loaded HD HUD atlas texture + HdEntry table. */
  setHdAtlas(hdTexture: GPUTexture, hdInfoData: Float32Array<ArrayBuffer>): void;
  /** Toggle realtime PBR HUD shading and feed its per-frame lighting inputs. */
  setPbr(on: boolean, yawRad?: number, playerLight?: number, extraLight?: number, timeSec?: number): void;
  /** Bind externally-owned PBR HUD atlas textures (normal / ORM / emissive) + HdEntry table. */
  setPbrAtlas(nrmTex: GPUTexture, ormTex: GPUTexture, emiTex: GPUTexture, pbrInfoData: Float32Array<ArrayBuffer>): void;
  /** Upload (or clear) the dynamic DOOM-styled holiday greeting banner canvas. */
  setHolidayBanner(canvas: HTMLCanvasElement | null, nearestFilter?: boolean): void;
  /** Reset the per-frame instance cursor (and free any buffers retired last frame). */
  beginFrame(): void;
  /** Append a batch of quads and record a draw. Grows dynamically with no 512 cap. */
  draw(pass: GPURenderPassEncoder, quads: Quad[], paletteRow: number): void;
}

export interface Quad {
  name: string;
  x: number;
  y: number;
  sid?: number;
  /** Optional COLORMAP row (0..32) for weapon shading/invuln/light-amp; omit or -1 for direct PLAYPAL. */
  cmapRow?: number;
  /** Optional animated Partial Invisibility fuzz effect. */
  fuzz?: boolean;
  /** Optional bottom clip Y in 320x200 virtual space (e.g. 168 above STBAR). */
  clipBottom?: number;
  /** Optional override draw size in 320x200 virtual space (e.g. aspect-corrected crosshair). */
  w?: number;
  h?: number;
}

export function createHud2D(
  device: GPUDevice,
  format: GPUTextureFormat,
  paletteView: GPUTextureView,
  colormapView: GPUTextureView,
  wad: Wad,
  lumpNames: string[],
  gbufferFormat?: GPUTextureFormat,
  flatNames: string[] = [],
  extraPatches: ReadonlyArray<{ name: string; img: IndexedImage }> = [],
): Hud2D {
  // Decode every UI patch (plus optional 64x64 flats like FLOOR4_8 / FLOOR7_2)
  // into one texture array, padded to the largest.
  const seen = new Set<string>();
  const patches: { name: string; img: IndexedImage }[] = [];
  for (const n of lumpNames) {
    if (seen.has(n) || wad.checkNumForName(n) < 0) continue;
    seen.add(n);
    patches.push({ name: n, img: decodePatch(wad.lump(n)) });
  }
  for (const n of flatNames) {
    if (seen.has(n) || wad.checkNumForName(n) < 0) continue;
    seen.add(n);
    patches.push({ name: n, img: decodeFlat(wad.lump(n)) });
  }
  for (const ep of extraPatches) {
    if (seen.has(ep.name)) continue;
    seen.add(ep.name);
    patches.push(ep);
  }

  let maxW = 1, maxH = 1;
  for (const p of patches) { maxW = Math.max(maxW, p.img.width); maxH = Math.max(maxH, p.img.height); }

  const atlas = device.createTexture({
    label: 'hud-atlas',
    size: [maxW, maxH, patches.length],
    format: 'rg8uint',
    usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
  });

  const layerOf = new Map<string, number>();
  const patchOf = new Map<string, IndexedImage>();
  const sizeData = new Float32Array(patches.length * 2);

  for (let i = 0; i < patches.length; i++) {
    const { name, img } = patches[i];
    layerOf.set(name, i);
    patchOf.set(name, img);
    sizeData[i * 2] = img.width;
    sizeData[i * 2 + 1] = img.height;
    device.queue.writeTexture(
      { texture: atlas, origin: [0, 0, i] },
      img.data,
      { bytesPerRow: img.width * 2, rowsPerImage: img.height },
      [img.width, img.height, 1],
    );
  }

  const sizes = device.createBuffer({
    size: Math.max(16, sizeData.byteLength),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(sizes, 0, sizeData);

  // scale.xy, fuzzTick, useUpscaled, usePbr, yawRad, playerLight, extraLight, timeSec, pad x3.
  const HUD_GLOBALS_SIZE = 48;
  const hudGlobalsBuf = device.createBuffer({
    label: 'hud-globals',
    size: HUD_GLOBALS_SIZE,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const hudGlobalsScratch = new ArrayBuffer(HUD_GLOBALS_SIZE);
  const hudGlobalsF32 = new Float32Array(hudGlobalsScratch);
  const hudGlobalsU32 = new Uint32Array(hudGlobalsScratch);
  hudGlobalsF32[0] = 1; hudGlobalsF32[1] = 1; hudGlobalsU32[2] = 0; hudGlobalsU32[3] = 0;
  hudGlobalsU32[4] = 0; hudGlobalsF32[5] = 0; hudGlobalsF32[6] = 0.8; hudGlobalsF32[7] = 0; hudGlobalsF32[8] = 0;
  device.queue.writeBuffer(hudGlobalsBuf, 0, hudGlobalsScratch);

  const module = device.createShaderModule({ label: 'hud2d', code: shader(!!gbufferFormat) });
  const layout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint', viewDimension: '2d-array' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 3, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'uint' } },
      { binding: 4, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 6, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
      { binding: 7, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 8, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 9, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 10, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
      { binding: 11, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
      { binding: 12, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ],
  });

  const colorBlend: GPUBlendState = {
    color: { srcFactor: 'src-alpha', dstFactor: 'one-minus-src-alpha', operation: 'add' },
    alpha: { srcFactor: 'one', dstFactor: 'one-minus-src-alpha', operation: 'add' },
  };
  const targets: GPUColorTargetState[] = gbufferFormat
    ? [{ format, blend: colorBlend }, { format: gbufferFormat }, { format: 'rgba16uint' }]
    : [{ format, blend: colorBlend }];

  const pipeline = device.createRenderPipeline({
    label: 'hud2d',
    layout: device.createPipelineLayout({ bindGroupLayouts: [layout] }),
    vertex: {
      module, entryPoint: 'vs',
      buffers: [{
        arrayStride: INSTANCE_STRIDE,
        stepMode: 'instance',
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x4' },
          { shaderLocation: 1, offset: 16, format: 'float32x4' },
        ],
      }],
    },
    fragment: { module, entryPoint: 'fs', targets },
    primitive: { topology: 'triangle-list' },
    // The HUD shares the world's render pass, which has a depth attachment — so
    // this pipeline must declare a matching depth-stencil state even though it
    // neither tests nor writes depth. It paints over the finished frame in
    // submission order instead.
    depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'always' },
  });

  const hdSampler = device.createSampler({
    label: 'hud-hd-sampler',
    magFilter: 'linear',
    minFilter: 'linear',
    mipmapFilter: 'linear',
    lodMaxClamp: 3,
  });
  const hdNearestSampler = device.createSampler({
    label: 'hud-hd-nearest-sampler',
    magFilter: 'nearest',
    minFilter: 'nearest',
    mipmapFilter: 'nearest',
    lodMaxClamp: 0,
  });
  let useNearestHdSampler = false;

  // Dedicated lightweight pipeline for the dynamic DOOM holiday greeting banner texture
  const bannerModule = device.createShaderModule({ label: 'hud-holiday-banner', code: bannerShader(!!gbufferFormat) });
  const bannerLayout = device.createBindGroupLayout({
    entries: [
      { binding: 0, visibility: GPUShaderStage.VERTEX | GPUShaderStage.FRAGMENT, buffer: { type: 'uniform' } },
      { binding: 1, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float' } },
      { binding: 2, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    ],
  });
  const bannerPipeline = device.createRenderPipeline({
    label: 'hud-holiday-banner',
    layout: device.createPipelineLayout({ bindGroupLayouts: [bannerLayout] }),
    vertex: { module: bannerModule, entryPoint: 'vs' },
    fragment: { module: bannerModule, entryPoint: 'fs', targets },
    primitive: { topology: 'triangle-list' },
    depthStencil: { format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'always' },
  });
  const bannerUniformBuf = device.createBuffer({
    label: 'hud-banner-uniform',
    size: 32,
    usage: GPUBufferUsage.UNIFORM | GPUBufferUsage.COPY_DST,
  });
  const bannerUniformScratch = new ArrayBuffer(32);
  const bannerUniformF32 = new Float32Array(bannerUniformScratch);
  const bannerUniformU32 = new Uint32Array(bannerUniformScratch);
  let holidayBannerTex: GPUTexture | null = null;
  let holidayBannerBindGroup: GPUBindGroup | null = null;
  const retiredTextures: GPUTexture[] = [];

  const makeDummyTex = (label: string, r: number, g: number, b: number, a: number): GPUTexture => {
    const t = device.createTexture({
      label,
      size: [1, 1, 1],
      format: 'rgba8unorm',
      usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST,
    });
    device.queue.writeTexture({ texture: t }, new Uint8Array([r, g, b, a]), { bytesPerRow: 4, rowsPerImage: 1 }, [1, 1, 1]);
    return t;
  };

  let hdAtlasTex = makeDummyTex('hud-hd-dummy', 0, 0, 0, 0);
  const emptyHdInfo = createEmptyHdInfo(patches.length);
  let hdInfoBuf = device.createBuffer({
    label: 'hud-hd-info',
    size: Math.max(32, emptyHdInfo.byteLength),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(hdInfoBuf, 0, emptyHdInfo);
  // PBR HUD maps: flat normal, rough non-metal ORM, black emissive until a pack binds real atlases.
  let pbrNrmTex = makeDummyTex('hud-pbr-nrm-dummy', 128, 128, 255, 255);
  let pbrOrmTex = makeDummyTex('hud-pbr-orm-dummy', 255, 192, 0, 255);
  let pbrEmiTex = makeDummyTex('hud-pbr-emi-dummy', 0, 0, 0, 255);
  let pbrInfoBuf = device.createBuffer({
    label: 'hud-pbr-info',
    size: Math.max(32, emptyHdInfo.byteLength),
    usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
  });
  device.queue.writeBuffer(pbrInfoBuf, 0, emptyHdInfo);

  const makeBindGroup = (): GPUBindGroup => device.createBindGroup({
    layout,
    entries: [
      { binding: 0, resource: paletteView },
      { binding: 1, resource: atlas.createView() },
      { binding: 2, resource: { buffer: sizes } },
      { binding: 3, resource: colormapView },
      { binding: 4, resource: { buffer: hudGlobalsBuf } },
      { binding: 5, resource: hdAtlasTex.createView({ dimension: '2d-array' }) },
      { binding: 6, resource: useNearestHdSampler ? hdNearestSampler : hdSampler },
      { binding: 7, resource: { buffer: hdInfoBuf } },
      { binding: 8, resource: pbrNrmTex.createView({ dimension: '2d-array' }) },
      { binding: 9, resource: pbrOrmTex.createView({ dimension: '2d-array' }) },
      { binding: 10, resource: pbrEmiTex.createView({ dimension: '2d-array' }) },
      { binding: 11, resource: { buffer: pbrInfoBuf } },
      { binding: 12, resource: hdSampler },
    ],
  });
  let bindGroup = makeBindGroup();

  let capacity = 512;
  let instanceData = new Float32Array(capacity * FLOATS);
  let instanceBuf = device.createBuffer({
    label: 'hud-instances',
    size: capacity * INSTANCE_STRIDE,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  // Buffers retired mid-frame must stay alive until after queue.submit(); free
  // them on the next beginFrame().
  const retiredBufs: GPUBuffer[] = [];

  function ensureCapacity(needed: number): void {
    if (needed <= capacity) return;
    while (capacity < needed) capacity *= 2;
    const grownData = new Float32Array(capacity * FLOATS);
    grownData.set(instanceData.subarray(0, cursor * FLOATS));
    instanceData = grownData;
    retiredBufs.push(instanceBuf);
    instanceBuf = device.createBuffer({
      label: 'hud-instances',
      size: capacity * INSTANCE_STRIDE,
      usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
    });
  }

  // Per-frame cursor: each draw() batch occupies its own region so multiple
  // batches in one frame don't clobber each other's instance data.
  let cursor = 0;
  let globalsDirty = false;

  return {
    layerOf,
    patchNames: patches.map((p) => p.name),
    patchOf,
    setGlobals(scaleX, scaleY, fuzzTick) {
      const tick = fuzzTick >>> 0;
      if (hudGlobalsF32[0] === scaleX && hudGlobalsF32[1] === scaleY && hudGlobalsU32[2] === tick) return;
      hudGlobalsF32[0] = scaleX;
      hudGlobalsF32[1] = scaleY;
      hudGlobalsU32[2] = tick;
      globalsDirty = true;
    },
    setUpscaled(on: boolean, nearestFilter = false) {
      const v = on ? 1 : 0;
      if (hudGlobalsU32[3] !== v) {
        hudGlobalsU32[3] = v;
        globalsDirty = true;
      }
      if (nearestFilter !== useNearestHdSampler) {
        useNearestHdSampler = nearestFilter;
        bindGroup = makeBindGroup();
      }
    },
    setHdAtlas(nextTex: GPUTexture, nextInfo: Float32Array<ArrayBuffer>) {
      retiredBufs.push(hdInfoBuf);
      hdAtlasTex = nextTex;
      hdInfoBuf = device.createBuffer({
        label: 'hud-hd-info',
        size: Math.max(32, nextInfo.byteLength),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(hdInfoBuf, 0, nextInfo);
      bindGroup = makeBindGroup();
    },
    setPbr(on: boolean, yawRad = 0, playerLight = 0.8, extraLight = 0, timeSec = 0) {
      const v = on ? 1 : 0;
      if (
        hudGlobalsU32[4] === v &&
        (!on || (hudGlobalsF32[5] === yawRad && hudGlobalsF32[6] === playerLight && hudGlobalsF32[7] === extraLight && hudGlobalsF32[8] === timeSec))
      ) return;
      hudGlobalsU32[4] = v;
      hudGlobalsF32[5] = yawRad;
      hudGlobalsF32[6] = playerLight;
      hudGlobalsF32[7] = extraLight;
      hudGlobalsF32[8] = timeSec;
      globalsDirty = true;
    },
    setPbrAtlas(nrmTex: GPUTexture, ormTex: GPUTexture, emiTex: GPUTexture, nextInfo: Float32Array<ArrayBuffer>) {
      retiredBufs.push(pbrInfoBuf);
      pbrNrmTex = nrmTex;
      pbrOrmTex = ormTex;
      pbrEmiTex = emiTex;
      pbrInfoBuf = device.createBuffer({
        label: 'hud-pbr-info',
        size: Math.max(32, nextInfo.byteLength),
        usage: GPUBufferUsage.STORAGE | GPUBufferUsage.COPY_DST,
      });
      device.queue.writeBuffer(pbrInfoBuf, 0, nextInfo);
      bindGroup = makeBindGroup();
    },
    setHolidayBanner(canvas: HTMLCanvasElement | null, nearestFilter = false) {
      if (holidayBannerTex) {
        retiredTextures.push(holidayBannerTex);
        holidayBannerTex = null;
        holidayBannerBindGroup = null;
      }
      if (!canvas || canvas.width <= 0 || canvas.height <= 0) return;
      const tex = device.createTexture({
        label: 'hud-holiday-banner-tex',
        size: [canvas.width, canvas.height],
        format: 'rgba8unorm',
        usage: GPUTextureUsage.TEXTURE_BINDING | GPUTextureUsage.COPY_DST | GPUTextureUsage.RENDER_ATTACHMENT,
      });
      device.queue.copyExternalImageToTexture({ source: canvas }, { texture: tex }, [canvas.width, canvas.height]);
      holidayBannerTex = tex;
      holidayBannerBindGroup = device.createBindGroup({
        layout: bannerLayout,
        entries: [
          { binding: 0, resource: { buffer: bannerUniformBuf } },
          { binding: 1, resource: tex.createView() },
          { binding: 2, resource: nearestFilter ? hdNearestSampler : hdSampler },
        ],
      });
    },
    beginFrame() {
      cursor = 0;
      while (retiredBufs.length > 0) retiredBufs.pop()!.destroy();
      while (retiredTextures.length > 0) retiredTextures.pop()!.destroy();
    },
    draw(rp, quads, paletteRow) {
      if (quads.length === 0) return;
      if (globalsDirty) {
        device.queue.writeBuffer(hudGlobalsBuf, 0, hudGlobalsScratch);
        globalsDirty = false;
      }
      const flushAtlasBatch = (batch: Quad[]): void => {
        if (batch.length === 0) return;
        ensureCapacity(cursor + batch.length);
        const start = cursor;
        let n = 0;
        for (const q of batch) {
          const layer = layerOf.get(q.name);
          const img = patchOf.get(q.name);
          if (layer === undefined || !img) continue;
          const w = q.w ?? img.width;
          const h = q.h ?? img.height;
          const clipped = clipHudQuad(
            q.x - img.leftOffset * (w / img.width),
            q.y - img.topOffset * (h / img.height),
            w,
            h,
            q.clipBottom,
          );
          if (!clipped) continue;
          const o = cursor * FLOATS;
          instanceData[o + 0] = clipped.x;
          instanceData[o + 1] = clipped.y;
          instanceData[o + 2] = clipped.w;
          instanceData[o + 3] = clipped.h;
          instanceData[o + 4] = layer | ((q.sid ?? SID_HUD) << 16);
          instanceData[o + 5] = (paletteRow & 0xff) | (q.fuzz ? 256 : 0);
          instanceData[o + 6] = q.cmapRow ?? -1;
          instanceData[o + 7] = clipped.vMax;
          cursor++; n++;
        }
        if (n === 0) return;
        device.queue.writeBuffer(
          instanceBuf, start * INSTANCE_STRIDE,
          instanceData, start * FLOATS, n * FLOATS,
        );
        rp.setPipeline(pipeline);
        rp.setBindGroup(0, bindGroup);
        rp.setVertexBuffer(0, instanceBuf);
        rp.draw(6, n, 0, start);
      };

      let run: Quad[] = [];
      for (const q of quads) {
        if (q.name === HOLIDAY_BANNER_PATCH_NAME && holidayBannerBindGroup) {
          flushAtlasBatch(run);
          run = [];
          const img = patchOf.get(q.name);
          const w = q.w ?? img?.width ?? 256;
          const h = q.h ?? img?.height ?? 58;
          bannerUniformF32[0] = q.x;
          bannerUniformF32[1] = q.y;
          bannerUniformF32[2] = w;
          bannerUniformF32[3] = h;
          bannerUniformF32[4] = hudGlobalsF32[0];
          bannerUniformF32[5] = hudGlobalsF32[1];
          bannerUniformU32[6] = paletteRow & 0xff;
          bannerUniformU32[7] = 0;
          device.queue.writeBuffer(bannerUniformBuf, 0, bannerUniformScratch);
          rp.setPipeline(bannerPipeline);
          rp.setBindGroup(0, holidayBannerBindGroup);
          rp.draw(6);
        } else {
          run.push(q);
        }
      }
      flushAtlasBatch(run);
    },
  };
}
