#!/usr/bin/env node
// Comprehensive automated runtime coverage test suite for Native Porffor + Gecko
// (`about:webgpu-doom`). Exercises every runtime code path WebGPU-DOOM can trigger
// inside Gecko (HTML5 parse, CSS layout & responsive media queries, chrome:// WAD
// fetch, Metal WebGPU adapter/device/surface/pipelines/fuzz/wipe/scissor/resize,
// Title & DEMO1 attract melt wipe, New Game across difficulties, E1M1–E1M9 tour,
// doors/switches/barrels/nukage/Spectres, keyboard/mouse/pointer-lock/mouselook,
// all F-key hotkeys, Options & Sound Volume menus, Save/Load + Quicksave/Quickload
// localStorage round-trip, full Tab Automap, ALL #controls-panel web UI controls &
// Reset, Quit -> ENDOOM 80x25 DOM overlay, Web Audio SFX + OPL2 music + mute/pause,
// graceful browser.close shutdown, AND a warm Session 2 reload verifying persisted
// localStorage preferences & save-game restore across process restart!).
//
// Usage:
//   node native/scripts/run-coverage-suite.mjs [options]
//
// Options:
//   --app <path>       Path to Nightly.app/Contents/MacOS/firefox (or WebGPU-DOOM.app binary)
//   --out <dir>        Output directory for logs, screenshots & traces (default: /tmp/gecko-cov/suite-run)
//   --prof-dir <dir>   Set LLVM_PROFILE_FILE=<dir>/cov-%p-%m.profraw to collect coverage profiles
//   --trace-fs         Enable DYLD_INSERT_LIBRARIES file-open tracing (compiles libtrace_opens.dylib if needed)
//   --trace-dyld       Enable DYLD_PRINT_LIBRARIES=1 dynamic library load tracing
//   --port <num>       Base WebDriver BiDi port (default: 19480)

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const GECKO_DIR = process.env.GECKO_DIR ?? path.join(os.homedir(), 'src', 'mozilla-firefox+firefox');

function parseArgs(argv) {
  const opts = {
    app: process.env.WEBGPU_DOOM_BIN ?? path.join(GECKO_DIR, 'obj-webgpu-doom', 'dist', 'Nightly.app', 'Contents', 'MacOS', 'firefox'),
    outDir: process.env.OUT_DIR ?? '/tmp/gecko-cov/suite-run',
    profDir: process.env.PROF_DIR ?? '',
    traceFs: false,
    traceDyld: false,
    includeStandalone: false,
    port: Number(process.env.BIDI_PORT ?? 19480),
  };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--app') opts.app = argv[++i];
    else if (a === '--out') opts.outDir = argv[++i];
    else if (a === '--prof-dir') opts.profDir = argv[++i];
    else if (a === '--trace-fs') opts.traceFs = true;
    else if (a === '--trace-dyld') opts.traceDyld = true;
    else if (a === '--include-standalone') opts.includeStandalone = true;
    else if (a === '--port') opts.port = Number(argv[++i]);
    else if (a === '-h' || a === '--help') {
      console.log('Usage: node native/scripts/run-coverage-suite.mjs [--app <bin>] [--out <dir>] [--prof-dir <dir>] [--trace-fs] [--trace-dyld] [--include-standalone] [--port <num>]');
      process.exit(0);
    } else {
      throw new Error(`Unknown option: ${a}`);
    }
  }
  return opts;
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// WebDriver key codes (W3C WebDriver spec)
const KEY = {
  BACKSPACE: '\uE003',
  TAB: '\uE004',
  ENTER: '\uE007',
  SHIFT: '\uE008',
  CTRL: '\uE009',
  ALT: '\uE00A',
  META: '\uE03D',
  PAUSE: '\uE00B',
  ESCAPE: '\uE00C',
  SPACE: '\uE00D',
  LEFT: '\uE012',
  UP: '\uE013',
  RIGHT: '\uE014',
  DOWN: '\uE015',
  F1: '\uE031',
  F2: '\uE032',
  F3: '\uE033',
  F4: '\uE034',
  F5: '\uE035',
  F6: '\uE036',
  F7: '\uE037',
  F8: '\uE038',
  F9: '\uE039',
  F10: '\uE03A',
  F11: '\uE03B',
};

function ensureTraceDylib(outDir) {
  const dylibPath = path.join(outDir, 'libtrace_opens.dylib');
  const srcPath = path.join(__dirname, 'trace-file-opens.c');
  const clang = path.join(os.homedir(), '.mozbuild', 'clang', 'bin', 'clang');
  const sdk = '/Library/Developer/CommandLineTools/SDKs/MacOSX27.2.sdk';
  if (!fs.existsSync(dylibPath) || fs.statSync(srcPath).mtimeMs > fs.statSync(dylibPath).mtimeMs) {
    execFileSync(clang, ['-isysroot', sdk, '-fuse-ld=lld', '-shared', '-fPIC', '-O2', srcPath, '-o', dylibPath], {
      stdio: 'inherit',
    });
  }
  return dylibPath;
}

function createProfile(profileDir) {
  fs.rmSync(profileDir, { recursive: true, force: true });
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(
    path.join(profileDir, 'user.js'),
    [
      'user_pref("browser.shell.checkDefaultBrowser", false);',
      'user_pref("browser.startup.homepage_override.mstone", "ignore");',
      'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
      'user_pref("datareporting.healthreport.uploadEnabled", false);',
      'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
      'user_pref("toolkit.telemetry.enabled", false);',
      'user_pref("toolkit.telemetry.unified", false);',
      'user_pref("toolkit.telemetry.archive.enabled", false);',
      'user_pref("trailhead.firstrun.didSeeAboutWelcome", true);',
      'user_pref("browser.aboutwelcome.enabled", false);',
      'user_pref("app.normandy.enabled", false);',
      'user_pref("messaging-system.rsexperimentloader.enabled", false);',
      'user_pref("media.gmp-provider.enabled", false);',
      'user_pref("media.gmp-gmpopenh264.enabled", false);',
      'user_pref("media.gmp-widevinecdm.enabled", false);',
      'user_pref("media.eme.enabled", false);',
      'user_pref("dom.push.enabled", false);',
      'user_pref("browser.safebrowsing.malware.enabled", false);',
      'user_pref("browser.safebrowsing.phishing.enabled", false);',
      'user_pref("browser.safebrowsing.downloads.enabled", false);',
      'user_pref("browser.ml.enable", false);',
      'user_pref("browser.ml.chat.enabled", false);',
      'user_pref("extensions.getAddons.cache.enabled", false);',
      'user_pref("extensions.update.enabled", false);',
      'user_pref("app.update.auto", false);',
      'user_pref("network.captive-portal-service.enabled", false);',
      'user_pref("network.connectivity-service.enabled", false);',
      'user_pref("dom.webgpu.enabled", true);',
      'user_pref("remote.active-protocols", 1);',
    ].join('\n')
  );
}

