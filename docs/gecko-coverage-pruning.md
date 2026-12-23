# Gecko Coverage-Guided Binary Pruning (Stage 1 Report & Stage 2 Blueprint)

This document records the complete **Stage 1** instrumentation, multi-process runtime coverage collection, byte-cost profiling, and verified LLVM 23 clipping proof for shrinking the native Porffor + Gecko `about:webgpu-doom` macOS ARM64 app (`Nightly.app`, **424 MiB** baseline) down toward the smallest self-contained runtime footprint.

---

## Executive Summary

Running our expanded 9-phase + warm + standalone native `about:webgpu-doom` coverage suite against a cross-language instrumented Gecko build (`obj-webgpu-doom-cov`, Clang 23.1.8 + `rustc 1.100.1` LLVM IR PGO with `-disable-preinline`) captured **236 non-empty `.profraw` profiles across 36 distinct processes** (parent, content, GPU, utility, cold/warm, and standalone launch) with **0 `LLVM Profile Error` lines**, **0 JS evaluations**, and full runtime `DYLD_PRINT_LIBRARIES=1` + syscall file-open (`open`/`openat`/`fopen`/`dlopen`) tracing.

| Dimension | Baseline (`obj-webgpu-doom`) | Executed / Used at Runtime | Confirmed 0-Coverage / Unused | Share Removable |
| --- | ---: | ---: | ---: | ---: |
| **Total `Nightly.app` bundle (`du -shL`)** | **424 MiB** | — | — | **~82–87% projected** (→ ~55–75 MiB) |
| **Profiled LLVM functions (C/C++ + Rust)** | 1,976,645 | 483,327 (24.5%) | **1,493,318** (1,493,137 clippable) | **75.5%** |
| **`XUL` Mach-O `__TEXT,__text`** | 114.41 MiB (381,745 syms) | 28.27 MiB (87,563 syms) | **82.22 MiB** (286,266 syms) | **71.9%** (+3.92 MiB unprofiled asm/Porffor) |
| **`XUL` Mach-O `__LINKEDIT` (unstripped)** | 57.80 MiB | — | **~52 MiB** via `strip -x` | **~90%** |
| **`Contents/MacOS` non-`XUL` binaries/dylibs** | 39.21 MiB (22 entries) | 5.75 MiB active | **22.70 MiB** 0-load + **10.76 MiB** 99.8%-dead codecs | **85.3%** |
| **`Contents/Resources` real files** | 149.60 MiB (8,438 files) | 29.57 MiB (1,315 files, incl. 4 MiB `doom1.wad`) | **120.02 MiB** (7,123 files, incl. **37.13 MiB** dup dylibs) | **80.2%** (→ ~10–12 MiB packed in `omni.ja`) |

In addition, we implemented and verified an **LLVM 23 New Pass Manager clipping plugin** ([native/llvm-clip-pass/ClipUnusedFunctions.cpp](../native/llvm-clip-pass/ClipUnusedFunctions.cpp)) that loads directly into `ld64.lld` during ThinLTO (`-Wl,--load-pass-plugin=...`). On a mixed C++ (virtual methods + globals + 166 KiB rodata/strings) + Rust PoC target, clipping zero-coverage bodies to 4-byte traps combined with `--icf=all -dead_strip` + `strip -x` folded **62 dead functions down to 1 single 4-byte address**, eliminated **100% of dead `__const` and 99.97% of dead `__cstring`**, and shrank the stripped ARM64 binary by **81.7%** (`202,720 B → 37,088 B`).

---

## 1. Baseline `Nightly.app` Anatomy (424 MiB)

The untouched Stage 3 baseline build at `~/src/mozilla-firefox+firefox/obj-webgpu-doom/dist/Nightly.app` (kept untouched throughout Stage 1) measures **424 MiB** (`du -shL`, following symlinks):

- **`Contents/MacOS/` — 255 MiB**:
  - `XUL`: **215.62 MiB** (`226,090,864 B`), unstripped ARM64 Mach-O dylib:
    - `__TEXT`: **150.16 MiB** (`__text`: `114.41 MiB`, `__const`: `30.36 MiB`, `__cstring`: `4.13 MiB`, `__unwind_info`/`__eh_frame`/`__literals`/`__ustring`/stubs: `1.26 MiB`)
    - `__DATA_CONST`: **5.84 MiB** (primarily vtables & pointers in `__const`: `5.81 MiB`)
    - `__DATA`: **2.50 MiB**
    - `__LINKEDIT`: **57.80 MiB** (full local symbol & string tables — untouched by default non-stripped build)
  - Other dylibs & helper executables: **39.21 MiB** across 22 entries (see Section 5).
- **`Contents/Resources/` — 169 MiB** (`du -shL`; **149.60 MiB** real file bytes across 8,438 files + filesystem metadata):
  - **37.13 MiB** of **duplicate symlinks** pointing back to `Contents/MacOS/*.dylib` (present in dev objdir `dist/Nightly.app` staging).
  - **112.47 MiB** of unpacked browser chrome (`browser/`, `chrome/`, `moz-src/`, `modules/`, `hyphenation/`, `dictionaries/`, `localization/`, `webgpu-doom/doom1.wad` [4.00 MiB], etc.).

By contrast, headless/SDL Chocolate Doom on macOS is roughly **~1–2 MiB** (plus the 4 MiB `doom1.wad`). Almost all of our 424 MiB comes from unstripped symbols, unused Firefox browser subsystems/resources, duplicate dev-staging libraries, and unclipped C++/Rust engine code that `about:webgpu-doom` never calls.

---

## 2. Expanded Native `about:webgpu-doom` Coverage Suite

Before collecting coverage, we audited every code path WebGPU-DOOM can invoke across `src/*.ts`, `native/runtime/gecko-globals.ts`, `dom/webgpu_doom/{GeckoBridge,NativeWebGPUDoom}.cpp`, and Gecko's HTML5/CSS/WebGPU/Audio/Profile startup machinery, and built an automated, repeatable native coverage driver:

- **Script**: [native/scripts/run-coverage-suite.mjs](../native/scripts/run-coverage-suite.mjs) (`npm run test:native:coverage`)
- **Verified 100% PASS on both**:
  - Untouched baseline `obj-webgpu-doom` (`120.8 s`, 8 visually verified distinct screenshots, 15 level builds across all 9 Episode 1 maps, `js_eval_count == 0`).
  - Instrumented `obj-webgpu-doom-cov` (`120.9 s`, **236 `.profraw` files across 36 distinct PIDs**, **0 `LLVM Profile Error` lines**, `js_eval_count == 0`).

