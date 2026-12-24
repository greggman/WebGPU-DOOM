# Native Porffor + Gecko (Zero-JS) Build Guide

Run **WebGPU-DOOM's unchanged TypeScript WebGPU backend** (`src/doom-webgpu.ts`, invoked via `native/doom/entry.ts` with zero WebGL2 code bundled and `about:webgpu-doom` HTML staged directly from the unified `index.html`) as a **100% native ARM64 application** statically linked directly into **Gecko**'s native C++ DOM, WebGPU (Metal/wgpu), Event, Storage, and Web Audio subsystems at `about:webgpu-doom` — with **zero JavaScript engine execution** (`js_eval_count = 0`).

For the original Stage 1 feasibility audit, Porffor C ABI memory-layout deep dive, and Gecko hook research, see [docs/native-porffor-gecko-plan.md](native-porffor-gecko-plan.md).

---

## 1. Architecture Overview

```text
  Unchanged WebGPU-DOOM TypeScript (src/doom-webgpu.ts via native/doom/entry.ts — 0 edits under src/, 0 WebGL2 files)
        │
        │  esbuild --bundle --inject:native/runtime/gecko-globals.ts (+ WebGL2 zero-leak check)
        ▼
  native/build/doom/.bundle.mjs (1.37 MB, 121 inputs, 0 WebGL2)
        │
        │  Porffor alpha-28 (direct JS/TS → IR → C, 7 split C units)
        ▼
  Clang 23.1.8 (-O2 -DPORF_EMBED=1 -Dmain=porf_embed_main)
        │
        ▼
  libwebgpu_doom_porf.a (6.56 MB ARM64 static archive)
        │
        │  Statically linked into Gecko XUL (dom/webgpu_doom/moz.build)
        ▼
  about:webgpu-doom (Gecko child content process, zero JS execution)
    ├── HTML5 parser (nsHtml5Parser) on unified index.html (staged via stage-about-html.mjs) + style.css
    ├── <script> tags skipped (IsScriptEnabled() == false, script-src 'none')
    ├── Entry point invoked at ScriptLoader::DeferCheckpointReached()
    │     (exact <script type="module"> lifecycle timing: readyState="interactive")
    └── Direct C++ Gecko Bridge (dom/webgpu_doom/GeckoBridge.cpp):
          ├── DOM / CSS / Forms / PointerLock  → mozilla::dom::{Document, Element, PointerLockManager}
          ├── Metal WebGPU                     → mozilla::webgpu::{Instance, Adapter, Device, Queue, ...}
          ├── Events / rAF / Timers            → nsIDOMEventListener, nsARefreshObserver, nsITimer
          ├── Offline WAD fetch                → chrome://global/content/webgpu-doom/doom1.wad
          ├── Persistence                      → mozilla::dom::Storage (localStorage)
          └── SFX + OPL2 Music                 → mozilla::dom::AudioContext::CreateNative + Porffor MusicPlayer
```

### Zero-Edits App Parity

Every browser API referenced by WebGPU-DOOM (`document.querySelector`, `document.getElementById`, `document.createElement`, `window.addEventListener`, `requestAnimationFrame`, `performance.now`, `fetch('./doom1.wad')`, `localStorage`, `navigator.gpu`, `HTMLCanvasElement.getContext('webgpu')`, `PointerLock`, `AudioContext`, `AudioWorkletNode`, `URLSearchParams`, `Stats`) is supplied as lexical bindings at bundle time via `esbuild --inject:native/runtime/gecko-globals.ts` and bridged through Porffor's inline C FFI (`Porffor.c`) to the pure-C ABI in [native/bridge/gecko_bridge.h](../native/bridge/gecko_bridge.h).

- **Zero lines modified under `src/`** — the exact same TypeScript runs in standard web browsers (`npm run build`) and compiled natively via Porffor into Gecko (`npm run build:native`).
- **Zero-copy GPU buffer & texture uploads** — `gd_jsval_to_bytes()` extracts direct C pointers into Porffor's `MEM` arena for `ArrayBuffer` and all `TypedArray` views (honoring subarray `byteOffset` and WebGPU element-vs-byte `writeBuffer` semantics) and hands `mozilla::Span<const uint8_t>` straight into `Queue::WriteBufferSpan` / `Queue::WriteTextureSpan`.
- **Zero-JS OPL2 music synthesis** — instead of spawning a SpiderMonkey `AudioWorkletGlobalScope`, `native/runtime/gecko-globals.ts` compiles WebGPU-DOOM's real `src/music.ts` (`MusicPlayer`) AOT via Porffor and streams native `AudioBuffer` chunks directly into Gecko's `mozilla::dom::AudioContext` via `ThreadSharedFloatArrayBufferList` (`JSContext* == nullptr`).

