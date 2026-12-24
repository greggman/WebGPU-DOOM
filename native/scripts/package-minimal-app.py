#!/usr/bin/env python3
"""
Layer 3 Minimal Self-Contained macOS `.app` Packager for Native Porffor + Gecko WebGPU-DOOM.

Produces a single, double-clickable, self-contained `WebGPU-DOOM.app` with:
  - ZERO symlinks pointing outside the app bundle (all files materialized cleanly)
  - ZERO duplicate dylibs between Contents/MacOS and Contents/Resources
  - All 11 confirmed 0-load MacOS binaries + unused ffvpx codec dylibs removed
  - `libgkcodecs.dylib` automatically dropped if unreferenced by `otool -L XUL`
  - `Contents/Resources/` filtered to runtime-accessed + mandatory bootstrap files
    and packed into standard DEFLATE level-9 `omni.ja` + `browser/omni.ja`
  - Local Mach-O symbols stripped (`llvm-strip -x`), isolated `MOZ_APP_DATA` in
    `Info.plist` `LSEnvironment`, offline `about:webgpu-doom` startup prefs, and
    ad-hoc macOS code signing (`codesign --force --deep --sign -`).

Usage:
  python3 native/scripts/package-minimal-app.py \
    --src-app ~/src/mozilla-firefox+firefox/obj-webgpu-doom-pruned/dist/Nightly.app \
    --out-app ~/src/mozilla-firefox+firefox/obj-webgpu-doom-pruned/dist/WebGPU-DOOM.app
"""

import argparse
import os
import plistlib
import shutil
import stat
import subprocess
import sys
import zipfile
from pathlib import Path

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent.parent
DEFAULT_ACCESSED = REPO_ROOT / "native" / "coverage" / "accessed_resources.txt"
CLANG_BIN = Path.home() / ".mozbuild" / "clang" / "bin"
LLVM_STRIP = CLANG_BIN / "llvm-strip"

# Runtime-loaded Contents/MacOS binaries & helper apps (verified by DYLD_PRINT_LIBRARIES)
KEEP_MACOS_ENTRIES = {
    "firefox",
    "XUL",
    "libmozglue.dylib",
    "libnss3.dylib",
    "libfreebl3.dylib",
    "libsoftokn3.dylib",
    "liblgpllibs.dylib",
    "gpu-helper.app",
    "plugin-container.app",
}

