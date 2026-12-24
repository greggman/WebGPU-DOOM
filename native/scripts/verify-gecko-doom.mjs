#!/usr/bin/env node
// End-to-end interactive verification harness for Stage 3:
// Launches our native Gecko build at `about:webgpu-doom` running unchanged
// WebGPU-DOOM (`src/main.ts` compiled AOT by Porffor), verifies:
//   - HTML5 parse + 2 canary <script> tags skipped (canary="JS_CANARY_UNTOUCHED")
//   - Zero JS engine execution (js_eval_count=0 across the entire session)
//   - Offline chrome:// fetch of doom1.wad (4,196,020 bytes)
//   - Native Metal WebGPU rendering (title screen -> E1M1 New Game)
//   - Live keyboard/mouse input (movement, turning, firing pistol, Tab automap)
//   - Native DOM Controls popover interaction + localStorage persistence
//   - Native zero-JS Web Audio (AudioContext + SFX + Porffor MusicPlayer)
// Captures crisp screenshots under /tmp/feat-native-porffor-gecko/ (never committed).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GECKO_DIR = process.env.GECKO_DIR ?? path.join(os.homedir(), 'src', 'mozilla-firefox+firefox');
const APP = path.join(GECKO_DIR, 'obj-webgpu-doom', 'dist', 'Nightly.app', 'Contents', 'MacOS', 'firefox');
const OUT_DIR = process.env.OUT_DIR ?? '/tmp/feat-native-porffor-gecko';
const BIDI_PORT = Number(process.env.BIDI_PORT ?? 19460);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!fs.existsSync(APP)) {
    throw new Error(`Native Gecko binary not found at ${APP}. Run npm run build:native first.`);
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const profile = path.join(OUT_DIR, 'verify-doom-profile');
  fs.rmSync(profile, { recursive: true, force: true });
  fs.mkdirSync(profile, { recursive: true });
  fs.writeFileSync(
    path.join(profile, 'user.js'),
    [
      'user_pref("browser.shell.checkDefaultBrowser", false);',
      'user_pref("browser.startup.homepage_override.mstone", "ignore");',
      'user_pref("datareporting.policy.dataSubmissionEnabled", false);',
      'user_pref("toolkit.telemetry.reportingpolicy.firstRun", false);',
      'user_pref("trailhead.firstrun.didSeeAboutWelcome", true);',
      'user_pref("browser.aboutwelcome.enabled", false);',
      'user_pref("dom.webgpu.enabled", true);',
      'user_pref("remote.active-protocols", 1);',
    ].join('\n')
  );

  const logPath = path.join(OUT_DIR, 'verify-gecko-doom.log');
  const shots = {
    title: path.join(OUT_DIR, 'native-doom-title.png'),
    e1m1Start: path.join(OUT_DIR, 'native-doom-e1m1-start.png'),
    gameplay: path.join(OUT_DIR, 'native-doom-gameplay.png'),
    automap: path.join(OUT_DIR, 'native-doom-automap.png'),
    controls: path.join(OUT_DIR, 'native-doom-controls.png'),
  };
  const logFd = fs.openSync(logPath, 'w');

  console.log(`[verify-doom] Launching ${APP} at about:webgpu-doom...`);
  const proc = spawn(
    APP,
    ['--no-remote', `--remote-debugging-port=${BIDI_PORT}`, '-profile', profile, 'about:webgpu-doom'],
    {
      env: { ...process.env, MOZ_REMOTE_ALLOW_SYSTEM_ACCESS: '1' },
      stdio: ['ignore', logFd, logFd],
    }
  );

  try {
    let wsUrl = null;
    for (let i = 0; i < 80; i++) {
      await sleep(250);
      const log = fs.readFileSync(logPath, 'utf8');
      const m = log.match(/WebDriver BiDi listening on (ws:\/\/\S+)/);
      if (m) {
        wsUrl = `${m[1]}/session`;
        break;
      }
    }
    if (!wsUrl) {
      throw new Error(`Gecko BiDi did not start:\n${fs.readFileSync(logPath, 'utf8')}`);
    }

    // Wait for WAD load and first 60 WebGPU frames on the title screen
    for (let i = 0; i < 120; i++) {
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
    const send = (method, params = {}) =>
      new Promise((resolve, reject) => {
        const id = nextId++;
        const onMsg = (ev) => {
          const msg = JSON.parse(ev.data.toString());
          if (msg.id === id) {
            ws.removeEventListener('message', onMsg);
            if (msg.type === 'error') reject(new Error(JSON.stringify(msg)));
            else resolve(msg.result);
          }
        };
        ws.addEventListener('message', onMsg);
        ws.send(JSON.stringify({ id, method, params }));
      });

    await send('session.new', { capabilities: {} });
    const tree = await send('browsingContext.getTree', {});
    const ctx = tree.contexts.find((c) => c.url && c.url.includes('webgpu-doom')) ?? tree.contexts[0];

    await send('browser.setClientWindowState', {
      clientWindow: ctx.clientWindow,
      state: 'normal',
      width: 1024,
      height: 760,
    });
    await sleep(500);

    const capture = async (outPath) => {
      const shot = await send('browsingContext.captureScreenshot', { context: ctx.context });
      const buf = Buffer.from(shot.data, 'base64');
      fs.writeFileSync(outPath, buf);
      return buf;
    };

    const keyTap = async (value, holdMs = 80) => {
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

    const mouseClick = async (x, y) => {
      await send('input.performActions', {
        context: ctx.context,
        actions: [
          {
            type: 'pointer',
            id: 'mouse',
            parameters: { pointerType: 'mouse' },
            actions: [
              { type: 'pointerMove', x: Math.round(x), y: Math.round(y), duration: 20 },
              { type: 'pointerDown', button: 0 },
              { type: 'pause', duration: 60 },
              { type: 'pointerUp', button: 0 },
            ],
          },
        ],
      });
    };

    // 1. Capture native title screen (before any input)
    const titleBuf = await capture(shots.title);
    console.log(`[verify-doom] Captured title screen (${titleBuf.length} bytes)`);

    // 2. Start New Game on E1M1: Enter x4 (Menu -> New Game -> Episode 1 -> Hurt Me Plenty)
    for (let i = 0; i < 4; i++) {
      await keyTap('\uE007', 70); // Enter
      await sleep(320);
    }
    await sleep(1400);
    const startBuf = await capture(shots.e1m1Start);
    console.log(`[verify-doom] Captured E1M1 start (${startBuf.length} bytes)`);

    // 3. Move forward, strafe, turn, and fire pistol twice (triggers AudioContext + SFX + ammo drop)
    await keyTap('w', 550);
    await sleep(100);
    await keyTap('\uE014', 240); // ArrowRight
    await sleep(100);
    await keyTap('\uE009', 140); // ControlLeft (fire pistol shot #1)
    await sleep(420);
    await keyTap('\uE009', 140); // ControlLeft (fire pistol shot #2)
    await sleep(180);
    const playBuf = await capture(shots.gameplay);
    console.log(`[verify-doom] Captured active gameplay (${playBuf.length} bytes)`);

    // 4. Toggle Automap with Tab
    await keyTap('\uE004', 80); // Tab
    await sleep(350);
    const mapBuf = await capture(shots.automap);
    console.log(`[verify-doom] Captured automap (${mapBuf.length} bytes)`);
    await keyTap('\uE004', 80); // Close automap
    await sleep(250);

    // 5. Open native DOM Controls popover via real mouse click on #controls-btn (top-right toolbar)
    // In 1024x675 CSS viewport, #controls-btn sits at ~(962, 18) and Visual Crosshair toggle at ~(975, 600).
    await mouseClick(962, 18);
    await sleep(350);
    // Toggle "Visual Crosshair" switch ON -> proves native DOM input change + localStorage.setItem + crosshair render
    await mouseClick(975, 600);
    await sleep(350);
    const ctrlBuf = await capture(shots.controls);
    console.log(`[verify-doom] Captured DOM Controls popover + crosshair (${ctrlBuf.length} bytes)`);

    ws.close();
  } finally {
    proc.kill('SIGTERM');
    await sleep(600);
    fs.closeSync(logFd);
  }

  const log = fs.readFileSync(logPath, 'utf8');
  const checks = [
    ['DeferCheckpointReached entry at readyState=interactive', 'LaunchNativeApp at ScriptLoader::DeferCheckpointReached() (readyState=interactive'],
    ['2 canary <script> tags parsed by HTML5 parser', 'parsed_script_tags=2'],
    ['Zero JS evaluations recorded', 'js_eval_count=0'],
    ['DOM canary untouched by <script> tags', 'canary="JS_CANARY_UNTOUCHED"'],
    ['doom1.wad loaded offline via chrome:// (4,196,020 bytes)', 'fetch(doom1.wad) resolved via chrome:// (4196020 bytes, js_eval_count=0)'],
    ['Native WebGPU adapter resolved', 'RequestAdapterNative resolved'],
    ['Native WebGPU device resolved', 'RequestDeviceNative resolved'],
    ['E1M1 level geometry built natively', '2380 tris, 540 layers'],
    ['First WebGPU frame submitted via Metal', 'Queue::Submit frame #1'],
    ['60+ WebGPU frames submitted via Metal', 'Queue::Submit frame #60'],
    ['Native DOM event listener dispatched', 'NativeEventListener first DOM event'],
    ['Native AudioContext created (zero JS)', 'AudioContext::CreateNative created'],
    ['Native AudioContext resumed on user gesture', 'AudioContext::ResumeNative called'],
    ['Native Web Audio SFX/music source started', 'AudioBufferSourceNode::Start #1'],
    ['Native localStorage persisted user preference', 'localStorage.setItem('],
  ];

  const failures = [];
  for (const [label, needle] of checks) {
    if (log.includes(needle)) {
      console.log(`  PASS: ${label}`);
    } else {
      console.error(`  FAIL: ${label} (missing: ${needle})`);
      failures.push(label);
    }
  }

  // Strictly verify js_eval_count was NEVER non-zero anywhere in the log
  const nonZeroEval = [...log.matchAll(/js_eval_count=(\d+)/g)].filter((m) => m[1] !== '0');
  if (nonZeroEval.length > 0) {
    failures.push(`Non-zero js_eval_count detected: ${nonZeroEval.map((m) => m[0]).join(', ')}`);
  } else {
    console.log('  PASS: Every js_eval_count checkpoint == 0 across entire run');
  }

  if (log.includes('FAIL: CLASSIC SCRIPT') || log.includes('FAIL: MODULE SCRIPT')) {
    failures.push('Canary <script> executed!');
  }
  if (log.includes('[webgpu-doom-porf ERR]')) {
    failures.push('Porffor runtime logged console.error!');
  }

  for (const [name, p] of Object.entries(shots)) {
    const sz = fs.statSync(p).size;
    if (sz < 50000) {
      failures.push(`Screenshot ${name} too small (${sz} bytes)`);
    } else {
      console.log(`  PASS: Screenshot ${name} captured (${sz} bytes -> ${p})`);
    }
  }

  // Verify visual transitions actually occurred (screenshots are distinct!)
  const bufTitle = fs.readFileSync(shots.title);
  const bufStart = fs.readFileSync(shots.e1m1Start);
  const bufPlay = fs.readFileSync(shots.gameplay);
  const bufMap = fs.readFileSync(shots.automap);
  const bufCtrl = fs.readFileSync(shots.controls);
  if (bufTitle.equals(bufStart)) failures.push('Title screen and E1M1 start are identical!');
  if (bufStart.equals(bufPlay)) failures.push('E1M1 start and active gameplay are identical (input failed)!');
  if (bufPlay.equals(bufMap)) failures.push('Gameplay and Automap are identical (Tab failed)!');
  if (bufPlay.equals(bufCtrl)) failures.push('Gameplay and Controls popover are identical (DOM click failed)!');
  else console.log('  PASS: All 5 stages visually distinct (Title -> E1M1 -> Movement/Fire -> Automap -> Controls DOM)');

  if (failures.length > 0) {
    console.error('\nRelevant Gecko logs:');
    console.error(
      log
        .split('\n')
        .filter((l) => l.includes('webgpu-doom'))
        .join('\n')
    );
    throw new Error(`Verification failed: ${failures.join('; ')}`);
  }

  console.log('\nALL STAGE 3 NATIVE PORFFOR + GECKO ZERO-JS WEBGPU-DOOM CHECKS PASSED!');
  console.log(`  Log: ${logPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
