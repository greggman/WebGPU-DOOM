# Gecko Coverage-Guided Binary Pruning (Stage 1 + Stage 2 + Chromeless Shell Report)

This document records the complete **Stage 1** instrumentation & runtime coverage profiling, **Stage 2** build-time subsystem pruning, LLVM 23 ThinLTO zero-coverage function clipping, and minimal self-contained packaging, and **Stage 3 (Chromeless Game Shell on Unified Single-Entrypoint `index.html`)** replacement of Firefox's browser chrome with a standalone locked-down game window (`chrome://webgpu-doom/content/shell.xhtml`) that together shrank the native Porffor + Gecko `about:webgpu-doom` macOS ARM64 app from **424 MiB (`404.22 MiB` real bytes, 8,479 files)** → **62 MiB (`61.61 MiB`, browser chrome)** → **52 MiB (`51.33 MiB` / `53,820,770 B` real bytes, 65 files, 0 symlinks — an 87.7% disk / 87.3% real-byte / 8.2× reduction)** — while upgrading from base `index.html` to the full **single unified `index.html`** with all 32 live Metal WGSL post-process shaders, Per-Object Filters, Water PBR, Ultimate DOOM/BYO-WAD, Touch/Mobile UI, and offline `<textarea>` WGSL shader editor (`0` WebGL2 files bundled, **zero traps hit**, **zero crashes**, and **`js_eval_count = 0`** across every verification suite and LaunchServices double-click test).

---

## Executive Summary

1. **Stage 1 (Instrumentation & Coverage Collection)**: Running our expanded multi-session native `about:webgpu-doom` coverage suite against a cross-language instrumented Gecko build (`obj-webgpu-doom-cov`, Clang 23.1.8 + `rustc 1.100.1` LLVM IR PGO with `-disable-preinline`) captured **236 non-empty `.profraw` profiles** (Stage 1 browser-chrome baseline) and **188 non-empty `.profraw` profiles** (Chromeless shell) with **0 `LLVM Profile Error` lines**, **0 JS evaluations**, and full runtime `DYLD_PRINT_LIBRARIES=1` + syscall file-open (`open`/`openat`/`fopen`/`dlopen`) tracing.
2. **Stage 2 (3-Layer Pruning & Packaging into `WebGPU-DOOM.app`, Browser Chrome)**: Combining build-time subsystem pruning (`mozconfig.pruned.template`), link-time LLVM 23 ThinLTO coverage-guided function clipping (`ClipUnusedFunctions.cpp` inside `ld64.lld --icf=all -dead_strip`), and runtime-traced resource/dylib packaging (`package-minimal-app.py`) reduced the standalone app bundle to **62 MiB (`du -shL`) / 61.61 MiB (`64,598,983 B`)**.
3. **Stage 3 (Chromeless Standalone Game Shell + Unified Single-Entrypoint Re-Pruning — `62 MiB → 52 MiB`)**: Replacing Firefox's full browser chrome (`browser.xhtml`, tab strip, editable URL bar, bookmarks/toolbars, `BrowserGlue`, `Tabbrowser`, `Urlbar`, `Places`, `SessionStore`, `AddonManager`, `DevToolsStartup`) with a 14 KiB standalone chromeless Gecko window (`chrome://webgpu-doom/content/shell.xhtml` + `hiddenWindow.xhtml`, `0004-chromeless-webgpu-doom-shell.patch`) hosting ONLY `about:webgpu-doom` full-bleed (staged directly from root unified `index.html` via `stage-about-html.mjs` with WebGPU-only `native/doom/entry.ts` and `0` WebGL2 files bundled) unlocked **+100,844 newly zero-coverage functions**, cut `Contents/Resources` by another **-55.5%** (`browser/omni.ja`: `2.66 MiB → 0.04 MiB`, `-98.3%`), increased LLVM ThinLTO clipped functions to **218,650 / 432,410 (50.6%)**, and produced a **52 MiB (`du -shL`) / 51.33 MiB (`53,820,770 B`)** shippable `WebGPU-DOOM.app` (just `+1.84 MiB` over the pre-unification base-only `49.49 MiB` build while adding all 32 live Metal WGSL post-process shaders, Per-Object Filters, Water PBR, Ultimate DOOM/BYO-WAD, Touch/Mobile config sheet CSS Grid + custom properties, offline `<textarea>` WGSL editor, and hardened LaunchServices coverage!) — including the embedded **4.00 MiB `doom1.wad`** and **native Porffor AOT DOOM (`libwebgpu_doom_porf.a` `7.12 MB`)**!

