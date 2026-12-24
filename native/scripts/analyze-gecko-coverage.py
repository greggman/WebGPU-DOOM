#!/usr/bin/env python3
"""
Coverage & Binary Byte-Cost Analyzer for Gecko Coverage-Guided Pruning (Stage 1).

Joins:
  1. Merged LLVM IR PGO coverage profile (`llvm-profdata show --all-functions --counts`)
  2. Exact Mach-O `__TEXT,__text` function byte sizes from unstripped `XUL` (`llvm-nm`)
  3. Exact Gecko subsystem directory mapping by scanning `.o` / `.a` symbols in objdir
  4. Runtime dynamic library loads (`DYLD_PRINT_LIBRARIES=1`) & syscall file-open
     traces (`libtrace_opens.dylib` `[fs-trace]`) across `Nightly.app`

Produces machine-readable manifests and whitelists for Stage 2's LLVM clipping pass
and minimal `.app` packager.

Usage:
  python3 native/scripts/analyze-gecko-coverage.py \
    --xul ~/src/mozilla-firefox+firefox/obj-webgpu-doom/dist/Nightly.app/Contents/MacOS/XUL \
    --objdir ~/src/mozilla-firefox+firefox/obj-webgpu-doom \
    --app-bundle ~/src/mozilla-firefox+firefox/obj-webgpu-doom/dist/Nightly.app \
    --profraw-dir /tmp/gecko-cov/profraw \
    --trace-logs /tmp/gecko-cov/cov-suite/session1.log /tmp/gecko-cov/cov-suite/session2.log \
    --out-dir /tmp/gecko-cov/analysis
"""

import argparse
import collections
import concurrent.futures
import json
import os
import re
import subprocess
import sys
from pathlib import Path

CLANG_BIN = Path.home() / ".mozbuild" / "clang" / "bin"
LLVM_PROFDATA = str(CLANG_BIN / "llvm-profdata")
LLVM_NM = str(CLANG_BIN / "llvm-nm")
LLVM_SIZE = str(CLANG_BIN / "llvm-size")
LLVM_CXXFILT = str(CLANG_BIN / "llvm-cxxfilt")


def run_cmd(cmd):
    return subprocess.check_output(cmd, text=True, errors="replace")


def merge_profraws(profraw_dir: Path, out_profdata: Path) -> Path:
    profraws = sorted(profraw_dir.glob("*.profraw"))
    if not profraws:
        raise RuntimeError(f"No .profraw files found in {profraw_dir}")
    print(f"[analyze] Merging {len(profraws)} .profraw files -> {out_profdata} ...")
    # Verify non-empty profraw files (skip any truncated 0-byte files if any)
    valid = [str(p) for p in profraws if p.stat().st_size > 0]
    if not valid:
        raise RuntimeError(f"All .profraw files in {profraw_dir} are 0 bytes!")
    subprocess.check_call([LLVM_PROFDATA, "merge", "-sparse=false", "-o", str(out_profdata), *valid])
    return out_profdata


def parse_profdata(profdata_path: Path):
    """
    Runs `llvm-profdata show --all-functions --counts` and returns:
      - exact_counts: dict[irpgo_name -> max_block_count]
      - raw_max_counts: dict[raw_symbol_name -> max_block_count] (conservative max across statics)
      - summary: dict of llvm-profdata header stats
    """
    print(f"[analyze] Parsing profile counters from {profdata_path} ...")
    proc = subprocess.Popen(
        [LLVM_PROFDATA, "show", "--all-functions", "--counts", str(profdata_path)],
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        text=True,
        errors="replace",
        bufsize=1 << 20,
    )
    exact_counts = {}
    raw_max_counts = {}
    summary = {}
    cur_name = None

    for line in proc.stdout:
        if line.startswith("  ") and not line.startswith("    "):
            s = line.strip()
            if s.endswith(":"):
                cur_name = s[:-1]
                if cur_name not in exact_counts:
                    exact_counts[cur_name] = 0
                continue
        if cur_name is not None:
            if line.startswith("    Block counts: ["):
                inner = line[19:].rstrip("]\r\n ")
                if inner:
                    mx = max(int(x) for x in inner.split(","))
                    if mx > exact_counts[cur_name]:
                        exact_counts[cur_name] = mx
            elif line.startswith("    Function count: "):
                v = int(line[20:].strip())
                if v > exact_counts[cur_name]:
                    exact_counts[cur_name] = v
        else:
            if ":" in line and not line.startswith("Counters"):
                k, _, v = line.partition(":")
                summary[k.strip()] = v.strip()
        if line.startswith("Instrumentation level:") or line.startswith("Total functions:") or line.startswith("Maximum "):
            cur_name = None
            if ":" in line:
                k, _, v = line.partition(":")
                summary[k.strip()] = v.strip()

    _, stderr = proc.communicate()
    if proc.returncode != 0:
        raise RuntimeError(f"llvm-profdata show failed: {stderr}")

    for full_name, cnt in exact_counts.items():
        # Strip `<file>;` or `<file>:` prefix used by LLVM IRPGO for local linkage symbols
        raw = full_name
        if ";" in full_name:
            raw = full_name.rsplit(";", 1)[1]
        elif ":" in full_name and not full_name.startswith("_"):
            raw = full_name.rsplit(":", 1)[1]
        prev = raw_max_counts.get(raw)
        if prev is None or cnt > prev:
            raw_max_counts[raw] = cnt

    print(f"[analyze] Parsed {len(exact_counts):,} profiled functions "
          f"({sum(1 for v in exact_counts.values() if v > 0):,} executed, "
          f"{sum(1 for v in exact_counts.values() if v == 0):,} zero-coverage)")
    return exact_counts, raw_max_counts, summary


