# Native Porffor + Gecko (Zero-JS) Build Scaffold

This directory holds the build tooling, C ABI bridge headers, reproducible upstream patches, and `mozconfig` template for compiling WebGPU-DOOM's unchanged TypeScript ahead-of-time via **Porffor** to native C/arm64 and statically linking it directly into **Gecko**'s native C++ DOM & WebGPU APIs under `about:webgpu-doom` with **zero JavaScript engine execution**.

See [docs/native-porffor-gecko-plan.md](../docs/native-porffor-gecko-plan.md) for the complete Stage 1 audit, Porffor C ABI analysis, WebGPU-DOOM TypeScript compatibility matrix, Gecko hook points, and SpiderMonkey pruning strategy.

## Layout

| Path | Purpose | Stage |
| --- | --- | --- |
| `mozconfig.template` | Verified `./mach configure` build config (`--disable-jit` / `JS_CODEGEN_NONE=1`, Clang 23.1.8, lld, sccache, `MacOSX27.2.sdk`) | Stage 1 (ready) |
| `bridge/gecko_bridge.h` | C ABI contract between Porffor (`Porffor.c`) and Gecko C++ (`dom/webgpu_doom/`) | Stage 1 (ready) |
| `scripts/porffor-loader.mjs` | Node 25 ESM loader hook for Porffor's `with { type: 'text' }` imports | Stage 1 (ready) |
| `scripts/compile-porffor.mjs` | `esbuild --inject` + Porffor AOT C + parallel Clang `.a` archive driver | Stage 1 (ready) |
| `porffor-patches/0001-embed-dylib-mode.patch` | Allows linking Porffor static archives into macOS `XUL` dylib without `_mh_execute_header` | Stage 1 (ready) |
| `triangle/main.ts` | Unchanged browser-style TS WebGPU triangle PoC | Stage 2 (Card #59) |
| `runtime/gecko-globals.ts` | Porffor-side Web/DOM/WebGPU/Event/Audio/Fetch shims calling `gecko_bridge.h` | Stage 2–3 |
| `gecko-patches/` | Reproducible patches against `~/src/mozilla-firefox+firefox` | Stage 2–3 |

## Expected External Upstream Checkouts

Per workspace conventions, upstream checkouts live outside this repo under `~/src/<upstreamowner>+<reponame>`:

- **Porffor**: `~/src/CanadaHonk+porffor` (`alpha-28`, commit `728a70c3`)
- **Gecko / Firefox**: `~/src/mozilla-firefox+firefox` (shallow clone, commit `502de44288`)

## Quick Verification (Stage 1)

Compile WebGPU-DOOM's bundled `src/main.ts` through Porffor into split C units and a static arm64 archive:

```sh
node --import ./native/scripts/porffor-loader.mjs native/scripts/compile-porffor.mjs \
  --entry src/main.ts \
  --out native/build/doom \
  --archive native/build/libwebgpu_doom_porf.a
```

Configure Gecko with the verified JIT-pruned `mozconfig`:

```sh
cp native/mozconfig.template ~/src/mozilla-firefox+firefox/mozconfig.webgpu-doom
export PATH="$HOME/.cargo/bin:$PATH"
export MOZCONFIG="$HOME/src/mozilla-firefox+firefox/mozconfig.webgpu-doom"
cd ~/src/mozilla-firefox+firefox && ./mach configure
```
