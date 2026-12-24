// The backend seam. The game loop (src/game.ts) is written against this
// interface; src/webgpu/ and src/webgl2/ each provide an implementation. Only
// GPU work crosses it — sim, input, geometry and data stay backend-agnostic.
//
// The per-frame contract is primitive-based, mirroring the draw order the game
// already issues (begin → sky → world → sprites → HUD batches, or the automap in
// place of the 3D view → present), so the loop reads the same in both backends
// and neither owns a copy of the frame graph.

import type { IndexedImage } from './patch.js';
import type { Quad } from './hud2d.js';
import type { LevelGeometry } from './level.js';
import type { PLine, PMobj } from './p_local.js';
import type { EffectScope } from './effects/effect.js';
import type { FilterConfig, ObjectCategoryId } from './filter-config.js';
import type { UpscaledControl } from './upscaled.js';
import type { PbrControl } from './pbr.js';

/** Sprite instance = 6 floats: worldX, worldY(up), worldZ, atlasLayer, flip bits
 *  (bit0 mirror, bit1 MF_SHADOW), light row (-1 = fullbright). Shared by both
 *  billboard shaders, so the game builds the array once. */
export const SPRITE_FLOATS = 6;

/** A shader compile error, positioned for inline display in the editor. Line and
 *  column are 1-based and editor-relative (the harness preamble is subtracted). */
export interface ShaderError {
  line: number;
  col: number;
  message: string;
  /** 'compile' (default) for shader errors, 'resource' for iChannel load failures. */
  kind?: 'compile' | 'resource';
}

/** Attribution and classification shown in the post-process toolbar/panel. */
export interface PostEffectInfo {
  name: string;
  /** Whole-screen post-process ('screen') vs per-object/surface shader ('surface'). */
  scope?: EffectScope;
  /** Whether "All Surfaces" / legacy ?pp=<name> includes 2D overlay categories (weapons/HUD). */
  defaultOnOverlay?: boolean;
  author?: string;
  authorUrl?: string;
  src?: string;
  license?: string;
  licenseUrl?: string;
  /** Selectable via ?pp=<name> but omitted from the toolbar dropdown. */
  hidden?: boolean;
}

/** Runtime control of the post-process filter. Present on post-process-enabled
 *  backends (the unified index.html build); undefined otherwise. */
export interface PostProcessControl {
  readonly effects: PostEffectInfo[];
  /** Shader language the editor edits: WGSL (WebGPU) or GLSL (WebGL2). */
  readonly language: 'wgsl' | 'glsl';
  /** Representative active/focused effect name (for editor seeding & attribution). */
  current(): string;
  /** Single-effect setter (screen effect -> screen slot; surface effect -> all applicable surfaces). */
  setEffect(name: string): void;
  /** Snapshot of the full whole-screen + per-object filter configuration. */
  getFilterConfig(): FilterConfig;
  /** Replace the full whole-screen + per-object filter configuration. */
  setFilterConfig(config: FilterConfig): void;
  /** Set the global whole-screen post-process filter ('none' or a screen-scoped effect). */
  setScreenEffect(name: string): void;
  /** Set the filter for a single object/surface category ('none' or a surface-scoped effect). */
  setObjectEffect(category: ObjectCategoryId, name: string): void;
  /** Apply one surface filter to all applicable categories (or 'none' to clear surfaces). */
  setAllObjectEffects(name: string): void;
  /** Reset both whole-screen and all per-object filters back to 'none'. */
  resetFilters(): void;
  /** Whether realtime PBR rendering on water/liquid surfaces is enabled (default false). */
  isWaterPbrEnabled(): boolean;
  /** Toggle realtime PBR rendering on water/liquid surfaces live at runtime. */
  setWaterPbrEnabled(enabled: boolean): void;
  /** Subscribe to programmatic/UI changes to Water/Liquid Realtime PBR state. */
  onWaterPbrChange?(listener: (enabled: boolean) => void): () => void;
  /** Update whether any liquid surface is visible in the current camera frustum
   *  so standalone Water/Liquid PBR can fast-path to passthrough when none is. */
  setLiquidVisible?(visible: boolean): void;
  /** Cursor for iMouse (device px, button state). */
  setMouse(x: number, y: number, down: boolean): void;
  /** Per-frame camera, for world-position reconstruction (iWorldPos). Basis
   *  vectors are the view matrix's rows; tanX/tanY are tan(halfFov) per axis;
   *  viewOffsetY/viewScaleY map canvas top-down UV.y into the 3D viewport. */
  setCamera(pos: number[], right: number[], up: number[], fwd: number[],
    tanX: number, tanY: number, viewOffsetY?: number, viewScaleY?: number): void;
  /** The editable shader body for an effect (its `mainImage` + helpers). */
  sourceOf(name: string): string;
  /** Compile `source` and run it live as a "custom" effect. Resolves to an empty
   *  array on success, or the list of compile errors to display. Leaves the
   *  running effect unchanged when there are errors. */
  setCustomSource(source: string): Promise<ShaderError[]>;
}