### Runtime Paths Exercised Across 3 Sessions

1. **Session 1 — Cold Profile (`about:webgpu-doom`, 9 phases)**:
   - **Phase 1 (Boot, HTML5/CSS, WAD fetch, Title & Attract Mode)**: `about:webgpu-doom` navigation, HTML5 parser, `style.css` layout, zero-JS `<script>` blocking (`js_eval_count == 0`), offline `chrome://global/content/webgpu-doom/doom1.wad` (`4,196,020 B`) fetch, WebGPU Metal adapter/device/surface configuration, `TITLEPIC` render, natural melt wipe into `DEMO1` attract playback.
   - **Phase 2 (Viewport Resize & Responsive CSS)**: Window resizes across `1280×840`, `640×520` (activating `@media (max-width: 760px)`), and `1024×760`, exercising WebGPU swapchain/depth-texture recreation (`configure()` + `destroy()`).
   - **Phase 3 (Menus, Shareware/Nightmare Modals, Options, Bordered Scissor, Gamma, Pause)**: Main Menu, `Read This!` (`HELP1` → `HELP2`), Episode 2 shareware alert, Nightmare! `Y`/`N` confirmation modal, HMP New Game, full Options menu (Messages, Detail, Screen Size down to bordered view exercising `setScissorRect()` + `buildViewBorder` and back to fullscreen, Mouse Sens bidirectional sync with `#controls-panel`, Sound Volume SFX & Music down to 0/mute and back), `F5` Detail, `F8` Messages, `F11` Gamma palette re-upload, and `Pause` key (`S_PauseSound`/`S_ResumeSound`).
   - **Phase 4 (Combat, Cheats, Powerup Palette Flashes, Audio SFX + OPL2 Music)**: `iddqd`, `idkfa`, `idchoppers`, weapons `1`–`5` firing & SFX, movement/strafing/Shift-run/Alt-strafe/turning/Use, all 6 `idbehold{v,s,i,r,a,l}` palette/powerup effects (Invulnerability colormap, Berserk red flash, Partial Invisibility fuzz, Radsuit green flash, Computer Area Map, Lite-Amp visor), `idmypos`, `idmus15`, and rocket splash pain flash.
   - **Phase 5 (Pointer Lock & Mouse Combat)**: Canvas pointer lock acquisition, relative `mousemove` turning, mouse firing, `Escape` unlock.
   - **Phase 6 (All 9 Episode 1 Maps & Fuzz/Spectre WebGPU Path)**: `idclev12`–`idclev19` + `idclev11` warps (15 total level builds across `E1M1`–`E1M9`), exercising doors, nukage/liquids, skies, animated textures, lighting/flicker, and `E1M5`/`E1M6`/`E1M8`/`E1M9` Spectres (WebGPU `copyTextureToTexture` + `loadOp='load'` + `fuzzPipeline`).
   - **Phase 7 (Save/Load/Quicksave/Quickload & `localStorage`)**: `F2` Save Game (`"COVSAVE"`), `F3` Load Game, `F6` Quicksave (`"QSLOT"` + overwrite confirmation), `F9` Quickload.
   - **Phase 8 (Automap Full Feature Set)**: `Tab` Automap toggle, zoom in/out, `0` bigstate, `f` follow toggle, 4-way panning, `m`/`c` marks, `g` grid overlay, `iddt` ×3 reveal modes.
   - **Phase 9 (Full `#controls-panel` Web UI & ENDOOM Exit)**: Opening `#controls-panel`, toggling every checkbox (`#ctrl-always-run`, `#ctrl-mouse-move`, `#ctrl-vertical-look`, `#ctrl-invert-y`, `#ctrl-auto-aim`, `#ctrl-crosshair`), dragging `#ctrl-mouse-sens` slider, vertical mouselook with pointer lock, `#ctrl-reset` defaults, all 3 panel close paths (`#ctrl-close`, `Escape`, outside click), `F10` → `y` Quit rendering the 80×25 CP437 VGA `#endoom-overlay` DOM screen and dismissing it, followed by graceful BiDi `browser.close` (flushing `atexit` `.profraw`s and asserting `TeardownBridgeForDocument`).
2. **Session 2 — Warm Profile Restart**: Relaunches with the existing profile, starts a fresh game, moves/fires, and exits cleanly via `browser.close`.
3. **Session 3 — Cold & Warm Standalone `MOZ_APP_DATA` Launches (`--include-standalone`)**: Launches `Nightly.app` **without** `-profile` and **without** an explicit URL argument, exercising `SelectStartupProfile()`, `profiles.ini` creation/parsing, and `00-webgpu-doom.js` homepage startup to `about:webgpu-doom`, exiting cleanly via `browser.close`.

> **Honest note on `localStorage` persistence under `about:webgpu-doom`:** In `dom/webgpu_doom/GeckoBridge.cpp`, `TryGetNativeLocalStorage()` returns `nullptr` for `about:` system/null-origin principals and transparently falls back to in-memory `gState->fallbackStorage`. Save/Load (`F2`/`F3`/`F6`/`F9`) and `#controls-panel` settings work 100% within a session, but do not yet flush to disk across full process restarts.

---

## 3. Instrumentation Architecture & Critical Engineering Findings

### 3.1 Cross-Language LLVM IR PGO (`--enable-profile-generate=cross`)

- **Config**: [native/mozconfig.coverage.template](../native/mozconfig.coverage.template) & [native/scripts/build-gecko-coverage.sh](../native/scripts/build-gecko-coverage.sh) → builds separate `~/src/mozilla-firefox+firefox/obj-webgpu-doom-cov` (`23m 11s` clean build; `11 GiB` objdir).
- **Toolchain Match**: `~/.mozbuild/clang` (**Clang/LLVM 23.1.8**) and `rustc 1.100.1` (**LLVM 23.1.5**) emit binary-identical LLVM IR PGO `.profraw` profiles (`llvm-profdata merge` combines all C, C++, Obj-C++, and Rust counters in one pass) and support cross-language ThinLTO (`--enable-lto=thin,cross`).
- **Critical Finding #1 — `-disable-preinline` is Mandatory**:
  By default, LLVM's `PGOInstrumentationGen` runs *after* `PreInliner`. When a callee is inlined into a hot caller before counter insertion, the standalone copy of the callee gets a `0` entry count even though its code executed — creating dangerous false-zeroes! Passing:
  - `CFLAGS="-mllvm -disable-preinline"`
  - `CXXFLAGS="-mllvm -disable-preinline"`
  - `RUSTFLAGS="-C llvm-args=-disable-preinline"`
  forces counter insertion *before* pre-inlining so every executed function (empirically verified even on `static inline` and `always_inline` functions) records exact non-zero counts.