def parse_xul_sections(xul_path: Path):
    out = run_cmd([LLVM_SIZE, "-m", str(xul_path)])
    sections = {}
    cur_seg = None
    for line in out.splitlines():
        m_seg = re.match(r"^Segment (\S+): (\d+)", line)
        if m_seg:
            cur_seg = m_seg.group(1)
            sections[cur_seg] = {"total": int(m_seg.group(2)), "sections": {}}
            continue
        m_sec = re.match(r"^\s+Section (\S+): (\d+)", line)
        if m_sec and cur_seg:
            sections[cur_seg]["sections"][m_sec.group(1)] = int(m_sec.group(2))
    return sections


def parse_xul_text_symbols(xul_path: Path, text_section_size: int):
    """
    Returns list of (ir_sym_name, macho_type, addr, approx_size) for all __TEXT,__text
    symbols in unstripped Mach-O XUL, sorted by address.
    """
    print(f"[analyze] Reading Mach-O symbols from {xul_path} ...")
    proc = subprocess.Popen(
        [LLVM_NM, "--numeric-sort", "--defined-only", str(xul_path)],
        stdout=subprocess.PIPE,
        text=True,
        errors="replace",
        bufsize=1 << 20,
    )
    entries = []
    for line in proc.stdout:
        parts = line.split(None, 2)
        if len(parts) < 3:
            continue
        addr_hex, sym_type, sym_name = parts[0], parts[1], parts[2].rstrip("\r\n")
        if sym_type not in ("t", "T"):
            continue
        addr = int(addr_hex, 16)
        ir_name = sym_name[1:] if sym_name.startswith("_") else sym_name
        entries.append((ir_name, sym_type, addr))
    proc.wait()

    if not entries:
        return []

    # Compute exact byte span between consecutive distinct addresses in __text
    # (symbols aliased at the exact same address share size 0 after the first).
    base_addr = entries[0][2]
    text_end = base_addr + text_section_size
    result = []
    n = len(entries)
    for i, (ir_name, sym_type, addr) in enumerate(entries):
        # Find next greater address
        j = i + 1
        while j < n and entries[j][2] == addr:
            j += 1
        next_addr = entries[j][2] if j < n else text_end
        if i > 0 and entries[i - 1][2] == addr:
            sz = 0
        else:
            sz = max(0, min(next_addr, text_end) - addr)
        result.append((ir_name, sym_type, addr, sz))

    print(f"[analyze] Extracted {len(result):,} __text function symbols "
          f"(sum={sum(x[3] for x in result):,} bytes vs section={text_section_size:,} bytes)")
    return result


def classify_obj_path(rel_path: str) -> str:
    p = rel_path.replace("\\", "/")
    if p.startswith("aarch64-apple-darwin/") or p.endswith(".rlib") or "libgkrust" in p:
        return "rust/gkrust"
    parts = p.split("/")
    if len(parts) >= 2:
        top, sub = parts[0], parts[1]
        if top in ("dom", "layout", "gfx", "netwerk", "media", "js", "toolkit", "widget", "parser", "security", "ipc", "xpcom", "third_party", "modules", "image", "intl", "editor", "storage", "docshell", "caps", "uriloader", "accessible", "browser", "netwerk"):
            if top == "dom" and sub == "webgpu_doom":
                return "dom/webgpu_doom (Porffor+Bridge)"
            if top in ("dom", "gfx", "layout", "media", "third_party", "toolkit", "security"):
                return f"{top}/{sub}"
            return top
        return top
    return "other"


