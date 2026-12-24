#!/usr/bin/env bash
# Reproducible one-command build script for Native Porffor + Gecko (Zero-JS).
#
# Builds:
#   1. Porffor AOT C -> ARM64 static archive (libwebgpu_doom_porf.a) from unchanged TS
#      (--target doom     -> native/doom/entry.ts -> src/doom-webgpu.ts [default, WebGPU-only],
#       --target triangle -> native/triangle/main.ts [Stage 2 WebGPU triangle PoC])
#   2. Copies gecko_bridge.h, libwebgpu_doom_porf.a, unified index.html (staged via
#      stage-about-html.mjs), style.css, and doom1.wad into Gecko
#   3. Applies native/gecko-patches/*.patch if Gecko tree is clean/unpatched
#   4. Runs ./mach configure (when needed) and ./mach build with --disable-jit (JS_CODEGEN_NONE=1)
#
# Usage:
#   ./native/build-gecko.sh [--target doom|triangle] [--configure] [--skip-porffor]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
GECKO_DIR="${GECKO_DIR:-$HOME/src/mozilla-firefox+firefox}"
PORFFOR_DIR="${PORFFOR_DIR:-$HOME/src/CanadaHonk+porffor}"

TARGET="doom"
FORCE_CONFIGURE=0
SKIP_PORFFOR=0

while [[ $# -gt 0 ]]; do
  case "$1" in
    --target)
      TARGET="$2"
      shift 2
      ;;
    --configure)
      FORCE_CONFIGURE=1
      shift
      ;;
    --skip-porffor)
      SKIP_PORFFOR=1
      shift
      ;;
    -h|--help)
      sed -n '2,14p' "$0"
      exit 0
      ;;
    *)
      echo "Unknown option: $1" >&2
      exit 1
      ;;
  esac
done

case "$TARGET" in
  triangle)
    ENTRY="$REPO_ROOT/native/triangle/main.ts"
    PORF_OUT="$REPO_ROOT/native/build/triangle"
    ABOUT_HTML="$REPO_ROOT/native/triangle/about-index.html"
    ABOUT_CSS="$REPO_ROOT/native/triangle/style.css"
    ;;
  doom)
    ENTRY="$REPO_ROOT/native/doom/entry.ts"
    PORF_OUT="$REPO_ROOT/native/build/doom"
    ABOUT_HTML=""
    ABOUT_CSS="$REPO_ROOT/style.css"
    ;;
  *)
    echo "Invalid --target '$TARGET' (expected 'doom' or 'triangle')" >&2
    exit 1
    ;;
esac

ARCHIVE="$REPO_ROOT/native/build/libwebgpu_doom_porf.a"

echo "[build-gecko] repo:    $REPO_ROOT"
echo "[build-gecko] gecko:   $GECKO_DIR"
echo "[build-gecko] porffor: $PORFFOR_DIR"
echo "[build-gecko] target:  $TARGET ($ENTRY)"

if [[ ! -d "$GECKO_DIR" ]]; then
  echo "ERROR: Gecko checkout not found at $GECKO_DIR" >&2
  exit 1
fi
if [[ ! -d "$PORFFOR_DIR" ]]; then
  echo "ERROR: Porffor checkout not found at $PORFFOR_DIR" >&2
  exit 1
fi

# 1. Ensure Porffor dylib-embed patch is applied
if ! grep -q "defined(PORF_EMBED)" "$PORFFOR_DIR/compiler/render.js"; then
  echo "[build-gecko] Applying Porffor embed-dylib patch..."
  git -C "$PORFFOR_DIR" apply "$REPO_ROOT/native/porffor-patches/0001-embed-dylib-mode.patch"
fi