| Stage / Variant | `du -shL` (Disk) | Exact Real Bytes | Files (Symlinks) | `XUL` Size | `XUL` `__text` | `Contents/Resources` | Delta vs Baseline |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Baseline** (`obj-webgpu-doom/dist/Nightly.app`, untouched) | **424 MiB** | **404.22 MiB** (`423,852,989 B`) | 8,479 (8,125) | 215.62 MiB | 114.41 MiB | 149.60 MiB (169M disk) | — |
| **Layer 3 + `strip -x` alone** (baseline code, minimal pack) | 182 MiB | 181.39 MiB (`190,197,271 B`) | 65 (0) | 159.05 MiB | 114.41 MiB | 10.02 MiB | **-57.1%** disk (`-55.1%` bytes) |
| **Layer 1 + Layer 3** (`mozconfig.pruned` `-Oz` + cross-ThinLTO, unclipped) | 117 MiB | 116.61 MiB (`122,270,111 B`) | 65 (0) | 98.95 MiB | 55.28 MiB | 10.02 MiB | **-72.4%** disk (`-71.2%` bytes) |
| **Stage 2: Browser-Chrome `WebGPU-DOOM.app` (Layers 1 + 2 + 3)** | 62 MiB | 61.61 MiB (`64,598,983 B`) | 65 (0) | 48.84 MiB | 22.25 MiB | 10.02 MiB | **-85.4%** disk (`-84.8%` bytes) |
| **Stage 3 (pre-unification base `index.html` only)** | 50 MiB | 49.49 MiB (`51,892,560 B`) | 65 (0) | 42.43 MiB | 17.98 MiB | 4.42 MiB | **-88.2%** disk (`-87.8%` bytes) |
| **Final Unified Chromeless `WebGPU-DOOM.app` (`shell.xhtml` + 32 WGSL filters + WAD/Mobile, L1+2+3)** | **52 MiB** | **51.33 MiB** (`53,820,770 B`) | **65 (0)** | **44.24 MiB** | **19.08 MiB** | **4.46 MiB** | **-87.7%** disk (**-87.3%** bytes, **8.2× smaller**) |
| *Reference: Headless Chocolate Doom (`doom-native-capture`)* | *678 KiB* | *678 KiB (+ 4.00 MiB `doom1.wad` = 4.66 MiB)* | *1 (+1 WAD)* | *—* | *—* | *—* | *Pure C/no HTML/CSS/WebGPU* |

### Stage 1 Empirical Profiling vs. Stage 2 Realized Savings

| Dimension | Baseline (`obj-webgpu-doom`) | Stage 1 Executed / Used | Stage 1 Confirmed 0-Cov / Unused | Stage 2 Final Measured |
| --- | ---: | ---: | ---: | ---: |
| **Total app bundle (`du -shL`)** | **424 MiB** (`404.22 MiB` real) | — | — | **62 MiB** (`61.61 MiB` real, **-85.4%**) |
| **ThinLTO functions clipped (Layer 2)** | 432,410 (2,721 bitcode modules) | 72,252 exec + 145,717 allow + 10,584 unprof | **203,857 directly clipped (47.1%)** | Folded onto **1× 4-byte `brk #0x1`** (`--icf=all`) |
| **`XUL` Mach-O `__TEXT,__text`** | 114.41 MiB | 28.27 MiB (+3.92 MiB asm/Porffor) | 82.22 MiB (71.9%) | **22.25 MiB (-80.6%)** (incl. ~3.3 MiB Porffor DOOM) |
| **`XUL` Mach-O `__TEXT,__const` + `__cstring`** | 34.49 MiB | — | Cascade-dead rodata/strings | **21.36 MiB (-38.1%)** (`-13.13 MiB` dead-stripped) |
| **`XUL` Mach-O `__DATA_CONST` + `__DATA`** | 8.34 MiB | — | Dead vtables/tables | **4.53 MiB (-45.7%)** |
| **`XUL` Mach-O `__LINKEDIT`** | 57.80 MiB (unstripped) | — | ~52+ MiB local symtabs | **0.50 MiB (-99.1%)** |
| **`libgkcodecs.dylib`** | 7.79 MiB | 1 exec / 6,148 0-cov (99.98% dead) | 7.72+ MiB | **0.07 MiB (-99.1%, 75,376 B)** |
| **`Contents/MacOS` non-`XUL` binaries/dylibs** | 39.21 MiB (22 entries) | 5.75 MiB active | 22.70 MiB 0-load + 10.76 MiB codecs | **2.67 MiB (-93.2%, 9 entries)** |
| **`Contents/Resources` real files** | 149.60 MiB (8,438 files) | 32.12 MiB (1,325 files, incl. 4 MiB WAD) | 117.48 MiB unused/dup dylibs | **10.02 MiB (-93.3%)** (`omni.ja` `5.91 MiB` + `browser/omni.ja` `2.66 MiB`) |

> **Why baseline `du -shL` is 424 MiB while real file bytes are 404.22 MiB:** Baseline `obj-webgpu-doom/dist/Nightly.app` consists of 8,479 loose unpacked files & symlinks, incurring ~20 MiB of APFS 4 KiB allocation-block slack. Packing the surviving resources into 65 self-contained files (`omni.ja` + `browser/omni.ja`, zero symlinks) eliminates the filesystem block overhead too (`61.61 MiB` real bytes = `62 MiB` on disk).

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

## 8. Stage 2 Implementation & Verified Results (`424 MiB → 62 MiB`)

Stage 2 built a dedicated pruned objdir (`~/src/mozilla-firefox+firefox/obj-webgpu-doom-pruned`, keeping `obj-webgpu-doom` untouched at 424 MiB for exact A/B comparison) and packaged a clean, double-clickable, self-contained **`WebGPU-DOOM.app`** across three composable layers.

### 8.1 Layer 1: Build-Time Subsystem Pruning (`native/mozconfig.pruned.template`)