def map_symbols_to_subsystems(objdir: Path):
    """
    Scans all .o files + libgkrust.a + libwebgpu_doom_porf.a in objdir via llvm-nm
    in parallel to map each IR symbol name -> Gecko subsystem directory.
    """
    print(f"[analyze] Indexing object files under {objdir} for subsystem mapping ...")
    obj_files = []
    skip_dirs = {"dist", "_virtualenvs", "instrumented", "build", "config", "temp"}
    for root, dirs, files in os.walk(objdir):
        rel_root = os.path.relpath(root, objdir)
        top = rel_root.split(os.sep)[0] if rel_root != "." else ""
        if top in skip_dirs:
            dirs[:] = []
            continue
        # Only take libgkrust.a from rust release dir (not every intermediate rlib)
        if top == "aarch64-apple-darwin":
            for f in files:
                if f == "libgkrust.a":
                    obj_files.append((os.path.join(root, f), "rust/gkrust"))
            continue
        for f in files:
            if f.endswith(".o"):
                full = os.path.join(root, f)
                sub = classify_obj_path(os.path.relpath(full, objdir))
                obj_files.append((full, sub))

    # Also include libwebgpu_doom_porf.a from srcdir if present
    porf_a = objdir.parent / "dom" / "webgpu_doom" / "libwebgpu_doom_porf.a"
    if porf_a.exists():
        obj_files.append((str(porf_a), "dom/webgpu_doom (Porffor+Bridge)"))

    print(f"[analyze] Scanning {len(obj_files):,} object/archive files with llvm-nm ...")
    sym_to_sub = {}

    # Batch .o files per subsystem for super fast llvm-nm invocations!
    by_sub = collections.defaultdict(list)
    for path, sub in obj_files:
        by_sub[sub].append(path)

    def scan_batch(sub, paths):
        local_map = {}
        # Chunk paths to stay well within ARG_MAX
        for i in range(0, len(paths), 80):
            chunk = paths[i : i + 80]
            try:
                out = subprocess.check_output(
                    [LLVM_NM, "--defined-only", "--just-symbol-name", "--no-sort", *chunk],
                    text=True,
                    errors="replace",
                    stderr=subprocess.DEVNULL,
                )
            except subprocess.CalledProcessError:
                continue
            for line in out.splitlines():
                s = line.strip()
                if not s or s.endswith(":"):
                    continue
                ir = s[1:] if s.startswith("_") else s
                local_map[ir] = sub
        return sub, local_map

    with concurrent.futures.ThreadPoolExecutor(max_workers=10) as ex:
        futs = [ex.submit(scan_batch, sub, paths) for sub, paths in by_sub.items()]
        for fut in concurrent.futures.as_completed(futs):
            sub, lmap = fut.result()
            # Prefer non-generic / specific subsystems (and always prefer webgpu_doom)
            for k, v in lmap.items():
                if k not in sym_to_sub or v.startswith("dom/webgpu_doom"):
                    sym_to_sub[k] = v

    print(f"[analyze] Mapped {len(sym_to_sub):,} unique symbols across {len(by_sub)} subsystems")
    return sym_to_sub


def guess_rust_crate(sym: str) -> str:
    # Rust v0 mangling: _RNvCs<hash>_<len><crate>... or _RNvNtCs<hash>_<len><crate>...
    if sym.startswith("_R"):
        m = re.search(r"Cs[0-9A-Za-z]+_(\d+)([A-Za-z0-9_]+)", sym)
        if m:
            ln = int(m.group(1))
            return m.group(2)[:ln]
    # Rust legacy mangling: _ZN<len><crate>...
    m2 = re.match(r"^_ZN(\d+)([A-Za-z0-9_]+)", sym)
    if m2:
        ln = int(m2.group(1))
        return m2.group(2)[:ln]
    return "rust_other"


