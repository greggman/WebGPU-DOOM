// WebGPU automap renderer + AM_Reveal. All state, controls, wall classification,
// clipping, and HUD overlays live in backend-agnostic src/am_map.ts; this module
// owns the WebGPU line-list pipeline (supporting both 1-target plain mode and
// 3-target G-buffer MRT post-process mode) and uploads the per-frame vertex buffer.

import type { PLine, PMobj } from './p_local.js';
import type { Quad } from './hud2d.js';
import type { IndexedImage } from './patch.js';
import type { AutomapControl } from './renderer.js';
import { P_PathTraverse, P_PointOnLineSide, PT_ADDLINES, PT_AUTOMAP } from './p_maputl.js';
import { createAutomapCore, automapLumps, levelTitle } from './am_map.js';
import { SID_HUD } from './spriteid.js';

export { automapLumps, levelTitle };

// Reveal lines the player can currently see: cast rays across the view and mark
// each line a ray crosses up to the first blocker (a solid wall or a shut door),
// exactly as the software renderer marks the columns it draws. Display-only — it
// uses PT_AUTOMAP (separate amValidCount and trace/intercept buffers) and draws
// no P_Random, so playsim validCount and demo determinism are untouched.
// Runs each tic whether or not the map is open, so you reveal as you explore.
const REVEAL_RAYS = 160;                // ~0.68° spacing so narrow pillars/doors aren't skipped
const REVEAL_FOV = Math.PI * 0.6;       // a touch wider than the 90° view
const REVEAL_DIST = 2400 << 16;         // fixed_t reach

export function AM_Reveal(player: PMobj): void {
  const x1 = player.x, y1 = player.y;
  const base = (player.angle >>> 0) / 4294967296 * Math.PI * 2 - REVEAL_FOV / 2;
  for (let i = 0; i < REVEAL_RAYS; i++) {
    const a = base + REVEAL_FOV * (i / (REVEAL_RAYS - 1));
    const x2 = (x1 + Math.cos(a) * REVEAL_DIST) | 0;
    const y2 = (y1 + Math.sin(a) * REVEAL_DIST) | 0;
    P_PathTraverse(x1, y1, x2, y2, PT_ADDLINES | PT_AUTOMAP, (ic) => {
      const ld = ic.line;
      if (!ld) return true;
      if (!ld.backSector || !ld.frontSector) {
        // One-sided walls are only visible from their front side and when their
        // sector has positive height (stops corner-grazing rays from revealing
        // interior jambs behind closed secret doors).
        if (P_PointOnLineSide(x1, y1, ld) === 1) return true;
        if (ld.frontSector && ld.frontSector.ceilingHeight <= ld.frontSector.floorHeight) return true;
        ld.seen = true;
        return false; // solid wall stops the ray
      }
      ld.seen = true;
      // A shut door / no vertical opening also blocks the view beyond.
      const openTop = Math.min(ld.frontSector.ceilingHeight, ld.backSector.ceilingHeight);
      const openBot = Math.max(ld.frontSector.floorHeight, ld.backSector.floorHeight);
      return openTop > openBot;
    });
  }
}

const shader = (gb: boolean): string => /* wgsl */ `
struct VSOut { @builtin(position) pos: vec4f, @location(0) color: vec3f };
@vertex fn vs(@location(0) p: vec2f, @location(1) c: vec3f) -> VSOut {
  var o: VSOut; o.pos = vec4f(p, 0.0, 1.0); o.color = c; return o;
}
${gb ? `
@vertex fn bgVs(@builtin(vertex_index) i: u32) -> VSOut {
  var p = array(vec2f(-1.0, -1.0), vec2f(3.0, -1.0), vec2f(-1.0, 3.0));
  var o: VSOut; o.pos = vec4f(p[i], 0.0, 1.0); o.color = vec3f(0.0); return o;
}
struct FsOut { @location(0) color: vec4f, @location(1) nd: vec4f, @location(2) mval: vec4u };
@fragment fn fs(in: VSOut) -> FsOut {
  var o: FsOut;
  o.color = vec4f(in.color, 1.0);
  o.nd = vec4f(0.0, 0.0, 0.0, 0.0);
  o.mval = vec4u(0u, 0u, 0u, ${SID_HUD}u);
  return o;
}
` : `
@fragment fn fs(in: VSOut) -> @location(0) vec4f { return vec4f(in.color, 1.0); }
`}
`;