- **22 disabled Gecko subsystems**: `--disable-jit`, `--disable-webrtc`, `--disable-jxl`, `--disable-webspeech`, `--disable-accessibility`, `--disable-parental-controls`, `--disable-necko-wifi`, `--disable-crashreporter`, `--disable-updater`, `--disable-eme`, `--disable-ctypes`, `--disable-negotiateauth`, `--disable-pref-extensions`, `--disable-printing`, `--disable-av1`, `--disable-geckodriver`, `--disable-default-browser-agent`, `--disable-webspeechtestbackend`, `--disable-tests`, `--disable-debug`, `--disable-debug-symbols`, `--without-onnx-runtime`, `--without-wasm-sandboxed-libraries`. *(Note: `--disable-backgroundtasks` was omitted because upstream Firefox `dom/quota/ActorsParent.cpp:142` lacks an `#ifdef` guard for `nsIBackgroundTasksRunner.h`.)*
- **`--enable-release` + `-Oz` + Cross-Language ThinLTO**: Enabling `--enable-release` was essential (without it, Gecko sets `developer_options=True`, forcing `-Clto=off` on Rust and disabling `-Wl,-dead_strip`). Combined with `--enable-optimize="-Oz"`, `RUSTC_OPT_LEVEL=z`, `--enable-lto=thin,cross`, `--enable-icf`, `STRIP_FLAGS="-x"`, and `LDFLAGS="-Wl,--icf=all -Wl,-dead_strip -Wl,-dead_strip_dylibs -Wl,--load-pass-plugin=..."`, Layer 1 alone cut `XUL` from **215.62 MiB → 98.95 MiB** (`__text` **114.41 → 55.28 MiB**) and the packaged app from **182 MiB → 117 MiB** (`116.61 MiB` real bytes). Full clean build took `9m 44s`; subsequent Layer 2 ThinLTO relinks via `--relink-only` take only **`~65 seconds`**.

### 8.2 Layer 2: Coverage-Guided LLVM 23 ThinLTO Function Clipping (`ClipUnusedFunctions.cpp`)

Upgrades added to [native/llvm-clip-pass/ClipUnusedFunctions.cpp](../native/llvm-clip-pass/ClipUnusedFunctions.cpp) for full-scale Gecko ThinLTO clipping:
1. **Linkage, visibility & COMDAT preservation**: `llvm::Function::deleteBody()` resets `internal`/`linkonce_odr` functions to `ExternalLinkage`; saving and restoring linkage, visibility, and COMDAT fixed duplicate-symbol errors in secondary dylibs (`libgkcodecs.dylib`).
2. **Crate-scoped Rust v0 demangling**: Cargo crate disambiguators (`Cs<hash>_`) shift between Stage 1's `-O2` coverage build and Stage 2's `-Oz` release build. Indexing zero/executed Rust symbols by `<instantiating_crate>|<llvm::rustDemangle()>` clips Rust functions accurately across hash shifts while never mis-clipping cross-crate MIR-inlined stdlib (`core`/`alloc`/`std`) helpers.
3. **ThinLTO `.llvm.<digits>` suffix stripping + C++ thunk protection**: Automatically normalizes ThinLTO promoted-local names and preserves `_ZTh[n]<N>_` non-virtual multiple-inheritance thunks whenever their underlying target method executed.
4. **Two-phase optimizer pipeline**: Runs at `OptimizerEarly` (pre-inlining, so clipped functions are never inlined into live callers) and follows with `GlobalDCEPass` at `OptimizerLast`, letting `ld64.lld --icf=all -dead_strip` fold every clipped function onto **one single 4-byte ARM64 `brk #0x1`** while cascade-deleting dead stdlib/container instantiations, string literals, lookup tables, and vtables.
5. **Iterative zero-trap hardening (`audit` → `diag` → `trap`)**:
   - **Non-fatal `GECKO_CLIP_MODE=audit`**: Emits a once-per-process `[CLIP-AUDIT] <sym>` notice without crashing, harvesting **1,195** runtime edge symbols (`native/coverage/audit_executed_symbols.txt`) introduced by `-Oz` outlining, compressed `omni.ja` (`nsZipArchive`/`zlib`/`expat`), real macOS LaunchServices / plain non-remote launches (e.g., `WindowActivatedEv`, `nsRemoteService`, `CFMessagePort`, `SIGTERM` teardown), and real-world edge cases discovered during verification:
     - **Physical OS mouse/keyboard IPC forwarding** (`BrowserParent::SendRealMouseEvent`, `IPC::ParamTraits<WidgetMouseEvent>`, `BrowserChild::RecvRealMouseEnterExitWidgetEvent`, `CoalescedMouseData`, `APZCCallbackHelper`) — bypassed by WebDriver BiDi synthetic events, caught immediately on real `open -n` testing!
     - **UTC midnight timezone date rollover** (`chrono::naive::date::NaiveDate::{pred_opt,succ_opt}`) — only executes when local calendar date differs from UTC calendar date (e.g., after 4:00 PM PST), allowlisted via `6chrono` / `PR_ExplodeTime` so the binary runs cleanly on every date/timezone!
     - **Graceful ESM rejection & deferred shutdown timers** (`ModuleLoaderBase::OnFetchFailed`, `DelayedRunnable` + `RegisterShutdownTask`, `IdleTimeGCTaskRunnable`, nested `_ZZNSt3__1` lambdas).
   - **Fatal `GECKO_CLIP_MODE=diag`**: Verified **0 `[CLIP-TRAP]` firings** across `verify-gecko-doom.mjs` and the full multi-session `run-coverage-suite.mjs`.
   - **Expanded Session 4 test coverage**: Added **Session 4 (Plain Non-Remote Cold & Warm Launch — no `--remote-debugging-port`)** to [native/scripts/run-coverage-suite.mjs](../native/scripts/run-coverage-suite.mjs), plus hardened [native/coverage/safety_allowlist.txt](../native/coverage/safety_allowlist.txt) (137 entries).

#### Layer 2 Final Measured Impact (2,721 ThinLTO Bitcode Modules)

