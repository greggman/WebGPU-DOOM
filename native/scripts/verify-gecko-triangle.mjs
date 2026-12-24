#!/usr/bin/env node
// End-to-end verification harness for Stage 2:
// Launches our native Gecko build at `about:webgpu-doom`, asserts zero-JS
// execution + exact <script type="module"> lifecycle timing + native Metal
// WebGPU triangle rendering, and captures the live GUI screenshot + logs
// under /tmp/feat-native-porffor-gecko/ (never committed to git).

import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const GECKO_DIR = process.env.GECKO_DIR ?? path.join(os.homedir(), 'src', 'mozilla-firefox+firefox');
const APP = path.join(GECKO_DIR, 'obj-webgpu-doom', 'dist', 'Nightly.app', 'Contents', 'MacOS', 'firefox');
const OUT_DIR = process.env.OUT_DIR ?? '/tmp/feat-native-porffor-gecko';
const BIDI_PORT = Number(process.env.BIDI_PORT ?? 19459);

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  if (!fs.existsSync(APP)) {
    throw new Error(`Native Gecko binary not found at ${APP}. Run ./native/build-gecko.sh first.`);
  }

  fs.mkdirSync(OUT_DIR, { recursive: true });
  const profile = path.join(OUT_DIR, 'verify-profile');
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

  const logPath = path.join(OUT_DIR, 'verify-gecko-triangle.log');
  const outPng = path.join(OUT_DIR, 'gecko-webgpu-triangle.png');
  const logFd = fs.openSync(logPath, 'w');

  console.log(`[verify] Launching ${APP} at about:webgpu-doom...`);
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
    for (let i = 0; i < 60; i++) {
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

    for (let i = 0; i < 80; i++) {
      const log = fs.readFileSync(logPath, 'utf8');
      if (log.includes('steady-state rAF loop verified')) break;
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
      width: 960,
      height: 760,
    });
    await sleep(600);
    const shot = await send('browsingContext.captureScreenshot', { context: ctx.context });
    fs.writeFileSync(outPng, Buffer.from(shot.data, 'base64'));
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
    ['Porffor entry invoked natively', '[webgpu-triangle] entry invoked, document.readyState=interactive'],
    ['Native WebGPU adapter resolved', 'RequestAdapterNative resolved'],
    ['Native WebGPU device resolved', 'RequestDeviceNative resolved'],
    ['First WebGPU frame rendered', '[webgpu-triangle] first frame rendered! format=bgra8unorm size=640x480 readyState=interactive'],
    ['60+ WebGPU frames submitted via Metal', 'Queue::Submit frame #60'],
    ['120-frame rAF loop verified', 'steady-state rAF loop verified (120 frames)'],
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
  if (log.includes('FAIL: CLASSIC SCRIPT') || log.includes('FAIL: MODULE SCRIPT')) {
    failures.push('Canary <script> executed!');
  }

  const pngBytes = fs.statSync(outPng).size;
  if (pngBytes < 80000) {
    failures.push(`Screenshot too small (${pngBytes} bytes) — WebGPU canvas may not have rendered`);
  } else {
    console.log(`  PASS: Live GUI screenshot captured (${pngBytes} bytes -> ${outPng})`);
  }

  if (failures.length > 0) {
    console.error('\nRelevant Gecko logs:');
    console.error(log.split('\n').filter((l) => l.includes('webgpu-doom') || l.includes('webgpu-triangle')).join('\n'));
    throw new Error(`Verification failed: ${failures.join('; ')}`);
  }

  console.log('\nALL STAGE 2 NATIVE PORFFOR + GECKO ZERO-JS CHECKS PASSED!');
  console.log(`  Screenshot: ${outPng}`);
  console.log(`  Log:        ${logPath}`);
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
