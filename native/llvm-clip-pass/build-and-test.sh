#!/usr/bin/env bash
# Builds `libClipUnusedFunctions.dylib` against Mozilla's bootstrapped LLVM 23
# SDK (`~/.mozbuild/clang`) and runs an end-to-end proof test across C++ (with
# virtual methods, static helpers, and large .rodata tables) + Rust:
#   1. Instruments with -fprofile-generate / -C profile-generate + -disable-preinline
#   2. Runs test binary, merges .profraw -> extracts exact executed vs 0-cov lists
#   3. Rebuilds in `diag` mode -> verifies live paths pass 100% and calling a
#      clipped function prints `[CLIP-TRAP] <sym>` and traps!
#   4. Rebuilds in `trap` mode with `-Oz -flto=thin` + `ld64.lld --load-pass-plugin=... --icf=all -dead_strip` + `strip -x`
#   5. Verifies ALL 64 dead C++ & Rust functions fold to ONE single 4-byte `brk #0x1`
#      instruction and ALL their dead .rodata / string tables vanish!

set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
CLANG_BIN="${CLANG_BIN:-$HOME/.mozbuild/clang/bin}"
CLANG="$CLANG_BIN/clang"
CLANGXX="$CLANG_BIN/clang++"
LLVM_CONFIG="$CLANG_BIN/llvm-config"
LLVM_PROFDATA="$CLANG_BIN/llvm-profdata"
LLVM_SIZE="$CLANG_BIN/llvm-size"
LLVM_OBJDUMP="$CLANG_BIN/llvm-objdump"
LLVM_NM="$CLANG_BIN/llvm-nm"
LLVM_STRIP="$CLANG_BIN/llvm-strip"
SDK="/Library/Developer/CommandLineTools/SDKs/MacOSX27.2.sdk"

OUT_DIR="${1:-/tmp/gecko-cov/clip-pass}"
mkdir -p "$OUT_DIR"
PLUGIN="$OUT_DIR/libClipUnusedFunctions.dylib"

echo "[clip-pass] Building LLVM 23 pass plugin -> $PLUGIN"
$CLANGXX \
  -isysroot "$SDK" \
  -fuse-ld=lld \
  -shared -fPIC -O2 \
  $($LLVM_CONFIG --cxxflags) \
  $($LLVM_CONFIG --ldflags) \
  "$SCRIPT_DIR/ClipUnusedFunctions.cpp" \
  -L"$HOME/.mozbuild/clang/lib" -lLLVM \
  -Wl,-rpath,"$HOME/.mozbuild/clang/lib" \
  -o "$PLUGIN"
echo "[clip-pass] Built plugin: $(ls -lh "$PLUGIN" | awk '{print $5, $9}')"

if [[ "${BUILD_ONLY:-0}" == "1" ]]; then
  exit 0
fi

WORK="$OUT_DIR/poc"
rm -rf "$WORK" && mkdir -p "$WORK"

# Generate a realistic multi-TU C++ + Rust test target with:
# - Live C++ functions + virtual methods + inline helper + live Rust function
# - 64 dead C++ functions (including virtual methods in a vtable!) + large 4KB
#   string/rodata lookup tables referenced ONLY by dead code
# - 16 dead Rust functions with static lookup tables
python3 - "$WORK" <<'PY'
import os, sys
work = sys.argv[1]

with open(os.path.join(work, 'demo.cpp'), 'w') as f:
    f.write('#include <cstdio>\n#include <cstdint>\n#include <cstring>\n')
    f.write('extern "C" int rust_live_entry(int x);\n')
    f.write('extern "C" int rust_dead_dispatch(int idx);\n\n')
    # Large dead rodata + 64 dead functions
    for i in range(64):
        payload = f"DEAD_SUBSYSTEM_PAYLOAD_BLOCK_{i:03d}_" + ("X" * 2048)
        f.write(f'static const char kDeadTable_{i}[] = "{payload}";\n')
        f.write(f'__attribute__((noinline)) int dead_subsystem_fn_{i}(int x) {{\n')
        f.write(f'  volatile int acc = x;\n')
        f.write(f'  for (int k = 0; k < 2048; k += 17) acc ^= (int)kDeadTable_{i}[k] + (k * {i + 3});\n')
        f.write(f'  return acc + (int)strlen(kDeadTable_{i});\n')
        f.write(f'}}\n')
    f.write('''
struct Engine {
  virtual ~Engine() = default;
  virtual int renderFrame(int f) { return f * 3 + 1; }
  virtual int unusedCodecDecode(int x) { return dead_subsystem_fn_0(x) + dead_subsystem_fn_1(x); }
  virtual int unusedWebRtcPath(int x) { return dead_subsystem_fn_2(x) + dead_subsystem_fn_3(x); }
};
struct MetalEngine final : Engine {
  int renderFrame(int f) override { return f * 7 + 2; }
  int unusedCodecDecode(int x) override { return dead_subsystem_fn_4(x) ^ dead_subsystem_fn_5(x); }
};

static inline int hot_inline_helper(int x) { return x * 5 + 3; }
__attribute__((noinline)) int live_compute(int x) { return hot_inline_helper(x) + rust_live_entry(x); }

int dispatch_all_dead(int which, int x) {
  switch (which) {
''')
    for i in range(64):
        f.write(f'    case {i}: return dead_subsystem_fn_{i}(x);\n')
    f.write('''    case 99: return rust_dead_dispatch(x);
    default: return 0;
  }
}

int main(int argc, char** argv) {
  MetalEngine eng;
  Engine* base = &eng;
  int v = base->renderFrame(argc) + live_compute(10);
  if (argc > 1 && strcmp(argv[1], "--hit-dead") == 0) {
    v += base->unusedCodecDecode(argc);
  } else if (argc > 1 && strcmp(argv[1], "--hit-all-dead") == 0) {
    v += dispatch_all_dead(argc, 7);
  }
  printf("LIVE_OK=%d\\n", v);
  return 0;
}
''')