- **Functions directly clipped**: **203,857 / 432,410 (47.1%)** (`183,335 / 362,131` [**50.6%**] C/C++ across 2,343 modules + `20,522 / 70,279` [**29.2%**] Rust across 378 modules); preserved `72,252` executed, `145,717` allowlisted (dead ones still cascade-deleted by `GlobalDCE`/`-dead_strip`), and `10,584` unprofiled.
- **Layer 2 byte reduction (beyond Layer 1 + Layer 3)**: Shrank `WebGPU-DOOM.app` from **117 MiB → 62 MiB** (`116.61 MiB → 61.61 MiB`, **`-55.00 MiB` / `-47.2%`** on top of Layer 1+3 alone!):
  - `XUL` file size: **98.95 MiB → 48.84 MiB** (**`-50.11 MiB` / `-50.6%`** from Layer 2; **`-77.3%`** vs 215.62 MiB baseline!)
  - `libgkcodecs.dylib`: **4.39 MiB → 0.07 MiB** (`75,376 B`, **`-99.1%`** vs 7.79 MiB baseline!)
  - `libnss3.dylib`: **3.02 MiB → 1.39 MiB** (`-54.0%`), `libmozglue.dylib`: **0.71 → 0.22 MiB** (`-69.0%`), `liblgpllibs.dylib`: **0.21 → 0.07 MiB** (`-66.7%`).

#### Exact `XUL` Mach-O Section Breakdown Across All Layers

| Variant | `XUL` File | `__TEXT,__text` | `__TEXT,__const` | `__TEXT,__cstring` | `__DATA_CONST` | `__DATA` | `__LINKEDIT` |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| **Baseline (`Nightly.app`)** | 215.62 MiB | 114.41 MiB | 30.36 MiB | 4.13 MiB | 5.84 MiB | 2.50 MiB | 57.80 MiB |
| **Layer 3 + `strip -x` alone** | 159.05 MiB | 114.41 MiB | 30.36 MiB | 4.13 MiB | 5.84 MiB | 2.50 MiB | 1.25 MiB |
| **Layer 1 + Layer 3 (unclipped)** | 98.95 MiB | 55.28 MiB | 29.88 MiB | 4.12 MiB | 5.55 MiB | 2.47 MiB | 1.11 MiB |
| **Final `WebGPU-DOOM.app` (L1+2+3)** | **48.84 MiB** (`-77.3%`) | **22.25 MiB** (`-80.6%`) | **19.52 MiB** (`-35.7%`) | **1.84 MiB** (`-55.4%`) | **2.55 MiB** (`-56.3%`) | **1.98 MiB** (`-20.8%`) | **0.50 MiB** (`-99.1%`) |

*(The remaining `19.52 MiB` `__TEXT,__const` floor is primarily monolithic ICU Unicode tables (`icudt78l_dat`) + WebRender/wgpu shader tables; the `22.25 MiB` `__TEXT,__text` includes `~3.3 MiB` of native Porffor AOT DOOM.)*

### 8.3 Layer 3: Self-Contained `WebGPU-DOOM.app` Packaging (`native/scripts/package-minimal-app.py`)

- **0 symlinks, 0 duplicate dylibs**: Materializes every kept file cleanly inside the bundle (65 total files, 0 external symlinks), removing all 37.13 MiB of duplicate `Contents/Resources/*.dylib` symlinks and all 12 dropped MacOS binaries (`libonnxruntime.dylib`, `libGLESv2.dylib`, `libmozinference.dylib`, `libmozavcodec.dylib`, `libmozavutil.dylib`, `libEGL.dylib`, `nmhproxy`, `certutil`, `pingsender`, `pk12util`, `security-module-helper.app`, `media-plugin-helper.app`, `xpcshell`).
- **DEFLATE level-9 `omni.ja` packing**: Filters `Contents/Resources/` against the verified runtime access manifest ([native/coverage/accessed_resources.txt](../native/coverage/accessed_resources.txt), 1,325 files) + mandatory macOS/Gecko bootstrap files and packs:
  - `Contents/Resources/omni.ja`: 881 files, `19.95 MiB → 5.91 MiB` (70.4% compressed, embedding `4.00 MiB` `doom1.wad`!)
  - `Contents/Resources/browser/omni.ja`: 437 files, `11.96 MiB → 2.66 MiB` (77.8% compressed)
  - Outer macOS icons/metadata: `1.45 MiB` → total `Contents/Resources/` = **`10.02 MiB`** (down **-94.1%** from 169 MiB!).
- **Clean double-click macOS bundle**: Sets `CFBundleName`/`CFBundleDisplayName="WebGPU-DOOM"`, `CFBundleIdentifier="org.webgpu-doom.native"`, `ApplePersistenceIgnoreState=True`, `NSQuitAlwaysKeepsWindows=False` (eliminating macOS "Reopen" crash modals), isolated `LSEnvironment` (`MOZ_APP_DATA=~/Library/Application Support/WebGPU-DOOM`), offline `00-webgpu-doom.js` prefs (`about:webgpu-doom` homepage, `media.ffvpx.enabled=false`, ML/telemetry/Nimbus disabled), `llvm-strip -x`, and ad-hoc `codesign --force --deep --sign -`.

### 8.4 Final `WebGPU-DOOM.app` Anatomy (`62 MiB` / `61.61 MiB` Real Bytes)

| Component | Exact Size | Share | Notes |
| --- | ---: | ---: | --- |
| `Contents/MacOS/XUL` | **48.84 MiB** | 79.3% | Pruned & clipped Gecko + Metal WebGPU + Stylo CSS + HTML5 + Web Audio + ~3.3 MiB Porffor DOOM |
| `Contents/Resources/omni.ja` | **5.91 MiB** | 9.6% | 881 GRE chrome/ESM files including **4.00 MiB `doom1.wad`** |
| `Contents/Resources/browser/omni.ja` | **2.66 MiB** | 4.3% | 437 minimal browser startup chrome files + `00-webgpu-doom.js` |
| `Contents/MacOS/libnss3.dylib` | **1.39 MiB** | 2.3% | Clipped + stripped NSS/NSPR runtime |
| `Contents/Resources/{Assets.car,firefox.icns,…}` | **1.45 MiB** | 2.4% | macOS bundle icons, `MainMenu.nib`, cursors, manifests |
| `Contents/MacOS/{libfreebl3,libsoftokn3,libmozglue,liblgpllibs,libgkcodecs}.dylib` | **1.11 MiB** | 1.8% | Stripped active helper dylibs (`libgkcodecs` = 0.07 MiB) |
| `Contents/MacOS/{firefox,gpu-helper.app,plugin-container.app}` + plist/sig | **0.25 MiB** | 0.4% | Launcher, WebGPU GPU helper, Content helper, `Info.plist`, codesign |
| **Total Self-Contained `WebGPU-DOOM.app`** | **61.61 MiB** (`62M` `du -shL`) | **100%** | **65 files, 0 symlinks** (vs **424M** / `404.22 MiB` baseline!) |

