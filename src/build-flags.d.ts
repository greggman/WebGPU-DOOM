// Compile-time flags, set through esbuild's `define` (see build.js).

interface ImportMeta {
  /**
   * True only in the plain WebGPU build (dist/doom.js), which ships vanilla DOOM
   * and none of the optional extras: Render Packs, PBR, Christmas effects, touch
   * controls, the web settings UI, the WAD loader, mouselook/crosshair and the
   * widescreen HUD side panels. Unset everywhere else, tests included.
   *
   * Always test `import.meta.LITE` directly, never through a local constant:
   * esbuild only drops the imports used by a dead branch when the condition
   * itself is the define.
   */
  readonly LITE?: boolean;
}