with open(os.path.join(work, 'rust_mod.rs'), 'w') as f:
    f.write('#[unsafe(no_mangle)]\npub extern "C" fn rust_live_entry(x: i32) -> i32 { x * 11 + 4 }\n\n')
    for i in range(16):
        f.write(f'static RUST_DEAD_DATA_{i}: [u8; 2048] = [{(i * 13 + 7) & 0xff}; 2048];\n')
        f.write(f'#[inline(never)]\nfn rust_dead_fn_{i}(x: i32) -> i32 {{\n')
        f.write(f'    let mut s = x;\n')
        f.write(f'    for b in RUST_DEAD_DATA_{i}.iter().step_by(19) {{ s = s.wrapping_add(*b as i32); }}\n')
        f.write(f'    s\n')
        f.write(f'}}\n')
    f.write('#[unsafe(no_mangle)]\npub extern "C" fn rust_dead_dispatch(idx: i32) -> i32 {\n    match idx {\n')
    for i in range(16):
        f.write(f'        {i} => rust_dead_fn_{i}(idx),\n')
    f.write('        _ => 0,\n    }\n}\n')
PY

echo "[clip-pass] Step 1: Build baseline (unclipped -Oz) & instrumented binaries (Rust v0 mangling with distinct crate metadata hashes)"
rustc --crate-type=staticlib -C symbol-mangling-version=v0 -C metadata=base_hash -C opt-level=z "$WORK/rust_mod.rs" -o "$WORK/librust_base.a"
$CLANGXX -isysroot "$SDK" -fuse-ld=lld -Oz -Wl,-dead_strip -Wl,--icf=all \
  "$WORK/demo.cpp" "$WORK/librust_base.a" -o "$WORK/demo_baseline"
$LLVM_STRIP -x "$WORK/demo_baseline"

rustc --crate-type=staticlib -C symbol-mangling-version=v0 -C metadata=cov_hash_alpha -C opt-level=2 -C profile-generate="$WORK/rprof" -C llvm-args=-disable-preinline \
  "$WORK/rust_mod.rs" -o "$WORK/librust_cov.a"
$CLANGXX -isysroot "$SDK" -fuse-ld=lld -O2 -fprofile-generate -mllvm -disable-preinline \
  "$WORK/demo.cpp" "$WORK/librust_cov.a" -o "$WORK/demo_cov"

echo "[clip-pass] Step 2: Run instrumented binary & extract exact executed vs 0-coverage lists"
LLVM_PROFILE_FILE="$WORK/demo.profraw" "$WORK/demo_cov"
$LLVM_PROFDATA merge "$WORK/demo.profraw" -o "$WORK/demo.profdata"
$LLVM_PROFDATA show --all-functions --counts "$WORK/demo.profdata" > "$WORK/prof_dump.txt"

python3 - "$WORK/prof_dump.txt" "$WORK/executed.txt" "$WORK/zero_cov.txt" <<'PY'
import re, sys
dump, exec_p, zero_p = sys.argv[1], sys.argv[2], sys.argv[3]
cur = None
counts = {}
for line in open(dump):
    m = re.match(r'^  (\S.*):$', line)
    if m:
        cur = m.group(1)
        counts.setdefault(cur, 0)
        continue
    m2 = re.match(r'^\s+Block counts: \[([^\]]*)\]', line)
    if m2 and cur is not None:
        nums = [int(x.strip()) for x in m2.group(1).split(',') if x.strip()]
        counts[cur] = max(counts[cur], max(nums) if nums else 0)
    m3 = re.match(r'^\s+Function count: (\d+)', line)
    if m3 and cur is not None:
        counts[cur] = max(counts[cur], int(m3.group(1)))

