#!/usr/bin/env bash
# End-to-end Gecko runtime coverage collection & analysis pipeline (Stage 1).
#
# Runs:
#   - Session 1 & 2: Expanded native coverage test suite (`run-coverage-suite.mjs`)
#     against instrumented Gecko (`obj-webgpu-doom-cov`) with canonical realpath
#     `LLVM_PROFILE_FILE` (required for macOS Seatbelt `SandboxPolicyPGO` so
#     content, GPU, and utility child processes flush `.profraw` cleanly!),
#     `DYLD_PRINT_LIBRARIES=1`, and `libtrace_opens.dylib` file-open tracing.
#   - Session 3 (cold & warm): Standalone `MOZ_APP_DATA` launches without `-profile`
#     or URL args exercising `SelectStartupProfile()` / `profiles.ini` /
#     `00-webgpu-doom.js` homepage startup and clean `browser.close` flush.
#
# Then merges all parent/content/GPU/utility `.profraw` files with `llvm-profdata`
# and runs `analyze-gecko-coverage.py` to produce exact executed vs. 0-coverage
# function whitelists, Mach-O `__TEXT` subsystem byte-cost tables, dead dylib
# lists, and unused `Contents/Resources` lists under `/tmp/gecko-cov/analysis/`.
#
# Usage:
#   ./native/scripts/collect-gecko-coverage.sh [--out /tmp/gecko-cov]

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
GECKO_DIR="${GECKO_DIR:-$HOME/src/mozilla-firefox+firefox}"
BASE_OBJDIR="${BASE_OBJDIR:-$GECKO_DIR/obj-webgpu-doom}"
COV_OBJDIR="${COV_OBJDIR:-$GECKO_DIR/obj-webgpu-doom-cov}"
OUT_ROOT="${OUT_ROOT:-/tmp/gecko-cov}"

while [[ $# -gt 0 ]]; do
  case "$1" in
    --out) OUT_ROOT="$2"; shift 2 ;;
    -h|--help) sed -n '2,22p' "$0"; exit 0 ;;
    *) echo "Unknown option: $1" >&2; exit 1 ;;
  esac
done

COV_APP="$COV_OBJDIR/dist/Nightly.app"
COV_BIN="$COV_APP/Contents/MacOS/firefox"
BASE_APP="$BASE_OBJDIR/dist/Nightly.app"
BASE_XUL="$BASE_APP/Contents/MacOS/XUL"

if [[ ! -x "$COV_BIN" ]]; then
  echo "ERROR: Instrumented Gecko binary not found at $COV_BIN" >&2
  echo "Build it first with: ./native/scripts/build-gecko-coverage.sh" >&2
  exit 1
fi

mkdir -p "$OUT_ROOT"
# Canonicalize OUT_ROOT (e.g. /tmp -> /private/tmp) for macOS Seatbelt SandboxPolicyPGO!
OUT_ROOT="$(cd "$OUT_ROOT" && pwd -P)"

PROF_DIR="$OUT_ROOT/profraw"
SUITE_DIR="$OUT_ROOT/cov-suite"
ANALYSIS_DIR="$OUT_ROOT/analysis"

rm -rf "$PROF_DIR" "$SUITE_DIR"
mkdir -p "$PROF_DIR" "$SUITE_DIR" "$ANALYSIS_DIR"

echo "[collect-coverage] Phase A: Running expanded native coverage suite + standalone cold/warm launches against $COV_BIN ..."
node "$SCRIPT_DIR/run-coverage-suite.mjs" \
  --app "$COV_BIN" \
  --out "$SUITE_DIR" \
  --prof-dir "$PROF_DIR" \
  --trace-fs \
  --trace-dyld \
  --include-standalone \
  --port "${BIDI_PORT:-19490}"

PROF_COUNT=$(find "$PROF_DIR" -name '*.profraw' -size +0c | wc -l | tr -d ' ')
echo "[collect-coverage] Collected $PROF_COUNT non-empty .profraw files in $PROF_DIR"
ls -lh "$PROF_DIR" | head -n 40

echo "[collect-coverage] Phase B: Merging .profraw files & analyzing exact function/subsystem/dylib/resource coverage ..."
python3 "$SCRIPT_DIR/analyze-gecko-coverage.py" \
  --xul "$BASE_XUL" \
  --objdir "$BASE_OBJDIR" \
  --app-bundle "$COV_APP" \
  --profraw-dir "$PROF_DIR" \
  --trace-logs "$SUITE_DIR/session1.log" "$SUITE_DIR/session2.log" "$SUITE_DIR/standalone-cold.log" "$SUITE_DIR/standalone-warm.log" "$SUITE_DIR/plain-cold.log" "$SUITE_DIR/plain-warm.log" \
  --out-dir "$ANALYSIS_DIR"

echo "[collect-coverage] Complete!"
echo "  Merged profile:  $ANALYSIS_DIR/merged.profdata"
echo "  Manifest JSON:   $ANALYSIS_DIR/coverage_manifest.json"
echo "  Summary report:  $ANALYSIS_DIR/report_summary.md"
echo "  Zero-cov list:   $ANALYSIS_DIR/zero_coverage_functions.txt"
echo "  Executed list:   $ANALYSIS_DIR/executed_functions.txt"