- **Critical Finding #2 — macOS Seatbelt Sandbox & `/private/tmp` Canonical Paths**:
  On macOS, Gecko's PGO sandbox policy (`security/sandbox/mac/SandboxPolicyPGO.h`) grants child/content/GPU processes `(allow file-write* (subpath pgoDataDir))` using `LLVM_PROFILE_FILE`'s directory literally. On macOS, `/tmp` is a symlink to `/private/tmp`; passing `/tmp/gecko-cov/profraw/...` caused **every** child/content/GPU process to fail with `Operation not permitted`! Canonicalizing `LLVM_PROFILE_FILE` to `/private/tmp/gecko-cov/profraw/cov-%p-%m.profraw` resolved the Seatbelt deny completely: **36 distinct processes** (parent + content + GPU + utility) flushed **236 `.profraw` files** with **0 `LLVM Profile Error` lines**.
- **Critical Finding #3 — Offline Prefs Prevent Spurious ML/Codec Loads**:
  We updated [native/scripts/configure-nightly-app.sh](../native/scripts/configure-nightly-app.sh) (`00-webgpu-doom.js`) to disable background Firefox features (`browser.ml.enable=false`, `media.gmp-provider.enabled=false`, `media.eme.enabled=false`, `toolkit.telemetry.enabled=false`, `app.normandy.enabled=false`, `dom.push.enabled=false`, safebrowsing/updates/captive-portal off). Previously, standalone launches loaded the **11.76 MiB `libonnxruntime.dylib`** in the background; with ML disabled, `libonnxruntime.dylib` is **100% 0-LOAD**.

### 3.2 Runtime Library & File-Open Tracing

- **Dynamic Libraries**: `DYLD_PRINT_LIBRARIES=1` logs every Mach-O image mapped by `dyld` across all processes (`dyld[PID]: <UUID> /path`).
- **Bundle Resource Access**: [native/scripts/trace-file-opens.c](../native/scripts/trace-file-opens.c) compiles into `libtrace_opens.dylib` using macOS `__DATA,__interpose` to wrap `open`, `openat`, `fopen`, and `dlopen` with a lock-free per-process 32K FNV-1a deduplication table writing `[fs-trace]` lines (with `realpath` symlink resolution) directly to `STDERR_FILENO`. Unlike `fs_usage` or `dtrace`, this works without root and across sandboxed child/GPU processes via `DYLD_INSERT_LIBRARIES`.
- **Collection & Analysis Pipeline**:
  - [native/scripts/collect-gecko-coverage.sh](../native/scripts/collect-gecko-coverage.sh) (`npm run native:coverage`)
  - [native/scripts/analyze-gecko-coverage.py](../native/scripts/analyze-gecko-coverage.py) — joins `llvm-profdata show --all-functions --counts`, Mach-O `XUL` + secondary dylib `__TEXT,__text` symbol spans (`llvm-nm`), exact Gecko subsystem directories (scanning 3,111 `.o`/`.a` files → 788,895 symbols across 181 subsystems), `DYLD_PRINT_LIBRARIES=1`, and `[fs-trace]` logs.

---

## 4. Exact Empirical Coverage Breakdown

Machine-readable manifest committed at [native/coverage/coverage_manifest.json](../native/coverage/coverage_manifest.json) (full large profiles & symbol lists persisted on disk at `/private/tmp/gecko-cov/analysis/` for Stage 2).

### 4.1 Cross-Language LLVM IR PGO Function Coverage

- **Total profiled functions** (C, C++, Obj-C++, Rust across all binaries/processes): **1,976,645** (total block execution count: `49,913,247,301`)
- **Executed (`count > 0`)**: **483,327** (**24.5%**)
- **Zero-coverage (`count == 0`)**: **1,493,318** (**75.5%**)
- **Clippable zero-coverage** (excluding `webgpu_doom`/`porf_`/`gd_` safety prefix): **1,493,137**
- **Process coverage verification** (confirming every process class flushed cleanly):
  - Content / WebGPU-DOOM bridge: `webgpu_doom` (**381 exec / 0 zero**), `gd_wgpu_` (**66 exec / 0 zero**), `nsHtml5` (**1,845 exec / 1,335 zero**), `AudioContext` (**596 exec / 558 zero**)
  - GPU process (Metal / wgpu / WebRender): `wgpu_core` (**7,518 exec / 14,510 zero**), `naga` (**4,957 exec / 8,267 zero**), `webrender` (**15,969 exec / 25,147 zero**)
  - Parent process startup: `SelectStartupProfile` (**1 exec / 1 zero**)

### 4.2 `XUL` Mach-O `__TEXT,__text` Byte Breakdown by Subsystem

Baseline `XUL` (`215.62 MiB`) has **114.41 MiB** (`119,971,380 B`) in `__TEXT,__text` across **381,745** symbols:
- **Executed**: **28.27 MiB** (87,563 funcs, 24.7%)
- **Confirmed 0-coverage**: **82.22 MiB** (286,266 funcs — **71.9% of `XUL` `__text`**)
- **Unprofiled** (hand-written asm, `NO_PGO`, CRT, Porffor `libwebgpu_doom_porf.a` [3.3 MiB]): **3.92 MiB** (7,916 funcs, 3.4%)

#### Top-Level Subsystems by Confirmed 0-Coverage `__text` Bytes