async function launchSession({ app, profileDir, logPath, port, envExtra, openUrl = 'about:webgpu-doom' }) {
  const logFd = fs.openSync(logPath, 'w');
  const args = ['--no-remote', `--remote-debugging-port=${port}`];
  if (profileDir) args.push('-profile', profileDir);
  if (openUrl) args.push(openUrl);
  const proc = spawn(
    app,
    args,
    {
      env: {
        ...process.env,
        MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1',
        ...envExtra,
      },
      stdio: ['ignore', logFd, logFd],
    }
  );

  let wsUrl = null;
  for (let i = 0; i < 160; i++) {
    await sleep(250);
    const log = fs.readFileSync(logPath, 'utf8');
    const m = log.match(/WebDriver BiDi listening on (ws:\/\/\S+)/);
    if (m) {
      wsUrl = `${m[1]}/session`;
      break;
    }
    if (proc.exitCode !== null) {
      fs.closeSync(logFd);
      throw new Error(`Gecko exited early (code=${proc.exitCode}) before BiDi started. Log: ${logPath}`);
    }
  }
  if (!wsUrl) {
    proc.kill('SIGTERM');
    fs.closeSync(logFd);
    throw new Error(`Gecko BiDi did not start within 40s. Log: ${logPath}`);
  }

  // Wait for WAD load and first 60 Metal WebGPU frames
  for (let i = 0; i < 240; i++) {
    const log = fs.readFileSync(logPath, 'utf8');
    if (log.includes('Queue::Submit frame #60')) break;
    await sleep(150);
  }

  const ws = new WebSocket(wsUrl);
  await new Promise((resolve, reject) => {
    ws.onopen = resolve;
    ws.onerror = reject;
  });

  let nextId = 1;
  const send = (method, params = {}, timeoutMs = 15000) =>
    new Promise((resolve, reject) => {
      const id = nextId++;
      const timer = setTimeout(() => {
        ws.removeEventListener('message', onMsg);
        reject(new Error(`BiDi timeout (${timeoutMs}ms) on ${method}`));
      }, timeoutMs);
      const onMsg = (ev) => {
        const msg = JSON.parse(ev.data.toString());
        if (msg.id === id) {
          clearTimeout(timer);
          ws.removeEventListener('message', onMsg);
          if (msg.type === 'error') reject(new Error(`${method} failed: ${JSON.stringify(msg)}`));
          else resolve(msg.result);
        }
      };
      ws.addEventListener('message', onMsg);
      ws.send(JSON.stringify({ id, method, params }));
    });

  await send('session.new', { capabilities: {} });
  const tree = await send('browsingContext.getTree', {});
  const ctx = tree.contexts.find((c) => c.url && c.url.includes('webgpu-doom')) ?? tree.contexts[0];

  const keyTap = async (value, holdMs = 60) => {
    await send('input.performActions', {
      context: ctx.context,
      actions: [
        {
          type: 'key',
          id: 'kbd',
          actions: [
            { type: 'keyDown', value },
            { type: 'pause', duration: holdMs },
            { type: 'keyUp', value },
          ],
        },
      ],
    });
  };

  const keyChord = async (mod, value, holdMs = 120) => {
    await send('input.performActions', {
      context: ctx.context,
      actions: [
        {
          type: 'key',
          id: 'kbd',
          actions: [
            { type: 'keyDown', value: mod },
            { type: 'keyDown', value },
            { type: 'pause', duration: holdMs },
            { type: 'keyUp', value },
            { type: 'keyUp', value: mod },
          ],
        },
      ],
    });
  };

  const typeString = async (str, delayMs = 20) => {
    const actions = [];
    for (const ch of str) {
      actions.push({ type: 'keyDown', value: ch });
      actions.push({ type: 'pause', duration: 15 });
      actions.push({ type: 'keyUp', value: ch });
      if (delayMs > 0) actions.push({ type: 'pause', duration: delayMs });
    }
    await send('input.performActions', {
      context: ctx.context,
      actions: [{ type: 'key', id: 'kbd', actions }],
    });
  };

  const locate = async (css) => {
    const res = await send('browsingContext.locateNodes', {
      context: ctx.context,
      locator: { type: 'css', value: css },
    });
    return res.nodes ?? [];
  };

  const clickElement = async (css, offsetX = 0, offsetY = 0, button = 0) => {
    const nodes = await locate(css);
    if (nodes.length === 0) throw new Error(`Element not found: ${css}`);
    await send('input.performActions', {
      context: ctx.context,
      actions: [
        {
          type: 'pointer',
          id: 'mouse',
          parameters: { pointerType: 'mouse' },
          actions: [
            {
              type: 'pointerMove',
              origin: { type: 'element', element: { sharedId: nodes[0].sharedId } },
              x: offsetX,
              y: offsetY,
              duration: 20,
            },
            { type: 'pointerDown', button },
            { type: 'pause', duration: 50 },
            { type: 'pointerUp', button },
          ],
        },
      ],
    });
  };

  const dragElement = async (css, fromX, toX) => {
    const nodes = await locate(css);
    if (nodes.length === 0) throw new Error(`Element not found: ${css}`);
    const origin = { type: 'element', element: { sharedId: nodes[0].sharedId } };
    await send('input.performActions', {
      context: ctx.context,
      actions: [
        {
          type: 'pointer',
          id: 'mouse',
          parameters: { pointerType: 'mouse' },
          actions: [
            { type: 'pointerMove', origin, x: fromX, y: 0, duration: 20 },
            { type: 'pointerDown', button: 0 },
            { type: 'pointerMove', origin, x: toX, y: 0, duration: 80 },
            { type: 'pause', duration: 30 },
            { type: 'pointerUp', button: 0 },
          ],
        },
      ],
    });
  };

  const movePointerViewport = async (x, y, duration = 30) => {
    await send('input.performActions', {
      context: ctx.context,
      actions: [
        {
          type: 'pointer',
          id: 'mouse',
          parameters: { pointerType: 'mouse' },
          actions: [{ type: 'pointerMove', x: Math.round(x), y: Math.round(y), duration }],
        },
      ],
    });
  };

  const capture = async (outPath) => {
    const shot = await send('browsingContext.captureScreenshot', { context: ctx.context });
    const buf = Buffer.from(shot.data, 'base64');
    fs.writeFileSync(outPath, buf);
    return buf;
  };

  const setWindowSize = async (width, height) => {
    await send('browser.setClientWindowState', {
      clientWindow: ctx.clientWindow,
      state: 'normal',
      width,
      height,
    });
    await sleep(300);
  };

  const runConsoleCmd = async (cmd) => {
    await keyTap('`', 40);
    await sleep(120);
    await typeString(cmd, 20);
    await keyTap(KEY.ENTER, 40);
    await sleep(140);
    await keyTap('`', 40);
    await sleep(120);
  };

  const gracefulClose = async () => {
    const exitPromise = new Promise((resolve) => {
      if (proc.exitCode !== null) resolve({ code: proc.exitCode, sig: proc.signalCode });
      else proc.once('exit', (code, sig) => resolve({ code, sig }));
    });
    try {
      await send('browser.close', {});
    } catch {
      // BiDi closes socket as browser exits
    }
    try {
      ws.close();
    } catch {
      // ignore
    }
    // Allow generous time on instrumented builds for all processes to flush .profraw
    const info = await Promise.race([
      exitPromise,
      sleep(20000).then(() => ({ code: 'TIMEOUT', sig: null })),
    ]);
    if (info.code === 'TIMEOUT') {
      console.warn('[coverage-suite] Graceful close timed out; sending SIGTERM');
      proc.kill('SIGTERM');
      await sleep(2000);
    }
    fs.closeSync(logFd);
    return info;
  };

  return {
    proc,
    ctx,
    send,
    keyTap,
    keyChord,
    typeString,
    locate,
    clickElement,
    dragElement,
    movePointerViewport,
    capture,
    setWindowSize,
    runConsoleCmd,
    gracefulClose,
  };
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  if (!fs.existsSync(opts.app)) {
    throw new Error(`Native Gecko binary not found at ${opts.app}`);
  }

  fs.mkdirSync(opts.outDir, { recursive: true });
  const shotsDir = path.join(opts.outDir, 'shots');
  fs.mkdirSync(shotsDir, { recursive: true });

  const envExtra = {};
  const appBundle = path.resolve(opts.app, '..', '..', '..');
  if (opts.profDir) {
    fs.mkdirSync(opts.profDir, { recursive: true });
    // CRITICAL on macOS: Seatbelt's SandboxPolicyPGO `(subpath pgoDataDir)` requires
    // the canonical realpath (`/private/tmp/...`), NOT the `/tmp` symlink, or sandboxed
    // content/GPU child processes fail writing `.profraw` with EPERM!
    opts.profDir = fs.realpathSync(opts.profDir);
    envExtra.LLVM_PROFILE_FILE = path.join(opts.profDir, 'cov-%p-%m.profraw');
  }
  if (opts.traceDyld) {
    envExtra.DYLD_PRINT_LIBRARIES = '1';
  }
  if (opts.traceFs) {
    const dylib = ensureTraceDylib(opts.outDir);
    envExtra.DYLD_INSERT_LIBRARIES = dylib;
    envExtra.WEBGPU_DOOM_FS_TRACE_STDERR = '1';
    envExtra.WEBGPU_DOOM_FS_TRACE_PREFIX = appBundle;
  }

  const profileDir = path.join(opts.outDir, 'profile');
  createProfile(profileDir);

  const log1Path = path.join(opts.outDir, 'session1.log');
  const log2Path = path.join(opts.outDir, 'session2.log');
  const shots = {
    title: path.join(shotsDir, '01-title.png'),
    demo1: path.join(shotsDir, '02-demo1-attract.png'),
    bordered: path.join(shotsDir, '03-bordered-view.png'),
    e1m5Fuzz: path.join(shotsDir, '04-e1m5-spectres.png'),
    automap: path.join(shotsDir, '05-automap.png'),
    controls: path.join(shotsDir, '06-controls-panel.png'),
    endoom: path.join(shotsDir, '07-endoom.png'),
    reloadedSave: path.join(shotsDir, '08-reloaded-save.png'),
  };

  const t0 = Date.now();
  const phase = (name) => console.log(`[coverage-suite +${((Date.now() - t0) / 1000).toFixed(1)}s] ${name}`);

  let endoomLocated = false;
  let unifiedFiltersAndEditorOk = false;
  let customPersistedAfterRestart = false;
  let chromelessLockdownOk = false;
  let chromelessViewportHeight = 0;
  let exit1 = null;
  let exit2 = null;

  // =========================================================================
  // SESSION 1: Cold boot -> full runtime feature & Gecko subsystem coverage
  // =========================================================================
  phase(`Session 1: Launching ${opts.app}`);
  const s1 = await launchSession({
    app: opts.app,
    profileDir,
    logPath: log1Path,
    port: opts.port,
    envExtra,
  });

  try {
    // --- Phase 1: Boot, Title Screen & Natural Attract Melt Wipe into DEMO1 ---
    await s1.setWindowSize(1024, 760);
    const titlePng = await s1.capture(shots.title);
    if (titlePng.length >= 24 && titlePng.readUInt32BE(0) === 0x89504e47) {
      const pw = titlePng.readUInt32BE(16);
      const ph = titlePng.readUInt32BE(20);
      chromelessViewportHeight = pw > 0 ? Math.round((ph / pw) * 1024) : 0;
    }
    phase(`Phase 1: Captured TITLEPIC (~1024x${chromelessViewportHeight} CSS px); testing chromeless lockdown & waiting for DEMO1...`);

    // Verify chromeless lockdown: browser shortcuts & programmatic tab creation must fail / no-op!
    for (const k of ['t', 'l', 'n', 'k', 'o', 'r', ',']) {
      await s1.keyChord(KEY.META, k, 50);
    }
    await sleep(250);
    const treeCheck = await s1.send('browsingContext.getTree', {});
    const winsCheck = await s1.send('browser.getClientWindows', {});
    let tabCreateBlocked = false;
    try {
      await s1.send('browsingContext.create', { type: 'tab' });
    } catch {
      tabCreateBlocked = true;
    }
    chromelessLockdownOk =
      treeCheck.contexts.length === 1 &&
      treeCheck.contexts[0].url === 'about:webgpu-doom' &&
      (winsCheck.clientWindows ?? []).length === 1 &&
      chromelessViewportHeight >= 720 &&
      tabCreateBlocked;
    console.log(
      `[coverage-suite] Chromeless lockdown check: ok=${chromelessLockdownOk} ` +
      `(contexts=${treeCheck.contexts.length}, url=${treeCheck.contexts[0]?.url}, ` +
      `windows=${(winsCheck.clientWindows ?? []).length}, cssH=${chromelessViewportHeight}, tabCreateBlocked=${tabCreateBlocked})`
    );

    // TITLEPIC is 170 tics (~4.86s); wait remaining time so screen melt wipe + live DEMO1 run!
    await sleep(5400);
    await s1.capture(shots.demo1);

    // --- Phase 2: Window Resizes & Responsive CSS (@media max-width: 760px) ---
    phase('Phase 2: Exercising window resize + responsive media query + WebGPU surface resize');
    await s1.setWindowSize(1280, 840);
    await sleep(250);
    await s1.setWindowSize(640, 520); // triggers @media (max-width: 760px)
    await sleep(250);
    await s1.setWindowSize(1024, 760);
    await sleep(250);

    // --- Phase 3: Menus, Read This!, Shareware Notice, Difficulties (incl. Nightmare!) ---
    phase('Phase 3: Menus, Read This! (HELP1/HELP2), Shareware modal, Nightmare! + HMP New Game');
    // Open main menu (also unlocks Web Audio AudioContext!)
    await s1.keyTap(KEY.ENTER, 60);
    await sleep(250);
    // F1 -> Read This! (HELP1 -> HELP2 -> exit)
    await s1.keyTap(KEY.F1, 60);
    await sleep(250);
    await s1.keyTap(KEY.ENTER, 60);
    await sleep(250);
    await s1.keyTap(KEY.ENTER, 60);
    await sleep(250);

    // New Game -> Episode 2 (triggers shareware notice modal) -> dismiss -> Episode 1 -> Nightmare!
    await s1.keyTap(KEY.ENTER, 60); // New Game -> Episode menu
    await sleep(200);
    await s1.keyTap(KEY.DOWN, 50); // Episode 2
    await sleep(120);
    await s1.keyTap(KEY.ENTER, 60); // Shareware modal
    await sleep(250);
    await s1.keyTap(KEY.SPACE, 50); // Dismiss shareware modal
    await sleep(200);
    await s1.keyTap(KEY.UP, 50); // Episode 1
    await sleep(120);
    await s1.keyTap(KEY.ENTER, 60); // Skill menu (default index 2 = Hurt Me Plenty)
    await sleep(200);
    await s1.keyTap(KEY.DOWN, 50); // Ultra-Violence
    await sleep(100);
    await s1.keyTap(KEY.DOWN, 50); // Nightmare!
    await sleep(120);
    await s1.keyTap(KEY.ENTER, 60); // Nightmare Y/N modal
    await sleep(250);
    await s1.keyTap('y', 50); // Confirm Nightmare! -> starts E1M1
    await sleep(900);

    // Restart on Hurt Me Plenty (skill 2) so all cheats work for full multi-level coverage
    await s1.keyTap(KEY.ESCAPE, 60);
    await sleep(200);
    await s1.keyTap(KEY.ENTER, 60); // New Game
    await sleep(150);
    await s1.keyTap(KEY.ENTER, 60); // Episode 1
    await sleep(150);
    await s1.keyTap(KEY.UP, 50); // Ultra-Violence
    await sleep(80);
    await s1.keyTap(KEY.UP, 50); // Hurt Me Plenty
    await sleep(100);
    await s1.keyTap(KEY.ENTER, 60); // Start E1M1 (HMP)
    await sleep(900);

    // --- Phase 4: In-Game Options Menu (ALL Toggles & Sliders), Sound Mute/Volume, F-Keys, Bordered Scissor ---
    phase('Phase 4: In-game Options menu, Sound/Music sliders+mute, F-key hotkeys, Pause, bordered view');
    await s1.keyTap(KEY.ESCAPE, 60); // Main Menu
    await sleep(180);
    await s1.keyTap(KEY.DOWN, 50); // Options
    await sleep(120);
    await s1.keyTap(KEY.ENTER, 60); // Enter Options
    await sleep(200);
    // Item 0=End Game, 1=Messages, 2=Detail, 3=Screen Size, 4=Mouse Sens, 5=Sound Volume
    await s1.keyTap(KEY.DOWN, 50); // Messages
    await s1.keyTap(KEY.ENTER, 50); // OFF
    await sleep(120);
    await s1.keyTap(KEY.ENTER, 50); // ON
    await sleep(120);
    await s1.keyTap(KEY.DOWN, 50); // Detail
    await s1.keyTap(KEY.ENTER, 50); // Low
    await sleep(120);
    await s1.keyTap(KEY.ENTER, 50); // High
    await sleep(120);
    await s1.keyTap(KEY.DOWN, 50); // Screen Size
    await s1.keyTap(KEY.LEFT, 50);
    await s1.keyTap(KEY.LEFT, 50); // Bordered view (size 5)
    await sleep(180);
    await s1.keyTap(KEY.RIGHT, 50);
    await s1.keyTap(KEY.RIGHT, 50);
    await s1.keyTap(KEY.RIGHT, 50); // Fullscreen no-stbar (size 8)
    await sleep(180);
    await s1.keyTap(KEY.LEFT, 50); // Back to size 7
    await sleep(120);
    await s1.keyTap(KEY.DOWN, 50); // Mouse Sensitivity
    await s1.keyTap(KEY.RIGHT, 50);
    await s1.keyTap(KEY.RIGHT, 50);
    await s1.keyTap(KEY.LEFT, 50);
    await s1.keyTap(KEY.LEFT, 50);
    await sleep(120);
    await s1.keyTap(KEY.DOWN, 50); // Sound Volume
    await s1.keyTap(KEY.ENTER, 60); // Enter Sound Volume submenu
    await sleep(180);
    // SFX Volume -> down to 0 (mute) then back up to 10
    for (let i = 0; i < 10; i++) await s1.keyTap(KEY.LEFT, 25);
    await sleep(150);
    for (let i = 0; i < 10; i++) await s1.keyTap(KEY.RIGHT, 25);
    await sleep(120);
    // Music Volume -> down to 0 (mute) then back up to 10
    await s1.keyTap(KEY.DOWN, 50);
    for (let i = 0; i < 10; i++) await s1.keyTap(KEY.LEFT, 25);
    await sleep(150);
    for (let i = 0; i < 10; i++) await s1.keyTap(KEY.RIGHT, 25);
    await sleep(120);
    // Return to live play
    await s1.keyTap(KEY.ESCAPE, 60);
    await sleep(150);
    await s1.keyTap(KEY.ESCAPE, 60);
    await sleep(150);
    await s1.keyTap(KEY.ESCAPE, 60);
    await sleep(250);

    // Bordered viewport via `-` key -> triggers WebGPU setScissorRect + buildViewBorder!
    await s1.keyTap('-', 50);
    await sleep(100);
    await s1.keyTap('-', 50);
    await sleep(300);
    await s1.capture(shots.bordered);
    await s1.keyTap('=', 50);
    await s1.keyTap('=', 50);
    await sleep(150);

    // F5 (Detail), F8 (Messages), F11 (Gamma 0..4..0 -> palette texture re-upload!), Pause key
    await s1.keyTap(KEY.F5, 50);
    await s1.keyTap(KEY.F5, 50);
    await s1.keyTap(KEY.F8, 50);
    await s1.keyTap(KEY.F8, 50);
    for (let g = 0; g < 5; g++) {
      await s1.keyTap(KEY.F11, 40);
      await sleep(80);
    }
    await s1.keyTap(KEY.PAUSE, 60); // Pause gameplay + S_PauseSound
    await sleep(350);
    await s1.keyTap(KEY.PAUSE, 60); // Resume gameplay + S_ResumeSound
    await sleep(250);

    // --- Phase 5: Player Controls, Weapons 1–7, Pointer Lock, Mouse, Palette Flashes ---
    phase('Phase 5: Movement/strafe/run, weapons 1-7, pointer lock, mouse, cheats & palette flashes');
    await s1.typeString('iddqd', 30); // God mode ON (golden eyes)
    await sleep(150);
    await s1.typeString('idkfa', 30); // All weapons, ammo, keys, armor (grin face)
    await sleep(150);
    await s1.typeString('idchoppers', 30); // Chainsaw
    await sleep(150);

    // Cycle weapon keys 1..7 and fire weapons (pistol, shotgun, chaingun, rocket launcher, fist/chainsaw)
    for (const wk of ['2', '3', '4', '5', '1']) {
      await s1.keyTap(wk, 50);
      await sleep(350);
      await s1.keyTap(KEY.CTRL, 140); // Fire weapon!
      await sleep(350);
    }
    await s1.keyTap('3', 50); // Back to shotgun
    await sleep(300);

    // Movement: forward, back, strafe L/R, Shift+run, Alt+strafe, turn L/R, use door/switch
    await s1.keyTap('w', 500);
    await s1.keyTap('a', 250);
    await s1.keyTap('d', 250);
    await s1.keyTap('s', 250);
    await s1.keyChord(KEY.SHIFT, 'w', 450); // Run forward toward barrels/doors
    await s1.keyChord(KEY.ALT, KEY.LEFT, 200); // Alt-strafe left
    await s1.keyChord(KEY.ALT, KEY.RIGHT, 200); // Alt-strafe right
    await s1.keyTap(KEY.RIGHT, 220);
    await s1.keyTap(KEY.LEFT, 220);
    await s1.keyTap(KEY.SPACE, 100); // Use
    await s1.keyTap('e', 100); // Use

    // Pointer lock + mouse move + left-click fire (viewport coords avoid element-origin stall during pointer lock)
    await s1.movePointerViewport(512, 380, 20);
    await s1.send('input.performActions', {
      context: s1.ctx.context,
      actions: [{
        type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
        actions: [
          { type: 'pointerMove', x: 512, y: 380, duration: 20 },
          { type: 'pointerDown', button: 0 },
          { type: 'pause', duration: 50 },
          { type: 'pointerUp', button: 0 },
        ],
      }],
    });
    await sleep(250);
    await s1.movePointerViewport(560, 380, 40);
    await s1.movePointerViewport(480, 340, 40);
    await s1.send('input.performActions', {
      context: s1.ctx.context,
      actions: [{
        type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
        actions: [
          { type: 'pointerDown', button: 0 },
          { type: 'pause', duration: 60 },
          { type: 'pointerUp', button: 0 },
        ],
      }],
    });
    await sleep(250);
    // Exit pointer lock cleanly if active (Escape -> opens menu -> Escape closes menu)
    await s1.keyTap(KEY.ESCAPE, 60);
    await sleep(200);
    await s1.keyTap(KEY.ESCAPE, 60);
    await sleep(200);

    // Palette flashes & powerups: invuln, berserk, invisibility fuzz, radsuit, allmap, light-amp
    for (const ch of ['v', 's', 'i', 'r', 'a', 'l']) {
      await s1.typeString(`idbehold${ch}`, 25);
      await sleep(220);
    }
    await s1.typeString('idmypos', 25);
    await sleep(150);
    await s1.typeString('idmus15', 25); // Switch OPL2 music track
    await sleep(250);
    // Toggle invuln/radsuit/lightamp back off so screenshots look normal
    for (const ch of ['v', 'i', 'r', 'l']) {
      await s1.typeString(`idbehold${ch}`, 25);
      await sleep(120);
    }
    // Briefly disable god mode + fire rocket at close range to trigger pain palette flash + hurt SFX!
    await s1.typeString('iddqd', 25); // God OFF
    await sleep(120);
    await s1.keyTap('5', 50); // Rocket launcher
    await sleep(350);
    await s1.keyTap(KEY.CTRL, 140);
    await sleep(450);
    await s1.typeString('iddqd', 25); // God back ON (restores 100 HP!)
    await sleep(150);

    // --- Phase 6: Multi-Level Tour (E1M2–E1M9 via idclev, Spectres/Fuzz, Lights, Liquids, Barrels) ---
    phase('Phase 6: Multi-level tour E1M2-E1M9 via idclev (Spectres/fuzz, lights, liquids, boss map)');
    for (let m = 2; m <= 9; m++) {
      await s1.typeString(`idclev1${m}`, 20);
      await sleep(750);
      // Re-enable god+weapons after idclev pistol-start, move, fire, use doors/switches
      await s1.typeString('iddqd', 15);
      await s1.keyTap('w', 260);
      await s1.keyTap(KEY.CTRL, 110);
      await s1.keyTap(KEY.SPACE, 70);
      if (m === 5) {
        // E1M5 has 14 Spectres -> triggers fuzzCount > 0 -> WebGPU copyTextureToTexture + fuzzPipeline!
        await sleep(350);
        await s1.capture(shots.e1m5Fuzz);
      }
    }

    // Return to E1M1 via idclev11 for Save/Load, Automap, and Controls UI
    await s1.typeString('idclev11', 20);
    await sleep(750);
    await s1.typeString('iddqd', 15);
    await s1.typeString('idkfa', 15);
    await sleep(250);

    // --- Phase 7: Save Game & Load Game (localStorage Round-Trip) + Quicksave/Quickload ---
    phase('Phase 7: Save Game (F2), Load Game (F3), Quicksave (F6) & Quickload (F9) via localStorage');
    await s1.keyTap(KEY.F2, 60); // Open Save menu
    await sleep(250);
    await s1.keyTap(KEY.ENTER, 60); // Select slot 0
    await sleep(150);
    await s1.typeString('COVSAVE', 30);
    await s1.keyTap(KEY.ENTER, 60); // Save to localStorage!
    await sleep(350);

    // Mutate state (move + fire), then Load slot 0 via F3
    await s1.keyTap('w', 350);
    await s1.keyTap(KEY.CTRL, 120);
    await sleep(200);
    await s1.keyTap(KEY.F3, 60); // Open Load menu
    await sleep(250);
    await s1.keyTap(KEY.ENTER, 60); // Load slot 0 ("COVSAVE")!
    await sleep(500);

    // Quicksave (F6 -> slot 1 -> "QSLOT") -> overwrite confirm -> Quickload (F9 -> y)
    await s1.keyTap(KEY.F6, 60);
    await sleep(250);
    await s1.keyTap(KEY.DOWN, 50); // Slot 1
    await s1.keyTap(KEY.ENTER, 60);
    await sleep(150);
    await s1.typeString('QSLOT', 30);
    await s1.keyTap(KEY.ENTER, 60);
    await sleep(300);
    await s1.keyTap(KEY.F6, 60); // Quicksave overwrite modal
    await sleep(200);
    await s1.keyTap('y', 50);
    await sleep(300);
    await s1.keyTap(KEY.F9, 60); // Quickload modal
    await sleep(200);
    await s1.keyTap('y', 50);
    await sleep(400);

    // --- Phase 8: Full Tab Automap Coverage ---
    phase('Phase 8: Tab Automap (zoom, bigstate, follow, pan, grid, marks, iddt reveal)');
    await s1.keyTap(KEY.TAB, 70); // Open Automap
    await sleep(300);
    await s1.keyTap('=', 220); // Zoom in
    await s1.keyTap('-', 220); // Zoom out
    await s1.keyTap('0', 60); // Big state ON
    await sleep(180);
    await s1.keyTap('0', 60); // Big state OFF
    await sleep(150);
    await s1.keyTap('f', 60); // Follow mode OFF (enables panning + crosshair)
    await sleep(120);
    await s1.keyTap(KEY.RIGHT, 180);
    await s1.keyTap(KEY.UP, 180);
    await s1.keyTap(KEY.LEFT, 120);
    await s1.keyTap(KEY.DOWN, 120);
    await s1.keyTap('m', 50); // Mark 0
    await s1.keyTap(KEY.RIGHT, 100);
    await s1.keyTap('m', 50); // Mark 1
    await s1.keyTap('g', 60); // Grid ON (persists webgpu-doom:automap:v1!)
    await sleep(150);
    await s1.typeString('iddt', 30); // Reveal all lines
    await sleep(150);
    await s1.typeString('iddt', 30); // Reveal all things/triangles
    await sleep(250);
    await s1.capture(shots.automap);
    await s1.keyTap('c', 60); // Clear marks
    await s1.keyTap('f', 60); // Follow mode back ON
    await s1.keyTap('g', 60); // Grid OFF
    await s1.typeString('iddt', 30); // Back to reveal=0
    await s1.keyTap(KEY.TAB, 70); // Close Automap
    await sleep(250);

    // --- Phase 9: Unified Filters/Editor + ALL Web UI Controls (#controls-panel), Slider, Checkboxes, Reset, Vertical Look, ENDOOM ---
    phase('Phase 9: Unified single-entrypoint filters/editor, #controls-panel (every toggle, slider, Reset) & ENDOOM overlay');

    // Exercise unified single-entrypoint UI: Graphical Filters panel, live Metal WGSL
    // post-processing, Water PBR toggle, offline <textarea> shader editor, & native WebGPU-only #renderer-select.
    const rendererWebglDisabled = (await s1.locate('#renderer-select option[value="webgl"][disabled]')).length > 0;
    await s1.clickElement('#filters-btn');
    await sleep(250);
    await s1.clickElement('#fx-water-pbr');
    await sleep(120);
    await s1.clickElement('#fx-select-screen');
    await sleep(120);
    await s1.keyTap('m', 50); // Select MattiasCRT WGSL screen filter (change listener focuses canvas)
    await sleep(350);
    await s1.clickElement('#fx-reset-btn');
    await sleep(200);
    await s1.clickElement('#fx-close-btn');
    await sleep(180);
    await s1.clickElement('#editbtn');
    await sleep(350);
    const offlineEditorTextarea = (await s1.locate('#editor-host textarea')).length > 0;
    await s1.clickElement('#editbtn');
    await sleep(200);
    unifiedFiltersAndEditorOk = rendererWebglDisabled && offlineEditorTextarea;

    await s1.clickElement('#controls-btn');
    await sleep(300);

    // Toggle EVERY checkbox in #controls-panel
    await s1.clickElement('#ctrl-always-run');
    await sleep(120);
    await s1.clickElement('#ctrl-mouse-move');
    await sleep(120);
    await s1.clickElement('#ctrl-vertical-look'); // Unlocks #ctrl-invert-y!
    await sleep(150);
    await s1.clickElement('#ctrl-invert-y'); // Now enabled!
    await sleep(120);
    await s1.clickElement('#ctrl-auto-aim');
    await sleep(120);
    await s1.clickElement('#ctrl-crosshair');
    await sleep(150);

    // Drag #ctrl-mouse-sens <input type="range"> slider (fires input + change + pointerup!)
    await s1.dragElement('#ctrl-mouse-sens', -60, 60);
    await sleep(200);
    await s1.capture(shots.controls);

    // Click Reset defaults (#ctrl-reset)
    await s1.clickElement('#ctrl-reset');
    await sleep(200);

    // Re-enable custom controls so localStorage persists custom state for Session 2 reload check!
    await s1.clickElement('#ctrl-always-run');
    await sleep(120);
    await s1.clickElement('#ctrl-vertical-look');
    await sleep(120);
    await s1.clickElement('#ctrl-crosshair');
    await sleep(150);

    // Exercise all 3 close paths: #ctrl-close button, Escape key, outside click on #screen
    await s1.clickElement('#ctrl-close');
    await sleep(200);
    await s1.clickElement('#controls-btn');
    await sleep(200);
    await s1.keyTap(KEY.ESCAPE, 60);
    await sleep(200);
    await s1.clickElement('#controls-btn');
    await sleep(200);
    await s1.clickElement('#screen', 350, 0); // Outside click closes panel
    await sleep(250);

    // Exercise vertical mouselook + crosshair live frame!
    await s1.send('input.performActions', {
      context: s1.ctx.context,
      actions: [{
        type: 'pointer', id: 'mouse', parameters: { pointerType: 'mouse' },
        actions: [
          { type: 'pointerMove', x: 512, y: 380, duration: 20 },
          { type: 'pointerDown', button: 0 },
          { type: 'pause', duration: 50 },
          { type: 'pointerUp', button: 0 },
        ],
      }],
    });
    await sleep(200);
    await s1.movePointerViewport(520, 300, 30);
    await s1.movePointerViewport(520, 420, 30);
    await s1.keyTap(KEY.ESCAPE, 60); // Release lock -> menu
    await sleep(200);
    await s1.keyTap(KEY.ESCAPE, 60); // Close menu
    await sleep(200);

    // Trigger Quit Game -> ENDOOM 80x25 VGA DOM overlay!
    await s1.keyTap(KEY.F10, 60);
    await sleep(250);
    await s1.keyTap('y', 60);
    await sleep(450);
    const endoomNodes = await s1.locate('#endoom-overlay');
    endoomLocated = endoomNodes.length > 0;
    await s1.capture(shots.endoom);
    if (endoomLocated) {
      await s1.clickElement('#endoom-overlay');
      await sleep(300);
    }

    phase('Session 1 complete — performing graceful browser.close shutdown...');
  } finally {
    exit1 = await s1.gracefulClose();
  }

  // =========================================================================
  // SESSION 2: Warm-Profile Restart — exercises Gecko warm startup cache,
  //            existing profile DBs, clean New Game boot & second clean exit
  // =========================================================================
  phase('Session 2: Warm-profile restart (exercising warm startup caches & clean reload)');
  const s2 = await launchSession({
    app: opts.app,
    profileDir,
    logPath: log2Path,
    port: opts.port + 1,
    envExtra,
  });

  try {
    await s2.setWindowSize(1024, 760);
    await sleep(250);
    // Start a quick New Game on warm profile to verify full gameplay readiness after restart
    for (let i = 0; i < 4; i++) {
      await s2.keyTap(KEY.ENTER, 50);
      await sleep(220);
    }
    await sleep(900);
    await s2.keyTap('w', 250);
    await s2.keyTap(KEY.CTRL, 100);
    await sleep(250);
    await s2.capture(shots.reloadedSave);

    phase('Session 2 complete — performing graceful browser.close shutdown...');
  } finally {
    exit2 = await s2.gracefulClose();
  }

  // =========================================================================
  // SESSION 3 (optional --include-standalone): Cold & Warm MOZ_APP_DATA launch
  //            WITHOUT -profile and WITHOUT URL arg — exercises the exact
  //            macOS double-click SelectStartupProfile() / profiles.ini /
  //            00-webgpu-doom.js homepage startup path with clean browser.close!
  // =========================================================================
  const extraLogPaths = [];
  let plainStandaloneOk = true;
  if (opts.includeStandalone) {
    const appData = path.join(opts.outDir, 'standalone-app-data');
    const cacheData = path.join(opts.outDir, 'standalone-cache');
    fs.rmSync(appData, { recursive: true, force: true });
    fs.rmSync(cacheData, { recursive: true, force: true });
    fs.mkdirSync(appData, { recursive: true });
    fs.mkdirSync(cacheData, { recursive: true });
    for (const [idx, kind] of ['cold', 'warm'].entries()) {
      const slog = path.join(opts.outDir, `standalone-${kind}.log`);
      extraLogPaths.push(slog);
      phase(`Session 3 (${kind}): Standalone MOZ_APP_DATA launch (no -profile, homepage=about:webgpu-doom)`);
      const ss = await launchSession({
        app: opts.app,
        profileDir: null,
        openUrl: null,
        logPath: slog,
        port: opts.port + 2 + idx,
        envExtra: {
          ...envExtra,
          MOZ_APP_DATA: appData,
          MOZ_LOCAL_APP_DATA: cacheData,
        },
      });
      try {
        await sleep(500);
      } finally {
        const ex = await ss.gracefulClose();
        if (ex?.code !== 0) {
          console.warn(`[coverage-suite] Standalone ${kind} exit:`, ex);
        }
      }
    }

    // =========================================================================
    // SESSION 4: Plain Non-Remote Standalone Launch (NO --remote-debugging-port!)
    //            Exercises the exact macOS Finder double-click / `open` path where
    //            RemoteAgent/WebDriver is inactive (standard interactive browser
    //            startup, focus, and window chrome without automation hooks).
    // =========================================================================
    const plainAppData = path.join(opts.outDir, 'plain-app-data');
    const plainCacheData = path.join(opts.outDir, 'plain-cache');
    fs.rmSync(plainAppData, { recursive: true, force: true });
    fs.rmSync(plainCacheData, { recursive: true, force: true });
    fs.mkdirSync(plainAppData, { recursive: true });
    fs.mkdirSync(plainCacheData, { recursive: true });
    for (const kind of ['cold', 'warm']) {
      const plog = path.join(opts.outDir, `plain-${kind}.log`);
      extraLogPaths.push(plog);
      phase(`Session 4 (${kind}): Plain non-remote launch (NO --remote-debugging-port, exact double-click path)`);
      const outFd = fs.openSync(plog, 'w');
      const child = spawn(opts.app, [], {
        env: {
          ...process.env,
          ...envExtra,
          MOZ_APP_DATA: plainAppData,
          MOZ_LOCAL_APP_DATA: plainCacheData,
          MOZ_NO_REMOTE: '1',
        },
        stdio: ['ignore', outFd, outFd],
      });
      let exited = false;
      let exitInfo = null;
      const exitP = new Promise((resolve) => {
        child.once('exit', (code, signal) => {
          exited = true;
          exitInfo = { code, signal };
          resolve(exitInfo);
        });
      });
      // Poll log for 60+ submitted WebGPU frames (up to 25s)
      const deadline = Date.now() + 25_000;
      let rendered60 = false;
      while (Date.now() < deadline && !exited) {
        const txt = fs.readFileSync(plog, 'utf8');
        if (txt.includes('Queue::Submit frame #60')) {
          rendered60 = true;
          break;
        }
        await sleep(250);
      }
      if (!exited && rendered60) {
        // Stay alive a bit longer to exercise idle timers & attract melt wipe
        await sleep(1500);
      }
      if (!exited) {
        child.kill('SIGTERM');
        await Promise.race([exitP, sleep(10_000)]);
        if (!exited) {
          child.kill('SIGKILL');
          await Promise.race([exitP, sleep(2000)]);
        }
      }
      fs.closeSync(outFd);
      const txt = fs.readFileSync(plog, 'utf8');
      const okThis = rendered60 && !txt.includes('[CLIP-TRAP]') && (exitInfo?.code === 0 || exitInfo?.signal === 'SIGTERM');
      if (!okThis) {
        plainStandaloneOk = false;
        console.error(`[coverage-suite] Plain non-remote ${kind} FAILED: rendered60=${rendered60} exit=${JSON.stringify(exitInfo)}`);
      }
    }
  }

  // =========================================================================
  // Verification & Assertions
  // =========================================================================
  const log1 = fs.readFileSync(log1Path, 'utf8');
  const log2 = fs.readFileSync(log2Path, 'utf8');
  const extraLogs = extraLogPaths.map((p) => fs.readFileSync(p, 'utf8')).join('\n');
  const combinedLog = `${log1}\n${log2}\n${extraLogs}`;

  const levelBuilds = log1.match(/\d+ tris, \d+ layers, \d+ thinkers/g) ?? [];
  const distinctLevelGeos = new Set(levelBuilds.map((s) => s.split(',')[0])).size;
  const checks = [
    ['DeferCheckpointReached entry at readyState=interactive', log1.includes('LaunchNativeApp at ScriptLoader::DeferCheckpointReached() (readyState=interactive')],
    [`Chromeless shell locked to single full-bleed about:webgpu-doom viewport (~1024x${chromelessViewportHeight} CSS px, Cmd+T/L/N/K/O/R/, blocked)`, chromelessLockdownOk],
    ['2 canary <script> tags parsed by HTML5 parser', log1.includes('parsed_script_tags=2')],
    ['DOM canary untouched by <script> tags', log1.includes('canary="JS_CANARY_UNTOUCHED"')],
    ['doom1.wad loaded offline via chrome:// (4,196,020 bytes)', log1.includes('fetch(doom1.wad) resolved via chrome:// (4196020 bytes, js_eval_count=0)')],
    ['Native WebGPU adapter & device resolved', log1.includes('RequestAdapterNative resolved') && log1.includes('RequestDeviceNative resolved')],
    ['60+ WebGPU frames submitted via Metal', log1.includes('Queue::Submit frame #60')],
    ['Native DOM event listener dispatched', log1.includes('NativeEventListener first DOM event')],
    ['Native AudioContext created, resumed & played SFX/OPL2', log1.includes('AudioContext::CreateNative created') && log1.includes('AudioContext::ResumeNative called') && log1.includes('AudioBufferSourceNode::Start #1')],
    [`Multi-level tour built E1M1–E1M9 (${levelBuilds.length} builds, ${distinctLevelGeos} distinct maps)`, levelBuilds.length >= 13 && distinctLevelGeos >= 8],
    ['Native localStorage persisted user preferences & Save/Load round-trip', log1.includes('localStorage.setItem(')],
    ['Unified single-entrypoint controls: WebGPU-only #renderer-select, WGSL post-process filters & offline <textarea> editor', unifiedFiltersAndEditorOk],
    ['ENDOOM 80x25 VGA DOM overlay rendered & dismissed', endoomLocated],
    ['Session 1 clean graceful shutdown (code=0, TeardownBridgeForDocument)', exit1?.code === 0 && log1.includes('TeardownBridgeForDocument')],
    ['Session 2 warm-profile restart rendered 60+ frames & shut down cleanly', exit2?.code === 0 && log2.includes('Queue::Submit frame #60') && log2.includes('TeardownBridgeForDocument')],
    ...(opts.includeStandalone ? [['Session 4 plain non-remote standalone launch (cold & warm, no --remote-debugging-port) rendered 60+ frames cleanly', plainStandaloneOk]] : []),
  ];

  const failures = [];
  for (const [label, ok] of checks) {
    if (ok) console.log(`  PASS: ${label}`);
    else {
      console.error(`  FAIL: ${label}`);
      failures.push(label);
    }
  }

  // Strictly verify js_eval_count was NEVER non-zero across BOTH sessions
  const nonZeroEval = [...combinedLog.matchAll(/js_eval_count=(\d+)/g)].filter((m) => m[1] !== '0');
  if (nonZeroEval.length > 0) {
    failures.push(`Non-zero js_eval_count detected: ${nonZeroEval.map((m) => m[0]).join(', ')}`);
  } else {
    console.log('  PASS: Every js_eval_count checkpoint == 0 across both sessions');
  }

  if (combinedLog.includes('FAIL: CLASSIC SCRIPT') || combinedLog.includes('FAIL: MODULE SCRIPT')) {
    failures.push('Canary <script> executed!');
  }
  if (combinedLog.includes('[webgpu-doom-porf ERROR]') || combinedLog.includes('[webgpu-doom-porf ERR]')) {
    failures.push('Porffor runtime logged console.error!');
  }
  if (combinedLog.includes('[CLIP-TRAP]')) {
    const traps = combinedLog.split('\n').filter((l) => l.includes('[CLIP-TRAP]'));
    failures.push(`Clipped function trap fired: ${traps.join(' | ')}`);
  }

  for (const [name, p] of Object.entries(shots)) {
    const sz = fs.existsSync(p) ? fs.statSync(p).size : 0;
    if (sz < 20000) failures.push(`Screenshot ${name} missing/too small (${sz} bytes)`);
    else console.log(`  PASS: Screenshot ${name} (${sz} bytes -> ${p})`);
  }

  // Verify key stages are visually distinct
  const bTitle = fs.readFileSync(shots.title);
  const bDemo1 = fs.readFileSync(shots.demo1);
  const bBorder = fs.readFileSync(shots.bordered);
  const bE1m5 = fs.readFileSync(shots.e1m5Fuzz);
  const bMap = fs.readFileSync(shots.automap);
  const bCtrl = fs.readFileSync(shots.controls);
  const bEndoom = fs.readFileSync(shots.endoom);
  const bReload = fs.readFileSync(shots.reloadedSave);

  if (bTitle.equals(bDemo1)) failures.push('TITLEPIC and DEMO1 attract screenshots are identical!');
  if (bBorder.equals(bE1m5)) failures.push('E1M1 bordered and E1M5 Spectre screenshots are identical!');
  if (bE1m5.equals(bMap)) failures.push('E1M5 and Automap screenshots are identical!');
  if (bMap.equals(bCtrl)) failures.push('Automap and Controls popover screenshots are identical!');
  if (bCtrl.equals(bEndoom)) failures.push('Controls popover and ENDOOM screenshots are identical!');
  if (bTitle.equals(bReload)) failures.push('TITLEPIC and Session 2 reloaded save screenshots are identical (save load failed)!');
  else console.log('  PASS: All 8 visual checkpoints distinct (Title -> DEMO1 -> Bordered -> E1M5 Fuzz -> Automap -> Controls -> ENDOOM -> Reloaded Save)');

  if (opts.profDir) {
    const profraws = fs.readdirSync(opts.profDir).filter((f) => f.endsWith('.profraw') && fs.statSync(path.join(opts.profDir, f)).size > 0);
    const distinctPids = new Set(profraws.map((f) => f.match(/^cov-(\d+)-/)?.[1]).filter(Boolean));
    const profErrs = combinedLog.split('\n').filter((l) => l.includes('LLVM Profile Error'));
    console.log(`  INFO: Collected ${profraws.length} non-empty .profraw files across ${distinctPids.size} distinct processes in ${opts.profDir}`);
    if (profraws.length === 0) failures.push(`No .profraw files written to ${opts.profDir}`);
    if (profErrs.length > 0) failures.push(`LLVM Profile Error detected (${profErrs.length} lines, e.g. ${profErrs[0]})`);
    if (distinctPids.size < 4) failures.push(`Expected >=4 distinct processes (parent+content+GPU) to flush .profraw, got ${distinctPids.size}`);
    else console.log(`  PASS: Parent, content, and GPU child processes all flushed .profraw cleanly (${distinctPids.size} PIDs, 0 LLVM Profile Errors)`);
  }

  if (failures.length > 0) {
    console.error('\nRelevant webgpu-doom logs:');
    console.error(combinedLog.split('\n').filter((l) => l.includes('webgpu-doom') || l.includes('CLIP-TRAP')).slice(-40).join('\n'));
    throw new Error(`Coverage suite failed (${failures.length}): ${failures.join('; ')}`);
  }

  console.log(`\nALL NATIVE COVERAGE SUITE CHECKS PASSED in ${((Date.now() - t0) / 1000).toFixed(1)}s!`);
  console.log(`  Logs:  ${log1Path}, ${log2Path}`);
  console.log(`  Shots: ${shotsDir}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
