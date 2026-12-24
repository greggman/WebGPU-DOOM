# Native Porffor + Gecko (Zero-JS) Build Pipeline

This directory holds the build tooling, pure-C ABI bridge headers, Porffor runtime shims, reproducible upstream patches, and `mozconfig` template for compiling **unchanged WebGPU-DOOM TypeScript (`src/doom-webgpu.ts`, via `native/doom/entry.ts` with zero WebGL2 code bundled)** ahead-of-time via **Porffor** to native C/ARM64 and statically linking it directly into **Gecko**'s native C++ DOM, WebGPU (Metal/wgpu), Event, Storage, and Web Audio subsystems under `about:webgpu-doom` (staged directly from the unified `index.html`) with **zero JavaScript engine execution** (`js_eval_count=0`).

See [docs/native-porffor-gecko.md](../docs/native-porffor-gecko.md) for the complete user/developer guide, verification proof, and honest SpiderMonkey pruning & feature boundaries, [docs/native-porffor-gecko-plan.md](../docs/native-porffor-gecko-plan.md) for the Stage 1 architecture audit & C ABI deep dive, and [docs/gecko-coverage-pruning.md](../docs/gecko-coverage-pruning.md) for the complete Stage 1 + Stage 2 + Chromeless Shell coverage-guided Gecko binary pruning pipeline (**424 MiB → 62 MiB → 52 MiB** (`51.33 MiB` real), `-87.7%`, incl. full unified `index.html` + 32 live Metal WGSL post-process shaders).

## Layout