| Subsystem | Total `__text` | Executed | 0-Coverage | % Dead | Funcs (Exec / 0-Cov) |
| --- | ---: | ---: | ---: | ---: | ---: |
| `dom` | 37.40 MiB | 6.23 MiB | **31.18 MiB** | 83.4% | 19,785 / 105,514 |
| `rust` (`libgkrust.a`) | 28.02 MiB | 7.41 MiB | **20.29 MiB** | 72.4% | 25,243 / 73,329 |
| `gfx` | 8.57 MiB | 2.18 MiB | **6.40 MiB** | 74.6% | 6,599 / 18,594 |
| `js` (SpiderMonkey — parent chrome only) | 7.98 MiB | 3.41 MiB | **4.57 MiB** | 57.3% | 8,266 / 12,679 |
| `toolkit` | 3.64 MiB | 0.91 MiB | **2.74 MiB** | 75.1% | 3,229 / 11,224 |
| `netwerk` | 4.37 MiB | 1.68 MiB | **2.68 MiB** | 61.5% | 5,824 / 15,417 |
| `layout` | 4.40 MiB | 1.86 MiB | **2.54 MiB** | 57.7% | 4,718 / 9,067 |
| `media` | 1.78 MiB | 0.05 MiB | **1.51 MiB** | 85.1% | 150 / 2,834 |
| `security` | 1.77 MiB | 0.29 MiB | **1.44 MiB** | 81.4% | 721 / 5,184 |
| `third_party` | 1.45 MiB | 0.05 MiB | **1.40 MiB** | 96.5% | 191 / 3,851 |
| `editor` | 1.35 MiB | 0.07 MiB | **1.28 MiB** | 94.8% | 256 / 2,818 |
| `other` (unmapped) | 1.23 MiB | 0.18 MiB | **1.01 MiB** | 82.5% | 705 / 3,743 |
| `widget` | 1.25 MiB | 0.38 MiB | **0.88 MiB** | 69.9% | 1,508 / 3,710 |
| `xpcom` | 1.46 MiB | 0.78 MiB | **0.66 MiB** | 45.6% | 3,164 / 3,504 |
| `modules` | 1.13 MiB | 0.48 MiB | **0.65 MiB** | 57.5% | 513 / 935 |
| `tools` | 0.70 MiB | 0.07 MiB | **0.63 MiB** | 89.3% | 252 / 1,763 |
| `docshell` | 0.82 MiB | 0.38 MiB | **0.44 MiB** | 53.4% | 1,235 / 1,967 |
| `image` | 0.65 MiB | 0.21 MiB | **0.44 MiB** | 67.2% | 764 / 2,487 |
| `ipc` | 0.79 MiB | 0.49 MiB | **0.30 MiB** | 38.1% | 1,488 / 1,797 |
| `extensions` | 0.36 MiB | 0.08 MiB | **0.28 MiB** | 78.9% | 240 / 1,319 |
| `parser` | 0.72 MiB | 0.49 MiB | **0.23 MiB** | 31.7% | 638 / 1,354 |
| `intl` / `uriloader` / `devtools` / `storage` / rest | 4.30 MiB | 0.48 MiB | **0.58 MiB** | 13.5% | (incl. 3.39 MiB `dom/webgpu_doom`) |

#### Largest Detailed Subsystems & Rust Crates by 0-Coverage `__text`

| Detailed Subsystem | 0-Cov MiB | % Dead | Top Dead Rust Crates (`libgkrust.a`) | 0-Cov MiB | % Dead |
| --- | ---: | ---: | --- | ---: | ---: |
| `dom/bindings` (WebIDL JS bindings!) | **9.22 MiB** | 86.3% | `core` + `alloc` + `std` (monomorphized generics) | **3.72 MiB** | 71.5% |
| `dom/media` (video/codec/EME/WebRTC glue) | **6.55 MiB** | 94.3% | `style` (unused CSS properties/selectors) | **1.76 MiB** | 57.1% |
| `dom/canvas` (WebGL 1/2 + 2D canvas!) | **2.84 MiB** | 98.4% | `ron` (WebRender scene capture serializer) | **1.60 MiB** | 100.0% |
| `toolkit/components` | **2.63 MiB** | 76.8% | `serde_json` | **1.22 MiB** | 89.3% |
| `gfx/harfbuzz` | **2.18 MiB** | 87.4% | `hashbrown` | **0.55 MiB** | 53.2% |
| `gfx/skia` | **1.57 MiB** | 84.3% | `serde_cbor_2` | **0.54 MiB** | 100.0% |
| `dom/base` | **1.53 MiB** | 57.4% | `webrender` (unused shaders/effects) | **0.41 MiB** | 39.8% |
| `editor` (rich-text/contenteditable) | **1.28 MiB** | 94.8% | `authenticator` (WebAuthn/FIDO) | **0.33 MiB** | 99.7% |
| `third_party/angle` (WebGL shader compiler) | **1.07 MiB** | 99.9% | `wgpu_core` (unused WebGPU ops/validation) | **0.30 MiB** | 54.2% |
| `gfx/layers` | **1.04 MiB** | 56.9% | `naga` (unused WGSL/SPIR-V/GLSL backends) | **0.28 MiB** | 38.7% |
| `dom/ipc` | **1.00 MiB** | 56.4% | `uniffi_core` | **0.23 MiB** | 90.7% |
| `security/rlbox` (Wasm-sandboxed libs) | **0.87 MiB** | 90.5% | `mls_rs` | **0.22 MiB** | 100.0% |
| `dom/quota` + `dom/indexedDB` | **1.29 MiB** | 66.1% | `skrifa` | **0.17 MiB** | 100.0% |
| `dom/serviceworkers` + `dom/fs` | **1.13 MiB** | 97.0% | `mp4parse` | **0.16 MiB** | 100.0% |
| `media/libdav1d` + `media/libjpeg` | **0.96 MiB** | 100.0% | `autofill` + `suggest` + `logins` + `etp_engine` | **0.47 MiB** | 94.0% |

> **Key insight:** Because `XUL` also carries **30.36 MiB** of `__TEXT,__const` and **4.13 MiB** of `__TEXT,__cstring` (lookup tables, HarfBuzz tables, ANGLE tables, WebIDL property descriptor tables, Rust panic/format strings, `ron` tables) that are only referenced by those 0-coverage functions, clipping the 0-coverage function bodies lets `ld64.lld -dead_strip` cascade-delete tens of megabytes of dead read-only data as well!

---

## 5. `Contents/MacOS` Dynamic Libraries & Helpers (Loaded vs. 0-Load)

