#!/usr/bin/env bash
# Builds a coverage-instrumented Gecko (`obj-webgpu-doom-cov`) using cross-language
# LLVM IR PGO (--enable-profile-generate=cross) with `-disable-preinline` so BOTH
# C/C++ (Clang 23) and Rust (rustc 1.100 / LLVM 23) emit exact per-function execution
# counts (without false zeros from inlining) while leaving the baseline
# `obj-webgpu-doom` untouched.
#
# Usage:
#   ./native/scripts/build-gecko-coverage.sh [--configure]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/../.." && pwd)"
GECKO_DIR="${GECKO_DIR:-$HOME/src/mozilla-firefox+firefox}"
FORCE_CONFIGURE=0

for arg in "$@"; do
  case "$arg" in
    --configure) FORCE_CONFIGURE=1 ;;
    -h|--help) sed -n '2,10p' "$0"; exit 0 ;;
    *) echo "Unknown option: $arg" >&2; exit 1 ;;
  esac
done

MOZCONFIG_PATH="$GECKO_DIR/mozconfig.webgpu-doom-cov"
cp "$REPO_ROOT/native/mozconfig.coverage.template" "$MOZCONFIG_PATH"

# Sync single unified index.html & style.css before building instrumented Gecko
mkdir -p "$GECKO_DIR/toolkit/content/webgpu-doom"
node "$REPO_ROOT/native/scripts/stage-about-html.mjs" \
  "$REPO_ROOT/index.html" \
  "$GECKO_DIR/toolkit/content/webgpu-doom/index.html"
cp "$REPO_ROOT/style.css" "$GECKO_DIR/toolkit/content/webgpu-doom/style.css"

export PATH="$HOME/.cargo/bin:$PATH"
export MOZCONFIG="$MOZCONFIG_PATH"

cd "$GECKO_DIR"
if [[ "$FORCE_CONFIGURE" -eq 1 ]] || [[ ! -f "$GECKO_DIR/obj-webgpu-doom-cov/config.status" ]]; then
  echo "[build-gecko-coverage] Running ./mach configure into obj-webgpu-doom-cov..."
  ./mach configure
fi

echo "[build-gecko-coverage] Running ./mach build into obj-webgpu-doom-cov..."
./mach build

APP_BUNDLE="$GECKO_DIR/obj-webgpu-doom-cov/dist/Nightly.app"
if [[ -d "$APP_BUNDLE" && -x "$REPO_ROOT/native/scripts/configure-nightly-app.sh" ]]; then
  "$REPO_ROOT/native/scripts/configure-nightly-app.sh" "$APP_BUNDLE"
fi

echo "[build-gecko-coverage] Instrumented Gecko ready: $APP_BUNDLE"
