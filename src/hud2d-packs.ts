// Render Pack support for the 2D HUD pass: upscaled + PBR HUD atlases and the
// holiday greeting banner. Split from hud2d.ts so the lite build (dist/doom.js)
// can leave it out; hud2d.ts owns the pipeline, instances and globals buffer.

import type { Quad } from './hud2d.js';
import type { IndexedImage } from './patch.js';
import { SID_HUD } from './spriteid.js';
import { VIRT_W, VIRT_H } from './view.js';
import { createEmptyHdInfo, WGSL_DOOM_SHADE_HELPERS } from './upscaled.js';
import { HOLIDAY_BANNER_PATCH_NAME } from './christmas-greeting.js';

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

/** Bind group layout entries 5..12 of the HUD pass (HUD_PACK_BINDINGS in hud2d.ts). */
export function hudPackLayoutEntries(): GPUBindGroupLayoutEntry[] {
  return [
    { binding: 5, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
    { binding: 6, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
    { binding: 7, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
    { binding: 8, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
    { binding: 9, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
    { binding: 10, visibility: GPUShaderStage.FRAGMENT, texture: { sampleType: 'float', viewDimension: '2d-array' } },
    { binding: 11, visibility: GPUShaderStage.FRAGMENT, buffer: { type: 'read-only-storage' } },
    { binding: 12, visibility: GPUShaderStage.FRAGMENT, sampler: { type: 'filtering' } },
  ];
}

export interface HudPacks {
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
  /** Bind group entries 5..12. */
  entries(): GPUBindGroupEntry[];
  /** True for the greeting quad while a banner is uploaded; draw it with drawBanner(). */
  isBanner(q: Quad): boolean;
  drawBanner(rp: GPURenderPassEncoder, q: Quad, img: IndexedImage | undefined, paletteRow: number): void;
  /** Free buffers/textures replaced since the last frame was submitted. */
  releaseRetired(): void;
}

export interface HudPacksDeps {
  device: GPUDevice;
  gb: boolean;
  targets: GPUColorTargetState[];
  layerCount: number;
  /** CPU copy of the HudGlobals uniform, shared with hud2d.ts (which uploads it). */
  globalsF32: Float32Array;
  globalsU32: Uint32Array;
  markGlobalsDirty(): void;
  onBindingsChanged(): void;
}

export function createHudPacks(deps: HudPacksDeps): HudPacks {
  const { device, gb, targets, layerCount, globalsF32, globalsU32, markGlobalsDirty, onBindingsChanged } = deps;
  const retiredBufs: GPUBuffer[] = [];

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
  const bannerModule = device.createShaderModule({ label: 'hud-holiday-banner', code: bannerShader(gb) });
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
  const emptyHdInfo = createEmptyHdInfo(layerCount);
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

  return {
    entries: () => [
      { binding: 5, resource: hdAtlasTex.createView({ dimension: '2d-array' }) },
      { binding: 6, resource: useNearestHdSampler ? hdNearestSampler : hdSampler },
      { binding: 7, resource: { buffer: hdInfoBuf } },
      { binding: 8, resource: pbrNrmTex.createView({ dimension: '2d-array' }) },
      { binding: 9, resource: pbrOrmTex.createView({ dimension: '2d-array' }) },
      { binding: 10, resource: pbrEmiTex.createView({ dimension: '2d-array' }) },
      { binding: 11, resource: { buffer: pbrInfoBuf } },
      { binding: 12, resource: hdSampler },
    ],
    setUpscaled(on: boolean, nearestFilter = false) {
      const v = on ? 1 : 0;
      if (globalsU32[3] !== v) {
        globalsU32[3] = v;
        markGlobalsDirty();
      }
      if (nearestFilter !== useNearestHdSampler) {
        useNearestHdSampler = nearestFilter;
        onBindingsChanged();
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
      onBindingsChanged();
    },
    setPbr(on: boolean, yawRad = 0, playerLight = 0.8, extraLight = 0, timeSec = 0) {
      const v = on ? 1 : 0;
      if (
        globalsU32[4] === v &&
        (!on || (globalsF32[5] === yawRad && globalsF32[6] === playerLight && globalsF32[7] === extraLight && globalsF32[8] === timeSec))
      ) return;
      globalsU32[4] = v;
      globalsF32[5] = yawRad;
      globalsF32[6] = playerLight;
      globalsF32[7] = extraLight;
      globalsF32[8] = timeSec;
      markGlobalsDirty();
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
      onBindingsChanged();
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
    isBanner: (q) => q.name === HOLIDAY_BANNER_PATCH_NAME && holidayBannerBindGroup !== null,
    drawBanner(rp, q, img, paletteRow) {
      const w = q.w ?? img?.width ?? 256;
      const h = q.h ?? img?.height ?? 58;
      bannerUniformF32[0] = q.x;
      bannerUniformF32[1] = q.y;
      bannerUniformF32[2] = w;
      bannerUniformF32[3] = h;
      bannerUniformF32[4] = globalsF32[0];
      bannerUniformF32[5] = globalsF32[1];
      bannerUniformU32[6] = paletteRow & 0xff;
      bannerUniformU32[7] = 0;
      device.queue.writeBuffer(bannerUniformBuf, 0, bannerUniformScratch);
      rp.setPipeline(bannerPipeline);
      rp.setBindGroup(0, holidayBannerBindGroup);
      rp.draw(6);
    },
    releaseRetired() {
      while (retiredBufs.length > 0) retiredBufs.pop()!.destroy();
      while (retiredTextures.length > 0) retiredTextures.pop()!.destroy();
    },
  };
}