| Entry | Kind | Size | Runtime Status | Stage 2 Action |
| --- | --- | ---: | --- | --- |
| `libonnxruntime.dylib` | dylib | **11.76 MiB** | **0-LOAD** | Disable (`--without-onnx-runtime`) & drop |
| `libGLESv2.dylib` | dylib | **5.80 MiB** | **0-LOAD** | Drop (ANGLE WebGL unused) |
| `libmozinference.dylib` | dylib | **3.48 MiB** | **0-LOAD** | Drop (ML inference unused) |
| `nmhproxy` | executable | **1.01 MiB** | **0-LOAD** | Drop (Native Messaging host) |
| `certutil` | executable | **0.20 MiB** | **0-LOAD** | Drop |
| `libEGL.dylib` | dylib | **0.11 MiB** | **0-LOAD** | Drop |
| `pingsender` | executable | **0.10 MiB** | **0-LOAD** | Drop |
| `pk12util` | executable | **0.09 MiB** | **0-LOAD** | Drop |
| `security-module-helper.app` | helper_app | **0.05 MiB** | **0-LOAD** | Drop |
| `media-plugin-helper.app` | helper_app | **0.05 MiB** | **0-LOAD** | Drop (with `--disable-eme`) |
| `xpcshell` | executable | **0.05 MiB** | **0-LOAD** | Drop |
| *Subtotal: Pure 0-Load* | *11 entries* | ***22.70 MiB*** | *0% loaded* | **Directly removable** |
| `libgkcodecs.dylib` | dylib | **7.79 MiB** | Loaded (static `LC_LOAD_DYLIB`): **1 exec / 6,148 0-cov** (**99.98% dead!**) | Clip `XUL` callers + `-Wl,-dead_strip_dylibs` (or clip `libgkcodecs` itself → <50 KiB!) |
| `libmozavcodec.dylib` | dylib | **2.45 MiB** | Probed by `FFVPXRuntimeLinker`: **7 exec / 2,600 0-cov** (**99.7% dead!**) | Set `media.ffvpx.enabled = false` & drop (or clip) |
| `libmozavutil.dylib` | dylib | **0.52 MiB** | Probed by `FFVPXRuntimeLinker`: **2 exec / 699 0-cov** (**99.7% dead!**) | Set `media.ffvpx.enabled = false` & drop (or clip) |
| *Subtotal: 99.8%-Dead Codecs* | *3 entries* | ***10.76 MiB*** | *<0.1% executed* | **Removable / clippable in Stage 2** |
| `XUL` | dylib | **215.62 MiB** | Active (28.27 MiB exec / **82.22 MiB 0-cov** `__text` + 57.8 MiB `__LINKEDIT`) | `mozconfig` + `-Oz` + ThinLTO + LLVM clip pass + `--icf=all` + `-dead_strip` + `strip -x` |
| `libnss3.dylib` | dylib | 3.02 MiB | Active (1,162 exec / 1,503 0-cov funcs) | Clip + `strip -x` |
| `libfreebl3.dylib` | dylib | 0.90 MiB | Active (`NO_PGO` crypto) | Keep + `strip -x` (preserve `.chk` if required) |
| `libmozglue.dylib` | dylib | 0.71 MiB | Active (384 exec / 738 0-cov funcs) | Clip + `strip -x` |
| `libsoftokn3.dylib` | dylib | 0.38 MiB | Active (`NO_PGO` NSS softoken) | Keep + `strip -x` |
| `liblgpllibs.dylib` | dylib | 0.21 MiB | Active (27 exec / 456 0-cov funcs) | Clip + `strip -x` |
| `firefox` | executable | 0.09 MiB | Active launcher | Keep + `strip -x` |
| `gpu-helper.app` | helper_app | 0.05 MiB | Active (WebGPU Metal GPU process) | Keep |
| `plugin-container.app` | helper_app | 0.05 MiB | Active (Content process for `about:webgpu-doom`) | Keep |

---

## 6. `Contents/Resources` File Access Coverage

Out of **8,438 files (149.60 MiB)** inside `Nightly.app/Contents/Resources/`:
- **Accessed at runtime**: **1,315 files (29.57 MiB uncompressed)** — includes `doom1.wad` (`4.00 MiB`), core XUL/ESM startup chrome, `about:webgpu-doom` HTML/CSS, and preferences.
- **Never-accessed / duplicate**: **7,123 files (120.02 MiB, 80.2%)**:

| Top-Level Entry | Total Size | Accessed Size | Unused Size | Files (Accessed / Total) | Notes |
| --- | ---: | ---: | ---: | ---: | --- |
| Duplicate `*.dylib` symlinks (13 dylibs) | 37.13 MiB | 0.00 MiB | **37.13 MiB** | 0 / 13 | Dev-objdir staging duplicate of `Contents/MacOS/`! |
| `browser/` | 53.58 MiB | 9.48 MiB | **44.11 MiB** | 432 / 5,559 | DevTools, PDF.js, unused builtin-addons, themes, SVGs |
| `chrome/` | 27.00 MiB | 8.32 MiB | **18.68 MiB** | 314 / 1,354 | Unused toolkit chrome (accessed includes 4 MiB `doom1.wad`) |
| `moz-src/` | 13.95 MiB | 7.02 MiB | **6.93 MiB** | 358 / 798 | Unused browser JS/ESM modules |
| `hyphenation/` | 5.39 MiB | 0.00 MiB | **5.39 MiB** | 0 / 46 | 100% unused |
| `modules/` | 7.69 MiB | 4.15 MiB | **3.54 MiB** | 167 / 384 | Unused JSM/ESM modules |
| `dictionaries/` | 0.53 MiB | 0.00 MiB | **0.53 MiB** | 0 / 2 | 100% unused |
| `localization/` | 0.53 MiB | 0.04 MiB | **0.49 MiB** | 14 / 123 | Unused Fluent `.ftl` bundles |
| `res/`, `actors/`, `contentaccessible/`, `gmp-*`, dev tools (`dmd.py`, `logalloc-replay`, `firefox-bin`, etc.) | 3.80 MiB | 0.56 MiB | **3.24 MiB** | 30 / 145 | Dev scripts, fake GMP test plugins, unused actors |

> **Important Packaging Guardrail for Stage 2:** macOS LaunchServices / Finder reads `Contents/Info.plist`, `Contents/Resources/firefox.icns`, `Contents/Resources/Assets.car`, and `en.lproj` outside the app process, and the `firefox` binary reads `application.ini`, `platform.ini`, `dependentlibs.list`, `chrome.manifest`, `greprefs.js`, and `defaults/` early during bootstrap. Always keep those bundle metadata files in the Stage 2 packager's mandatory allowlist even if `libtrace_opens.dylib` did not log an in-process `open()` for them!