### 8.5 Complete Verification Matrix (100% Pass, 0 Crashes)

- **Real macOS LaunchServices double-click (`open -n WebGPU-DOOM.app`)**: Cold & warm launches both opened directly into `about:webgpu-doom`, created isolated `~/Library/Application Support/WebGPU-DOOM`, rendered 60+ Metal WebGPU frames, stayed alive cleanly, and exited with **0 crash reports**.
- **`verify-gecko-doom.mjs` (`--app .../WebGPU-DOOM.app/Contents/MacOS/firefox`)**: **22/22 PASS** (5 visually distinct screenshots: Title → E1M1 → Gameplay → Automap → Controls+Crosshair, `js_eval_count=0`, Metal WebGPU, Web Audio, `localStorage`).
- **`run-coverage-suite.mjs --include-standalone` (Sessions 1–4)**: **100% PASS in 105.0s** (faster than 120.8s baseline!), covering all 9 Episode 1 maps (`E1M1`–`E1M9`), warm restart, cold/warm standalone BiDi, and cold/warm plain non-remote launches, 8/8 visually distinct checkpoints, `js_eval_count=0`, **0 traps**, **0 new `.ips` crash reports**.
- **Web & Visual Regression Parity**: `npm run typecheck`, `npm run build`, full `npm test`, `npm run demotrace -- DEMO1/DEMO2/DEMO3`, and `npm run test:visual` (**8/8 scenarios, 32/32 frames PASS**) all untouched and 100% green.

---

## 8B. Stage 3: Minimal Chromeless Standalone Game Shell & Re-Pruning (`62 MiB → 50 MiB`)

### 8B.1 Replacing Firefox Browser Chrome (`0004-chromeless-webgpu-doom-shell.patch`)

Opening the Stage 2 bundle still launched a full Firefox browser window (`browser.xhtml`, 84 CSS px of tab strip, Back/Forward/Reload, editable `about:webgpu-doom` URL bar, bookmarks, extensions, and hamburger menu). Patch [native/gecko-patches/0004-chromeless-webgpu-doom-shell.patch](../native/gecko-patches/0004-chromeless-webgpu-doom-shell.patch) replaces the entire Firefox browser shell with a standalone, locked-down macOS game window (**5.0 KiB compressed** total across 4 files inside `omni.ja`):

- **`chrome://webgpu-doom/content/shell.xhtml` + `shell.js`** (`toolkit/content/webgpu-doom/`):
  - Single full-bleed `<browser id="doom-browser" type="content" remote="true" remoteType="privilegedabout" primary="true" flex="1"/>` occupying **100% of the window's content area** (`1024×728` CSS px inside a `1024×760` outer window; zero tab strip, zero URL bar, zero toolbars).
  - Clean macOS native game polish: window title `"WebGPU-DOOM"`, minimal macOS `<menubar>` (`WebGPU-DOOM` → Quit `Cmd+Q`; `Window` → Minimize `Cmd+M`, Zoom, Enter Full Screen `Ctrl+Cmd+F`), `<popupset id="mainPopupSet"/>` for native `<select>` dropdowns (`#render-pack`), red close button / `Cmd+W` exits cleanly.
  - **Navigation & Tab/Window Lockdown**:
    - `window.browserDOMWindow` rejects all popup/new-tab/new-window requests (`NS_ERROR_ABORT`).
    - `nsIWebProgressListener` enforces top-level URL strictly equal to `about:webgpu-doom`.
    - Capturing keydown guard blocks browser shortcuts (`Cmd+T`, `Cmd+N`, `Cmd+Shift+P`, `Cmd+L`, `Cmd+K`, `Cmd+O`, `Cmd+Shift+T`, `Cmd+1..9`, `Cmd+R`, `Cmd+,`, `Cmd+Alt+I/J/K/C`, `Cmd+U`, `Cmd+H/Y/B/J`) while passing all DOOM gameplay keys (`WASD`, arrows, `1`–`7`, `Ctrl`, `Alt`/`Option`, `Space`, `Tab` automap, `Esc`, `F1`–`F12`), mouse + pointer lock, `#controls-panel`, `localStorage`, and native Web Audio untouched.
    - Disables `contextmenu`, `dragover`/`drop` URL navigation, middle-click open, and `devtools.policy.disabled = true`.
    - Exposes a minimal read-only single-tab `window.gBrowser` / `window.gBrowserInit` facade (`addTab()` throws `NS_ERROR_ABORT`) so WebDriver BiDi verification works cleanly without `browser.xhtml`.