/** The overhead automap. Core state/logic lives in am_map.ts; prepare/draw touch the GPU. */
export interface AutomapControl {
  readonly active: boolean;
  readonly followMode: boolean;
  readonly grid: boolean;
  readonly bigState: boolean;
  toggle(): void;
  stop(): void;
  resetLevel(): void;
  /** Restore persisted Follow Mode / Grid preferences silently (no HUD message). */
  setFollowMode(on: boolean): void;
  setGrid(on: boolean): void;
  key(code: string, down?: boolean, repeat?: boolean): boolean;
  clearHeldKeys(): void;
  panByNdc?(dxNdc: number, dyNdc: number): void;
  zoomByFactor?(factor: number): void;
  tick(): void;
  cheatCycle(): boolean;
  consumeMessage(): string;
  prepare(
    lines: PLine[],
    player: PMobj,
    things: Iterable<PMobj>,
    aspect: number,
    allmap: boolean,
    statusBarVisible?: boolean,
    gridOriginX?: number,
    gridOriginY?: number,
  ): void;
  hudQuads(patchOf: Map<string, IndexedImage>, mapName: string, statusBarVisible?: boolean): Quad[];
}

export interface Renderer {
  /** True for WebGPU [0,1] clip-Z, false for WebGL2 [-1,1] clip-Z. */
  readonly clipZeroToOne: boolean;
  /** Decoded HUD patches, so the game can size/position Quads (drawText etc.). */
  readonly patchOf: Map<string, IndexedImage>;
  /** Drawing-buffer size in device pixels, refreshed by resize(). */
  readonly width: number;
  readonly height: number;
  readonly automap: AutomapControl;
  /** Post-process filter control, when the backend was built with it enabled. */
  readonly postProcess?: PostProcessControl;
  /** Optional low-level upscaled texture atlas hook consumed by Render Packs
   *  (src/render-packs.ts, e.g. "Retro Upscale" and "Retro Upscaled PBR"). */
  readonly upscaled?: UpscaledControl;
  /** Optional realtime PBR material & lighting hook consumed by Render Packs
   *  (src/render-packs.ts, e.g. "Retro PBR" and "Retro Upscaled PBR"). */
  readonly pbr?: PbrControl;

  /** Upload per-frame camera + dynamic point lights for realtime PBR shading. */
  setPbrLighting?(
    camPos: readonly number[],
    lightPosRad: Float32Array,
    lightColInt: Float32Array,
    lightCount: number,
    timeSec: number,
    yawRad?: number,
    playerLight?: number,
    extraLight?: number,
  ): void;

  /** Toggle festive holiday shader hints (e.g. Spectre festive shimmer) for Christmas Render Packs. */
  setChristmasMode?(enabled: boolean, retroStyle?: boolean): void;

