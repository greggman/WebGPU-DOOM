#!/usr/bin/env bash
# Reproducible Stage 2 build & minimal packaging pipeline for Native Porffor + Gecko
# WebGPU-DOOM (`obj-webgpu-doom-pruned` -> self-contained `WebGPU-DOOM.app`).
#
# Leaves the untouched baseline (`obj-webgpu-doom`, 424 MiB) intact!
#
# Combines all 3 pruning layers:
#   Layer 1: Build-time subsystem pruning (`native/mozconfig.pruned.template`),
#            --enable-release, -Oz (C/C++ + Rust), cross-language ThinLTO,
#            --icf=all, -dead_strip, -dead_strip_dylibs, strip -x.
#   Layer 2: Runtime coverage-guided LLVM 23 zero-coverage function clipping pass
#            inside ld64.lld across C/C++ and Rust ThinLTO bitcode (`diag` or `trap`).
#   Layer 3: Minimal self-contained `WebGPU-DOOM.app` packager (drops 0-load dylibs &
#            duplicates, filters Contents/Resources by runtime file-open trace, packs
#            DEFLATE level-9 `omni.ja` + `browser/omni.ja`, zero external symlinks,
#            isolated `MOZ_APP_DATA`, ad-hoc codesign).
#
# Usage:
#   ./native/scripts/build-gecko-pruned.sh [--mode trap|diag|layer1] [--relink-only]
#                                          [--configure] [--skip-porffor]
#                                          [--out-app <path/to/WebGPU-DOOM.app>]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
GECKO_DIR="${GECKO_DIR:-$HOME/src/mozilla-firefox+firefox}"
OBJDIR="${PRUNED_OBJDIR:-$GECKO_DIR/obj-webgpu-doom-pruned}"
ANALYSIS_DIR="${GECKO_COV_ANALYSIS_DIR:-/private/tmp/gecko-cov/analysis}"
CLIP_PLUGIN="${GECKO_CLIP_PLUGIN:-/tmp/gecko-cov/clip-pass/libClipUnusedFunctions.dylib}"

MODE="trap"
RELINK_ONLY=0
FORCE_CONFIGURE=0
SKIP_PORFFOR=0
OUT_APP=""

while [[ $# -gt 0 ]]; do
  case "$1" in
    --mode) MODE="$2"; shift 2 ;;
    --relink-only) RELINK_ONLY=1; shift ;;
    --configure) FORCE_CONFIGURE=1; shift ;;
    --skip-porffor) SKIP_PORFFOR=1; shift ;;
    --out-app) OUT_APP="$2"; shift 2 ;;
    -h|--help) sed -n '2,23p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

case "$MODE" in
  trap|diag|audit|layer1) ;;
  *) echo "Invalid --mode '$MODE' (expected trap, diag, audit, or layer1)" >&2; exit 1 ;;
esac

if [[ -z "$OUT_APP" ]]; then
  case "$MODE" in
    trap)   OUT_APP="$OBJDIR/dist/WebGPU-DOOM.app" ;;
    diag)   OUT_APP="$OBJDIR/dist/WebGPU-DOOM-diag.app" ;;
    audit)  OUT_APP="$OBJDIR/dist/WebGPU-DOOM-audit.app" ;;
    layer1) OUT_APP="$OBJDIR/dist/WebGPU-DOOM-layer1.app" ;;
  esac
fi

# 1. Ensure LLVM 23 clip pass plugin is built
if [[ ! -f "$CLIP_PLUGIN" ]]; then
  echo "[build-pruned] Building LLVM 23 clipping pass plugin -> $CLIP_PLUGIN ..."
  BUILD_ONLY=1 "$REPO_ROOT/native/llvm-clip-pass/build-and-test.sh" "$(dirname "$CLIP_PLUGIN")"
fi

# 1.5 Ensure chromeless shell patch is applied in Gecko checkout
if [[ ! -f "$GECKO_DIR/toolkit/content/webgpu-doom/shell.xhtml" ]] && [[ -f "$REPO_ROOT/native/gecko-patches/0004-chromeless-webgpu-doom-shell.patch" ]]; then
  echo "[build-pruned] Applying chromeless shell patch 0004-chromeless-webgpu-doom-shell.patch..."
  git -C "$GECKO_DIR" apply "$REPO_ROOT/native/gecko-patches/0004-chromeless-webgpu-doom-shell.patch"
