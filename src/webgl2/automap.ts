// WebGL2 automap renderer — the analogue of src/automap.ts. Shares all state,
// controls, wall classification, clipping, and HUD overlays via src/am_map.ts;
// this module owns only the GLSL ES 3.0 line-list program (supporting both
// single-target plain mode and 3-target G-buffer MRT post-process mode) and VBO.

import { createProgram } from './glutil.js';
import type { Quad } from '../hud2d.js';
import type { IndexedImage } from '../patch.js';
import type { AutomapControl } from '../renderer.js';
import { createAutomapCore } from '../am_map.js';
import { SID_HUD } from '../spriteid.js';

const VS = `#version 300 es
layout(location=0) in vec2 a_pos; layout(location=1) in vec3 a_color;
out vec3 v_color;
void main(){ gl_Position=vec4(a_pos,0.0,1.0); v_color=a_color; }`;

const FS = (gb: boolean): string => `#version 300 es
precision highp float;
in vec3 v_color;
${gb
  ? 'layout(location=0) out vec4 fragColor; layout(location=1) out vec4 o_nd; layout(location=2) out uvec4 o_meta;'
  : 'out vec4 fragColor;'}
void main(){
  fragColor=vec4(v_color,1.0);
  ${gb ? `o_nd=vec4(0.0); o_meta=uvec4(0u,0u,0u,${SID_HUD}u);` : ''}
}`;

export interface WebGL2Automap extends AutomapControl {
  draw(): void;
}

const CLEAR_BLACK = new Float32Array([0, 0, 0, 1]);
const CLEAR_ND = new Float32Array([0, 0, 0, 0]);
const CLEAR_META = new Uint32Array([0, 0, 0, SID_HUD]);

export function createAutomap(gl: WebGL2RenderingContext, gb = false): WebGL2Automap {
  const prog = createProgram(gl, VS, FS(gb));
  const vao = gl.createVertexArray()!;
  const vbo = gl.createBuffer()!;
  gl.bindVertexArray(vao);
  gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
  gl.enableVertexAttribArray(0); gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 20, 0);
  gl.enableVertexAttribArray(1); gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 20, 8);
  gl.bindVertexArray(null);

  const core = createAutomapCore(1 << 18);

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
      if (floats > 0) {
        gl.bindBuffer(gl.ARRAY_BUFFER, vbo);
        gl.bufferData(gl.ARRAY_BUFFER, core.data.subarray(0, floats), gl.DYNAMIC_DRAW);
      }
    },
    hudQuads(patchOf: Map<string, IndexedImage>, mapName: string, statusBarVisible?: boolean): Quad[] {
      return core.hudQuads(patchOf, mapName, statusBarVisible);
    },
    draw(): void {
      gl.disable(gl.DEPTH_TEST); gl.disable(gl.BLEND);
      if (gb) {
        // Set automap backdrop G-buffer targets to UI depth=0, SID_HUD so
        // depth/skybox post-process effects (materials, chrome, dof) leave the
        // automap cleanly on black rather than showing the skybox behind it.
        gl.clearBufferfv(gl.COLOR, 0, CLEAR_BLACK);
        gl.clearBufferfv(gl.COLOR, 1, CLEAR_ND);
        gl.clearBufferuiv(gl.COLOR, 2, CLEAR_META);
      }
      if (core.vertexCount === 0) return;
      gl.useProgram(prog);
      gl.bindVertexArray(vao);
      gl.drawArrays(gl.LINES, 0, core.vertexCount);
      gl.bindVertexArray(null);
    },
  };
}