# Prefs installed in browser/defaults/preferences/00-webgpu-doom.js (loaded last)
WEBGPU_DOOM_PREFS = """\
// Native Porffor + Gecko (Zero-JS) WebGPU-DOOM minimal runtime preferences.
// Named with `00-` prefix so Gecko's reverse-alphabetical pref_LoadPrefsInDir
// loads this file last and overrides firefox.js defaults.
pref("toolkit.defaultChromeURI", "chrome://webgpu-doom/content/shell.xhtml");
pref("toolkit.defaultChromeFeatures", "chrome,dialog=no,all");
pref("toolkit.singletonWindowType", "navigator:browser");
pref("browser.hiddenWindowChromeURL", "chrome://webgpu-doom/content/hiddenWindow.xhtml");
pref("webgpu-doom.disableAddons", true);
pref("devtools.policy.disabled", true);
pref("general.autoScroll", false);
pref("middlemouse.contentLoadURL", false);
pref("middlemouse.openNewWindow", false);
pref("browser.startup.homepage", "about:webgpu-doom");
pref("browser.startup.page", 1);
pref("browser.startup.firstrunSkipsHomepage", false);
pref("browser.startup.homepage_override.mstone", "ignore");
pref("browser.shell.checkDefaultBrowser", false);
pref("browser.aboutwelcome.enabled", false);
pref("trailhead.firstrun.didSeeAboutWelcome", true);
pref("datareporting.policy.dataSubmissionEnabled", false);
pref("datareporting.policy.dataSubmissionPolicyBypassNotification", true);
pref("datareporting.policy.firstRunURL", "");
pref("toolkit.telemetry.reportingpolicy.firstRun", false);
pref("toolkit.telemetry.enabled", false);
pref("toolkit.telemetry.unified", false);
pref("toolkit.telemetry.archive.enabled", false);
pref("app.normandy.enabled", false);
pref("app.shield.optoutstudies.enabled", false);
pref("nimbus.telemetry.targetingContextEnabled", false);
pref("messaging-system.rsexperimentloader.enabled", false);
pref("services.settings.poll_interval", 0);
pref("services.settings.server", "data:,#remote-settings-dummy/v1");
pref("security.remote_settings.intermediates.enabled", false);
pref("security.OCSP.enabled", 0);
pref("browser.region.network.url", "");
pref("browser.search.update", false);
pref("browser.newtabpage.activity-stream.feeds.topsites", false);
pref("browser.newtabpage.activity-stream.feeds.system.topsites", false);
pref("browser.newtabpage.activity-stream.feeds.system.topstories", false);
pref("browser.newtabpage.activity-stream.feeds.telemetry", false);
pref("media.gmp-provider.enabled", false);
pref("media.gmp-gmpopenh264.enabled", false);
pref("media.gmp-widevinecdm.enabled", false);
pref("media.eme.enabled", false);
pref("media.ffvpx.enabled", false);
pref("dom.push.enabled", false);
pref("browser.safebrowsing.malware.enabled", false);
pref("browser.safebrowsing.phishing.enabled", false);
pref("browser.safebrowsing.downloads.enabled", false);
pref("browser.ml.enable", false);
pref("browser.ml.chat.enabled", false);
pref("extensions.getAddons.cache.enabled", false);
pref("extensions.update.enabled", false);
pref("app.update.auto", false);
pref("network.captive-portal-service.enabled", false);
pref("network.connectivity-service.enabled", false);
pref("dom.webgpu.enabled", true);
"""


def is_omnijar_resource(rel_parts: tuple[str, ...]) -> bool:
    """Matches Gecko's OmniJarSubFormatter.is_resource() exact placement rules."""
    if not rel_parts:
        return False
    top = rel_parts[0]
    if top == "chrome.manifest":
        return True
    if top == "chrome":
        return len(rel_parts) == 1 or rel_parts[1] != "icons"
    if top == "components":
        return rel_parts[-1].endswith((".js", ".xpt", ".manifest"))
    if top == "res":
        return len(rel_parts) == 1 or rel_parts[1] not in (
            "cursors",
            "touchbar",
            "MainMenu.nib",
        )
    if top == "defaults":
        if (
            len(rel_parts) == 3
            and rel_parts[2] == "channel-prefs.js"
            and rel_parts[1] in ("pref", "preferences")
        ):
            return False
        return True
    if len(rel_parts) <= 2 and rel_parts[-1] == "greprefs.js":
        return True
    return top in (
        "modules",
        "moz-src",
        "actors",
        "dictionaries",
        "hyphenation",
        "localization",
        "default.locale",
        "contentaccessible",
    )


def copy_deref(src: Path, dst: Path):
    """Copy a file or directory tree resolving all symlinks into real self-contained files."""
    real_src = src.resolve()
    if real_src.is_dir():
        dst.mkdir(parents=True, exist_ok=True)
        for child in sorted(real_src.iterdir()):
            copy_deref(child, dst / child.name)
    elif real_src.is_file():
        dst.parent.mkdir(parents=True, exist_ok=True)
        shutil.copy2(real_src, dst)
        # Ensure writable so strip/codesign can update it
        st = dst.stat()
        os.chmod(dst, st.st_mode | stat.S_IWUSR)


def is_macho_file(path: Path) -> bool:
    try:
        with open(path, "rb") as f:
            magic = f.read(4)
        return magic in (
            b"\xcf\xfa\xed\xfe",  # MH_MAGIC_64
            b"\xfe\xed\xfa\xcf",  # MH_CIGAM_64
            b"\xca\xfe\xba\xbe",  # FAT_MAGIC
        )
    except OSError:
        return False