---

## 7. Verified LLVM 23 Coverage-Guided Clipping Mechanism

### Design ([native/llvm-clip-pass/ClipUnusedFunctions.cpp](../native/llvm-clip-pass/ClipUnusedFunctions.cpp))

We implemented a standalone **LLVM 23 New Pass Manager** module pass plugin (`libClipUnusedFunctions.dylib`, `88 KiB`, linked against `~/.mozbuild/clang/lib/libLLVM.23.1.dylib`) that runs cleanly in **three modes**:
- **Per-TU Clang** (`-fpass-plugin=/tmp/gecko-cov/clip-pass/libClipUnusedFunctions.dylib`)
- **ThinLTO / FullLTO Linker Pass inside `ld64.lld`** (`-Wl,--load-pass-plugin=/tmp/gecko-cov/clip-pass/libClipUnusedFunctions.dylib`) — **recommended for Stage 2**, because it clips **both C/C++ and Rust (`libgkrust.a`) bitcode modules** in one unified pass right inside the ThinLTO optimizer pipeline (`registerOptimizerLastEPCallback`), before final codegen and Mach-O `--icf=all` + `-dead_strip`!
- **`opt -load-pass-plugin=... -passes=clip-unused-functions`**

#### Exact Function-Matching & Safety Invariants
1. Computes each function's canonical IRPGO key using `llvm::getIRPGOFuncName(F, InLTO)` plus objdir-variant normalization (`/obj-<variant>/` → `/obj-*/`) so `internal`/anonymous-namespace functions compiled under `obj-webgpu-doom-pruned` match profiles captured from `obj-webgpu-doom-cov`!
2. **Never clips** unless the symbol is explicitly present in `GECKO_CLIP_ZERO_LIST` (`zero_coverage_functions.txt`) **AND** absent from `GECKO_CLIP_EXECUTED_LIST` (`executed_functions.txt`) **AND** absent from `GECKO_CLIP_ALLOWLIST` (`safety_allowlist.txt`). Any unprofiled assembly, CRT, Porffor (`porf_`, `gd_`, `webgpu_doom`), global constructor (`__cxx_global_var_init`, `_GLOBAL__sub_I_`), crash/unwind/allocator, or Obj-C metadata symbol is preserved untouched.
3. **Two clipping modes**:
   - `GECKO_CLIP_MODE=diag` (**Stage 2 validation build**): Replaces each clipped function body with an inline `write(2, "[CLIP-TRAP] <sym>\n", len)` + `llvm.trap(); unreachable`. Running `run-coverage-suite.mjs` and manual exploratory play immediately prints the exact symbol name of any unexpected edge-case trap!
   - `GECKO_CLIP_MODE=trap` (**Stage 2 release build**): Replaces each clipped function body with a bare 4-byte ARM64 `brk #1` (`llvm.trap(); unreachable`), clears EH personality (`setPersonalityFn(nullptr)`), marks `unnamed_addr`, `minsize`, `cold`, `nounwind`, and runs `GlobalDCEPass` immediately so newly unreferenced `internal` callees, string literals, and constant tables disappear inside the IR before codegen!
4. At link time, `ld64.lld --icf=all -dead_strip` folds **every** trapped function (including virtual methods referenced only by vtables!) onto **one single 4-byte instruction**, and dead-strips all orphaned cross-module rodata/constants.

### Verified PoC Results ([native/llvm-clip-pass/build-and-test.sh](../native/llvm-clip-pass/build-and-test.sh))

Tested on a mixed **C++20** (virtual class hierarchy with live & dead methods + 64 dead subsystem functions + 166 KiB rodata lookup tables & strings) + **Rust** (16 dead crate functions + live function) ARM64 binary compiled with Clang 23.1.8 + `rustc 1.100.1` `-Oz -flto=thin` and linked with `ld64.lld --icf=all -dead_strip`:

| Variant | Stripped Binary Size | `__TEXT,__text` | `__TEXT,__const` | `__TEXT,__cstring` | Unique Addrs for 62 Dead Funcs | Live Runtime Check | Dead Call Behavior |
| --- | ---: | ---: | ---: | ---: | ---: | :---: | --- |
| Baseline (`-Oz -flto=thin`, no clip) | **202,720 B** | 5,596 B | 32,906 B | 133,286 B | 62 distinct addrs | `LIVE_OK=176` | Executes dead code |
| Clipped (`GECKO_CLIP_MODE=diag`) | 49,904 B | — | — | — | 62 diag stubs | `LIVE_OK=176` | Prints `[CLIP-TRAP] _ZN11MetalEngine17unusedCodecDecodeEi` & `SIGTRAP` (133) |
| Clipped (`GECKO_CLIP_MODE=trap` + `--icf=all`) | **37,088 B (-81.7%)** | **752 B (-86.6%)** | **0 B (-100.0%)** | **38 B (-99.97%)** | **1 single 4-byte addr!** | `LIVE_OK=176` | `SIGTRAP` (133) |

---

## 8. Actionable Stage 2 Pruning Blueprint (Card #67)

Stage 2 builds a dedicated pruned objdir (`~/src/mozilla-firefox+firefox/obj-webgpu-doom-pruned`, keeping `obj-webgpu-doom` untouched for A/B comparison) and packages a clean, self-contained macOS `.app` bundle via three composable layers:

### Layer 1: `mozconfig.pruned` Compile-Time Subsystem Pruning & Size Optimization

Combine all existing Stage 3 disables with verified additional Gecko configure flags:

```sh
mk_add_options MOZ_OBJDIR=@TOPSRCDIR@/obj-webgpu-doom-pruned

# Existing verified disables from native/mozconfig.template:
ac_add_options --disable-jit
ac_add_options --disable-webrtc
ac_add_options --disable-jxl
ac_add_options --disable-webspeech
ac_add_options --disable-accessibility
ac_add_options --disable-parental-controls
ac_add_options --disable-necko-wifi
ac_add_options --disable-crashreporter
ac_add_options --disable-updater
ac_add_options --disable-tests
ac_add_options --disable-debug
ac_add_options --disable-debug-symbols

# Additional Stage 2 compile-time subsystem disables (all verified in toolkit/moz.configure):
ac_add_options --without-onnx-runtime
ac_add_options --disable-eme
ac_add_options --disable-ctypes
ac_add_options --without-wasm-sandboxed-libraries
ac_add_options --disable-negotiateauth
ac_add_options --disable-pref-extensions
ac_add_options --disable-update-agent
# Also evaluate --disable-printing / --disable-av1 / --disable-webspeech-test-backend if supported in this rev.

# Size-focused optimization + Cross-language ThinLTO + Stripping:
ac_add_options --enable-optimize="-Oz"
ac_add_options --enable-lto=thin,cross
ac_add_options --enable-strip
ac_add_options --enable-install-strip

# Linker GC & Identical Code Folding:
export LDFLAGS="-Wl,-dead_strip -Wl,-dead_strip_dylibs -Wl,--icf=all"
```