---

## 2. Reproducible Build & Verification

### Prerequisites

Per workspace conventions, the two upstream source trees live outside this repository under `~/src/<upstreamowner>+<reponame>` (overrideable via `PORFFOR_DIR` and `GECKO_DIR`):

| Dependency | Default Path | Verified Revision |
| --- | --- | --- |
| **Porffor** | `~/src/CanadaHonk+porffor` | `alpha-28` (`728a70c3`) |
| **Gecko / Firefox** | `~/src/mozilla-firefox+firefox` | `502de44288` (`./mach bootstrap` with Clang 23.1.8, `lld`, `sccache`, Rust 1.100+) |

`./native/build-gecko.sh` automatically applies:
- [native/porffor-patches/0001-embed-dylib-mode.patch](../native/porffor-patches/0001-embed-dylib-mode.patch) to Porffor (removes executable-only `_mh_execute_header` references so `libwebgpu_doom_porf.a` links cleanly into macOS `XUL` dylibs), and
- All three disjoint patches in `native/gecko-patches/` if Gecko is not yet patched:
  1. [0001-about-webgpu-doom-zero-js-mode.patch](../native/gecko-patches/0001-about-webgpu-doom-zero-js-mode.patch) — registers `about:webgpu-doom` (`URI_MUST_LOAD_IN_CHILD`, no `ALLOW_SCRIPT`), forces `Document::IsScriptEnabled() == false`, enables native `<canvas>` frame construction in `nsCSSFrameConstructor`, hooks `ScriptLoader::DeferCheckpointReached()`, and packages `toolkit/content/webgpu-doom/{index.html,style.css,doom1.wad}`.
  2. [0002-webgpu-native-cpp-entrypoints.patch](../native/gecko-patches/0002-webgpu-native-cpp-entrypoints.patch) — adds zero-`JSContext*` / zero-`dom::Promise` native C++ entrypoints to `mozilla::webgpu::{Instance, Adapter, Device, Queue, SupportedFeatures, WebGPUChild}`, `mozilla::dom::AudioContext::{CreateNative, ResumeNative, SuspendNative}`, and null-promise guards in `PointerLockManager`.
  3. [0003-dom-webgpu-doom-bridge.patch](../native/gecko-patches/0003-dom-webgpu-doom-bridge.patch) — adds `dom/webgpu_doom/` (`NativeWebGPUDoom.{h,cpp}`, `GeckoBridge.cpp`, `gecko_bridge.h`, `moz.build`) and statically links `libwebgpu_doom_porf.a` into `XUL`.

### Build Full Native WebGPU-DOOM (Stage 3 — Default)

```bash
npm run build:native
# equivalent to: ./native/build-gecko.sh --target doom
```

Launch the built native Gecko app directly at `about:webgpu-doom` (using an isolated profile under `~/Library/Application Support/WebGPU-DOOM` so it never touches your regular Firefox profiles):

```bash
# Option 1: Double-click Nightly.app in Finder, or launch via macOS LaunchServices:
open ~/src/mozilla-firefox+firefox/obj-webgpu-doom/dist/Nightly.app

# Option 2: Launch from the repository via helper script:
npm run start:native
# equivalent to: ./native/launch-gecko.sh

# Option 3: Direct 1-line terminal command from anywhere:
MOZ_APP_DATA="$HOME/Library/Application Support/WebGPU-DOOM" MOZ_LOCAL_APP_DATA="$HOME/Library/Caches/WebGPU-DOOM" \
  ~/src/mozilla-firefox+firefox/obj-webgpu-doom/dist/Nightly.app/Contents/MacOS/firefox --no-remote about:webgpu-doom
```

> **Why `configure-nightly-app.sh` / `MOZ_APP_DATA` is required on macOS:** On modern macOS (App Data Protection / `com.apple.macl`), `~/Library/Application Support/Firefox` is protected and restricted to Apple-notarized `/Applications/Firefox.app` (`org.mozilla.firefox`, Team ID `43AQ936H96`). An ad-hoc-signed local `Nightly.app` (`org.mozilla.nightlyunofficial`) gets `EPERM` (`Operation not permitted`) reading `~/Library/Application Support/Firefox/profiles.ini`, which causes Gecko's `SelectStartupProfile()` to display `"Your Firefox profile cannot be loaded. It may be missing or inaccessible."`. `./native/build-gecko.sh` automatically runs [native/scripts/configure-nightly-app.sh](../native/scripts/configure-nightly-app.sh) to inject isolated `MOZ_APP_DATA`/`MOZ_LOCAL_APP_DATA` into `Nightly.app/Contents/Info.plist` (`LSEnvironment`) and install `browser/defaults/preferences/00-webgpu-doom.js` (`browser.startup.homepage = "about:webgpu-doom"`, no first-run modals) so double-clicking `Nightly.app` opens straight into playable DOOM. If you ever run `./mach build` manually outside `build-gecko.sh`, re-run `./native/scripts/configure-nightly-app.sh`.