- **`chrome://webgpu-doom/content/hiddenWindow.xhtml` + `hiddenWindow.js`**: Minimal macOS hidden window replacing `hiddenWindowMac.xhtml` with zero `browser/` JS/Fluent dependencies.
- **Complete Browser Subsystem Bypass**:
  - `browser/components/BrowserComponents.manifest`: gates `BrowserGlue` behind `#ifdef WEBGPU_DOOM_ENABLE_FIREFOX_CHROME`, eliminating `BrowserGlue`, `SessionStore`, `Places`, `Urlbar`, `Tabbrowser`, `Nimbus`, `CustomizableUI`, and `Sidebar` startup completely.
  - `browser/components/{components.conf,profiles/components.conf,installerprefs/components.conf,taskbartabs/components.conf}`: empties browser command-line handlers so `toolkit/components/DefaultCLH.sys.mjs` opens `toolkit.defaultChromeURI = "chrome://webgpu-doom/content/shell.xhtml"` directly as a singleton window.
  - `toolkit/mozapps/extensions/amManager.sys.mjs`: gates `AddonManager` / `XPIProvider` startup on `webgpu-doom.disableAddons = true`, preventing built-in `moz-extension://` add-ons from loading.

### 8B.2 Fresh Unified Single-Entrypoint Chromeless Coverage & Re-Pruning Results (`61.61 MiB → 51.33 MiB`)

Re-running the full cross-language LLVM IR PGO + `dyld` + `[fs-trace]` pipeline (`188` `.profraw` files across 28 PIDs, `0 LLVM Profile Error` lines) and `audit` → fatal `diag` (0 `[CLIP-TRAP]` firings) → release `trap` on the rebased **unified single-entrypoint** chromeless shell (`stage-about-html.mjs` from root `index.html`, WebGPU-only `native/doom/entry.ts` with `0` WebGL2 files bundled) delivered full live Metal WGSL post-processing + Per-Object Filters + Ultimate DOOM/BYO-WAD + Touch/Mobile config sheet + offline `<textarea>` WGSL editor for only `+1.84 MiB` over the pre-unification base-only chromeless build (`49.49 MiB → 51.33 MiB`):

| Metric | Stage 2 Browser Chrome (`browser.xhtml`) | Stage 3 Pre-Unification (`shell.xhtml`, base HTML) | Stage 3 Unified Chromeless (`shell.xhtml` + 32 WGSL filters + WAD/Mobile) | Delta vs Stage 2 / Baseline |
| --- | ---: | ---: | ---: | ---: |
| **Total `WebGPU-DOOM.app` (`du -shL` / real)** | **62 MiB** (`61.61 MiB` / `64,598,983 B`) | 50 MiB (`49.49 MiB` / `51,892,560 B`) | **52 MiB** (`51.33 MiB` / `53,820,770 B`) | **-10.28 MiB (-16.7%)** vs #35; **-87.7% / 8.2×** vs 424 MiB |
| **Profiled functions executed (PGO)** | 483,327 / 1,976,645 (24.5%) | 372,906 / 1,976,645 (18.9%) | **382,483 / 1,976,645 (19.4%)** | **+100,844 newly zero-coverage funcs** (`1,594,162`, 80.7%) |
| **ThinLTO functions clipped (Layer 2)** | 203,857 / 432,410 (47.1%) | 221,557 / 432,410 (51.2%) | **218,650 / 432,410 (50.6%)** | **+14,793 more clipped** (`exec=56,756`, `allow=146,475`) |
| **`XUL` final stripped file size** | 48.84 MiB | 42.43 MiB | **44.24 MiB** (`-79.5%` vs 215.62 MiB) | **-4.60 MiB (-9.4%)** (incl. Porffor WGSL + WAD/Mobile UI) |
| **`XUL` `__TEXT,__text`** | 22.25 MiB | 17.98 MiB | **19.08 MiB** (`-83.3%` vs 114.41 MiB) | **-3.17 MiB (-14.2%)** |
| **`XUL` `__TEXT,__const` + `__cstring`** | 21.36 MiB (`19.52` + `1.84`) | 20.34 MiB (`18.92` + `1.42`) | **20.81 MiB** (`19.34` + `1.48`) | **-0.55 MiB** (`__cstring` `-19.6%`) |
| **`XUL` `__DATA_CONST` + `__DATA`** | 4.53 MiB (`2.55` + `1.98`) | 3.50 MiB (`1.66` + `1.84`) | **3.71 MiB** (`1.84` + `1.87`) | **-0.82 MiB** (`__DATA_CONST` `-27.8%`) |
| **Accessed `Contents/Resources` (raw)** | 1,325 files (`32.12 MiB`) | 319 files (`9.00 MiB`) | **347 files** (+28 toolkit `<select>`/`<textarea>` CSS) | **-978 files (-73.8%)** |
| **`Contents/Resources/omni.ja` (DEFLATE-9)** | 5.91 MiB (881 files) | 2.93 MiB (288 files) | **2.97 MiB (317 files)** | **-2.94 MiB (-49.7%)** (`1.67 MiB` is `doom1.wad`!) |
| **`Contents/Resources/browser/omni.ja`** | 2.66 MiB (437 files) | 0.04 MiB (26 files) | **0.04 MiB (25 files, 46 KiB)** | **-2.62 MiB (-98.3%)** |
| **Total `Contents/Resources/`** | 10.02 MiB | 4.42 MiB | **4.46 MiB** (`-97.4%` vs 169 MiB disk) | **-5.56 MiB (-55.5%)** |
| **Helper dylibs (`libnss3`, `libmozglue`, etc.)** | 2.50 MiB (`libnss3`: `1.39 MiB`) | 2.40 MiB (`libnss3`: `1.30 MiB`) | **2.40 MiB** (`libnss3`: `1.30 MiB`, `libmozglue`: `0.20 MiB`) | **-0.10 MiB** |
| **Audit symbols harvested (`audit_executed_symbols.txt`)** | 1,195 symbols | 679 symbols | **1,605 symbols** (incl. LaunchServices, `<select>`/`<textarea>`, CSS Grid/custom-props/safe-area-inset for WAD + Mobile UI) | Full upstream feature audit |