def get_xul_rpath_dylibs(xul_path: Path) -> set[str]:
    out = subprocess.check_output(["otool", "-L", str(xul_path)], text=True)
    needed = set()
    for line in out.splitlines()[1:]:
        tok = line.strip().split()[0]
        if tok.startswith("@rpath/"):
            needed.add(tok.split("/", 1)[1])
    return needed


def load_accessed_resources(path: Path) -> set[str]:
    keep = set()
    if not path.is_file():
        raise FileNotFoundError(f"Accessed resources manifest not found: {path}")
    for line in path.read_text().splitlines():
        line = line.strip()
        if not line or line.startswith("#"):
            continue
        rel = line.split("\t", 1)[0].strip()
        if rel:
            keep.add(rel)
    return keep


def collect_mandatory_resources(src_res: Path, keep: set[str]) -> set[str]:
    """Ensure mandatory macOS bundle, Gecko bootstrap, and WebGPU-DOOM assets are kept."""
    mandatory_exact = [
        "application.ini",
        "platform.ini",
        "dependentlibs.list",
        "chrome.manifest",
        "browser/chrome.manifest",
        "greprefs.js",
        "default.locale",
        "firefox.icns",
        "Assets.car",
        "defaults/pref/channel-prefs.js",
    ]
    for rel in mandatory_exact:
        if (src_res / rel).exists():
            keep.add(rel)

    # Mandatory directory subtrees (macOS UI / NIB / cursors / localization / WebGPU-DOOM / prefs)
    mandatory_dirs = [
        "en.lproj",
        "res/MainMenu.nib",
        "res/cursors",
        "chrome/toolkit/content/global/webgpu-doom",
        "defaults/pref",
        "browser/defaults/preferences",
    ]
    for d in mandatory_dirs:
        base = src_res / d
        if base.exists():
            for dp, _, fns in os.walk(base, followlinks=True):
                for fn in fns:
                    p = Path(dp) / fn
                    keep.add(p.relative_to(src_res).as_posix())

    # Always keep any *.manifest referenced directly by chrome.manifest / browser/chrome.manifest
    for mf_rel in ("chrome.manifest", "browser/chrome.manifest"):
        mf_path = src_res / mf_rel
        if not mf_path.exists():
            continue
        prefix = "browser/" if mf_rel.startswith("browser/") else ""
        for line in mf_path.read_text(errors="replace").splitlines():
            parts = line.strip().split()
            if len(parts) >= 2 and parts[0] == "manifest":
                target = prefix + parts[1]
                if (src_res / target).exists():
                    keep.add(target)

    # Exclude dev-only / duplicate / disabled-subsystem entries even if accidentally listed
    drop_prefixes = (
        "gmp-",
        "hyphenation/",
        "dictionaries/",
    )
    drop_exact = {
        ".lldbinit",
        ".mkdir.done",
        "firefox",
        "firefox-bin",
        "plugin-container",
        "logalloc-replay",
        "dmd.py",
        "fix_stacks.py",
        "dependentlibs.list.gtest",
        "ChannelPrefs",
    }
    cleaned = set()
    for rel in keep:
        if rel in drop_exact:
            continue
        if rel.endswith(".dylib") and "/" not in rel:
            continue
        if any(rel.startswith(dp) for dp in drop_prefixes):
            continue
        if (src_res / rel).exists():
            cleaned.add(rel)
    return cleaned


def filter_manifest_text(text: str, kept_paths: set[str], prefix: str) -> str:
    """Drop `manifest <missing>` directives whose target file was pruned."""
    out_lines = []
    for line in text.splitlines():
        parts = line.strip().split()
        if len(parts) >= 2 and parts[0] == "manifest":
            target = prefix + parts[1]
            if target not in kept_paths:
                continue
        out_lines.append(line)
    return "\n".join(out_lines) + "\n"


