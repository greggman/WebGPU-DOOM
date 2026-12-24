# WebGL2 post-processing — writing a GLSL filter

When running with the WebGL2 backend (`index.html?renderer=webgl`, or via the
toolbar `renderer:` selector / automatic fallback when WebGPU is unavailable),
DOOM renders into a small **G-buffer** — colour plus a second target holding the
world normal and linear depth — then runs a full-screen **GLSL** filter over it
before the screen melt. Click **edit** in the toolbar to open the live editor;
your shader recompiles as you type, with errors shown inline and in the panel
below.

When running on WebGPU (`?renderer=webgpu` or Auto on WebGPU-capable browsers),
it works the same way, but you write **WGSL** — see
[post-process-wgsl.md](post-process-wgsl.md).

The filter is GLSL ES 3.00 with `#define texture2D texture`, so shaders written in
the Shadertoy / WebGL1 style paste in almost verbatim.

## Your entry point

Define one function; it writes the pixel's colour to `fragColor`.

```glsl
void mainImage(out vec4 fragColor, in vec2 fragCoord) {
  vec2 uv = fragCoord / iResolution.xy;   // 0..1 across the screen
  fragColor = iColor0(uv);                 // passthrough
}
```

`fragCoord` is the pixel coordinate (`gl_FragCoord.xy`). Divide by
`iResolution.xy` for 0..1 UVs. This matches Shadertoy's `mainImage` signature.

## Uniforms

| name          | type   | meaning                                             |
| ------------- | ------ | --------------------------------------------------- |
| `iResolution` | `vec3` | viewport size in px (`.xy`), `.z = 1`               |
| `iTime`       | `float`| seconds since the page loaded                       |
| `iFrame`      | `float`| frame counter                                       |
| `iMouse`      | `vec4` | `.xy` = cursor in px, `.z` > 0 while a button is held |
| `iCamPos`     | `vec3` | camera world position                               |
| `iCamRight` / `iCamUp` / `iCamFwd` | `vec3` | camera basis (view matrix rows) |
| `iTanHalfFovX` / `iTanHalfFovY` | `float` | `tan(fov/2)` per axis           |

The camera uniforms exist so a filter can rebuild world position from depth; you
rarely touch them directly — use `iWorldPos(uv)` below.

## Scene inputs (the G-buffer)

The scene colour is the sampler `iChannel0`; the normal/depth target is
`iChannelND`. Convenience helpers (sample with a 0..1 UV):

| helper / sampler          | returns | meaning                                    |
| ------------------------- | ------- | ------------------------------------------ |
| `iColor0(uv)`             | `vec4`  | the rendered scene colour                  |
| `texture2D(iChannel0, uv)`| `vec4`  | same thing, Shadertoy style                |
| `iNormal0(uv)`            | `vec3`  | world-space geometric normal               |
| `iDepth0(uv)`             | `float` | **linear** view depth, in **map units**    |
| `iDepth01(uv)`            | `float` | the same depth **normalized** to 0..1 (0 = eye, 1 = far clip) |
| `iWorldPos(uv)`           | `vec3`  | world-space position of the surface (Y up) |
| `iUV0(uv)`                | `vec2`  | per-surface texture UV (sprites/HUD 0..1; walls/floors 0..1 within a tile) |
| `iSpriteCategory(uv)`     | `float` | `1` world, `2` enemy, `3` powerup, `4` effect, `5` HUD, `6` HUD number, `7` weapon (`0` sky) |
| `iSpriteType(uv)`         | `float` | mobj type (`MT_*`, e.g. `11` = imp); `0` on world/HUD/sky |
| `iSpriteFlip(uv)`         | `float` | `1` if the sprite graphic is mirrored for this facing, else `0` |
| `iSpriteRotation(uv)`     | `float` | which of the 8 view rotations (0..7) the sprite shows |
| `iSurfaceKind(uv)`        | `float` | what a world surface **is** — see the table below (`0` off world geometry) |
| `iSurfaceIsLiquid(uv)`    | `bool`  | `true` on animated liquid floor flats (`NUKAGE*`, `FWATER*`, `SWATER*`, `LAVA*`, `BLOOD*`, `SLIME*`) |
| `iSurfaceFlags(uv)`       | `float` | bit mask of what it **does** (`0` off world geometry) |
| `iSurfaceHas(uv, k)`      | `bool`  | whether that mask contains flag `k` |
| `iWaterPbrEnabled()`      | `bool`  | `true` when the Water/Liquid Realtime PBR toggle is enabled (off by default) |