#### Final Chromeless Hardening Discoveries
Testing the final stripped `trap` binary under real macOS LaunchServices (`open -n WebGPU-DOOM.app`) and full multi-session load caught four subtle concurrency/OS-lifecycle edge paths that we hardened in [native/coverage/safety_allowlist.txt](../native/coverage/safety_allowlist.txt) (156 entries):
1. **Rust multi-core lock contention (`parking_lot::raw_mutex::RawMutex::lock_slow`)**: Under GPU/CPU contention between `BgIOThreadPool #1` (`wgpu_bindings::server` `Device::poll`) and the main thread, `RawMutex::lock` branches off its fast-path `casab` into `lock_slow`. Allowlisting `11parking_lot`, `16parking_lot_core`, `8lock_api`, and `9MutexImpl` makes mutex contention trap-free.
2. **Transient GPU startup hang notification & critical logger**: Cold LaunchServices GPU shader compilation can fire `PGPUParent::SendBHRThreadHang`, `CriticalLogger`, and `GPUProcessManager`. Allowlisting `BHRThreadHang`, `HangDetails`, `CriticalLogger`, and `GPUProcessManager` prevents transient startup hiccups from trapping.
3. **macOS focus/blur, compacting GC & popup/cache teardown**: Alt-tabbing / lowering the game window (`nsFocusManager::WindowLowered/Blur`, `StopIMEStateManagement`, `MenuBarListener`), compacting GC wrapper moves (`ObjectMoved`, `const js::gc::*` via `_ZNK2js2gc`), native `<select>`/`<textarea>` blur-cache expiration (`ExpirationTrackerObserver`), and popup APZ layer-tree removal (`NotifyLayerTreeRemoved`) are now protected too.
4. **LaunchServices delayed timers & pointer hit-testing**: Cold/warm LaunchServices `open -n` auditing harvested `nsIWidget::TopLevelWidgetToScreenOffset`, APZ hit-testing/wheel-transaction, and delayed NSS/certStorage/SQLite startup paths into `audit_executed_symbols.txt`.

### 8B.3 Final Unified Chromeless `WebGPU-DOOM.app` Verification (100% Pass, 0 Traps, 0 Crashes)

- **Fatal `GECKO_CLIP_MODE=diag` build (`57.27 MiB`)**: **0 `[CLIP-TRAP]` firings** across `verify-gecko-doom.mjs` (29/29 PASS), 4-session `run-coverage-suite.mjs --include-standalone`, and extra upstream feature verification (WAD popover, Touch Controls -> mobile sheet -> Graphics/Controls tabs -> undock -> Auto round-trip, Render Pack offline fallback, responsive resize).
- **Final Release `GECKO_CLIP_MODE=trap` `WebGPU-DOOM.app` (`52M` disk / `51.33 MiB` / `53,820,770 B`, 65 files, 0 symlinks, `codesign --verify --deep --strict` OK)**:
  - **`verify-gecko-doom.mjs`**: **29/29 PASS** including all 4 chromeless lockdown assertions (single `about:webgpu-doom` context and single window after `Cmd+T/L/N/Shift+P/K/O/,`, full-bleed `1024×728` CSS viewport inside `1024×760` outer window, programmatic `browsingContext.create({type:'tab'})` rejected), unified `#renderer-select` disabled-WebGL verification, live Metal WGSL `MattiasCRT` post-processing + Graphical Filters panel + Water PBR toggle, offline `<textarea>` WGSL shader editor (`0` CDN errors), Controls + Crosshair, Automap, Audio, `localStorage`, and `js_eval_count = 0`.
  - **`run-coverage-suite.mjs --include-standalone` (Sessions 1–4)**: **100% PASS in `106.8 s`**, covering E1M1–E1M9 (15 builds), unified filters/editor, warm restart, standalone cold/warm BiDi, and plain non-remote cold/warm launches with 8/8 distinct checkpoints and `js_eval_count = 0`.
  - **Extra upstream feature verification**: WAD popover, Touch Controls On -> mobile config sheet (Graphics/Controls tabs) -> Off -> Auto round-trip, Render Pack offline fallback, and mobile/desktop responsive resize all passed cleanly with `js_eval_count = 0` and 0 traps.
  - **Real macOS LaunchServices double-click (`open -n WebGPU-DOOM.app`)**: Cold & warm launches both created isolated `~/Library/Application Support/WebGPU-DOOM`, reached 180+ Metal WebGPU frames cleanly with `js_eval_count = 0`, exited cleanly, and produced **0 new `.ips` crash reports**.
  - **Web Parity (untouched, `0` edits under `src/`)**: `npm run typecheck`, `npm run build`, full `npm test` (30/30 suites), `npm run test:visual`, and `npm run demotrace -- DEMO1/DEMO2/DEMO3` (0-byte diff vs `upstream/main`) remain 100% green.

---

## 9. Reproducible Commands & Artifact Index

### Single-Command Reproducible Pipeline

```sh
# Stage 1: Build instrumented Gecko & collect cross-language LLVM IR PGO + runtime traces
npm run build:native:cov
npm run native:coverage

# Stage 2 + Chromeless Shell: Build & package the chromeless 50 MiB self-contained WebGPU-DOOM.app
npm run build:native:pruned

# Optional: Build fatal diagnostic-trap verification bundle (for hardening new features)
npm run build:native:pruned:diag

# Fast ~65s ThinLTO relink after updating safety_allowlist.txt or audit_executed_symbols.txt
./native/scripts/build-gecko-pruned.sh --mode trap --relink-only

# Launch WebGPU-DOOM.app directly at about:webgpu-doom
npm run start:native:pruned
open ~/src/mozilla-firefox+firefox/obj-webgpu-doom-pruned/dist/WebGPU-DOOM.app
```

