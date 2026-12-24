#!/usr/bin/env bash
# Configures the built macOS Nightly.app bundle so double-clicking it in Finder
# (or running `open .../Nightly.app`) uses an isolated profile directory outside
# macOS TCC-protected `~/Library/Application Support/Firefox` and opens directly
# into `about:webgpu-doom` with zero profile errors or first-run modals.
#
# Usage:
#   ./native/scripts/configure-nightly-app.sh [path/to/Nightly.app]

set -euo pipefail

GECKO_DIR="${GECKO_DIR:-$HOME/src/mozilla-firefox+firefox}"
APP_BUNDLE="${1:-$GECKO_DIR/obj-webgpu-doom/dist/Nightly.app}"
APP_DATA_DIR="${WEBGPU_DOOM_APP_DATA:-$HOME/Library/Application Support/WebGPU-DOOM}"
LOCAL_APP_DATA_DIR="${WEBGPU_DOOM_LOCAL_APP_DATA:-$HOME/Library/Caches/WebGPU-DOOM}"

PLIST="$APP_BUNDLE/Contents/Info.plist"
PREFS_DIR="$APP_BUNDLE/Contents/Resources/browser/defaults/preferences"
PREFS_FILE="$PREFS_DIR/00-webgpu-doom.js"

if [[ ! -d "$APP_BUNDLE" || ! -f "$PLIST" ]]; then
  echo "ERROR: Nightly.app bundle not found at $APP_BUNDLE" >&2
  exit 1
fi

mkdir -p "$APP_DATA_DIR" "$LOCAL_APP_DATA_DIR" "$PREFS_DIR"

# 1. Configure LaunchServices LSEnvironment in Info.plist so double-clicking
#    Nightly.app (or `open Nightly.app`) uses an isolated WebGPU-DOOM profile
#    directory instead of TCC-protected `~/Library/Application Support/Firefox`.
python3 - "$PLIST" "$APP_DATA_DIR" "$LOCAL_APP_DATA_DIR" <<'PY'
import plistlib
import sys

plist_path, app_data, local_app_data = sys.argv[1], sys.argv[2], sys.argv[3]
with open(plist_path, "rb") as f:
    data = plistlib.load(f)

ls_env = data.setdefault("LSEnvironment", {})
ls_env["MOZ_APP_DATA"] = app_data
ls_env["MOZ_LOCAL_APP_DATA"] = local_app_data

with open(plist_path, "wb") as f:
    plistlib.dump(data, f, fmt=plistlib.FMT_XML, sort_keys=False)
PY

# 2. Install default preferences that open directly into about:webgpu-doom on
#    startup (including first launch) without Firefox welcome/default-browser
#    prompts. Named with a `00-` prefix so Gecko's reverse-alphabetical
#    pref_LoadPrefsInDir loads it last and overrides firefox.js defaults.
cat > "$PREFS_FILE" <<'EOF'
// Native Porffor + Gecko (Zero-JS) WebGPU-DOOM default startup preferences.
// Loaded last by Gecko's reverse-alphabetical pref_LoadPrefsInDir so these
// cleanly override browser/defaults/preferences/firefox.js.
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
pref("messaging-system.rsexperimentloader.enabled", false);
pref("services.settings.poll_interval", 0);
pref("services.settings.server", "data:,#remote-settings-dummy/v1");
pref("security.remote_settings.intermediates.enabled", false);
pref("security.OCSP.enabled", 0);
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
EOF

# 3. Refresh macOS LaunchServices registration so Finder and `open` pick up the
#    updated Info.plist LSEnvironment immediately.
LSREGISTER="/System/Library/Frameworks/CoreServices.framework/Frameworks/LaunchServices.framework/Support/lsregister"
if [[ -x "$LSREGISTER" ]]; then
  "$LSREGISTER" -f "$APP_BUNDLE" >/dev/null 2>&1 || true
fi
touch "$APP_BUNDLE"

echo "[configure-nightly-app] Configured $APP_BUNDLE"
echo "[configure-nightly-app]   MOZ_APP_DATA=$APP_DATA_DIR"
echo "[configure-nightly-app]   MOZ_LOCAL_APP_DATA=$LOCAL_APP_DATA_DIR"
echo "[configure-nightly-app]   Default startup page: about:webgpu-doom"