# 2. Ensure Gecko patches are applied if dom/webgpu_doom or chromeless shell does not exist yet
if [[ ! -d "$GECKO_DIR/dom/webgpu_doom" ]] && compgen -G "$REPO_ROOT/native/gecko-patches/*.patch" > /dev/null; then
  echo "[build-gecko] Applying Gecko patches from native/gecko-patches/..."
  for patch in "$REPO_ROOT"/native/gecko-patches/*.patch; do
    echo "  -> $(basename "$patch")"
    git -C "$GECKO_DIR" apply "$patch"
  done
elif [[ ! -f "$GECKO_DIR/toolkit/content/webgpu-doom/shell.xhtml" ]] && [[ -f "$REPO_ROOT/native/gecko-patches/0004-chromeless-webgpu-doom-shell.patch" ]]; then
  echo "[build-gecko] Applying chromeless shell patch 0004-chromeless-webgpu-doom-shell.patch..."
  git -C "$GECKO_DIR" apply "$REPO_ROOT/native/gecko-patches/0004-chromeless-webgpu-doom-shell.patch"
fi

# 3. Compile TypeScript -> Porffor AOT C -> static ARM64 archive
if [[ "$SKIP_PORFFOR" -eq 0 ]]; then
  echo "[build-gecko] Compiling $ENTRY via Porffor AOT..."
  PORFFOR_DIR="$PORFFOR_DIR" node --import "$REPO_ROOT/native/scripts/porffor-loader.mjs" \
    "$REPO_ROOT/native/scripts/compile-porffor.mjs" \
    --entry "$ENTRY" \
    --inject "$REPO_ROOT/native/runtime/gecko-globals.ts" \
    --out "$PORF_OUT" \
    --archive "$ARCHIVE"
fi

# 4. Sync bridge header, static archive, and about:webgpu-doom page + WAD assets into Gecko tree
mkdir -p "$GECKO_DIR/dom/webgpu_doom" "$GECKO_DIR/toolkit/content/webgpu-doom"
cp "$REPO_ROOT/native/bridge/gecko_bridge.h" "$GECKO_DIR/dom/webgpu_doom/gecko_bridge.h"
if [[ -n "$ABOUT_HTML" ]]; then
  cp "$ABOUT_HTML" "$GECKO_DIR/toolkit/content/webgpu-doom/index.html"
else
  node "$REPO_ROOT/native/scripts/stage-about-html.mjs" \
    "$REPO_ROOT/index.html" \
    "$GECKO_DIR/toolkit/content/webgpu-doom/index.html"
fi
cp "$ABOUT_CSS" "$GECKO_DIR/toolkit/content/webgpu-doom/style.css"
if [[ -f "$REPO_ROOT/doom1.wad" ]]; then
  if [[ ! -f "$GECKO_DIR/toolkit/content/webgpu-doom/doom1.wad" ]] || ! cmp -s "$REPO_ROOT/doom1.wad" "$GECKO_DIR/toolkit/content/webgpu-doom/doom1.wad"; then
    cp "$REPO_ROOT/doom1.wad" "$GECKO_DIR/toolkit/content/webgpu-doom/doom1.wad"
  fi
fi

DEST_ARCHIVE="$GECKO_DIR/dom/webgpu_doom/libwebgpu_doom_porf.a"
if [[ ! -f "$DEST_ARCHIVE" ]] || ! cmp -s "$ARCHIVE" "$DEST_ARCHIVE"; then
  cp "$ARCHIVE" "$DEST_ARCHIVE"
  # Force XUL relink when the Porffor static archive changes
  touch "$GECKO_DIR/dom/webgpu_doom/NativeWebGPUDoom.cpp"
fi

# 5. Prepare mozconfig and run ./mach configure / ./mach build
MOZCONFIG_PATH="$GECKO_DIR/mozconfig.webgpu-doom"
cp "$REPO_ROOT/native/mozconfig.template" "$MOZCONFIG_PATH"

export PATH="$HOME/.cargo/bin:$PATH"
export MOZCONFIG="$MOZCONFIG_PATH"

cd "$GECKO_DIR"
if [[ "$FORCE_CONFIGURE" -eq 1 ]] || [[ ! -f "$GECKO_DIR/obj-webgpu-doom/config.status" ]]; then
  echo "[build-gecko] Running ./mach configure..."
  ./mach configure
fi

echo "[build-gecko] Running ./mach build..."
./mach build

APP_BUNDLE="$GECKO_DIR/obj-webgpu-doom/dist/Nightly.app"
APP_BIN="$APP_BUNDLE/Contents/MacOS/firefox"

# 6. Configure macOS Nightly.app for clean double-click launch directly into
#    about:webgpu-doom with an isolated profile outside TCC-protected Firefox data
if [[ -d "$APP_BUNDLE" && -x "$REPO_ROOT/native/scripts/configure-nightly-app.sh" ]]; then
  "$REPO_ROOT/native/scripts/configure-nightly-app.sh" "$APP_BUNDLE"
fi

echo "[build-gecko] Build complete!"
echo "[build-gecko] Native app bundle: $APP_BUNDLE (double-click in Finder or run: open \"$APP_BUNDLE\")"
echo "[build-gecko] Native binary:     $APP_BIN"
echo "[build-gecko] Terminal launch:   npm run start:native"