Run the automated end-to-end interactive verifier (asserts 22/22 checks including zero JS evaluation, offline `chrome://` `doom1.wad` fetch, Metal WebGPU rendering, Title → E1M1 New Game, movement/turning/pistol combat, `Tab` automap, native DOM Controls popover + Visual Crosshair toggle, `localStorage` persistence, and zero-JS Web Audio):

```bash
node native/scripts/verify-gecko-doom.mjs
```

### Build Stage 2 Native WebGPU Triangle PoC

```bash
npm run build:native:triangle
# equivalent to: ./native/build-gecko.sh --target triangle

node native/scripts/verify-gecko-triangle.mjs
```

---

## 3. Verification Results (Apple Silicon macOS arm64)

### Build Metrics

| Metric | Stage 2 (`--target triangle`) | Stage 3 (`--target doom`) |
| --- | --- | --- |
| Entry TypeScript | `native/triangle/main.ts` | `native/doom/entry.ts` → `src/doom-webgpu.ts` (unchanged; 0 edits in `src/`, 0 WebGL2 files) |
| Bundled JS (`esbuild --inject`) | `166.4 KB` (`9 ms`) | `1372.7 KB` (`42 ms`, 121 inputs) |
| Porffor AOT C generation | `311 ms` (5 files) | `1.36 s` (7 files) |
| Clang 23 `-O2` archive (`libwebgpu_doom_porf.a`) | `1.64 MB` (`2.7 s`) | `6.56 MB` (`27.5 s`) |
| Gecko incremental `./mach build` (`XUL`) | `12 s` (`0` warnings) | `13 s` (`0` warnings) |
| Final `XUL` binary / `objdir` | `211 MB` / `3.9 GB` | `216 MB` / `3.9 GB` |
| SpiderMonkey JIT symbols (`vixl` / `MacroAssemblerARM64`) in `XUL` | **`0`** (`--disable-jit`) | **`0`** (`--disable-jit`) |

### Runtime Zero-JS Proof (`about:webgpu-doom`)

Both Stage 2 and Stage 3 HTML pages intentionally embed two canary traps (`<script>` and `<script type="module">`) that mutate `#canary` and throw if SpiderMonkey ever evaluates them. Live execution logs from `verify-gecko-doom.mjs`:

```text
[webgpu-doom-native] LaunchNativeApp at ScriptLoader::DeferCheckpointReached() (readyState=interactive, parsed_script_tags=2, blocked_scripts=0, js_eval_count=0, canary="JS_CANARY_UNTOUCHED")
[webgpu-doom-native] porf_embed_main returned 0 (js_eval_count=0)
[webgpu-doom-native] fetch(doom1.wad) resolved via chrome:// (4196020 bytes, js_eval_count=0)
[webgpu-doom-native] RequestAdapterNative resolved (adapter_handle=4, maxTextureArrayLayers=2048, js_eval_count=0)
[webgpu-doom-native] RequestDeviceNative resolved (device_handle=5, maxTextureArrayLayers=2048, js_eval_count=0)
[webgpu-doom-native] AudioContext::CreateNative created (sampleRate=48000, js_eval_count=0)
[webgpu-doom-porf LOG] 2380 tris, 540 layers, 96 thinkers
[webgpu-doom-native] Queue::Submit frame #1 (blocked_scripts=0, js_eval_count=0)
[webgpu-doom-native] Queue::Submit frame #60 (blocked_scripts=0, js_eval_count=0)
[webgpu-doom-native] NativeEventListener first DOM event "resize" (js_eval_count=0)
[webgpu-doom-native] AudioContext::ResumeNative called (js_eval_count=0)
[webgpu-doom-native] AudioBufferSourceNode::Start #1 (js_eval_count=0)
[webgpu-doom-native] AudioBufferSourceNode::Start #5 (js_eval_count=0)
[webgpu-doom-native] Queue::Submit frame #180 (blocked_scripts=0, js_eval_count=0)
[webgpu-doom-native] localStorage.setItem("webgpu-doom:controls:v1") (js_eval_count=0)
```

