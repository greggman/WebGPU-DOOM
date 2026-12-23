# Native Porffor + Gecko (Zero-JS) Build Scaffold

This directory holds the build tooling, C ABI bridge headers, Porffor runtime shims, reproducible upstream patches, and `mozconfig` template for compiling unchanged browser-style TypeScript ahead-of-time via **Porffor** to native C/ARM64 and statically linking it directly into **Gecko**'s native C++ DOM & WebGPU (Metal/wgpu) subsystems under `about:webgpu-doom` with **zero JavaScript engine execution**.

See [docs/native-porffor-gecko-plan.md](../docs/native-porffor-gecko-plan.md) for the complete architecture, Porffor C ABI analysis, WebGPU-DOOM TypeScript compatibility matrix, Gecko hook points, and SpiderMonkey pruning audit.

## Layout

| Path | Purpose | Status |
| --- | --- | --- |
| `mozconfig.template` | Verified `./mach configure` & `./mach build` config (`--disable-jit` / `JS_CODEGEN_NONE=1`, Clang 23.1.8, `lld`, `sccache`, `MacOSX27.2.sdk`) | Verified (Stage 2) |
| `bridge/gecko_bridge.h` | Pure C ABI contract between Porffor (`Porffor.c`) and Gecko C++ (`dom/webgpu_doom/`) | Verified (Stage 2) |
| `runtime/gecko-globals.ts` | Porffor-side zero-JS DOM/WebGPU/rAF/timer shims injected via `esbuild --inject` | Verified (Stage 2) |
| `triangle/main.ts` | Unchanged browser-style TS WebGPU triangle PoC (runs identically in a browser and compiled natively by Porffor) | Verified (Stage 2) |
| `triangle/index.html`, `triangle/style.css` | Standard browser `<script type="module">` harness for browser parity testing of `triangle/main.ts` | Verified (Stage 2) |
| `scripts/porffor-loader.mjs` | Node 25 ESM loader hook for Porffor's `with { type: 'text' }` imports | Verified (Stage 1–2) |
| `scripts/compile-porffor.mjs` | `esbuild --inject` + Porffor AOT C + parallel Clang `.a` archive driver | Verified (Stage 1–2) |
| `scripts/verify-gecko-triangle.mjs` | Automated Stage 2 end-to-end runtime & screenshot verifier for `about:webgpu-doom` | Verified (Stage 2) |
| `build-gecko.sh` | Single-command reproducible build script (`--target triangle` or `--target doom`) | Verified (Stage 2) |
| `porffor-patches/0001-embed-dylib-mode.patch` | Allows linking Porffor static archives into macOS `XUL` dylib without `_mh_execute_header` | Verified (Stage 1–2) |
| `gecko-patches/0001-about-webgpu-doom-zero-js-mode.patch` | Registers `about:webgpu-doom` (no `ALLOW_SCRIPT`), blocks `<script>` execution, allows native `<canvas>` frame construction under zero-JS mode, invokes native entry at `ScriptLoader::DeferCheckpointReached()` | Verified (Stage 2) |
| `gecko-patches/0002-webgpu-native-cpp-entrypoints.patch` | Zero-`JSContext*` / zero-`dom::Promise` native C++ WebGPU paths (`Instance::CreateNative`, `RequestAdapterNative`, `Adapter::RequestDeviceNative`, `Device::CreateShaderModuleNative`, `SupportedFeatures::AddNative`, `Queue::WriteBufferSpan`/`WriteTextureSpan`) | Verified (Stage 2) |
| `gecko-patches/0003-dom-webgpu-doom-bridge.patch` | `dom/webgpu_doom/` Gecko C++ bridge statically linking `libwebgpu_doom_porf.a` into `XUL` | Verified (Stage 2) |

## Expected External Upstream Checkouts

Per workspace conventions, upstream checkouts live outside this repo under `~/src/<upstreamowner>+<reponame>`:

- **Porffor**: `~/src/CanadaHonk+porffor` (`alpha-28`, commit `728a70c3`)
- **Gecko / Firefox**: `~/src/mozilla-firefox+firefox` (shallow clone, commit `502de44288`)

## Single-Command Build & Verification (Stage 2)

Build the Porffor ARM64 archive from `native/triangle/main.ts` and link it statically into Gecko (`XUL`):

```sh
./native/build-gecko.sh --target triangle
```

Launch the built native Gecko binary directly at `about:webgpu-doom`:

```sh
~/src/mozilla-firefox+firefox/obj-webgpu-doom/dist/Nightly.app/Contents/MacOS/firefox \
  --no-remote -profile /tmp/feat-native-porffor-gecko/profile about:webgpu-doom
```

Run the automated end-to-end verification & screenshot capture:

```sh
node native/scripts/verify-gecko-triangle.mjs
```