| Path | Purpose | Status |
| --- | --- | --- |
| `mozconfig.template` | Verified `./mach configure` & `./mach build` config (`--disable-jit` / `JS_CODEGEN_NONE=1`, Clang 23.1.8, `lld`, `sccache`, `MacOSX27.2.sdk`) | Verified (Stage 2–3) |
| `bridge/gecko_bridge.h` | Pure C ABI contract between Porffor (`Porffor.c`) and Gecko C++ (`dom/webgpu_doom/`) covering DOM, WebGPU, Events, PointerLock, Fetch, Storage, and Web Audio | Verified (Stage 3) |
| `runtime/gecko-globals.ts` | Porffor-side zero-JS browser global shims injected via `esbuild --inject` (zero edits to `src/`) | Verified (Stage 3) |
| `doom/entry.ts` | Native WebGPU-only bootstrapper importing `bootWebGPU` from `src/doom-webgpu.ts` (zero WebGL2 code bundled) and handling `#renderer-select` cleanly in WebGPU-only mode | Verified (Stage 3) |
| `scripts/stage-about-html.mjs` | Generates `about:webgpu-doom` HTML directly from root unified `index.html` (`script-src 'none'` CSP + 2 canary `<script>` traps; zero duplicate HTML) | Verified (Stage 3) |
| `triangle/main.ts` | Unchanged browser-style TS WebGPU triangle PoC (`--target triangle`) | Verified (Stage 2–3) |
| `triangle/about-index.html`, `triangle/index.html`, `triangle/style.css` | `about:webgpu-doom` and standard-browser parity harnesses for `triangle/main.ts` | Verified (Stage 2–3) |
| `scripts/porffor-loader.mjs` | Node 25 ESM loader hook for Porffor's `with { type: 'text' }` imports | Verified (Stage 1–3) |
| `scripts/compile-porffor.mjs` | `esbuild --inject` (with WebGL2 zero-leakage assertion & offline CDN stubbing) + Porffor AOT C + parallel Clang `.a` archive driver | Verified (Stage 1–3) |
| `scripts/configure-nightly-app.sh` | Post-build macOS `Nightly.app` configurator: sets isolated `MOZ_APP_DATA`/`MOZ_LOCAL_APP_DATA` in `Info.plist` `LSEnvironment` (avoiding macOS `com.apple.macl` TCC `EPERM` on `~/Library/Application Support/Firefox`) and sets `about:webgpu-doom` as default startup page | Verified (Stage 3) |
| `scripts/verify-gecko-doom.mjs` | Automated Stage 3 end-to-end interactive gameplay, chromeless lockdown (`Cmd+T/L/N`, 0 browser chrome), unified WGSL post-process + offline `<textarea>` editor + DOM Controls, audio, localStorage & zero-JS verifier (29 checks) | Verified (Stage 3 + Chromeless) |
| `scripts/verify-gecko-triangle.mjs` | Automated Stage 2 WebGPU triangle & zero-JS verifier (11 checks) | Verified (Stage 2–3) |
| `build-gecko.sh` | Single-command reproducible build script (`--target doom` [default] or `--target triangle`); runs `configure-nightly-app.sh` post-build | Verified (Stage 2–3) |
| `launch-gecko.sh` | Clean CLI launcher (`npm run start:native`) that starts `Nightly.app` directly at `about:webgpu-doom` with an isolated WebGPU-DOOM profile | Verified (Stage 3) |
| `porffor-patches/0001-embed-dylib-mode.patch` | Allows linking Porffor static archives into macOS `XUL` dylib without `_mh_execute_header` | Verified (Stage 1–3) |
| `gecko-patches/0001-about-webgpu-doom-zero-js-mode.patch` | Registers `about:webgpu-doom` (no `ALLOW_SCRIPT`), blocks `<script>` execution, enables native `<canvas>` frame construction, hooks `ScriptLoader::DeferCheckpointReached()`, packages `webgpu-doom/{index.html,style.css,doom1.wad}` | Verified (Stage 3) |
| `gecko-patches/0002-webgpu-native-cpp-entrypoints.patch` | Zero-`JSContext*` / zero-`dom::Promise` native C++ entrypoints for `mozilla::webgpu::*`, `mozilla::dom::AudioContext`, and `PointerLockManager` | Verified (Stage 3) |
| `gecko-patches/0003-dom-webgpu-doom-bridge.patch` | `dom/webgpu_doom/` Gecko C++ bridge statically linking `libwebgpu_doom_porf.a` into `XUL` | Verified (Stage 3) |
| `gecko-patches/0004-chromeless-webgpu-doom-shell.patch` | Replaces Firefox browser chrome (`browser.xhtml`, `BrowserGlue`, `Tabbrowser`, `Urlbar`, `Places`, `SessionStore`, `AddonManager`, `DevToolsStartup`) with standalone chromeless `chrome://webgpu-doom/content/shell.xhtml` + `hiddenWindow.xhtml` locked to `about:webgpu-doom` | Verified (Chromeless) |
| `mozconfig.coverage.template` | Cross-language LLVM IR PGO + `-disable-preinline` Gecko instrumentation config (`obj-webgpu-doom-cov`) | Verified (Coverage Stage 1) |
| `scripts/build-gecko-coverage.sh` | Builds instrumented Gecko into `obj-webgpu-doom-cov` without touching baseline `obj-webgpu-doom` (`npm run build:native:cov`) | Verified (Coverage Stage 1) |
| `scripts/run-coverage-suite.mjs` | Comprehensive 4-session (9-phase E1M1–E1M9 + warm + standalone + plain non-remote launch) native `about:webgpu-doom` runtime coverage driver (`npm run test:native:coverage`) | Verified (Coverage Stage 1–2) |
| `scripts/trace-file-opens.c` | macOS `__DATA,__interpose` syscall file-open tracer (`libtrace_opens.dylib`) for `Contents/Resources/` access profiling | Verified (Coverage Stage 1–2) |
| `scripts/collect-gecko-coverage.sh` | Runs full instrumented coverage suite, merges `.profraw`s across all processes, and runs analysis (`npm run native:coverage`) | Verified (Coverage Stage 1–2) |
| `scripts/analyze-gecko-coverage.py` | Joins `merged.profdata`, Mach-O `XUL`/dylib symbol byte sizes, subsystem dirs, `dyld` logs, and `[fs-trace]` | Verified (Coverage Stage 1–2) |
| `llvm-clip-pass/ClipUnusedFunctions.cpp` & `build-and-test.sh` | LLVM 23 New Pass Manager ThinLTO zero-coverage function clipping pass (`trap`, `diag`, `audit`, `dryrun`) with crate-scoped Rust v0 demangling & C++ thunk protection | Verified (Coverage Stage 1–2) |
| `mozconfig.pruned.template` | Layer 1 pruned Gecko config (`obj-webgpu-doom-pruned`): 22 disabled subsystems, `--enable-release`, `-Oz` (C/C++ & Rust), cross-ThinLTO, `--icf=all`, `-dead_strip`, `strip -x` | Verified (Coverage Stage 2) |
| `scripts/build-gecko-pruned.sh` | Single-command reproducible Stage 2 pruned build & minimal packaging pipeline (`npm run build:native:pruned`, supports `--mode trap\|diag\|audit\|layer1`, `--relink-only`) | Verified (Coverage Stage 2) |
| `scripts/package-minimal-app.py` | Layer 3 self-contained `WebGPU-DOOM.app` packager: drops 0-load dylibs & duplicates, packs DEFLATE-9 `omni.ja` + `browser/omni.ja`, zero symlinks, isolated `MOZ_APP_DATA`, ad-hoc codesign | Verified (Coverage Stage 2) |
| `coverage/{coverage_manifest.json,safety_allowlist.txt,accessed_resources.txt,audit_executed_symbols.txt,*_dylibs.txt}` | Compact machine-readable coverage manifest, runtime resource allowlist, `-Oz`/plain-launch audit keep-list, and clipping safety allowlist | Verified (Coverage Stage 1–2) |