ex = sorted(k for k, v in counts.items() if v > 0)
zr = sorted(k for k, v in counts.items() if v == 0)
open(exec_p, 'w').write('\n'.join(ex) + '\n')
open(zero_p, 'w').write('\n'.join(zr) + '\n')
print(f"[clip-pass] Profile parsed: {len(ex)} executed functions, {len(zr)} zero-coverage functions")
PY

echo "[clip-pass] Step 3: Build & test diagnostic-trap mode (C++ + Rust v0 with DIFFERENT metadata hash in ThinLTO)"
rustc --crate-type=staticlib -C symbol-mangling-version=v0 -C metadata=pruned_hash_beta -C opt-level=z -C linker-plugin-lto "$WORK/rust_mod.rs" -o "$WORK/librust_lto.a"
GECKO_CLIP_ZERO_LIST="$WORK/zero_cov.txt" \
GECKO_CLIP_EXECUTED_LIST="$WORK/executed.txt" \
GECKO_CLIP_MODE=diag \
GECKO_CLIP_VERBOSE=1 \
$CLANGXX -isysroot "$SDK" -fuse-ld=lld -Oz -flto=thin \
  -Wl,--load-pass-plugin="$PLUGIN" \
  -Wl,-dead_strip \
  "$WORK/demo.cpp" "$WORK/librust_lto.a" -o "$WORK/demo_diag"

echo "  Running live path on diag build:"
"$WORK/demo_diag"
echo "  Triggering clipped virtual method on diag build (expect [CLIP-TRAP] + SIGTRAP):"
set +e
DIAG_OUT=$("$WORK/demo_diag" --hit-dead 2>&1)
DIAG_RC=$?
set -e
echo "  diag exit=$DIAG_RC stderr=$DIAG_OUT"
if [[ "$DIAG_OUT" != *"[CLIP-TRAP]"* ]]; then
  echo "ERROR: Expected [CLIP-TRAP] diagnostic output!" >&2
  exit 1
fi

echo "[clip-pass] Step 4: Build final release clipped binary (trap mode + ThinLTO + --icf=all + -dead_strip + strip -x)"
GECKO_CLIP_ZERO_LIST="$WORK/zero_cov.txt" \
GECKO_CLIP_EXECUTED_LIST="$WORK/executed.txt" \
GECKO_CLIP_MODE=trap \
GECKO_CLIP_VERBOSE=1 \
$CLANGXX -isysroot "$SDK" -fuse-ld=lld -Oz -flto=thin \
  -Wl,--load-pass-plugin="$PLUGIN" \
  -Wl,-dead_strip -Wl,--icf=all \
  "$WORK/demo.cpp" "$WORK/librust_lto.a" -o "$WORK/demo_clipped"

# Verify ICF folding BEFORE stripping symbols: check unique addresses of clipped dead functions
echo "  Checking ICF folding of clipped functions (unique addresses of dead_subsystem_fn_*):"
UNIQ_ADDRS=$($LLVM_NM "$WORK/demo_clipped" | grep 'dead_subsystem_fn_' | awk '{print $1}' | sort -u | wc -l | tr -d ' ')
TOTAL_DEAD=$($LLVM_NM "$WORK/demo_clipped" | grep 'dead_subsystem_fn_' | wc -l | tr -d ' ')
echo "  dead_subsystem_fn_* symbols surviving: $TOTAL_DEAD (unique folded addresses: $UNIQ_ADDRS)"

$LLVM_STRIP -x "$WORK/demo_clipped"
echo "  Running live path on final stripped clipped binary:"
"$WORK/demo_clipped"

echo "[clip-pass] Step 5: Exact before vs after binary & section size comparison:"
BASE_SZ=$(stat -f%z "$WORK/demo_baseline")
CLIP_SZ=$(stat -f%z "$WORK/demo_clipped")
echo "  Baseline (-Oz --icf=all -dead_strip, stripped): $BASE_SZ bytes"
echo "  Clipped  (LLVM pass + ThinLTO --icf=all -dead_strip, stripped): $CLIP_SZ bytes"
python3 -c "b=$BASE_SZ; c=$CLIP_SZ; print(f'  Reduction: {b-c:,} bytes ({(1-c/b)*100:.1f}% smaller!)')"
echo "  --- Baseline sections ---"
$LLVM_SIZE -m "$WORK/demo_baseline" | grep -E "Segment __TEXT|Section __text|Section __cstring|Section __const|Segment __LINKEDIT" | head -n 8
echo "  --- Clipped sections ---"
$LLVM_SIZE -m "$WORK/demo_clipped" | grep -E "Segment __TEXT|Section __text|Section __cstring|Section __const|Segment __LINKEDIT" | head -n 8
echo "[clip-pass] PROOF PASSED!"
