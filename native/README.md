# Native Porffor + Gecko (Zero-JS) Build Pipeline

This directory holds the build tooling, pure-C ABI bridge headers, Porffor runtime shims, reproducible upstream patches, and `mozconfig` template for compiling **unchanged WebGPU-DOOM TypeScript (`src/main.ts`)** ahead-of-time via **Porffor** to native C/ARM64 and statically linking it directly into **Gecko**'s native C++ DOM, WebGPU (Metal/wgpu), Event, Storage, and Web Audio subsystems under `about:webgpu-doom` with **zero JavaScript engine execution** (`js_eval_count=0`).

See [docs/native-porffor-gecko.md](../docs/native-porffor-gecko.md) for the complete user/developer guide, verification proof, and honest SpiderMonkey pruning & feature boundaries, and [docs/native-porffor-gecko-plan.md](../docs/native-porffor-gecko-plan.md) for the Stage 1 architecture audit & C ABI deep dive.

## Layout

| Path | Purpose | Status |
| --- | --- | --- |
| `mozconfig.template` | Verified `./mach configure` & `./mach build` config (`--disable-jit` / `JS_CODEGEN_NONE=1`, Clang 23.1.8, `lld`, `sccache`, `MacOSX27.2.sdk`) | Verified (Stage 2–3) |
| `bridge/gecko_bridge.h` | Pure C ABI contract between Porffor (`Porffor.c`) and Gecko C++ (`dom/webgpu_doom/`) covering DOM, WebGPU, Events, PointerLock, Fetch, Storage, and Web Audio | Verified (Stage 3) |
| `runtime/gecko-globals.ts` | Porffor-side zero-JS browser global shims injected via `esbuild --inject` (zero edits to `src/`) | Verified (Stage 3) |
| `doom/about-index.html` | `about:webgpu-doom` HTML shell for full WebGPU-DOOM (`script-src 'none'` CSP + 2 canary `<script>` traps) | Verified (Stage 3) |
| `triangle/main.ts` | Unchanged browser-style TS WebGPU triangle PoC (`--target triangle`) | Verified (Stage 2–3) |
| `triangle/about-index.html`, `triangle/index.html`, `triangle/style.css` | `about:webgpu-doom` and standard-browser parity harnesses for `triangle/main.ts` | Verified (Stage 2–3) |
| `scripts/porffor-loader.mjs` | Node 25 ESM loader hook for Porffor's `with { type: 'text' }` imports | Verified (Stage 1–3) |
| `scripts/compile-porffor.mjs` | `esbuild --inject` + Porffor AOT C + parallel Clang `.a` archive driver | Verified (Stage 1–3) |
| `scripts/verify-gecko-doom.mjs` | Automated Stage 3 end-to-end interactive gameplay, DOM Controls, audio, localStorage & zero-JS verifier (22 checks) | Verified (Stage 3) |
| `scripts/verify-gecko-triangle.mjs` | Automated Stage 2 WebGPU triangle & zero-JS verifier (11 checks) | Verified (Stage 2–3) |
| `build-gecko.sh` | Single-command reproducible build script (`--target doom` [default] or `--target triangle`) | Verified (Stage 2–3) |
| `porffor-patches/0001-embed-dylib-mode.patch` | Allows linking Porffor static archives into macOS `XUL` dylib without `_mh_execute_header` | Verified (Stage 1–3) |
| `gecko-patches/0001-about-webgpu-doom-zero-js-mode.patch` | Registers `about:webgpu-doom` (no `ALLOW_SCRIPT`), blocks `<script>` execution, enables native `<canvas>` frame construction, hooks `ScriptLoader::DeferCheckpointReached()`, packages `webgpu-doom/{index.html,style.css,doom1.wad}` | Verified (Stage 3) |
| `gecko-patches/0002-webgpu-native-cpp-entrypoints.patch` | Zero-`JSContext*` / zero-`dom::Promise` native C++ entrypoints for `mozilla::webgpu::*`, `mozilla::dom::AudioContext`, and `PointerLockManager` | Verified (Stage 3) |
| `gecko-patches/0003-dom-webgpu-doom-bridge.patch` | `dom/webgpu_doom/` Gecko C++ bridge statically linking `libwebgpu_doom_porf.a` into `XUL` | Verified (Stage 3) |

## Expected External Upstream Checkouts

Per workspace conventions, upstream checkouts live outside this repo under `~/src/<upstreamowner>+<reponame>`:

- **Porffor**: `~/src/CanadaHonk+porffor` (`alpha-28`, commit `728a70c3`)
- **Gecko / Firefox**: `~/src/mozilla-firefox+firefox` (shallow clone, commit `502de44288`)

## Single-Command Build & Verification

Build full native WebGPU-DOOM (`src/main.ts` -> Porffor AOT C -> `libwebgpu_doom_porf.a` -> Gecko `XUL`):

```sh
npm run build:native
```

Launch the built native Gecko binary directly at `about:webgpu-doom`:

```sh
~/src/mozilla-firefox+firefox/obj-webgpu-doom/dist/Nightly.app/Contents/MacOS/firefox \
  --no-remote -profile /tmp/feat-native-porffor-gecko/profile about:webgpu-doom
```

Run automated end-to-end verification (full native DOOM gameplay + zero-JS assertions):

```sh
node native/scripts/verify-gecko-doom.mjs
```

Build and verify the minimal Stage 2 WebGPU triangle target:

```sh
npm run build:native:triangle
node native/scripts/verify-gecko-triangle.mjs
```