## Expected External Upstream Checkouts

Per workspace conventions, upstream checkouts live outside this repo under `~/src/<upstreamowner>+<reponame>`:

- **Porffor**: `~/src/CanadaHonk+porffor` (`alpha-28`, commit `728a70c3`)
- **Gecko / Firefox**: `~/src/mozilla-firefox+firefox` (shallow clone, commit `502de44288`)

## Single-Command Build & Verification

Build full native WebGPU-DOOM (`native/doom/entry.ts` -> `src/doom-webgpu.ts` -> Porffor AOT C -> `libwebgpu_doom_porf.a` -> Gecko `XUL`, zero WebGL2 code):

```sh
npm run build:native
```

Launch the built native Gecko app directly at `about:webgpu-doom` (isolated profile under `~/Library/Application Support/WebGPU-DOOM`):

```sh
# Double-click Nightly.app in Finder, or open via LaunchServices:
open ~/src/mozilla-firefox+firefox/obj-webgpu-doom/dist/Nightly.app

# Or launch directly from the terminal:
npm run start:native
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

### Coverage-Guided Pruned Chromeless Build (`424 MiB → 62 MiB → 52 MiB`, `-87.7%`)

Build and launch the standalone, chromeless, coverage-pruned **52 MiB (`51.33 MiB` real bytes, 65 files, 0 symlinks)** `WebGPU-DOOM.app` (with full unified `index.html` + 32 live Metal WGSL post-process shaders, Per-Object Filters, Water PBR, BYO-WAD, Touch/Mobile UI & offline WGSL editor) in its own objdir (`obj-webgpu-doom-pruned`, keeping the 424 MiB baseline `obj-webgpu-doom` untouched):

```sh
# 1. (First time) Build instrumented Gecko & collect cross-language LLVM IR PGO coverage + traces
npm run build:native:cov
npm run native:coverage

# 2. Build the coverage-pruned self-contained WebGPU-DOOM.app (Layers 1 + 2 + 3)
npm run build:native:pruned

# 3. Launch directly at about:webgpu-doom (or double-click WebGPU-DOOM.app in Finder)
npm run start:native:pruned
open ~/src/mozilla-firefox+firefox/obj-webgpu-doom-pruned/dist/WebGPU-DOOM.app

# 4. Run full verification against the pruned app
node native/scripts/verify-gecko-doom.mjs --app ~/src/mozilla-firefox+firefox/obj-webgpu-doom-pruned/dist/WebGPU-DOOM.app/Contents/MacOS/firefox
node native/scripts/run-coverage-suite.mjs --app ~/src/mozilla-firefox+firefox/obj-webgpu-doom-pruned/dist/WebGPU-DOOM.app/Contents/MacOS/firefox --include-standalone
```
