#!/usr/bin/env bash
# Launches the built native Porffor + Gecko WebGPU-DOOM browser directly at
# `about:webgpu-doom` using an isolated profile directory (never touching
# `~/Library/Application Support/Firefox`).
#
# Usage:
#   ./native/launch-gecko.sh [extra firefox args...]
#   ./native/launch-gecko.sh --open   # Launch via macOS Finder/LaunchServices

set -euo pipefail

GECKO_DIR="${GECKO_DIR:-$HOME/src/mozilla-firefox+firefox}"
APP_BUNDLE="${WEBGPU_DOOM_APP_BUNDLE:-$GECKO_DIR/obj-webgpu-doom/dist/Nightly.app}"
APP_BIN="$APP_BUNDLE/Contents/MacOS/firefox"
APP_DATA_DIR="${WEBGPU_DOOM_APP_DATA:-$HOME/Library/Application Support/WebGPU-DOOM}"
LOCAL_APP_DATA_DIR="${WEBGPU_DOOM_LOCAL_APP_DATA:-$HOME/Library/Caches/WebGPU-DOOM}"

if [[ ! -x "$APP_BIN" ]]; then
  echo "ERROR: Native Gecko binary not found at $APP_BIN" >&2
  echo "Build it first with: npm run build:native" >&2
  exit 1
fi

mkdir -p "$APP_DATA_DIR" "$LOCAL_APP_DATA_DIR"

if [[ "${1:-}" == "--open" ]]; then
  shift
  exec open "$APP_BUNDLE" "$@"
fi

export MOZ_APP_DATA="$APP_DATA_DIR"
export MOZ_LOCAL_APP_DATA="$LOCAL_APP_DATA_DIR"

exec "$APP_BIN" --no-remote about:webgpu-doom "$@"