fi

# 2. Optionally rebuild & sync Porffor AOT static archive + single unified HTML/CSS assets
if [[ "$RELINK_ONLY" -eq 0 ]]; then
  mkdir -p "$GECKO_DIR/dom/webgpu_doom" "$GECKO_DIR/toolkit/content/webgpu-doom"
  cp "$REPO_ROOT/native/bridge/gecko_bridge.h" "$GECKO_DIR/dom/webgpu_doom/gecko_bridge.h"
  node "$REPO_ROOT/native/scripts/stage-about-html.mjs" \
    "$REPO_ROOT/index.html" \
    "$GECKO_DIR/toolkit/content/webgpu-doom/index.html"
  cp "$REPO_ROOT/style.css" "$GECKO_DIR/toolkit/content/webgpu-doom/style.css"
  if [[ "$SKIP_PORFFOR" -eq 0 ]]; then
    echo "[build-pruned] Building Porffor AOT WebGPU-only archive (native/doom/entry.ts -> src/doom-webgpu.ts)..."
    PORFFOR_DIR="${PORFFOR_DIR:-$HOME/src/CanadaHonk+porffor}" \
      node --import "$REPO_ROOT/native/scripts/porffor-loader.mjs" \
      "$REPO_ROOT/native/scripts/compile-porffor.mjs" \
      --entry "$REPO_ROOT/native/doom/entry.ts" \
      --inject "$REPO_ROOT/native/runtime/gecko-globals.ts" \
      --out "$REPO_ROOT/native/build/doom" \
      --archive "$REPO_ROOT/native/build/libwebgpu_doom_porf.a"
    if [[ ! -f "$GECKO_DIR/dom/webgpu_doom/libwebgpu_doom_porf.a" ]] || ! cmp -s "$REPO_ROOT/native/build/libwebgpu_doom_porf.a" "$GECKO_DIR/dom/webgpu_doom/libwebgpu_doom_porf.a"; then
      cp "$REPO_ROOT/native/build/libwebgpu_doom_porf.a" "$GECKO_DIR/dom/webgpu_doom/libwebgpu_doom_porf.a"
      touch "$GECKO_DIR/dom/webgpu_doom/NativeWebGPUDoom.cpp"
    fi
  fi
fi

# 3. Prepare mozconfig
MOZCONFIG_PATH="$GECKO_DIR/mozconfig.webgpu-doom-pruned"
cp "$REPO_ROOT/native/mozconfig.pruned.template" "$MOZCONFIG_PATH"

export PATH="$HOME/.cargo/bin:$PATH"
export MOZCONFIG="$MOZCONFIG_PATH"
export GECKO_CLIP_PLUGIN="$CLIP_PLUGIN"

cd "$GECKO_DIR"
if [[ "$FORCE_CONFIGURE" -eq 1 ]] || [[ ! -f "$OBJDIR/config.status" ]]; then
  echo "[build-pruned] Running ./mach configure into $OBJDIR..."
  unset GECKO_CLIP_ZERO_LIST GECKO_CLIP_EXECUTED_LIST GECKO_CLIP_ALLOWLIST GECKO_CLIP_MODE GECKO_CLIP_STATS_FILE
  ./mach configure
fi

# 4. Configure Layer 2 LLVM clipping environment
STATS_FILE="/private/tmp/gecko-cov/clip-stats-${MODE}.tsv"
rm -f "$STATS_FILE"

if [[ "$MODE" == "layer1" ]]; then
  echo "[build-pruned] Mode=layer1 (unclipped -Oz + ThinLTO + --icf=all + strip -x)"
  unset GECKO_CLIP_ZERO_LIST GECKO_CLIP_EXECUTED_LIST GECKO_CLIP_ALLOWLIST GECKO_CLIP_MODE GECKO_CLIP_STATS_FILE