World surfaces (walls, floors and ceilings) all share `iSpriteCategory(uv) == 1`,
so these two split them apart — enough to shade a door, a lift front or a slime
pool differently from the plain wall beside it.

| `iSurfaceKind` | | `iSurfaceHas` flag | |
| --- | --- | --- | --- |
| `kSurfFloor` | `1` | `kSpcDoor` | `1` |
| `kSurfCeiling` | `2` | `kSpcSwitch` | `2` — wall wearing an `SW1`/`SW2` graphic |
| `kSurfWallUpper` | `3` — above a lower back ceiling; door faces | `kSpcLift` | `4` |
| `kSurfWallMiddle` | `4` — two-sided middle: grates, fences | `kSpcDamage` | `8` — nukage/slime, **floors only** |
| `kSurfWallLower` | `5` — below a higher back floor; lift/step fronts | `kSpcSecret` | `16` — **floors only** |
| `kSurfWallSolid` | `6` — one-sided wall, floor to ceiling | `kSpcTeleport` | `32` |
| | | `kSpcExit` | `64` |
| | | `kSpcMover` | `128` — other moving floors/ceilings: stairs, crushers |

Notes on the G-buffer:

- **Normals** come from screen-space derivatives of world position, so floors and
  ceilings point roughly along ±Y and walls are horizontal. Sprites use a
  camera-facing normal. The sky and the HUD write a zero normal. The geometric
  normal's **sign is arbitrary**; flip it toward the camera before lighting it:
  `if (dot(N, normalize(iCamPos - P)) < 0.0) N = -N;`.
- **`iWorldPos`** reconstructs the surface point from depth + the camera, so you
  can project things onto surfaces in world space (see `matrix`, `crosshatch`).
  It's meaningless where there's no geometry (sky) or on UI (depth ~0) — gate with
  `iDepth0`.
- **`iSpriteCategory` / `iSpriteType` / `iSpriteFlip` / `iSpriteRotation`** read a
  point-sampled integer meta target, so they're exact (no blending at silhouettes).
  Category ≥ 2 means a billboard sprite (whose normal is camera-facing/fake) — use
  it to shade sprites differently, or `iSpriteType` for per-monster/-item effects.
- **`iSurfaceKind` / `iSurfaceFlags`** share that target and are equally exact.
  The flags are a **mask**, not an enum, because they genuinely overlap: E1M1's
  exit is `kSpcSwitch | kSpcExit`, and a nukage floor inside a lift sector is
  `kSpcDamage | kSpcLift`. `kSpcDamage`/`kSpcSecret` describe the plane you stand
  on, so **only floors** carry them — the wall retaining a slime pit and the
  ceiling above it are not slime. Everything else reaches whichever surfaces
  actually move or activate, so a door marks its own ceiling, the wall you view
  it through, and its track. See `src/surfaceid.ts` and the `Surface ID` effect.
- **Depth is linear.** `iDepth0` is the real distance from the eye in map units —
  use it for anything range-based (DOF focus, fog), where a world distance is the
  natural unit. `iDepth01` is that value divided by the far clip (`20000`) and
  clamped, for when you just want a 0..1 number. Note the far clip is *far*, so
  typical rooms sit in the low end of 0..1 (a linear grayscale of it looks flat;
  the `depth` built-in applies a display gamma). The sky is written at the far clip
  (~20000, → `iDepth01` ≈ 1); the HUD/weapon are written at 0 (nearest).

## Notes

- `texture2D` is `#define`d to `texture`, and `mod()` / matrices / etc. are all
  standard GLSL ES 3.00.

## Textures

There's a built-in library of procedural noise/patterns — `iChan(iNoiseValue, uv)`
and friends — and you can load your **own** textures (2D / array / cube / 3D) from
URLs with a comment directive (`// iChannel1: url`), sampled Shadertoy-style with
`texture()`. Both are covered in
**[post-process-textures.md](post-process-textures.md)**.

## Examples

Invert:

```glsl
void mainImage(out vec4 fragColor, in vec2 fragCoord) {
  vec2 uv = fragCoord / iResolution.xy;
  fragColor = vec4(1.0 - iColor0(uv).rgb, 1.0);
}
```

Show depth (normalized):

```glsl
void mainImage(out vec4 fragColor, in vec2 fragCoord) {
  float z = iDepth01(fragCoord / iResolution.xy);
  fragColor = vec4(vec3(1.0 - z), 1.0);   // near = white, far = black
}
```