### Committed Repository Files (`feat/gecko-coverage-pruning`)

| Path | Purpose |
| --- | --- |
| [native/scripts/run-coverage-suite.mjs](../native/scripts/run-coverage-suite.mjs) | 4-session (9-phase E1M1–E1M9 + warm + standalone + plain non-remote launch) native `about:webgpu-doom` coverage driver |
| [native/mozconfig.coverage.template](../native/mozconfig.coverage.template) | Cross-language LLVM IR PGO + `-disable-preinline` Gecko mozconfig (`obj-webgpu-doom-cov`) |
| [native/scripts/build-gecko-coverage.sh](../native/scripts/build-gecko-coverage.sh) | Reproducible instrumented Gecko build script (`npm run build:native:cov`) |
| [native/scripts/trace-file-opens.c](../native/scripts/trace-file-opens.c) | macOS `__DATA,__interpose` syscall file-open tracer (`libtrace_opens.dylib`) |
| [native/scripts/collect-gecko-coverage.sh](../native/scripts/collect-gecko-coverage.sh) | End-to-end coverage run, `llvm-profdata merge`, and analysis orchestrator (`npm run native:coverage`) |
| [native/scripts/analyze-gecko-coverage.py](../native/scripts/analyze-gecko-coverage.py) | Joins `.profdata`, Mach-O `XUL` + secondary dylib symbols, subsystem dirs, `dyld` logs, and `[fs-trace]` |
| [native/llvm-clip-pass/ClipUnusedFunctions.cpp](../native/llvm-clip-pass/ClipUnusedFunctions.cpp) | LLVM 23 New Pass Manager ThinLTO zero-coverage function clipping pass (`trap`, `diag`, `audit`, `dryrun`) |
| [native/llvm-clip-pass/build-and-test.sh](../native/llvm-clip-pass/build-and-test.sh) | Builds `libClipUnusedFunctions.dylib` & runs end-to-end C++ + Rust ThinLTO/`--icf=all` proof |
| [native/mozconfig.pruned.template](../native/mozconfig.pruned.template) | Stage 2 Layer 1 pruned Gecko mozconfig (`obj-webgpu-doom-pruned`, 22 disabled subsystems, `-Oz`, cross-ThinLTO) |
| [native/scripts/build-gecko-pruned.sh](../native/scripts/build-gecko-pruned.sh) | Reproducible Stage 2 build, ThinLTO clipping & minimal packaging pipeline (`npm run build:native:pruned`) |
| [native/scripts/package-minimal-app.py](../native/scripts/package-minimal-app.py) | Stage 2 Layer 3 self-contained `WebGPU-DOOM.app` packager (DEFLATE-9 `omni.ja`, zero symlinks, isolated `MOZ_APP_DATA`, codesign) |
| [native/gecko-patches/0004-chromeless-webgpu-doom-shell.patch](../native/gecko-patches/0004-chromeless-webgpu-doom-shell.patch) | Chromeless standalone `shell.xhtml` + `hiddenWindow.xhtml` bypassing Firefox browser chrome, `BrowserGlue`, `AddonManager`, and `DevToolsStartup` |
| [native/coverage/coverage_manifest.json](../native/coverage/coverage_manifest.json) | Compact machine-readable empirical coverage summary |
| [native/coverage/accessed_resources.txt](../native/coverage/accessed_resources.txt) | Runtime-traced `Contents/Resources/` keep manifest (347 files for unified chromeless shell, down from 1,325) |
| [native/coverage/audit_executed_symbols.txt](../native/coverage/audit_executed_symbols.txt) | `-Oz`/`omni.ja`/plain-launch/LaunchServices/WAD+Mobile CSS audit keep-list (1,605 symbols) |
| [native/coverage/safety_allowlist.txt](../native/coverage/safety_allowlist.txt) | Safety allowlist substrings for `ClipUnusedFunctionsPass` (156 entries incl. lock-contention, BHR, focus/blur, popup teardown & GC) |
| [native/coverage/loaded_dylibs.txt](../native/coverage/loaded_dylibs.txt), [unused_dylibs.txt](../native/coverage/unused_dylibs.txt) | Runtime loaded vs. 0-load `Contents/MacOS` binary manifests |

### Local Build Outputs (Outside Git)

| Local Path | Size | Description |
| --- | ---: | --- |
| `~/src/mozilla-firefox+firefox/obj-webgpu-doom-pruned/dist/WebGPU-DOOM.app` | **52 MiB** (`51.33 MiB` real) | **Final self-contained unified chromeless pruned native app** (65 files, 0 symlinks, ad-hoc signed) |
| `~/src/mozilla-firefox+firefox/obj-webgpu-doom/dist/Nightly.app` | **424 MiB** (`404.22 MiB` real) | Untouched Stage 3 baseline Gecko build (kept intact for A/B comparison) |
| `~/src/mozilla-firefox+firefox/obj-webgpu-doom-pruned/dist/WebGPU-DOOM-layer1.app` | **117 MiB** (`116.61 MiB` real) | Layer 1 + Layer 3 unclipped comparison bundle |
| `/private/tmp/gecko-cov/analysis/{merged.profdata,zero_coverage_functions.txt,executed_functions.txt}` | 728 MiB | Merged LLVM IR PGO profile & exact symbol lists |
| `/tmp/gecko-cov/clip-pass/libClipUnusedFunctions.dylib` | 112 KiB | Compiled LLVM 23 ThinLTO clipping pass plugin |