else
  ZERO_LIST="$ANALYSIS_DIR/zero_coverage_functions.txt"
  EXEC_LIST="$ANALYSIS_DIR/executed_functions.txt"
  EXTRA_EXEC="$REPO_ROOT/native/coverage/audit_executed_symbols.txt"
  ALLOW_LIST="$REPO_ROOT/native/coverage/safety_allowlist.txt"
  if [[ ! -f "$ZERO_LIST" || ! -f "$EXEC_LIST" ]]; then
    echo "ERROR: Coverage profile lists not found in $ANALYSIS_DIR" >&2
    echo "Run 'npm run native:coverage' first to generate zero_coverage_functions.txt and executed_functions.txt." >&2
    exit 1
  fi
  export GECKO_CLIP_ZERO_LIST="$ZERO_LIST"
  export GECKO_CLIP_EXECUTED_LIST="$EXEC_LIST"
  if [[ -f "$EXTRA_EXEC" ]]; then
    export GECKO_CLIP_EXTRA_EXECUTED="$EXTRA_EXEC"
  else
    unset GECKO_CLIP_EXTRA_EXECUTED
  fi
  export GECKO_CLIP_ALLOWLIST="$ALLOW_LIST"
  export GECKO_CLIP_MODE="$MODE"
  export GECKO_CLIP_STATS_FILE="$STATS_FILE"
  echo "[build-pruned] Mode=$MODE (LLVM 23 ThinLTO clipping active!)"
  echo "  zero list:  $ZERO_LIST"
  echo "  exec list:  $EXEC_LIST"
  echo "  extra exec: ${GECKO_CLIP_EXTRA_EXECUTED:-<none>}"
  echo "  allowlist:  $ALLOW_LIST"
  echo "  stats file: $STATS_FILE"
fi

# 5. Always remove ThinLTO-linked target Mach-O dylibs before ./mach build so
# switching between audit / diag / trap / layer1 NEVER mixes stale dylibs from
# a prior clip mode (~60-90s incremental ThinLTO relink!).
echo "[build-pruned] Removing staged & built XUL + secondary ThinLTO dylibs so all dylibs match --mode $MODE..."
rm -f \
  "$OBJDIR/toolkit/library/build/XUL" \
  "$OBJDIR/dist/bin/XUL" \
  "$OBJDIR/dist/Nightly.app/Contents/MacOS/XUL" \
  "$OBJDIR/media/ffvpx/libavcodec/libmozavcodec.dylib" \
  "$OBJDIR/config/external/gkcodecs/libgkcodecs.dylib" \
  "$OBJDIR/dist/bin/libgkcodecs.dylib" \
  "$OBJDIR/dist/Nightly.app/Contents/MacOS/libgkcodecs.dylib" \
  "$OBJDIR/security/nss/lib/nss/nss_nss3/libnss3.dylib" \
  "$OBJDIR/dist/bin/libnss3.dylib" \
  "$OBJDIR/dist/Nightly.app/Contents/MacOS/libnss3.dylib" \
  "$OBJDIR/mozglue/build/libmozglue.dylib" \
  "$OBJDIR/dist/bin/libmozglue.dylib" \
  "$OBJDIR/dist/Nightly.app/Contents/MacOS/libmozglue.dylib" \
  "$OBJDIR/config/external/lgpllibs/liblgpllibs.dylib" \
  "$OBJDIR/dist/bin/liblgpllibs.dylib" \
  "$OBJDIR/dist/Nightly.app/Contents/MacOS/liblgpllibs.dylib"

echo "[build-pruned] Running ./mach build..."
./mach build

if [[ -f "$STATS_FILE" ]]; then
  python3 - "$STATS_FILE" <<'PY'
import sys
mods = total = clipped = ex = allow = unk = 0
for line in open(sys.argv[1]):
    p = line.rstrip("\n").split("\t")
    if len(p) == 6:
        mods += 1
        total += int(p[1]); clipped += int(p[2]); ex += int(p[3])
        allow += int(p[4]); unk += int(p[5])
pct = (clipped / total * 100.0) if total else 0.0
print(f"[build-pruned] LLVM Clip Stats ({mods:,} ThinLTO modules): "
      f"clipped={clipped:,}/{total:,} ({pct:.1f}%), exec={ex:,}, allow={allow:,}, unprofiled={unk:,}")
PY
fi

# 6. Package minimal self-contained WebGPU-DOOM.app (Layer 3)
echo "[build-pruned] Packaging minimal self-contained app -> $OUT_APP ..."
python3 "$SCRIPT_DIR/package-minimal-app.py" \
  --src-app "$OBJDIR/dist/Nightly.app" \
  --out-app "$OUT_APP"

echo "[build-pruned] Done! Launch with:"
echo "  open \"$OUT_APP\""