def analyze_traces(app_bundle: Path, trace_logs: list[Path]):
    """
    Analyzes DYLD_PRINT_LIBRARIES and [fs-trace] logs against the full inventory
    of Nightly.app/Contents/MacOS and Nightly.app/Contents/Resources.
    """
    loaded_dyld = set()
    fs_opened_raw = set()
    fs_opened_resolved = set()

    def norm_objdir(path_str: str) -> str:
        return re.sub(r"/obj-[^/]+/", "/OBJ/", path_str)

    for lp in trace_logs:
        if not lp.exists():
            continue
        with open(lp, errors="replace") as f:
            for line in f:
                if "[fs-trace]\t" in line:
                    # Handle interleaved dyld[...] / stderr output preceding [fs-trace]
                    sub = line[line.find("[fs-trace]\t"):].rstrip("\r\n")
                    parts = sub.split("\t")
                    if len(parts) >= 4:
                        p = parts[3]
                        fs_opened_raw.add(p)
                        rp = os.path.realpath(p)
                        fs_opened_resolved.add(rp)
                        fs_opened_resolved.add(norm_objdir(rp))
                        if len(parts) >= 6 and parts[4] == "->":
                            fs_opened_resolved.add(parts[5])
                            fs_opened_resolved.add(norm_objdir(parts[5]))
                if line.startswith("dyld["):
                    # Strip any interleaved [fs-trace] suffix from dyld lines
                    clean = line.split("[fs-trace]\t", 1)[0].strip()
                    # macOS dyld format: `dyld[12345]: <UUID> /path/to/lib.dylib` or `loaded: ...`
                    m = re.search(r"(?:loaded:\s+)?(?:<[^>]+>\s+)?(/\S.+)$", clean)
                    if m:
                        p = m.group(1).strip()
                        loaded_dyld.add(p)
                        loaded_dyld.add(os.path.realpath(p))

    # Normalize matching across obj-webgpu-doom vs obj-webgpu-doom-cov by relative path inside Nightly.app
    def to_bundle_rel(path_str: str):
        idx = path_str.find("Nightly.app/")
        if idx >= 0:
            return path_str[idx + len("Nightly.app/"):]
        return None

    loaded_rel = {r for p in loaded_dyld if (r := to_bundle_rel(p))}
    loaded_basenames = {os.path.basename(p) for p in loaded_dyld}
    opened_rel = {r for p in fs_opened_raw if (r := to_bundle_rel(p))}

    # Inventory Contents/MacOS binaries & dylibs
    macos_dir = app_bundle / "Contents" / "MacOS"
    dylibs_report = []
    for entry in sorted(macos_dir.iterdir()):
        if entry.is_dir():
            # Helper .app bundles
            sz = sum(p.stat().st_size for p in entry.rglob("*") if p.is_file())
            rel = f"Contents/MacOS/{entry.name}"
            used = any(rel in p or entry.name in p for p in fs_opened_raw | loaded_dyld)
            dylibs_report.append({
                "name": entry.name,
                "path": rel,
                "kind": "helper_app",
                "bytes": sz,
                "loaded": used,
            })
            continue
        real = entry.resolve()
        sz = real.stat().st_size if real.exists() else 0
        rel = f"Contents/MacOS/{entry.name}"
        is_dylib = entry.name.endswith(".dylib") or entry.name == "XUL"
        loaded = (
            rel in loaded_rel
            or entry.name in loaded_basenames
            or str(entry) in fs_opened_raw
            or str(real) in fs_opened_resolved
            or rel in opened_rel
        )
        dylibs_report.append({
            "name": entry.name,
            "path": rel,
            "kind": "dylib" if is_dylib else "executable",
            "bytes": sz,
            "loaded": loaded,
        })

    # Inventory EVERY file inside Contents/Resources (following symlinks for real packaged size!)
    res_dir = app_bundle / "Contents" / "Resources"
    accessed_files = []
    unused_files = []
    res_by_top = collections.defaultdict(lambda: {"total_files": 0, "accessed_files": 0, "total_bytes": 0, "accessed_bytes": 0, "unused_bytes": 0})

    for root, dirs, files in os.walk(res_dir, followlinks=False):
        for fname in files:
            fpath = Path(root) / fname
            rel_in_res = os.path.relpath(fpath, res_dir).replace("\\", "/")
            rel_in_app = f"Contents/Resources/{rel_in_res}"
            top = rel_in_res.split("/")[0]
            try:
                real = fpath.resolve()
                sz = real.stat().st_size if real.exists() else 0
            except OSError:
                real = fpath
                sz = 0

            # Also check if a symlinked dylib in Contents/Resources duplicates Contents/MacOS
            is_dup_dylib = (top.endswith(".dylib") and (macos_dir / top).exists())
            accessed = (
                rel_in_app in opened_rel
                or str(fpath) in fs_opened_raw
                or str(real) in fs_opened_resolved
                or norm_objdir(str(real)) in fs_opened_resolved
                or (rel_in_app in loaded_rel)
            )
            # Note: symlinks inside Resources/lib*.dylib that resolve to the SAME file as MacOS/lib*.dylib
            # are duplicates in dev builds; mark them separately if MacOS already owns them.
            bucket = res_by_top[top]
            bucket["total_files"] += 1
            bucket["total_bytes"] += sz
            if accessed and not is_dup_dylib:
                bucket["accessed_files"] += 1
                bucket["accessed_bytes"] += sz
                accessed_files.append((rel_in_res, sz))
            else:
                bucket["unused_bytes"] += sz
                unused_files.append((rel_in_res, sz, is_dup_dylib))

    return {
        "macos_entries": dylibs_report,
        "resources_by_top": dict(sorted(res_by_top.items(), key=lambda kv: -kv[1]["total_bytes"])),
        "accessed_resources": sorted(accessed_files),
        "unused_resources": sorted(unused_files),
        "loaded_dyld_count": len(loaded_dyld),
        "fs_opened_count": len(fs_opened_raw),
    }


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--xul", required=True, type=Path, help="Path to unstripped baseline XUL for exact byte sizes")
    ap.add_argument("--objdir", required=True, type=Path, help="Path to objdir for .o subsystem symbol mapping")
    ap.add_argument("--app-bundle", required=True, type=Path, help="Path to Nightly.app for dylib & resource inventory")
    ap.add_argument("--profdata", type=Path, default=None, help="Existing merged .profdata path")
    ap.add_argument("--profraw-dir", type=Path, default=None, help="Directory of .profraw files to merge")
    ap.add_argument("--trace-logs", nargs="*", type=Path, default=[], help="Logs with DYLD_PRINT_LIBRARIES & [fs-trace]")
    ap.add_argument("--out-dir", required=True, type=Path, help="Output directory for manifests & whitelists")
    args = ap.parse_args()

    args.out_dir.mkdir(parents=True, exist_ok=True)

    if args.profdata is None:
        if args.profraw_dir is None:
            raise SystemExit("Pass either --profdata or --profraw-dir")
        args.profdata = merge_profraws(args.profraw_dir, args.out_dir / "merged.profdata")

    exact_counts, raw_max_counts, prof_summary = parse_profdata(args.profdata)
    xul_sections = parse_xul_sections(args.xul)
    text_sec_size = xul_sections.get("__TEXT", {}).get("sections", {}).get("__text", 0)
    xul_syms = parse_xul_text_symbols(args.xul, text_sec_size)
    sym_to_sub = map_symbols_to_subsystems(args.objdir)

    # Write exact IRPGO executed & zero-coverage function lists for Stage 2's LLVM clipping pass!
    executed_irpgo = sorted(k for k, v in exact_counts.items() if v > 0)
    zero_irpgo = sorted(
        k for k, v in exact_counts.items()
        if v == 0 and "webgpu_doom" not in k and not k.startswith("porf_") and not k.startswith("gd_")
    )
    (args.out_dir / "executed_functions.txt").write_text("\n".join(executed_irpgo) + "\n")
    (args.out_dir / "zero_coverage_functions.txt").write_text("\n".join(zero_irpgo) + "\n")

    # Write conservative default Stage 2 safety allowlist
    safety_allowlist = [
        "# Safety allowlist substrings for ClipUnusedFunctionsPass (never clip)",
        "webgpu_doom",
        "porf_",
        "gd_",
        "__cxx_global_var_init",
        "_GLOBAL__sub_I_",
        "MOZ_Crash",
        "mozalloc_abort",
        "NS_DebugBreak",
        "rust_begin_unwind",
        "rust_panic",
        "__rust_alloc",
        "__rust_dealloc",
        "__rust_realloc",
        "__cxa_",
        "objc_",
    ]
    (args.out_dir / "safety_allowlist.txt").write_text("\n".join(safety_allowlist) + "\n")

    # Join Mach-O XUL __text symbols with profile counts & subsystem directories
    sub_stats = collections.defaultdict(lambda: {
        "total_funcs": 0, "executed_funcs": 0, "zero_funcs": 0, "unprofiled_funcs": 0,
        "total_bytes": 0, "executed_bytes": 0, "zero_bytes": 0, "unprofiled_bytes": 0,
    })
    rust_crates = collections.defaultdict(lambda: {
        "total_funcs": 0, "executed_funcs": 0, "zero_funcs": 0, "unprofiled_funcs": 0,
        "total_bytes": 0, "executed_bytes": 0, "zero_bytes": 0, "unprofiled_bytes": 0,
    })

    xul_totals = {
        "total_funcs": 0, "executed_funcs": 0, "zero_funcs": 0, "unprofiled_funcs": 0,
        "total_bytes": 0, "executed_bytes": 0, "zero_bytes": 0, "unprofiled_bytes": 0,
    }

    for ir_name, sym_type, addr, sz in xul_syms:
        sub = sym_to_sub.get(ir_name)
        if sub is None:
            if ir_name.startswith("_R") or "_ZN4core" in ir_name or "_ZN3std" in ir_name:
                sub = "rust/gkrust"
            elif "mozilla" in ir_name:
                sub = "mozilla/unmapped"
            else:
                sub = "other/unmapped"

        cnt = exact_counts.get(ir_name)
        if cnt is None:
            cnt = raw_max_counts.get(ir_name)

        bucket = sub_stats[sub]
        for b in (xul_totals, bucket):
            b["total_funcs"] += 1
            b["total_bytes"] += sz
            if cnt is None:
                b["unprofiled_funcs"] += 1
                b["unprofiled_bytes"] += sz
            elif cnt > 0:
                b["executed_funcs"] += 1
                b["executed_bytes"] += sz
            else:
                b["zero_funcs"] += 1
                b["zero_bytes"] += sz

        if sub == "rust/gkrust":
            crate = guess_rust_crate(ir_name)
            rb = rust_crates[crate]
            rb["total_funcs"] += 1
            rb["total_bytes"] += sz
            if cnt is None:
                rb["unprofiled_funcs"] += 1
                rb["unprofiled_bytes"] += sz
            elif cnt > 0:
                rb["executed_funcs"] += 1
                rb["executed_bytes"] += sz
            else:
                rb["zero_funcs"] += 1
                rb["zero_bytes"] += sz

    # Top-level directory rollup (dom, layout, gfx, js, media, netwerk, rust, toolkit, third_party, ...)
    top_rollup = collections.defaultdict(lambda: {
        "total_funcs": 0, "executed_funcs": 0, "zero_funcs": 0, "unprofiled_funcs": 0,
        "total_bytes": 0, "executed_bytes": 0, "zero_bytes": 0, "unprofiled_bytes": 0,
    })
    for sub, st in sub_stats.items():
        top = sub.split("/")[0] if not sub.startswith("dom/webgpu_doom") else "dom/webgpu_doom"
        rb = top_rollup[top]
        for k in rb:
            rb[k] += st[k]

    traces = analyze_traces(args.app_bundle, args.trace_logs)
    (args.out_dir / "accessed_resources.txt").write_text(
        "\n".join(f"{rel}\t{sz}" for rel, sz in traces["accessed_resources"]) + "\n"
    )
    (args.out_dir / "unused_resources.txt").write_text(
        "\n".join(f"{rel}\t{sz}\t{'dup_dylib' if dup else 'unused'}" for rel, sz, dup in traces["unused_resources"]) + "\n"
    )
    (args.out_dir / "loaded_dylibs.txt").write_text(
        "\n".join(e["name"] for e in traces["macos_entries"] if e["loaded"]) + "\n"
    )
    (args.out_dir / "unused_dylibs.txt").write_text(
        "\n".join(f"{e['name']}\t{e['bytes']}" for e in traces["macos_entries"] if not e["loaded"]) + "\n"
    )

    # Also compute exact executed vs 0-coverage symbol counts for every loaded secondary dylib
    secondary_dylib_cov = {}
    macos_dir = args.app_bundle / "Contents" / "MacOS"
    for entry in traces["macos_entries"]:
        if entry["kind"] != "dylib" or entry["name"] == "XUL" or not entry["loaded"]:
            continue
        dp = macos_dir / entry["name"]
        if not dp.exists():
            continue
        try:
            dsecs = parse_xul_sections(dp)
            dtxt = dsecs.get("__TEXT", {}).get("sections", {}).get("__text", 0)
            dsyms = parse_xul_text_symbols(dp, dtxt)
            ex_f = zr_f = un_f = ex_b = zr_b = un_b = 0
            for ir_name, _, _, sz in dsyms:
                c = exact_counts.get(ir_name)
                if c is None:
                    c = raw_max_counts.get(ir_name)
                if c is None:
                    un_f += 1; un_b += sz
                elif c > 0:
                    ex_f += 1; ex_b += sz
                else:
                    zr_f += 1; zr_b += sz
            secondary_dylib_cov[entry["name"]] = {
                "file_bytes": entry["bytes"],
                "text_bytes": dtxt,
                "executed_funcs": ex_f,
                "zero_funcs": zr_f,
                "unprofiled_funcs": un_f,
                "executed_bytes": ex_b,
                "zero_bytes": zr_b,
                "unprofiled_bytes": un_b,
            }
        except Exception as exc:
            secondary_dylib_cov[entry["name"]] = {"error": str(exc)}

    manifest = {
        "profdata_path": str(args.profdata),
        "profdata_summary": prof_summary,
        "irpgo_counts": {
            "total_profiled_functions": len(exact_counts),
            "executed_functions": len(executed_irpgo),
            "zero_coverage_functions": len(exact_counts) - len(executed_irpgo),
            "clippable_zero_functions": len(zero_irpgo),
            "pct_zero_functions": round(100.0 * (len(exact_counts) - len(executed_irpgo)) / max(1, len(exact_counts)), 2),
        },
        "xul_file_bytes": args.xul.stat().st_size,
        "xul_sections": xul_sections,
        "xul_text_totals": xul_totals,
        "top_level_subsystems": dict(sorted(top_rollup.items(), key=lambda kv: -kv[1]["zero_bytes"])),
        "detailed_subsystems": dict(sorted(sub_stats.items(), key=lambda kv: -kv[1]["zero_bytes"])[:50]),
        "top_rust_crates": dict(sorted(rust_crates.items(), key=lambda kv: -kv[1]["zero_bytes"])[:35]),
        "macos_entries": traces["macos_entries"],
        "secondary_dylib_coverage": secondary_dylib_cov,
        "resources_by_top": traces["resources_by_top"],
        "resources_totals": {
            "accessed_count": len(traces["accessed_resources"]),
            "accessed_bytes": sum(sz for _, sz in traces["accessed_resources"]),
            "unused_count": len(traces["unused_resources"]),
            "unused_bytes": sum(sz for _, sz, _ in traces["unused_resources"]),
            "duplicate_dylib_bytes_in_resources": sum(sz for _, sz, dup in traces["unused_resources"] if dup),
        },
    }

    manifest_path = args.out_dir / "coverage_manifest.json"
    manifest_path.write_text(json.dumps(manifest, indent=2))
    print(f"[analyze] Wrote full manifest -> {manifest_path}")

    # Emit compact human-readable markdown summary
    def fmt_mb(b):
        return f"{b / (1024 * 1024):.2f} MiB"

    lines = [
        "# Gecko Runtime Coverage Analysis Summary",
        "",
        "## 1. LLVM Cross-Language Function Coverage (C/C++ + Rust)",
        f"- Total profiled functions: **{manifest['irpgo_counts']['total_profiled_functions']:,}**",
        f"- Executed functions (`count > 0`): **{manifest['irpgo_counts']['executed_functions']:,}** ({100 - manifest['irpgo_counts']['pct_zero_functions']:.1f}%)",
        f"- Zero-coverage functions (`count == 0`): **{manifest['irpgo_counts']['zero_coverage_functions']:,}** (**{manifest['irpgo_counts']['pct_zero_functions']:.1f}%**)",
        f"- Clippable zero-coverage functions (excluding `webgpu_doom`/`porf_`/`gd_`): **{manifest['irpgo_counts']['clippable_zero_functions']:,}**",
        "",
        "## 2. Mach-O `XUL` `__TEXT,__text` Byte Coverage",
        f"- Baseline `XUL` file size: **{fmt_mb(manifest['xul_file_bytes'])}** (`__TEXT,__text`: {fmt_mb(text_sec_size)}, `__TEXT,__const`: {fmt_mb(xul_sections['__TEXT']['sections'].get('__const', 0))}, `__LINKEDIT`: {fmt_mb(xul_sections.get('__LINKEDIT', {}).get('total', 0))})",
        f"- Matched executed `__text` bytes: **{fmt_mb(xul_totals['executed_bytes'])}** ({xul_totals['executed_funcs']:,} funcs)",
        f"- Confirmed 0-coverage `__text` bytes: **{fmt_mb(xul_totals['zero_bytes'])}** ({xul_totals['zero_funcs']:,} funcs — **{100.0 * xul_totals['zero_bytes'] / max(1, xul_totals['total_bytes']):.1f}%** of `__text`!)",
        f"- Unprofiled `__text` bytes (asm/NO_PGO/crt/porffor): **{fmt_mb(xul_totals['unprofiled_bytes'])}** ({xul_totals['unprofiled_funcs']:,} funcs)",
        "",
        "## 3. Top-Level Subsystems by 0-Coverage `__text` Bytes",
        "| Subsystem | Total `__text` | Executed | 0-Coverage | % Dead | Funcs (Exec / 0-Cov) |",
        "| --- | ---: | ---: | ---: | ---: | ---: |",
    ]
    for sub, st in manifest["top_level_subsystems"].items():
        if st["total_bytes"] < 100_000:
            continue
        pct = 100.0 * st["zero_bytes"] / max(1, st["total_bytes"])
        lines.append(
            f"| `{sub}` | {fmt_mb(st['total_bytes'])} | {fmt_mb(st['executed_bytes'])} | "
            f"**{fmt_mb(st['zero_bytes'])}** | {pct:.1f}% | {st['executed_funcs']:,} / {st['zero_funcs']:,} |"
        )

    lines += [
        "",
        "## 4. Top Detailed Subsystems by 0-Coverage `__text` Bytes",
        "| Subsystem | Total `__text` | Executed | 0-Coverage | % Dead |",
        "| --- | ---: | ---: | ---: | ---: |",
    ]
    for sub, st in list(manifest["detailed_subsystems"].items())[:25]:
        pct = 100.0 * st["zero_bytes"] / max(1, st["total_bytes"])
        lines.append(
            f"| `{sub}` | {fmt_mb(st['total_bytes'])} | {fmt_mb(st['executed_bytes'])} | "
            f"**{fmt_mb(st['zero_bytes'])}** | {pct:.1f}% |"
        )

    lines += [
        "",
        "## 5. Top Rust Crates (`libgkrust.a`) by 0-Coverage `__text` Bytes",
        "| Crate | Total `__text` | Executed | 0-Coverage | % Dead |",
        "| --- | ---: | ---: | ---: | ---: |",
    ]
    for crate, st in list(manifest["top_rust_crates"].items())[:20]:
        pct = 100.0 * st["zero_bytes"] / max(1, st["total_bytes"])
        lines.append(
            f"| `{crate}` | {fmt_mb(st['total_bytes'])} | {fmt_mb(st['executed_bytes'])} | "
            f"**{fmt_mb(st['zero_bytes'])}** | {pct:.1f}% |"
        )

    lines += [
        "",
        "## 6. `Contents/MacOS` Dynamic Libraries & Helpers (Loaded vs 0-Load)",
        "| Entry | Kind | Size | Runtime Loaded? |",
        "| --- | --- | ---: | :---: |",
    ]
    for e in sorted(manifest["macos_entries"], key=lambda x: -x["bytes"]):
        cov_note = ""
        if e["name"] in secondary_dylib_cov and "executed_funcs" in secondary_dylib_cov[e["name"]]:
            sc = secondary_dylib_cov[e["name"]]
            cov_note = f" ({sc['executed_funcs']:,} exec / {sc['zero_funcs']:,} 0-cov funcs)"
        lines.append(f"| `{e['name']}` | {e['kind']} | {fmt_mb(e['bytes'])} | {'YES' + cov_note if e['loaded'] else '**NO (0-load)**'} |")

    rt = manifest["resources_totals"]
    lines += [
        "",
        "## 7. `Contents/Resources` File Access Coverage",
        f"- Accessed files: **{rt['accessed_count']:,}** files (**{fmt_mb(rt['accessed_bytes'])}**)",
        f"- Never-accessed / duplicate files: **{rt['unused_count']:,}** files (**{fmt_mb(rt['unused_bytes'])}**, incl. **{fmt_mb(rt['duplicate_dylib_bytes_in_resources'])}** duplicate dylibs)",
        "",
        "| Top-Level Dir/File | Total Size | Accessed Size | Unused Size | Files (Accessed / Total) |",
        "| --- | ---: | ---: | ---: | ---: |",
    ]
    for top, st in list(manifest["resources_by_top"].items())[:20]:
        lines.append(
            f"| `{top}` | {fmt_mb(st['total_bytes'])} | {fmt_mb(st['accessed_bytes'])} | "
            f"**{fmt_mb(st['unused_bytes'])}** | {st['accessed_files']:,} / {st['total_files']:,} |"
        )

    summary_path = args.out_dir / "report_summary.md"
    summary_path.write_text("\n".join(lines) + "\n")
    print(f"[analyze] Wrote summary report -> {summary_path}")


if __name__ == "__main__":
    main()