def dir_stats(root: Path) -> tuple[int, int]:
    total_bytes = 0
    file_count = 0
    for dp, _, fns in os.walk(root, followlinks=False):
        for fn in fns:
            p = Path(dp) / fn
            if p.is_symlink():
                raise RuntimeError(f"Unexpected symlink inside packaged app: {p}")
            total_bytes += p.stat().st_size
            file_count += 1
    return total_bytes, file_count


def main():
    parser = argparse.ArgumentParser(description="Package minimal self-contained WebGPU-DOOM.app")
    parser.add_argument("--src-app", required=True, type=Path, help="Source Nightly.app from Gecko objdir")
    parser.add_argument("--out-app", required=True, type=Path, help="Destination WebGPU-DOOM.app path")
    parser.add_argument("--accessed-resources", type=Path, default=DEFAULT_ACCESSED,
                        help="Runtime accessed_resources.txt manifest")
    parser.add_argument("--app-data-dir", default=str(Path.home() / "Library/Application Support/WebGPU-DOOM"))
    parser.add_argument("--local-app-data-dir", default=str(Path.home() / "Library/Caches/WebGPU-DOOM"))
    parser.add_argument("--no-strip", action="store_true", help="Skip llvm-strip -x")
    parser.add_argument("--no-codesign", action="store_true", help="Skip ad-hoc codesign")
    parser.add_argument("--no-omni", action="store_true", help="Keep filtered resources unpacked (diagnostic)")
    args = parser.parse_args()

    src_app: Path = args.src_app.resolve()
    out_app: Path = args.out_app.resolve()

    if not (src_app / "Contents/MacOS/XUL").exists():
        sys.exit(f"ERROR: Source app bundle invalid (missing Contents/MacOS/XUL): {src_app}")

    if out_app == src_app:
        sys.exit("ERROR: --out-app must differ from --src-app!")

    print(f"[package-minimal] Source: {src_app}")
    print(f"[package-minimal] Output: {out_app}")

    if out_app.exists():
        shutil.rmtree(out_app)

    out_contents = out_app / "Contents"
    out_macos = out_contents / "MacOS"
    out_res = out_contents / "Resources"
    out_macos.mkdir(parents=True)
    out_res.mkdir(parents=True)

    # 1. Inspect XUL's actual dynamic library dependencies (`otool -L`)
    src_macos = src_app / "Contents/MacOS"
    xul_rpath_deps = get_xul_rpath_dylibs(src_macos / "XUL")
    keep_macos = set(KEEP_MACOS_ENTRIES)
    if "libgkcodecs.dylib" in xul_rpath_deps and (src_macos / "libgkcodecs.dylib").exists():
        keep_macos.add("libgkcodecs.dylib")
        print("[package-minimal] XUL still imports libgkcodecs.dylib -> keeping it")
    else:
        print("[package-minimal] XUL has NO dependency on libgkcodecs.dylib -> DROPPED!")

    # 2. Copy required Contents/MacOS binaries & active helper apps (dereferenced!)
    dropped_macos = []
    for entry in sorted(src_macos.iterdir()):
        if entry.name in keep_macos:
            copy_deref(entry, out_macos / entry.name)
        else:
            dropped_macos.append(entry.name)
    print(f"[package-minimal] Kept {len(keep_macos)} MacOS entries; dropped {len(dropped_macos)}: {', '.join(dropped_macos)}")

    # Copy PkgInfo & ChannelPrefs.framework (if present; ~50 KiB weak framework)
    if (src_app / "Contents/PkgInfo").exists():
        copy_deref(src_app / "Contents/PkgInfo", out_contents / "PkgInfo")
    src_cp = src_app / "Contents/Frameworks/ChannelPrefs.framework"
    if src_cp.exists():
        copy_deref(src_cp, out_contents / "Frameworks/ChannelPrefs.framework")

    # 3. Copy & configure Info.plist (isolated profile + clean branding + strip dev paths)
    with open(src_app / "Contents/Info.plist", "rb") as f:
        plist = plistlib.load(f)
    plist.pop("MozillaDeveloperObjPath", None)
    plist.pop("MozillaDeveloperRepoPath", None)
    plist["CFBundleName"] = "WebGPU-DOOM"
    plist["CFBundleDisplayName"] = "WebGPU-DOOM"
    plist["CFBundleIdentifier"] = "org.webgpu-doom.native"
    plist["NSQuitAlwaysKeepsWindows"] = False
    plist["ApplePersistenceIgnoreState"] = True
    ls_env = plist.setdefault("LSEnvironment", {})
    ls_env["MOZ_APP_DATA"] = args.app_data_dir
    ls_env["MOZ_LOCAL_APP_DATA"] = args.local_app_data_dir
    with open(out_contents / "Info.plist", "wb") as f:
        plistlib.dump(plist, f, fmt=plistlib.FMT_XML, sort_keys=False)

    # 4. Filter Contents/Resources against runtime accessed_resources + mandatory bootstrap
    src_res = src_app / "Contents/Resources"
    accessed = load_accessed_resources(args.accessed_resources)
    kept_res = collect_mandatory_resources(src_res, accessed)

    # Build filtered dependentlibs.list matching kept dylibs in Contents/MacOS
    dep_list_src = (src_res / "dependentlibs.list").resolve().read_text().splitlines()
    dep_list_out = [lib.strip() for lib in dep_list_src if lib.strip() and (out_macos / lib.strip()).exists()]
    (out_res / "dependentlibs.list").write_text("\n".join(dep_list_out) + "\n")
    print(f"[package-minimal] dependentlibs.list -> {dep_list_out}")

    # Partition kept resources into GRE omni.ja, browser/omni.ja, and outer files
    gre_omni_files = []
    browser_omni_files = []
    outer_files = []

    for rel in sorted(kept_res):
        if rel == "dependentlibs.list":
            continue  # Already written above
        if rel == "browser/defaults/preferences/00-webgpu-doom.js":
            continue  # Written explicitly from WEBGPU_DOOM_PREFS below
        src_file = (src_res / rel).resolve()
        if not src_file.is_file():
            continue
        if rel.startswith("browser/"):
            sub_rel = rel[len("browser/"):]
            parts = tuple(sub_rel.split("/"))
            if not args.no_omni and is_omnijar_resource(parts):
                browser_omni_files.append((sub_rel, src_file, rel))
            else:
                outer_files.append((rel, src_file))
        else:
            parts = tuple(rel.split("/"))
            if not args.no_omni and is_omnijar_resource(parts):
                gre_omni_files.append((rel, src_file, rel))
            else:
                outer_files.append((rel, src_file))

    # Write outer non-omni files
    for rel, src_file in outer_files:
        copy_deref(src_file, out_res / rel)

    def write_omni(zip_path: Path, entries: list[tuple[str, Path, str]], prefix: str, extra_mem: dict[str, bytes] | None = None):
        zip_path.parent.mkdir(parents=True, exist_ok=True)
        raw_total = 0
        with zipfile.ZipFile(zip_path, "w", compression=zipfile.ZIP_DEFLATED, compresslevel=9) as zf:
            for arcname, src_file, orig_rel in entries:
                if arcname == "chrome.manifest":
                    data = filter_manifest_text(src_file.read_text(errors="replace"), kept_res, prefix).encode("utf-8")
                else:
                    data = src_file.read_bytes()
                raw_total += len(data)
                zi = zipfile.ZipInfo(arcname, date_time=(2026, 1, 1, 0, 0, 0))
                zi.compress_type = zipfile.ZIP_DEFLATED
                zi.external_attr = 0o644 << 16
                zf.writestr(zi, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
            if extra_mem:
                for arcname, data in extra_mem.items():
                    raw_total += len(data)
                    zi = zipfile.ZipInfo(arcname, date_time=(2026, 1, 1, 0, 0, 0))
                    zi.compress_type = zipfile.ZIP_DEFLATED
                    zi.external_attr = 0o644 << 16
                    zf.writestr(zi, data, compress_type=zipfile.ZIP_DEFLATED, compresslevel=9)
        comp_sz = zip_path.stat().st_size
        print(f"[package-minimal] Packed {zip_path.relative_to(out_app)}: {len(entries) + len(extra_mem or {})} files, "
              f"{raw_total/1048576:.2f} MiB -> {comp_sz/1048576:.2f} MiB ({(1 - comp_sz/max(1,raw_total))*100:.1f}% compressed)")

    if not args.no_omni:
        write_omni(out_res / "omni.ja", gre_omni_files, prefix="")
        write_omni(
            out_res / "browser/omni.ja",
            browser_omni_files,
            prefix="browser/",
            extra_mem={"defaults/preferences/00-webgpu-doom.js": WEBGPU_DOOM_PREFS.encode("utf-8")},
        )
    else:
        prefs_out = out_res / "browser/defaults/preferences/00-webgpu-doom.js"
        prefs_out.parent.mkdir(parents=True, exist_ok=True)
        prefs_out.write_text(WEBGPU_DOOM_PREFS)

    # 5. Strip local Mach-O symbols (llvm-strip -x) across all binaries in the bundle
    if not args.no_strip:
        strip_bin = str(LLVM_STRIP) if LLVM_STRIP.exists() else "strip"
        stripped_count = 0
        saved_strip = 0
        for dp, _, fns in os.walk(out_app):
            for fn in fns:
                p = Path(dp) / fn
                if is_macho_file(p):
                    before = p.stat().st_size
                    res = subprocess.run([strip_bin, "-x", str(p)], capture_output=True, text=True)
                    if res.returncode == 0:
                        after = p.stat().st_size
                        saved_strip += max(0, before - after)
                        stripped_count += 1
                    else:
                        print(f"[package-minimal] WARN: strip -x failed on {p.name}: {res.stderr.strip()}")
        print(f"[package-minimal] Stripped {stripped_count} Mach-O binaries (saved {saved_strip/1048576:.2f} MiB)")

    # 6. Verify ZERO symlinks anywhere in out_app
    total_bytes, file_count = dir_stats(out_app)

    # 7. Ad-hoc codesign + LaunchServices registration
    if not args.no_codesign:
        subprocess.check_call(["codesign", "--force", "--deep", "--sign", "-", str(out_app)],
                              stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)
        # Re-measure after ad-hoc codesign signature tables are added
        total_bytes, file_count = dir_stats(out_app)

    # Ensure isolated profile directories exist
    Path(args.app_data_dir).mkdir(parents=True, exist_ok=True)
    Path(args.local_app_data_dir).mkdir(parents=True, exist_ok=True)

    lsreg = Path("/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister")
    if lsreg.exists():
        subprocess.run([str(lsreg), "-f", str(out_app)], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

    # Print exact final breakdown
    du_out = subprocess.check_output(["du", "-shL", str(out_app)], text=True).split()[0]
    macos_bytes, _ = dir_stats(out_macos)
    res_bytes, _ = dir_stats(out_res)
    xul_bytes = (out_macos / "XUL").stat().st_size

    print("\n=== Packaged Self-Contained WebGPU-DOOM.app Summary ===")
    print(f"  Bundle path:        {out_app}")
    print(f"  du -shL (on disk):  {du_out}")
    print(f"  Exact real bytes:   {total_bytes:,} B ({total_bytes/1048576:.2f} MiB / {total_bytes/1e6:.2f} MB) across {file_count} files (0 symlinks)")
    print(f"  Contents/MacOS/:    {macos_bytes/1048576:.2f} MiB (XUL = {xul_bytes/1048576:.2f} MiB)")
    print(f"  Contents/Resources: {res_bytes/1048576:.2f} MiB")
    for p in sorted(out_macos.iterdir()):
        if p.is_file():
            print(f"    MacOS/{p.name:24s} {p.stat().st_size/1048576:6.2f} MiB")
    for name in ("omni.ja", "browser/omni.ja"):
        p = out_res / name
        if p.exists():
            print(f"    Resources/{name:20s} {p.stat().st_size/1048576:6.2f} MiB")


if __name__ == "__main__":
    main()