  /** Upload (or clear) the dynamically rendered DOOM-styled holiday menu greeting canvas. */
  setHolidayBanner?(canvas: HTMLCanvasElement | null, nearestFilter?: boolean): void;

  /**
   * Draw 3D Christmas wall string lights & outdoor F_SKY1 falling snow (no-op when disabled).
   * `phase` 'opaque' draws the depth-writing garlands and bulb cores; call it before
   * drawSprites so Spectre refraction captures them. 'translucent' draws the halos and
   * snow afterwards. Omitted = both.
   */
  drawChristmasEffects?(
    mvp: Float32Array,
    cameraRight: readonly number[],
    cameraUp: readonly number[],
    timeSec: number,
    opts?: { wallLights?: boolean; outdoorSnow?: boolean; retroStyle?: boolean; phase?: 'opaque' | 'translucent' },
  ): void;

  /** Atlas layer for a sprite lump name, or undefined if absent. */
  spriteLayerOf(name: string): number | undefined;
  /** Sync the drawing buffer to the canvas/DPR. */
  resize(): void;
  /** (Re)build per-level GPU resources; destroys the previous level's set. */
  setLevel(geo: LevelGeometry, sectorCount: number): void;
  /** Re-upload the level vertices after a door/lift moved a sector. */
  updateGeometry(geo: LevelGeometry): void;
  /** Re-upload PLAYPAL through vanilla gammatable[level] (0..4). */
  setGamma(level: number): void;
  /** Restrict subsequent scene/weapon draws to a 320x200 virtual view rect (screenblocks 3..9). */
  setViewRect(vx: number, vy: number, vw: number, vh: number): void;
  /** Restore full-canvas viewport and scissor rect. */
  resetViewRect(): void;
  /** A screen melt is animating — the game freezes the sim while it plays. */
  isMelting(): boolean;
  /** Request a melt on the next present (a screen changed). */
  requestWipe(): void;

  /** Begin the scene pass (into the offscreen melt target). */
  beginFrame(clearMagenta: boolean): void;
  /** Configure the 3D viewport (top-left pixel coords), centered 4:3 HUD scale,
   *  and current 35Hz tic counter for animated weapon fuzz. */
  setViewport(vpX: number, vpY: number, vpW: number, vpH: number,
    hudScaleX: number, hudScaleY: number, fuzzTick: number): void;
  /** Reset the HUD batch cursor (once, after beginFrame, before HUD batches). */
  hudBeginFrame(): void;
  /** Depth-tested sky polygons (plus far-plane backdrop), tinted by paletteRow
   *  but exempt from COLORMAP / Invulnerability fixedMap. */
  drawSky(mvp: Float32Array, right: number[], up: number[], forward: number[],
    tanHalfX: number, tanHalfY: number, skyLayer: number, paletteRow: number): void;
  /** Level geometry with live sector light and the animation redirect. */
  drawWorld(mvp: Float32Array, paletteRow: number, fixedMap: number, extralight: number,
    sectorLight: Float32Array<ArrayBuffer>, texTrans: Uint32Array<ArrayBuffer>): void;
  /** Billboards. `instances` holds (opaqueCount + fuzzCount)*SPRITE_FLOATS:
   *  opaque sprites first, followed by MF_SHADOW fuzz sprites sorted back-to-front.
   *  `cameraRight` orients quads; `fuzzTick` (35Hz leveltime) drives fuzz animation. */
  drawSprites(
    instances: Float32Array<ArrayBuffer>,
    opaqueCount: number,
    fuzzCount: number,
    cameraRight: number[],
    fuzzTick: number,
  ): void;
  /** The overhead automap, replacing the 3D view. */
  drawAutomap(): void;
  /** A batch of 320x200 HUD quads with a palette-tint row. */
  drawHud(quads: Quad[], paletteRow: number): void;
  /** Blit the scene to the swapchain, or melt the previous frame over it. */
  present(dtMs: number): void;
}
