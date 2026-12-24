# Native Porffor + Gecko (Zero-JS) Engineering Blueprint

> **Status:** Stage 1 (Toolchain & Audit), Stage 2 (`about:webgpu-doom` native WebGPU triangle PoC, Card #59), and **Stage 3 (full unchanged `src/main.ts` WebGPU-DOOM running natively at `about:webgpu-doom` with `js_eval_count=0`, Card #60)** are **all complete & verified end-to-end on Apple Silicon macOS arm64**.
> **User & Developer Guide:** See [docs/native-porffor-gecko.md](native-porffor-gecko.md) for final Stage 3 build commands (`npm run build:native` / `npm run build:native:triangle`), verification proofs, and honest scope boundaries.

## 1. Executive Summary & Architectural Goal

This document specifies the verified build pipeline and engine architecture for running **WebGPU-DOOM's unchanged TypeScript codebase** as a 100% native ARM64 application linked directly against **Gecko's native C++ DOM and WebGPU (Metal/wgpu) subsystems**, bypassing JavaScript evaluation completely on `about:webgpu-doom`:

1. **Ahead-of-Time TS → C → Native ARM64 (Porffor `alpha-28`)**: WebGPU-DOOM's TypeScript (`src/main.ts` and all 123 non-WebGL2 `src/**/*.ts` modules) is bundled with `esbuild` (injecting lexical bindings for browser globals via `--inject`, with **zero edits** to `src/**/*.ts`), compiled directly to C via Porffor's IR → C backend (no Wasm, no interpreter, no JIT), and compiled into a static ARM64 archive (`libwebgpu_doom_porf.a`) using Mozilla's bootstrapped Clang 23.1.8.
2. **Custom `about:webgpu-doom` Zero-JS Mode in Gecko**: `about:webgpu-doom` is registered in `nsAboutRedirector` (loaded in a child content process so macOS WebGPU IPC via `CanvasManagerChild` → `WebGPUChild` → GPU process Metal works natively), parses HTML and stylesheets through Gecko's standard HTML5 parser (`nsHtml5Parser`) and CSS loader, **blocks all `<script>` execution unconditionally** (`Document::IsScriptEnabled() == false` + `script-src 'none'` CSP + `MOZ_RELEASE_ASSERT` guards), and invokes the statically linked C entry point `porf_embed_main` at **`ScriptLoader::DeferCheckpointReached()`** — the exact HTML5 lifecycle checkpoint where `<script type="module">` runs (DOM parsed, `readyState === "interactive"`, blocking stylesheets loaded, immediately before `DOMContentLoaded` and `load`).
3. **Minimal Zero-JS C/C++ Bridge (`dom/webgpu_doom/`)**: Porffor's inline C FFI (`Porffor.c`) calls opaque-handle C functions defined in `native/bridge/gecko_bridge.h`, implemented directly on top of Gecko's C++ `mozilla::dom::{Document, Element, HTMLCanvasElement}` and `mozilla::webgpu::{Instance, Adapter, Device, CanvasContext, Queue, CommandEncoder, RenderPassEncoder}` with **zero `JSContext*`, zero WebIDL JS wrappers, and zero SpiderMonkey `dom::Promise` objects**.
4. **Honest SpiderMonkey Pruning**: At compile time, `--disable-jit` (`JS_CODEGEN_NONE=1`) removes all SpiderMonkey JIT codegen (`arm64/` + `vixl/`, Baseline/Warp/Ion/Wasm-JIT). At runtime on `about:webgpu-doom`, **0 JS scripts and 0 SpiderMonkey evaluations execute** (enforced by release assertions and atomic telemetry). Full link-time removal of `libjs_static` from `XUL` is blocked by 604 core Gecko C++ files, generated WebIDL `*Binding.cpp`, `js/xpconnect`, and Firefox's ESM chrome UI (detailed in Section 6).

---

## 2. Local Environment, Disk Budget & Verified Toolchain Setup

All toolchains and upstream checkouts were installed and verified empirically on this host on 2026-12-22:

### 2.1 Host Hardware & OS

| Property | Measured Value |
| --- | --- |
| Architecture / CPU | Apple Silicon `arm64` (`ARM64_T6041`), **14 CPU cores** |
| RAM | **48 GiB** (`51,539,607,552` bytes) |
| OS | macOS `27.2.1` (`Darwin 27.2.0`, Build `26B131`) |
| Free Disk (after all Stage 1 installs) | **97 GiB** available on `/System/Volumes/Data` (460 GiB total) |
| Node / npm | Node `v25.8.2`, npm `11.11.1` |
| Python | Python `3.14.3` (natively supported by Firefox `./mach`: `MAX_PYTHON_VERSION_TO_CONSIDER = (3, 14)`) |

### 2.2 Installed Repositories & Toolchains

| Component | Path | Revision / Version | Disk Size |
| --- | --- | --- | --- |
| WebGPU-DOOM worktree | `/Users/peaj/src/WebGPU-DOOM-worktrees/feat-native-porffor-gecko` | Branch `feat/native-porffor-gecko` off `origin/fix/chainsaw-angle-lock` (`85e2945`) | — |
| Porffor upstream | `/Users/peaj/src/CanadaHonk+porffor` | `728a70c3` (`alpha-28`, Dec 14, 2026; 96.40% Test262) + `0001-embed-dylib-mode.patch` applied | `8.0 MB` |
| Gecko / Firefox upstream | `/Users/peaj/src/mozilla-firefox+firefox` | `502de44288` (`--depth=1 --single-branch` shallow clone, 2m50s) | `6.0 GB` |
| Configured Gecko objdir | `/Users/peaj/src/mozilla-firefox+firefox/obj-webgpu-doom` | Configured via `./mach configure` in **43.1s** | `107 MB` (pre-build; expect ~18–25 GB after `--disable-debug --disable-debug-symbols` build) |
| Rust toolchain (`rustup`) | `~/.cargo/bin/{rustc,cargo}` (`~/.rustup`) | `rustc 1.100.1`, `cargo 1.100.1` (`aarch64-apple-darwin`; Gecko min `1.95.0`) | `462 MB` |
| Mozilla bootstrapped tools | `~/.mozbuild` | Clang `23.1.8`, `ld64.lld`, `sccache`, `cbindgen`, `dump_syms`, `mozmake`, `node 24.22.3`, `sysroot-wasm32-wasi`, `onnxruntime` (`./mach bootstrap` 2m16s) | `2.7 GB` |

### 2.3 Critical macOS SDK / Linker Diagnosis (Solved)

During Stage 1 testing we hit and diagnosed a subtle macOS 27.2 SDK / linker interaction:

- `xcode-select -p` points to `/Applications/Xcode_26.2.app/Contents/Developer` (Apple Clang 17.0.0 / Xcode 26.2 `ld`), while `/Library/Developer/CommandLineTools/SDKs/MacOSX.sdk` points to **`MacOSX27.2.sdk`** whose `.tbd` files declare `arm64e.x1-macos`. Xcode 26.2's older `/usr/bin/ld` rejects `MacOSX27.2.sdk` with `tapi error: malformed file: unknown architecture arm64e.x1-macos`.
- Firefox's `build/moz.configure/toolchain.configure` enforces **`mac_sdk_min_version() = "27.2"`**.
- **Verified fix:**
  - For **Gecko builds** and **standalone Clang 23 links against `MacOSX27.2.sdk`**: use Mozilla's bootstrapped `~/.mozbuild/clang/bin/clang` (`23.1.8`) **with `-fuse-ld=lld`** (`lld` is auto-selected by `./mach configure`: `checking for target linker... lld`). Verified cleanly through `./mach configure` (43.1s) and native executable linkage.
  - For **system Apple Clang 17** standalone tests (without `lld`): pass `-isysroot /Library/Developer/CommandLineTools/SDKs/MacOSX26.5.sdk`.
  - Note: `/Applications/Xcode.app` (`Xcode 27.3` / Apple Clang 21.0.0) also exists on disk, but its license prompt has not been accepted interactively; Mozilla's bootstrapped Clang 23.1.8 + `lld` avoids touching `/Applications/Xcode.app` completely.

---

## 3. Porffor Native C/Object Compilation Spike & Exact C ABI

### 3.1 Architecture of Current Porffor (`alpha-28`)

Modern Porffor (`~/src/CanadaHonk+porffor`, tag `alpha-28`) is **no longer** a Wasm+wasm2c pipeline:

- It is a **direct JS/TS → IR → C** ahead-of-time compiler passing **96.40% of Test262** (51,482 / 53,404 tests), with zero external npm dependencies and full built-in builtins (`Promise`, `async`/`await` coroutines, `Map`, `Set`, `WeakMap`, `DataView`, all `TypedArray`s, `ArrayBuffer`, `JSON`, `RegExp`, `Date`, `Math`, `Error`, `class`, private fields, destructuring, closures).
- Running from source on Node 25.8.2 uses a 15-line ESM loader hook ([native/scripts/porffor-loader.mjs](../native/scripts/porffor-loader.mjs)) to supply `import ... with { type: 'text' }` (native in Node 26+).
- Invoking `compiler/index.js` directly with `{ runtimeImports: {}, runtimeGlobals: {} }` cleanly strips Porffor's default Node.js runtime (`libuv` + `ada-url` C++ dependency) so emitted C depends **only** on standard libc/libm and our explicit `Porffor.c` host declarations.
- **Split-unit compilation** (`Prefs.o = <dir>`): Porffor emits separate C translation units (`porf.h`, `porf_runtime.c`, `porf_builtins.c`, `porf_intl.c`, `porf_tz.c`, `porf_main.c`, `<bundle>.<hash>.c`), enabling parallel compilation across all 14 cores.

### 3.2 Measured Compilation & Parity Results (Stage 1 Empirical Proof)

| Benchmark / Test | Input Size | Porffor → C Time | Generated C Size | Clang ARM64 Compile Time | Output Size | Result |
| --- | --- | --- | --- | --- | --- | --- |
| Minimal TS (`hello.ts`) | 200 B | `154 ms` | `698 KB` | `<1 s` | `84 KB` | Prints `sum = 34` |
| Re-entrant C-host async/await (`reentrant-app.ts` + `host.c`) | 3.2 KB | `140 ms` | `676 KB` (4 split units) | `1.1 s` (Clang 23 + `lld`) | `0.47 MB` `.a` | Resolves `requestAdapter` → `requestDevice` across `await`, calls `host_draw_triangle` |
| **`DEMO1` full DOOM playsim (`porf-demotrace.ts`)** | `494.5 KB` | `604 ms` | `5.1 MB` | `30.7 s` (`-O2`) | native arm64 bin | **0-byte diff vs Node/V8 (`npm run demotrace -- DEMO1`) across all 5,026 tics / 25,013 `P_Random` draws in 0.25s user time!** |
| Full WebGPU-DOOM (`src/main.ts`, single TU) | `1.0 MB` | `1.4 s` | `13.2 MB` | `91.8 s` (`-O1`) | `6.6 MB` `.o` | Compiles cleanly with 0 errors |
| Full WebGPU-DOOM (`src/main.ts`, 6 split units, Clang 23 `-O2`) | `1.0 MB` | `1.2 s` | `12.6 MB` (7 files) | `41.7 s` (`-j14`) | `5.4 MB` `.a` | Compiles cleanly with 0 errors; 0 `_mh_execute_header` refs with `0001-embed-dylib-mode.patch` |
| Full Post-Process WebGPU-DOOM (`src/main-postprocess.ts`) | `1.2 MB` | `2.3 s` | `21.5 MB` | — | — | Compiles cleanly to C with 0 errors |

### 3.3 Exact Porffor C ABI & Memory Layout

Verified directly from `~/src/CanadaHonk+porffor/compiler/{types.js,render.js,codegen.js}` and `compiler/builtins/{typedarray.js,arraybuffer.ts,promise.ts}` and `runtime/node/c-helpers.js`:

1. **Value Representation (`jsval` & `jsbits`)**:
   - In C registers/locals: `typedef struct jsval { f64 val; u64 type; } jsval;` (16 bytes; on `aarch64`, functions use `#define PORF_CC __attribute__((swiftcall))` passing `val` in an FP register and `type` in a GP register).
   - In heap slots (arrays, objects, dynamic call `argv`): 64-bit NaN-boxed `typedef u64 jsbits;` with `JV_PATTERN = 0xFFF8000000000000ull`, type tag in bits `[50:43]` (`(b >> 43) & 0xFF`), 32-bit arena pointer payload in bits `[31:0]`. Helpers: `porf_box_num(f64)`, `porf_box(f64, i32)`, `porf_pack(jsval)`, `porf_unpack(jsbits)`, `porf_jv_type(jsval)`, `porf_jv_val(jsval)`, `porf_jv_ptr(jsval)`.
   - **Important specialization detail:** Porffor aggressively unboxes known numeric locals to plain C `f64` or `i32`. Inside `Porffor.c` blocks, use a C11 `_Generic` helper macro (`PORF_NUM(x)`) so inline C works seamlessly regardless of whether `${x}` was unboxed to `f64`/`i32`/`u32` or kept as `jsval`:
     ```c
     static inline f64 porf_num_f64(f64 v) { return v; }
     static inline f64 porf_num_i32(i32 v) { return (f64)v; }
     static inline f64 porf_num_u32(u32 v) { return (f64)v; }
     static inline f64 porf_num_jv(jsval v) { return porf_jv_val(v); }
     #define PORF_NUM(x) _Generic((x), jsval: porf_num_jv, i32: porf_num_i32, u32: porf_num_u32, default: porf_num_f64)(x)
     ```
2. **Linear Arena (`MEM`)**:
   - `u8* porf_mem` (`#define MEM porf_mem`), reserved as a 4 GiB virtual region (`PROT_NONE`, lazily committed on allocation), with 32-bit offsets (`PORF_HEAP_LIMIT = 2 GiB`).
   - All pointers stored inside `jsval.val` are 32-bit offsets relative to `MEM`.
3. **Strings**:
   - `TYPES.bytestring = 195` (`0xC3`, Latin-1/ASCII): `u32 len = *(u32*)(MEM + ptr); const u8* bytes = MEM + ptr + 4;`.
   - `TYPES.string = 67` (`0x43`, UTF-16LE): `u32 len = *(u32*)(MEM + ptr); const u16* units = (const u16*)(MEM + ptr + 4);`.
   - Construction from C: `porf_bstr_of(const char* buf, u32 len)` for ASCII/Latin-1, or UTF-8 decoder helper (`porf_node_str` pattern from `runtime/node/c-helpers.js`).
4. **ArrayBuffer & TypedArray Zero-Copy Layout** (verified via `porf-demotrace` reading 4.2 MB `doom1.wad`):
   - `ArrayBuffer`: `[+0: i32 byteLength (-1 if detached)] [+4: i32 flags] [+8: raw bytes...]`.
   - `TypedArray` (`Uint8Array`, `Int32Array`, `Float32Array`, etc.):
     - `[+0: i32 length]`
     - `[+4: u32 dataPtr = bufferOffset + 4 + byteOffset]` (points 4 bytes *before* data!)
     - `[+8: i32 byteOffset]`
     - `[+12: i32 fixedLength]`
     - Therefore, the exact C pointer to a TypedArray's raw bytes (honoring subarray `byteOffset`!) is:
       ```c
       uint8_t* ptr = MEM + *(u32*)(MEM + porf_jv_ptr(ta) + 4) + 4;
       ```
     - And for an `ArrayBuffer` directly (`porf_jv_type(v) == TYPES.arraybuffer`): `MEM + porf_jv_ptr(ab) + 8`, byte length `*(i32*)(MEM + porf_jv_ptr(ab))`.
     - Zero copies are needed to hand WebGPU vertex/uniform/texture buffers from Porffor directly into Gecko's `Queue::WriteBufferSpan` / `WriteTextureSpan`!
5. **Inline C FFI (`Porffor.c`) Rules**:
   - Top-level `Porffor.c\`...\`` emits into `rawHead` (declarations, `extern` prototypes, C helper functions).
   - Statement-level `Porffor.c\`... ${local} ...\`` interpolates direct local or global bindings only (not closure-captured env slots — verified during Stage 1). Always wrap host calls in tiny non-capturing helper functions (`cCreateElement(tag)`, `cRequestAdapter(cbId)`).
6. **Static Library / macOS `XUL` Dylib Linkage**:
   - Compile Porffor C units with `-DPORF_EMBED=1 -Dmain=porf_embed_main`.
   - Apply [native/porffor-patches/0001-embed-dylib-mode.patch](../native/porffor-patches/0001-embed-dylib-mode.patch) to `~/src/CanadaHonk+porffor/compiler/render.js`: under `#if defined(PORF_EMBED)`, `porf_data_file` returns `-1` instead of referencing Mach-O executable-only `_mh_execute_header`, causing `porf_data_init()` to cleanly `memcpy` static data into `MEM` inside `XUL` (`MH_DYLIB`). Verified: **0 `_mh_execute_header` references** in `libwebgpu_doom_porf.a`.
7. **GC-Safe Re-Entrant Async & Event Callback Dispatch (Empirically Proven)**:
   - Porffor's GC conservatively scans the C stack from current `&anchor` up to `porf_c_stack_top` (`compiler/render.js:3908–3911`).
   - When Gecko invokes Porffor re-entrantly from the main-thread event loop (`WebGPUChild` IPC completion, `nsARefreshObserver` rAF, `nsIDOMEventListener`, `setTimeout`, `fetch`):
     1. Register a single Porffor dispatcher function at init via `porf_gc_native_root_add(fn.val, (i32)fn.type)`.
     2. Keep pending Promise resolvers / event listeners in a Porffor `Map<number, Function>` so Porffor's GC traces all live closures automatically.
     3. Inside `porf_gecko_dispatch(...)`: save `prev_top = porf_c_stack_top`, set `porf_c_stack_top = (void*)&anchor` for the active callback frame, invoke `porf_call_dynamic(g_dispatch_fn, ...)`, run `__Porffor_promise_runReactions(); __Porffor_promise_runJobs();` inside the Porffor dispatcher, and restore `porf_c_stack_top = prev_top`.
8. **Zero-Edit Global Binding (`esbuild --inject`)**:
   - Note: In Porffor AOT ESM mode, dynamically assigning `globalThis.document = ...` does **not** bind undeclared free identifiers in sibling modules (tested and confirmed in Stage 1).
   - **Verified solution:** Pass `--inject:native/runtime/gecko-globals.ts` to `esbuild`. `esbuild` binds every free browser global (`document`, `window`, `navigator`, `fetch`, `performance`, `requestAnimationFrame`, `localStorage`, `AudioContext`, `GPUBufferUsage`, `GPUTextureUsage`, `GPUShaderStage`, `Stats`, etc.) directly to static lexical exports of `gecko-globals.ts` without modifying a single byte of `src/**/*.ts` and without shadowing local parameters/variables.

---

## 4. WebGPU-DOOM TypeScript Compatibility Audit (All 123 Non-WebGL2 Modules)

Audited across all 123 non-WebGL2 TypeScript source files (`src/**/*.ts`, excluding `src/webgl2/`):

### 4.1 Language & Standard Library Matrix

| Feature Used in WebGPU-DOOM | Where Used | Porffor `alpha-28` Status | Notes |
| --- | --- | --- | --- |
| ES2022 syntax (`class`, private fields, optional chaining, `??`, spread, destructuring, template literals) | All 123 `src/**/*.ts` | **PASS (verified)** | Bundled `src/main.ts` + `src/main-postprocess.ts` compile cleanly to C & ARM64 `.a` |
| Fixed-point & bitwise math (`\| 0`, `>>> 0`, `Math.imul`, `Math.hypot`, `Math.atan2`, `Math.sin`) | `m_fixed.ts`, `p_*.ts`, `tables.ts`, `sound.ts` | **PASS (bit-exact)** | 0-byte diff across 5,026 tics of `DEMO1` |
| `ArrayBuffer`, `DataView`, `Uint8Array`, `Int8Array`, `Uint16Array`, `Int16Array`, `Uint32Array`, `Int32Array`, `Float32Array`, `Float64Array` | `wad.ts`, `level.ts`, `tables.ts`, `opl3.ts`, `webgpu/backend.ts` | **PASS (verified)** | Zero-copy C byte pointer via `MEM + *(u32*)(MEM + ptr + 4) + 4` |
| `Map`, `Set`, `WeakMap` | `level.ts`, `p_mobj.ts`, `info.ts`, `hud2d.ts`, `webgpu/backend.ts` | **PASS (verified)** | Exercised in `DEMO1` parity run |
| `async` / `await`, `new Promise`, `Promise.all`, `Promise.resolve` | `main.ts`, `game.ts`, `webgpu/backend.ts`, `upscaled.ts`, `pbr.ts`, `asset-fetch.ts` | **PASS (verified)** | Proven with re-entrant C-host async/await spike |
| `JSON.parse` / `JSON.stringify`, `RegExp`, `Date.now` / `Date.parse` | `p_saveg.ts`, `preferences.ts`, `sound.ts`, `asset-fetch.ts` | **PASS (built-in)** | Built into Porffor stdlib |
| `eval()` / `new Function()` / `Proxy` / `BigInt` | **NONE (0 occurrences)** | N/A | Zero dynamic eval anywhere in WebGPU-DOOM |
| `import.meta.url` | `src/sound.ts:430` (AudioWorklet URL) | **esbuild handles** | Resolves safely; `AudioWorklet` intercepted natively in Stage 3 |

### 4.2 Browser, DOM, WebGPU & Audio Surface Required by Bridge

| Category | Exact APIs Used in `src/**/*.ts` | Stage 2 (Triangle) | Stage 3 (Full DOOM) | Gecko Native C++ Implementation |
| --- | --- | --- | --- | --- |
| **Document (11)** | `createElement`, `body.appendChild`, `querySelector`, `getElementById`, `body.innerHTML`, `body.classList`, `addEventListener`, `hidden`, `activeElement`, `pointerLockElement`, `exitPointerLock` | `createElement`, `body.appendChild` | All 11 | Direct calls to `Document::{CreateElement, GetBody, GetElementById, QuerySelector, Hidden, GetActiveElement, GetPointerLockElement, ExitPointerLock}` + `nsINode::AppendChildTo` |
| **Element / Canvas** | `width`, `height`, `clientWidth`, `clientHeight`, `getContext('webgpu')`, `getContext('2d')`, `style`, `classList`, `dataset`, `textContent`, `innerHTML`, `setAttribute`, `getAttribute`, `removeAttribute`, `appendChild`, `removeChild`, `replaceChildren`, `insertBefore`, `remove`, `focus`, `blur`, `closest`, `contains`, `getBoundingClientRect`, `requestPointerLock`, `value`, `checked`, `disabled`, `addEventListener`/`removeEventListener` | `canvas.width/height`, `canvas.getContext('webgpu')` | Full subset | `HTMLCanvasElement::{SetWidth, SetHeight, GetContext(u"webgpu"_ns, ...)}`, `Element` / `nsGenericHTMLElement` C++ methods, `nsIDOMEventListener` |
| **Window (7+)** | `window` (`=== globalThis`), `devicePixelRatio`, `addEventListener`, `dispatchEvent`, `requestAnimationFrame`, `cancelAnimationFrame`, `setTimeout`, `clearTimeout`, `performance.now()`, `location.search`/`.href`, `history.replaceState`, `localStorage`, `window.__dev`, `window.__game`, **`window.Stats`** (`src/game.ts:86` top-level `new Stats()`) | `requestAnimationFrame`, `performance.now`, `devicePixelRatio` | All (including `Stats` shim or Porffor-compiled `stats.module.js`) | `nsGlobalWindowInner::GetDevicePixelRatio`, `nsRefreshDriver::AddRefreshObserver`, `nsITimer`, `TimeStamp::Now()`, Gecko `Storage` / file-backed KV |
| **Navigator (4)** | `navigator.gpu` (`requestAdapter`, `getPreferredCanvasFormat`), `navigator.clipboard.writeText` | `navigator.gpu.*` | All 4 | `mozilla::webgpu::Instance` native C++ path (Section 5.3) |
| **WebGPU (46)** | `GPU`, `GPUAdapter` (`limits`, `requestDevice`), `GPUDevice` (`limits`, `lost`, `addEventListener('uncapturederror')`, `queue`, `createBuffer`, `createTexture`, `createSampler`, `createShaderModule`, `createBindGroupLayout`, `createPipelineLayout`, `createBindGroup`, `createRenderPipeline`, `createCommandEncoder`, `pushErrorScope`/`popErrorScope`), `GPUCanvasContext` (`configure`, `getCurrentTexture`), `GPUQueue` (`writeBuffer`, `writeTexture`, `copyExternalImageToTexture`, `submit`), `GPUCommandEncoder` (`beginRenderPass`, `copyTextureToTexture`, `finish`), `GPURenderPassEncoder` (`setPipeline`, `setBindGroup`, `setVertexBuffer`, `setViewport`, `setScissorRect`, `draw`, `end`), `GPUBuffer.destroy`, `GPUTexture.{createView,destroy}`, `GPUBufferUsage`, `GPUTextureUsage`, `GPUShaderStage`, `GPUMapMode` | Core triangle subset (`requestAdapter`, `requestDevice`, `configure`, `getCurrentTexture`, `createShaderModule`, `createRenderPipeline`, `createCommandEncoder`, `beginRenderPass`, `setPipeline`, `draw`, `end`, `finish`, `submit`) | All 46 | Direct C++ `mozilla::webgpu::*` calls + 4 tiny native C++ helper overloads (Section 5.3) |
| **Fetch / Assets** | `fetch(url)` (`./doom1.wad`, `./texture/**`), `Response.{ok, status, headers, arrayBuffer, json, text}`, `URL`, `URLSearchParams`, `TextDecoder`, `TextEncoder`, `atob`, `btoa`, `Blob` | Not needed | Full subset | Native Gecko `NS_NewChannel` / local asset root (`about:webgpu-doom` base dir) — runs offline with zero HTTP server |
| **Audio & OPL Music** | `AudioContext` (`createGain`, `createBuffer`, `createBufferSource`, `createStereoPanner`, `destination`, `resume`, `suspend`, `state`), `audioWorklet.addModule` + `AudioWorkletNode('music-processor')` (`src/sound.ts:431`, `src/music-worklet.ts`) | Not needed | Full SFX + OPL music | **Critical finding:** Gecko's standard `AudioWorklet` runs in SpiderMonkey! Instead, bind SFX directly to C++ `mozilla::dom::AudioContext` (`CreateGain`, `CreateBuffer`, `CreateBufferSource`, `CreateStereoPanner`, `Destination()` — all `JSContext*`-free in `dom/media/webaudio/AudioContext.h`) and drive the Porffor-compiled `MusicPlayer` (`src/music.ts` + `src/opl3.ts`) directly on a native audio pull callback / buffer queue with **zero JS worklet**! |
| **2D Canvas & Image Decoding** | `createImageBitmap`, 2D Canvas (`drawImage`, `fillRect`, `clearRect`, `getImageData`, `putImageData`, `fillText`, `measureText`) — used by upscaled/PBR atlas packing (`upscaled.ts`, `pbr.ts`, `ppchannels.ts`) & Christmas banner (`christmas-greeting.ts`) | Not needed | Optional/Full render packs | Core WAD DOOM runs without needing `createImageBitmap`; for HD/PBR/Christmas packs, bind to Gecko `CanvasRenderingContext2D` + `imgTools` / `gfx::SourceSurface` and feed `copyExternalImageToTexture` directly via `Queue::WriteTextureSpan` |

---

## 5. Gecko Native DOM + WebGPU + `about:webgpu-doom` Architecture

All file paths and line numbers below were verified directly in `/Users/peaj/src/mozilla-firefox+firefox` (commit `502de44288`).

### 5.1 `about:webgpu-doom` Registration & Process Selection

1. **Why child process is mandatory on macOS:**
   In `modules/libpref/init/StaticPrefList.yaml:6396–6413`:
   - `dom.webgpu.enabled` defaults to **`true`** on `XP_MACOSX && MOZ_AARCH64` (even in non-Nightly builds!).
   - `dom.webgpu.allow-in-parent` defaults to **`false`** on `XP_MACOSX` (WebGPU runs in the GPU process and content communicates via `CanvasManagerChild::Get()->GetWebGPUChild()`).
   - Therefore `about:webgpu-doom` **MUST** set `nsIAboutModule::URI_MUST_LOAD_IN_CHILD` so it runs in a child content process with full Metal-backed WebGPU IPC.
2. **Exact registration files:**
   - `docshell/base/nsAboutRedirector.cpp` (`kRedirMap`, line 94+):
     ```cpp
     {"webgpu-doom", "chrome://global/content/webgpu-doom/index.html",
      nsIAboutModule::URI_SAFE_FOR_UNTRUSTED_CONTENT |
          nsIAboutModule::URI_MUST_LOAD_IN_CHILD |
          nsIAboutModule::URI_CAN_LOAD_IN_PRIVILEGEDABOUT_PROCESS},
     ```
     Notice **`ALLOW_SCRIPT` is intentionally OMITTED**.
   - `docshell/build/components.conf` (`about_pages` list, line 5+): append `'webgpu-doom'`.
   - `toolkit/content/jar.mn`: package `content/global/webgpu-doom/index.html` and `style.css`.
   - **CSP defense-in-depth (`dom/security/nsContentSecurityUtils.cpp`):** Include `<meta http-equiv="Content-Security-Policy" content="default-src 'self'; script-src 'none'; style-src 'self' 'unsafe-inline'">` in `index.html` (passes `AssertAboutPageHasCSP` and enforces `script-src 'none'` at the CSP layer too).

### 5.2 Exact `<script type="module">` Lifecycle Timing & Total JS Suppression

1. **Zero-JS Document Mode Flag (`dom/base/Document.h`, `dom/base/Document.cpp`):**
   - Add `bool mIsNativeWebGPUDoomMode = false;` and `bool IsNativeWebGPUDoomMode() const` on `mozilla::dom::Document`.
   - In `Document::StartDocumentLoad` (`dom/base/Document.cpp:3759`), detect `about:webgpu-doom` (via `aChannel->GetOriginalURI` / `mDocumentURI`) and set `mIsNativeWebGPUDoomMode = true`.
2. **Blocking 100% of `<script>` & SpiderMonkey Execution on `about:webgpu-doom`:**
   - `Document::IsScriptEnabled()` (`dom/base/Document.cpp:12308`):
     ```cpp
     if (mIsNativeWebGPUDoomMode) {
       return false;
     }
     ```
   - `ScriptLoader::ProcessScriptElement` (`dom/script/ScriptLoader.cpp:1507`) and `ScriptLoader::PreloadURI` (`dom/script/ScriptLoader.cpp:5742`) already check `if (!mEnabled || !mDocument->IsScriptEnabled()) return false;` — so every `<script>` and `<script type="module">` tag in HTML is ignored without even preloading or compiling!
   - **Runtime Zero-JS Proof Instrumentation:** Add `std::atomic<uint64_t> gAboutWebGPUDoomJSEvalCount{0}` plus `MOZ_RELEASE_ASSERT(!mDocument->IsNativeWebGPUDoomMode())` inside `ScriptLoader::EvaluateScriptElement` (`dom/script/ScriptLoader.cpp:3642`) and `ExecuteCompiledScript` (`dom/script/ScriptLoader.cpp:3628`). Expose `gd_get_js_eval_count()` to `gecko_bridge.h` and log it on startup & every frame check to prove `js_eval_count == 0`.
3. **Exact `<script type="module">` Entry Point Hook (`dom/script/ScriptLoader.cpp:5714`):**
   - Verified call chain in Gecko:
     1. `nsHtml5TreeOpExecutor::DidBuildModel(bool aTerminated)` (`parser/html/nsHtml5TreeOpExecutor.cpp:242`) finishes HTML5 tree construction and calls `DidBuildModelImpl(terminated)` (line 261).
     2. `nsContentSink::DidBuildModelImpl` (`dom/base/nsContentSink.cpp:663`) sets `mDocument->SetReadyStateInternal(Document::READYSTATE_INTERACTIVE)` (line 667), calls `scriptLoader->ParsingComplete(aTerminated)` (line 670), and if `!mPendingSheetCount` calls **`scriptLoader->DeferCheckpointReached()`** (line 672).
     3. If blocking `<link rel="stylesheet">` sheets (like `style.css`) are still loading, `nsContentSink::StyleSheetLoaded` (`dom/base/nsContentSink.cpp:161`) decrements `mPendingSheetCount` and once `loadedAllSheets && mDocument->GetReadyStateEnum() >= Document::READYSTATE_INTERACTIVE`, calls **`scriptLoader->DeferCheckpointReached()`** (line 192).
     4. Immediately after, `Document::EndLoad` (`dom/base/Document.cpp:9099`) unblocks and dispatches `DOMContentLoaded` (`Document::DispatchContentLoadedEvents`, line 8953) and then `load`.
   - Hook directly inside `ScriptLoader::DeferCheckpointReached()` (`dom/script/ScriptLoader.cpp:5714`):
     ```cpp
     void ScriptLoader::DeferCheckpointReached() {
       if (mDeferEnabled) {
         mDeferCheckpointReached = true;
       }
       mDeferEnabled = false;
       if (mDocument && mDocument->IsNativeWebGPUDoomMode()) {
         MOZ_RELEASE_ASSERT(mDeferRequests.isEmpty());
         mozilla::webgpu_doom::LaunchNativeApp(mDocument);
         return;
       }
       ProcessPendingRequests();
     }
     ```
   - This fires at the **exact** `<script type="module">` moment: DOM tree complete, `document.readyState === "interactive"`, `style.css` loaded, layout ready, 0 JS scripts executed, before `DOMContentLoaded` and `load`.

### 5.3 Direct Native C++ DOM & WebGPU Entry Points (Zero `JSContext*`)

Audit of Gecko's actual C++ headers confirms that **almost the entire DOM + WebGPU API surface is already callable from C++ with zero `JSContext*`:**

#### Already `JSContext*`-Free in Gecko:
- **DOM (`dom/base/Document.h`, `dom/html/HTMLCanvasElement.h`):**
  - `Document::CreateElement(const nsAString&, const ElementCreationOptionsOrString&, CallerType, ErrorResult&)` (`Document.h:3703`)
  - `Document::GetBody()` (`Document.h:1796`), `GetElementById`, `QuerySelector`, `ExitPointerLock()` (`Document.h:3927`)
  - `nsINode::AppendChildTo(nsIContent*, bool, ErrorResult&)`
  - `HTMLCanvasElement::Width()`, `Height()`, `SetWidth(uint32_t, ErrorResult&)`, `SetHeight(uint32_t, ErrorResult&)` (`HTMLCanvasElement.h:130–139`)
  - **`HTMLCanvasElement::GetContext(const nsAString& aContextId, nsISupports** aContext)`** (`HTMLCanvasElement.h:310`, implemented at `HTMLCanvasElement.cpp:1300` passing `aCx = nullptr, JS::NullHandleValue`!) — directly instantiates and binds `mozilla::webgpu::CanvasContext` to the canvas and WebRender compositor with **zero `JSContext*`**!
- **WebGPU (`dom/webgpu/{CanvasContext,Device,CommandEncoder,RenderPassEncoder,Queue}.h`):**
  - `CanvasContext::Configure(const dom::GPUCanvasConfiguration&, ErrorResult&)`, `Unconfigure()`, `GetCurrentTexture(ErrorResult&)` (`CanvasContext.h:93–97`)
  - `Device::CreateBuffer`, `CreateTexture`, `CreateSampler`, `CreateShaderModule`, `CreateBindGroupLayout`, `CreatePipelineLayout`, `CreateBindGroup`, `CreateRenderPipeline`, `CreateCommandEncoder`, `GetQueue()`, `Limits()`, `Destroy()`, `PushErrorScope` (`Device.h:137–193`) — **zero `JSContext*`**!
  - `CommandEncoder::BeginRenderPass`, `CopyTextureToTexture`, `Finish` (`CommandEncoder.h:94–112`) — **zero `JSContext*`**!
  - `RenderPassEncoder::SetPipeline`, `SetBindGroup(slot, bg, Sequence<uint32_t>, rv)`, `SetVertexBuffer`, `SetViewport`, `SetScissorRect`, `Draw`, `End` (`RenderPassEncoder.h:65–104`) — **zero `JSContext*`**!
  - `Queue::Submit(const Sequence<OwningNonNull<CommandBuffer>>&)` (`Queue.h:45`) — **zero `JSContext*`**!

#### Exact 4 Minimal Native C++ Additions Needed in Gecko (Eliminating Every Hidden SpiderMonkey Touch):
1. **`Instance::CreateNative` + `Instance::RequestAdapterNative`** (`dom/webgpu/Instance.{h,cpp}`):
   - *Caught during audit:* `Instance::Instance(nsIGlobalObject*)` (`Instance.cpp:70–97`) calls `mWgslLanguageFeatures->Add(feature, rv)` which invokes `WGSLLanguageFeatures_Binding::SetlikeHelpers::Add` (JS wrapper!). And `Instance::RequestAdapter` allocates a `dom::Promise` and uses `AutoJSAPI`.
   - *Fix:* Add a native constructor path (skipping `WGSLLanguageFeatures` JS setlike population) and `RequestAdapterNative(options, std::function<void(RefPtr<Adapter>)>)` that calls `CanvasManagerChild::Get()->GetWebGPUChild()` + `ffi::wgpu_client_request_adapter(...)` directly.
2. **`Adapter::RequestDeviceNative` + `WebGPUChild` native callback slots** (`dom/webgpu/Adapter.{h,cpp}`, `dom/webgpu/ipc/WebGPUChild.{h,cpp}`):
   - Add an optional `std::function<void(RefPtr<Adapter>)>` on `PendingRequestAdapterPromise` and `std::function<void(RefPtr<Device>)>` on `PendingRequestDevicePromise` (`WebGPUChild.h:42–58`).
   - In `wgpu_child_resolve_request_adapter_promise` (`WebGPUChild.cpp:68`) and `wgpu_child_resolve_request_device_promise` (`WebGPUChild.cpp:86`), when the native callback is set, invoke it directly with the new `RefPtr<Adapter>` / `RefPtr<Device>` (`aLostPromise = nullptr` in `Device`) instead of calling `promise::MaybeResolve`!
3. **`Queue::WriteBufferSpan` & `Queue::WriteTextureSpan`** (`dom/webgpu/Queue.{h,cpp}`):
   - Lift the existing `Span<const uint8_t>` upload lambdas (`Queue.cpp:162–245`) into public C++ methods taking `Span<const uint8_t>` directly, bypassing `dom::LargeAllowSharedBufferSource` / `ProcessTypedArraysFixed` (which expects a SpiderMonkey TypedArray JSObject).
4. **Native rAF + DOM EventListener Adapters** (`dom/webgpu_doom/GeckoBridge.cpp`):
   - Implement `requestAnimationFrame` via a C++ `nsARefreshObserver` registered with `nsRefreshDriver::AddRefreshObserver` (`layout/base/nsRefreshDriver.h:100`) — zero WebIDL `FrameRequestCallback` JS wrapper!
   - Implement `addEventListener` via a C++ `nsIDOMEventListener` subclass attached via `EventTarget::GetOrCreateListenerManager()->AddEventListenerByType(...)` — zero JS event listener object!

### 5.4 Static Linkage into Gecko (`XUL` Framework)

- Create `dom/webgpu_doom/` inside Gecko with `moz.build`:
  - `FINAL_LIBRARY = "xul"` (links straight into `XUL` via `toolkit/library/moz.build` — no extra dynamic library!).
  - `UNIFIED_SOURCES += ["GeckoBridge.cpp", "NativeWebGPUDoom.cpp"]`
  - Link the Porffor-compiled archive `libwebgpu_doom_porf.a` (or compile the 6 Porffor split C units directly via `SOURCES += [...]` + `DEFINES["PORF_EMBED"] = 1` + `DEFINES["main"] = "porf_embed_main"` so `./mach build` tracks incremental rebuilds automatically!).
  - Register `dom/webgpu_doom` in `dom/moz.build`.

---

## 6. SpiderMonkey JS Engine Pruning Analysis (Honest, Concrete Audit)

We audited `moz.configure`, `js/moz.configure`, `js/src/moz.build`, `js/src/jit/moz.build`, `toolkit/library/moz.build`, and Gecko's C++ source tree to separate what is achievable cleanly today from what is structurally coupled at link time.

### Tier 1 — Runtime Zero-JS Execution on `about:webgpu-doom` (**100% Achievable & Enforced**)
- `Document::IsNativeWebGPUDoomMode()` forces `Document::IsScriptEnabled() == false`.
- HTML `<meta http-equiv="Content-Security-Policy" content="... script-src 'none'">` provides second-layer enforcement.
- `MOZ_RELEASE_ASSERT(!mDocument->IsNativeWebGPUDoomMode())` inside `ScriptLoader::EvaluateScriptElement` & `ExecuteCompiledScript`, plus an atomic counter `gAboutWebGPUDoomJSEvalCount` verified to be **`0`** at launch and throughout gameplay.
- Zero `JSContext*`, zero `AutoJSAPI`, zero `dom::Promise`, zero `WrapObject()` calls in the entire `dom/webgpu_doom/` bridge.
- `AudioWorklet` bypassed completely by running Porffor-compiled `MusicPlayer` natively.

### Tier 2 — Compile-Time SpiderMonkey Subsystem Pruning (**Verified via `./mach configure`**)
- `ac_add_options --disable-jit` in [native/mozconfig.template](../native/mozconfig.template) sets **`JS_CODEGEN_NONE=1`** (confirmed in `obj-webgpu-doom/config.status`!).
- Under `JS_CODEGEN_NONE=1`, `js/src/jit/moz.build:115–198` replaces all 25 ARM64/VIXL JIT compiler & assembler sources (`arm64/*`, `arm64/vixl/*`) with a single stub (`none/Trampoline-none.cpp`) and disables Baseline, Warp, IonMonkey, and Wasm JIT native code generation completely.
- Combined with `--disable-tests`, `--disable-debug`, `--disable-debug-symbols`, `--disable-crashreporter`, `--disable-updater`, `--disable-webspeech`, `--disable-jxl`, `--disable-parental-controls`, `--disable-accessibility`, `--disable-necko-wifi`, `--disable-webrtc`, and `-Wl,-dead_strip` (`--enable-optimize`), this produces the smallest, fastest-building Gecko configuration supported by `moz.configure`.
- Note: `--without-intl-api` was tested in `js/moz.configure:1313` and explicitly errors (`die("--without-intl-api is not supported")`), and `--disable-geckoprofiler` no longer exists; both are excluded from `mozconfig.template`.

### Tier 3 — Link-Time Removal of `libjs_static` from `XUL` (**Honest Architectural Boundary**)
- `toolkit/library/moz.build:148` unconditionally links `USE_LIBS += ["js"]` into `XUL` (`libxul`).
- Direct `#include "jsapi.h"` / `"js/..."` census across Gecko's C++ core:
  - `dom/`: **528** C++ files (plus hundreds of build-time generated WebIDL `*Binding.cpp` files in `dom/bindings/`)
  - `layout/`: **42** C++ files
  - `xpcom/`: **28** C++ files (`CycleCollectedJSRuntime`, `CycleCollectedJSContext`, GC/CC tracing)
  - `gfx/`: **5** C++ files
  - `docshell/`: **1** C++ file
  - **Total: 604 core C++ source files** (excluding `js/xpconnect/`, `caps/`, `security/`, and `browser/`).
- Furthermore, `--enable-application` (`build/moz.configure/init.configure:387`) has **no pure-C++ desktop Gecko embedding target**; the desktop `browser` application initializes its Cocoa `NSWindow`, `<browser>` tab, and `about:` navigation via XUL/ESM chrome scripts (`BrowserGlue.sys.mjs`, `browser.xhtml`), which execute on SpiderMonkey's bytecode interpreter (with JIT stripped via `--disable-jit`).
- **Conclusion:** Stripping `libjs_static` 100% at link time would require building a brand-new standalone Cocoa/C++ Gecko embedder plus stubbing 604+ Gecko C++ files, `CycleCollectedJSRuntime`, and WebIDL bindings — far beyond minimal glue. Therefore Stages 2 & 3 ship the **maximally pruned `--disable-jit` (`JS_CODEGEN_NONE=1`) Gecko binary** with **100% hard-enforced Zero-JS execution on `about:webgpu-doom`** (0 scripts, 0 SpiderMonkey evaluations, 0 WebIDL JS wrappers).

---

## 7. Stage 2 & Stage 3 Execution Blueprint

### Stage 2 (Card #59) — `about:webgpu-doom` Native WebGPU Triangle PoC (**VERIFIED**)
1. **Unchanged browser-style TS triangle app** ([native/triangle/main.ts](../native/triangle/main.ts)):
   - Verified with strict `tsc --noEmit`, verified in normal browser `<script type="module">` mode (`http://127.0.0.1`), and compiled AOT via Porffor (`97 ms`) + Clang 23 (`1.3 s`) into a `0.56 MB` ARM64 static archive (`libwebgpu_doom_porf.a`) with 0 `_mh_execute_header` references.
2. **Porffor zero-JS runtime shim** ([native/runtime/gecko-globals.ts](../native/runtime/gecko-globals.ts)):
   - Injected via `esbuild --inject` with zero edits to `main.ts`; implements `document`, `navigator.gpu`, `window`, `console`, `performance`, `requestAnimationFrame`, `setTimeout`, and WebGPU handle wrappers over [native/bridge/gecko_bridge.h](../native/bridge/gecko_bridge.h) plus GC-safe `porf_gecko_dispatch`.
3. **Exported Gecko patches (`native/gecko-patches/`, verified clean via `git apply --check --reverse`):**
   - `0001-about-webgpu-doom-zero-js-mode.patch`: Registers `about:webgpu-doom` (no `ALLOW_SCRIPT`, child `privilegedabout` process), CSP `default-src 'none'; script-src 'none'; style-src chrome:; object-src 'none'`, 2 canary `<script>` / `<script type="module">` traps in `toolkit/content/webgpu-doom/index.html`, `Document::IsNativeWebGPUDoomMode()` (`IsScriptEnabled() == false`), `ScriptLoader::DeferCheckpointReached()` native launch hook + `MOZ_RELEASE_ASSERT` zero-JS guard, AND a critical layout fix in **`layout/base/nsCSSFrameConstructor.cpp:3688`** (`if (!doc->IsScriptEnabled() && !doc->IsNativeWebGPUDoomMode())`) — without this fix, Gecko refuses to construct `NS_NewHTMLCanvasFrame` when scripting is disabled!
   - `0002-webgpu-native-cpp-entrypoints.patch`: Adds `SupportedFeatures::AddNative`, `Instance::CreateNative` / `RequestAdapterNative`, `Adapter(..., aNative)` / `RequestDeviceNative`, `Device::CreateShaderModuleNative` / `IsNative()` / null-safe `mLostPromise`, `WebGPUChild` native callback dispatch & native error logging (zero `AutoJSAPI`), and `Queue::WriteBufferSpan` / `WriteTextureSpan`.
   - `0003-dom-webgpu-doom-bridge.patch`: Adds `dom/webgpu_doom/{moz.build,gecko_bridge.h,NativeWebGPUDoom.{h,cpp},GeckoBridge.cpp}` and links `dom/webgpu_doom/libwebgpu_doom_porf.a` statically into `XUL` (`toolkit/library/moz.build`).
4. **End-to-End Verification (`./native/build-gecko.sh --target triangle` + `node native/scripts/verify-gecko-triangle.mjs`):**
   - Full build completed cleanly (`obj-webgpu-doom` = `4.0 GB`, `XUL` = `211 MB` ARM64 Mach-O dylib with `_porf_embed_main` / `_porf_gecko_dispatch` / `_gd_wgpu_pass_draw` statically linked, **0** `vixl`/`MacroAssemblerARM64` JIT symbols under `JS_CODEGEN_NONE=1`, incremental relink ~`15 s`).
   - Live GUI launch at `about:webgpu-doom` verified: `readyState=interactive` at `ScriptLoader::DeferCheckpointReached()`, `parsed_script_tags=2`, `js_eval_count=0`, `canary="JS_CANARY_UNTOUCHED"`, Metal `bgra8unorm` 640×480 WebGPU RGB triangle rendered and verified pixel-identical to the standard browser run across 120+ rAF frames.

### Stage 3 (Card #60) — Full Native WebGPU-DOOM
1. Extend `native/runtime/gecko-globals.ts` and `dom/webgpu_doom/GeckoBridge.cpp` to cover the remaining APIs from Section 4.2:
   - Full WebGPU descriptor translation (textures, samplers, bind group layouts, bind groups, vertex buffer layouts, depth-stencil, blend states, `writeTexture`, `copyTextureToTexture`, `setViewport`, `setScissorRect`).
   - Native DOM controls & toolbar (`querySelector`, `getElementById`, `classList`, `style`, `dataset`, `textContent`, `innerHTML`, `addEventListener`, `getBoundingClientRect`, pointer lock).
   - Frame loop (`nsARefreshObserver` rAF, `performance.now`, `setTimeout`/`clearTimeout`).
   - Local offline `fetch` (`doom1.wad` + `texture/**`), `localStorage`, and `Stats` shim.
   - Native `AudioContext` SFX + direct Porffor-compiled `MusicPlayer` OPL2/OPL3 synth (bypassing SpiderMonkey `AudioWorklet`).
2. Add `npm run build:native` / `npm run build:native:triangle`, verify full gameplay on `about:webgpu-doom`, verify all existing web tests (`npm run typecheck`, `npm run build`, `npm test`, `npm run demotrace`, `npm run test:visual`), capture video + screenshots, and open the upstream PR via `/tmp/webgpu-doom-submit-pr.mjs`.