- Because `Document::IsScriptEnabled()` returns `false` on `about:webgpu-doom`, Gecko's HTML5 parser (`nsHtml5TreeBuilder::setScriptingEnabled(false)`) parses both canary `<script>` elements into the DOM (`parsed_script_tags=2`) without ever scheduling them through `ScriptLoader`.
- Defense in depth: `<meta http-equiv="Content-Security-Policy" content="default-src 'none'; script-src 'none'; ...">` plus a `MOZ_RELEASE_ASSERT` inside `ScriptLoader::EvaluateScriptElement()` abort immediately if any SpiderMonkey script evaluation were ever attempted on `about:webgpu-doom`.

### Web Browser Parity (Zero Regressions)

All standard web builds and test suites continue to pass with zero modifications to `src/`:

- `npm run typecheck` — PASS
- `npm run build` — PASS (unified ESM `dist/main.js` + lazy `dist/doom-webgpu.js` / `dist/doom-webgl2.js` bundles with zero cross-backend leakage)
- `npm test` — PASS (all unit test suites including `test:renderer-select` and `test:preferences`)
- `npm run demotrace` (`DEMO1`, `DEMO2`, `DEMO3`) — 0-byte diff vs base

---

## 4. Honest Boundaries & Future Follow-Ups

1. **SpiderMonkey compile-time vs. link-time pruning boundary**:
   - **Compile-time**: `ac_add_options --disable-jit` (`JS_CODEGEN_NONE=1`) strips all SpiderMonkey JIT backends (`Baseline`, `Warp`, `Ion`, `Wasm` JIT, `arm64/`, `vixl/` — verified `0` `vixl`/`MacroAssemblerARM64` symbols in `XUL`).
   - **Runtime**: On `about:webgpu-doom`, **0 JS scripts and 0 SpiderMonkey evaluations execute** (`js_eval_count=0`, enforced by `Document::IsScriptEnabled()==false`, CSP `script-src 'none'`, and `MOZ_RELEASE_ASSERT`).
   - **Link-time**: `libjs_static` (the SpiderMonkey interpreter & GC runtime) remains statically linked inside `XUL` because 604 core Gecko C++ files, generated WebIDL `*Binding.cpp`, `js/xpconnect`, and Firefox's ESM browser chrome UI (`browser/actors`, `toolkit/modules`) depend on `JS::*` symbols at link time. Removing `libjs_static` at link time would require an embedder shell replacing Firefox's XUL/ESM chrome (e.g., a stripped Servo/GeckoView-style C++ window host) and stubbing/excising WebIDL bindings across Gecko.
2. **Unified `index.html` Controls, Offline Shader Editor & HD/PBR Render Packs**:
   - Stage 3 runs the full unified single-entrypoint `index.html` (staged directly via `native/scripts/stage-about-html.mjs`) and `src/doom-webgpu.ts` natively with the classic **Retro** render pack (`doom1.wad` packaged offline into `chrome://global/content/webgpu-doom/doom1.wad`), including 3D gameplay, MRT G-buffer + all 32 WGSL post-process / per-object filters (`MattiasCRT`, `Matrix`, `DOF`, `Water PBR`, etc.), screen melt wipes, status bar, automap, native DOM Controls popover, Visual Crosshair, `localStorage`, SFX, and OPL2 music.
   - **WebGPU-only native build**: `native/doom/entry.ts` imports ONLY `src/doom-webgpu.ts` (enforced by a strict esbuild metafile assertion in `compile-porffor.mjs` forbidding any `src/webgl2/*` or `src/doom-webgl2.ts` files). Inside `about:webgpu-doom`, the `Renderer` selector displays `Auto (WebGPU)` and disables the `WebGL` option cleanly with zero reload errors.
   - **Offline live WGSL shader editor**: `compile-porffor.mjs` stubs CDN `import(CM_URL)` / `import(LINT_URL)` at native bundle time (blocked offline by `default-src 'none'; script-src 'none'`), so clicking `edit` falls back gracefully to the built-in offline `<textarea>` shader editor with zero CDN requests or runtime errors.
   - Optional external HD/PBR/Christmas texture packs (`texture/**/*.webp` / `bundles/*.bin`) are not packaged into `toolkit.jar` by default and would require adding native `createImageBitmap` / `imgITools` WebP decoding in `GeckoBridge.cpp` plus packaging those texture archives.
3. **macOS-first verification**:
   - The `mozconfig.template` and `compile-porffor.mjs` driver have been built and verified end-to-end on Apple Silicon macOS (`arm64`, `MacOSX27.2.sdk`, Metal WebGPU). Porting the build script to Linux/Windows only requires swapping the macOS SDK sysroot flag and Vulkan/DX12 Gecko `mozconfig` options.