export interface Automap extends AutomapControl {
  /** Draw into the current render pass. */
  draw(pass: GPURenderPassEncoder): void;
}

export function createAutomap(
  device: GPUDevice,
  format: GPUTextureFormat,
  gbufferFormat?: GPUTextureFormat,
): Automap {
  const gb = !!gbufferFormat;
  const module = device.createShaderModule({ label: 'automap', code: shader(gb) });
  const targets: GPUColorTargetState[] = gbufferFormat
    ? [{ format }, { format: gbufferFormat }, { format: 'rgba16uint' }]
    : [{ format }];
  const depthStencil: GPUDepthStencilState = {
    format: 'depth24plus', depthWriteEnabled: false, depthCompare: 'always',
  };

  const pipeline = device.createRenderPipeline({
    label: 'automap-lines',
    layout: 'auto',
    vertex: {
      module, entryPoint: 'vs',
      buffers: [{
        arrayStride: 20,
        attributes: [
          { shaderLocation: 0, offset: 0, format: 'float32x2' },
          { shaderLocation: 1, offset: 8, format: 'float32x3' },
        ],
      }],
    },
    fragment: { module, entryPoint: 'fs', targets },
    primitive: { topology: 'line-list' },
    // The scene pass carries a depth attachment; opt out of testing/writing.
    depthStencil,
  });

  // In post-process mode, fill the backdrop with black + depth=0 + SID_HUD so
  // G-buffer effects (materials, chrome, dof) treat the automap as 2D UI rather
  // than far-plane sky.
  const bgPipeline = gb ? device.createRenderPipeline({
    label: 'automap-bg',
    layout: 'auto',
    vertex: { module, entryPoint: 'bgVs' },
    fragment: { module, entryPoint: 'fs', targets },
    primitive: { topology: 'triangle-list' },
    depthStencil,
  }) : null;

  const BUF_BYTES = 1 << 18;
  const buf = device.createBuffer({
    label: 'automap-verts',
    size: BUF_BYTES,
    usage: GPUBufferUsage.VERTEX | GPUBufferUsage.COPY_DST,
  });
  const core = createAutomapCore(BUF_BYTES);

  return {
    get active() { return core.active; },
    get followMode() { return core.followMode; },
    get grid() { return core.grid; },
    get bigState() { return core.bigState; },
    toggle: () => core.toggle(),
    stop: () => core.stop(),
    resetLevel: () => core.resetLevel(),
    setFollowMode: (on) => core.setFollowMode(on),
    setGrid: (on) => core.setGrid(on),
    key: (code, down, repeat) => core.key(code, down, repeat),
    clearHeldKeys: () => core.clearHeldKeys(),
    panByNdc: (dx, dy) => core.panByNdc(dx, dy),
    zoomByFactor: (f) => core.zoomByFactor(f),
    tick: () => core.tick(),
    cheatCycle: () => core.cheatCycle(),
    consumeMessage: () => core.consumeMessage(),
    prepare(lines, player, things, aspect, allmap, statusBarVisible, gridOriginX, gridOriginY): void {
      const floats = core.prepare(
        lines, player, things, aspect, allmap, statusBarVisible, gridOriginX, gridOriginY,
      );
      if (floats > 0) device.queue.writeBuffer(buf, 0, core.data, 0, floats);
    },
    hudQuads(patchOf: Map<string, IndexedImage>, mapName: string, statusBarVisible?: boolean): Quad[] {
      return core.hudQuads(patchOf, mapName, statusBarVisible);
    },
    draw(pass: GPURenderPassEncoder): void {
      if (bgPipeline) {
        pass.setPipeline(bgPipeline);
        pass.draw(3);
      }
      if (core.vertexCount === 0) return;
      pass.setPipeline(pipeline);
      pass.setVertexBuffer(0, buf);
      pass.draw(core.vertexCount);
    },
  };
}