*Note on `RUSTFLAGS`*: For Rust crates under `--enable-lto=thin,cross`, pass `-C opt-level=z` (and test `-C panic=abort` compatibility with Gecko's Rust config). Keep `libwebgpu_doom_porf.a` compiled at `-O2` (or `-Os`) so DOOM frame times stay locked at 60+ fps.

### Layer 2: Iterative LLVM Coverage-Guided Function Clipping

All required inputs are already built and persisted on disk:
- Pass plugin: `/tmp/gecko-cov/clip-pass/libClipUnusedFunctions.dylib` (rebuildable anytime via `native/llvm-clip-pass/build-and-test.sh`)
- Zero-coverage list (1,493,137 symbols): `/private/tmp/gecko-cov/analysis/zero_coverage_functions.txt`
- Executed whitelist (483,327 symbols): `/private/tmp/gecko-cov/analysis/executed_functions.txt`
- Safety allowlist: `/private/tmp/gecko-cov/analysis/safety_allowlist.txt` (also committed at [native/coverage/safety_allowlist.txt](../native/coverage/safety_allowlist.txt))
- Merged profile (457 MiB): `/private/tmp/gecko-cov/analysis/merged.profdata`

**Step 2A — Diagnostic Validation Build (`GECKO_CLIP_MODE=diag`)**:
1. Add `-Wl,--load-pass-plugin=/tmp/gecko-cov/clip-pass/libClipUnusedFunctions.dylib` to `LDFLAGS` (for ThinLTO `ld64.lld` clipping of both C++ and Rust modules) — and optionally `-fpass-plugin=...` on non-LTO TUs if any secondary dylibs skip ThinLTO.
2. Export:
   ```sh
   export GECKO_CLIP_MODE=diag
   export GECKO_CLIP_ZERO_LIST=/private/tmp/gecko-cov/analysis/zero_coverage_functions.txt
   export GECKO_CLIP_EXECUTED_LIST=/private/tmp/gecko-cov/analysis/executed_functions.txt
   export GECKO_CLIP_ALLOWLIST=/private/tmp/gecko-cov/analysis/safety_allowlist.txt
   ```
3. Build `XUL` (and optionally `libnss3`, `libmozglue`, `liblgpllibs`, `libgkcodecs`).
4. Run `node native/scripts/run-coverage-suite.mjs --app <pruned-app> --include-standalone` AND `node native/scripts/verify-gecko-doom.mjs`.
5. **If any `[CLIP-TRAP] <sym>` fires**: either add a test exercising that user path & re-run coverage, or add the symbol/prefix to `safety_allowlist.txt` (e.g., error-handling or rare OS notification callbacks). Verify **0 traps** across cold/warm/standalone/gameplay/resize/save-load/controls/automap/audio/quit!
6. *Note on Rust symbol hashes*: Rust's crate-disambiguator hashes in `libgkrust.a` depend on `RUSTFLAGS` & enabled Cargo features. When `mozconfig.pruned` disables features relative to `obj-webgpu-doom-cov`, either (a) run one fast 5-minute coverage pass on the feature-pruned `mozconfig.pruned` build before clipping, or (b) add Rust symbol-hash stripping (`::<16-hex-hash>` normalization) to `ClipUnusedFunctions.cpp` (only when a crate+path has zero executed overloads). Re-collecting coverage once on the Layer-1-pruned config is the cleanest, 100%-exact way to align every Rust hash and C++ template!

**Step 2B — Final Release Clipping Build (`GECKO_CLIP_MODE=trap`)**:
1. Switch `export GECKO_CLIP_MODE=trap` and relink `XUL` with `-Wl,--load-pass-plugin=... -Wl,--icf=all -Wl,-dead_strip -Wl,-dead_strip_dylibs`.
2. Strip with `strip -x` (verified safe on Mach-O dylibs; removes ~52 MiB of `__LINKEDIT` local symbol tables while keeping exported symbols intact for `firefox` / `plugin-container.app` / `gpu-helper.app`).
3. Re-run both `verify-gecko-doom.mjs` and `run-coverage-suite.mjs --include-standalone` on the final stripped binary.

### Layer 3: Minimal Self-Contained `WebGPU-DOOM.app` Packaging

1. **Resolve symlinks & eliminate all duplicate libraries**: Build a standalone `.app` (no symlinks pointing back into `obj-webgpu-doom-pruned/`); omit the 37.13 MiB of duplicate `*.dylib` entries in `Contents/Resources/`.
2. **Drop all 11 confirmed 0-load MacOS binaries (22.70 MiB)**: `libonnxruntime.dylib`, `libGLESv2.dylib`, `libmozinference.dylib`, `nmhproxy`, `certutil`, `libEGL.dylib`, `pingsender`, `pk12util`, `security-module-helper.app`, `media-plugin-helper.app`, `xpcshell`.
3. **Drop dead codec dylibs (~10.76 MiB)**:
   - Add `pref("media.ffvpx.enabled", false);` to `00-webgpu-doom.js` and remove `libmozavcodec.dylib` (`2.45 MiB`) + `libmozavutil.dylib` (`0.52 MiB`).
   - Verify whether `-Wl,-dead_strip_dylibs` after clipping `dom/media` drops `XUL`'s `LC_LOAD_DYLIB` on `libgkcodecs.dylib` (`7.79 MiB`) and remove it from `dependentlibs.list`; otherwise clip `libgkcodecs.dylib` itself (its 6,148 0-cov functions shrink to <50 KiB!).
4. **Prune & pack `Contents/Resources/`**:
   - Filter `Contents/Resources/` against `/private/tmp/gecko-cov/analysis/accessed_resources.txt` (1,315 files / 29.57 MiB) + mandatory macOS/Gecko bootstrap files (`Info.plist`, `application.ini`, `platform.ini`, `dependentlibs.list`, `chrome.manifest`, `greprefs.js`, `defaults/`, `firefox.icns`, `Assets.car`, `en.lproj`).
   - Pack the surviving chrome/modules into Gecko's standard compressed `omni.ja` (or `browser/omni.ja` + `omni.ja` via `./mach package` / `zip -9` with `doom1.wad` stored or deflated) → shrinks **112.5 MiB unpacked → ~10–12 MiB**!
   - Apply `configure-nightly-app.sh` (`LSEnvironment` isolated `MOZ_APP_DATA`, `00-webgpu-doom.js`, ad-hoc `codesign --force --deep --sign -`).

### Projected Final Size Budget

| Stage / Optimization | Running `.app` Size | Delta |
| --- | ---: | ---: |
| Untouched Stage 3 Baseline (`obj-webgpu-doom/dist/Nightly.app`) | **424.0 MiB** | — |
| Strip `__LINKEDIT` symbols (`strip -x` / `--enable-strip`) | ~372.0 MiB | `-52.0 MiB` |
| Remove 37.1 MiB duplicate dylibs in `Resources/` + 22.7 MiB 0-load MacOS binaries + 10.8 MiB 99.8%-dead codecs | ~301.4 MiB | `-70.6 MiB` |
| Prune 7,123 unused `Resources/` files (82.9 MiB) & pack surviving 29.6 MiB into compressed `omni.ja` (~11 MiB) | ~200.0 MiB | `-101.4 MiB` |
| Layer 1 (`mozconfig` disables + `-Oz` + ThinLTO) + Layer 2 (LLVM clipping 82.2 MiB dead `__text` + ~25–35 MiB cascade-dead `__const`/`__cstring`/`__DATA_CONST` + `--icf=all -dead_strip`) | **~55–75 MiB** | **`-125 to -145 MiB`** |

*(An estimated **82–87% reduction** from 424 MiB — nearly 6–8× smaller while retaining full Gecko HTML5, CSS, Metal WebGPU, Web Audio, and zero-JS native Porffor DOOM fidelity!)*

---

## 9. Reproducible Commands & Stage 1 Artifact Index

### Committed Repository Files (`feat/gecko-coverage-pruning`)

| Path | Purpose |
| --- | --- |
| [native/scripts/run-coverage-suite.mjs](../native/scripts/run-coverage-suite.mjs) | 9-phase + warm + standalone comprehensive native `about:webgpu-doom` runtime coverage driver |
| [native/mozconfig.coverage.template](../native/mozconfig.coverage.template) | Cross-language LLVM IR PGO + `-disable-preinline` Gecko mozconfig template (`obj-webgpu-doom-cov`) |
| [native/scripts/build-gecko-coverage.sh](../native/scripts/build-gecko-coverage.sh) | Reproducible instrumented Gecko build script (`npm run build:native:cov`) |
| [native/scripts/trace-file-opens.c](../native/scripts/trace-file-opens.c) | macOS `__DATA,__interpose` syscall file-open tracer (`libtrace_opens.dylib`) |
| [native/scripts/collect-gecko-coverage.sh](../native/scripts/collect-gecko-coverage.sh) | End-to-end coverage run, `llvm-profdata merge`, and analysis orchestrator (`npm run native:coverage`) |
| [native/scripts/analyze-gecko-coverage.py](../native/scripts/analyze-gecko-coverage.py) | Joins `.profdata`, Mach-O `XUL` + secondary dylib symbols, subsystem dirs, `dyld` logs, and `[fs-trace]` |
| [native/llvm-clip-pass/ClipUnusedFunctions.cpp](../native/llvm-clip-pass/ClipUnusedFunctions.cpp) | LLVM 23 New Pass Manager zero-coverage function clipping pass (`diag`, `trap`, `dryrun`) |
| [native/llvm-clip-pass/build-and-test.sh](../native/llvm-clip-pass/build-and-test.sh) | Builds `libClipUnusedFunctions.dylib` & runs end-to-end C++ + Rust ThinLTO/`--icf=all` proof |
| [native/coverage/coverage_manifest.json](../native/coverage/coverage_manifest.json) | Compact machine-readable Stage 1 empirical coverage summary (47 KiB) |
| [native/coverage/safety_allowlist.txt](../native/coverage/safety_allowlist.txt) | Baseline safety-allowlist substrings for `ClipUnusedFunctionsPass` |
| [native/coverage/loaded_dylibs.txt](../native/coverage/loaded_dylibs.txt), [unused_dylibs.txt](../native/coverage/unused_dylibs.txt) | Runtime loaded vs. 0-load `Contents/MacOS` binary manifests |

### Local Persisted Artifacts for Stage 2 (Outside Git)

| Local Path | Size | Description |
| --- | ---: | --- |
| `/private/tmp/gecko-cov/analysis/merged.profdata` | 457 MiB | Merged LLVM IR PGO profile (236 `.profraw`s across 36 processes, 0 errors) |
| `/private/tmp/gecko-cov/analysis/zero_coverage_functions.txt` | 213 MiB | Exact clippable 0-coverage IRPGO symbol list (1,493,137 symbols) |
| `/private/tmp/gecko-cov/analysis/executed_functions.txt` | 58 MiB | Exact executed IRPGO symbol whitelist (483,327 symbols) |
| `/private/tmp/gecko-cov/analysis/accessed_resources.txt` | 80 KiB | Exact 1,315 accessed `Contents/Resources/` paths |
| `/private/tmp/gecko-cov/analysis/unused_resources.txt` | 596 KiB | Exact 7,123 never-accessed / duplicate `Contents/Resources/` paths |
| `/private/tmp/gecko-cov/analysis/report_summary.md` | 9.1 KiB | Generated markdown summary |
| `/tmp/gecko-cov/clip-pass/libClipUnusedFunctions.dylib` | 88 KiB | Prebuilt LLVM 23 clipping pass plugin |
| `~/src/mozilla-firefox+firefox/obj-webgpu-doom` | 3.9 GiB | Untouched baseline Stage 3 Gecko build (`Nightly.app` = 424 MiB) |
| `~/src/mozilla-firefox+firefox/obj-webgpu-doom-cov` | 11 GiB | Instrumented cross-language PGO Gecko build |
