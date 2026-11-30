// Decisive experiment for the "extension never connects" mystery. Same launch
// mode, same fresh profile, same popup path - only the WebSocket URL differs,
// against the REAL dev server (3211):
//   A) setTarget('dev')          -> CONFIG.devWsUrl = ws://localhost:3211/...
//   B) setWsUrl ws://localhost   -> identical host, explicit command
//   C) setWsUrl ws://127.0.0.1   -> literal IP, known-good in earlier spikes
// Whichever one lands tells us whether the culprit is the host spelling or the
// setTarget path itself.
//
// Usage: node scripts/e2e-ax/spike6-host.js <dev|localhost|ip> [--headed]
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const PW = require('playwright');

const ROOT = path.join(__dirname, '..', '..');
const EXT = path.join(ROOT, 'extension');
const CASE = process.argv[2] || 'dev';
const HEADED = process.argv.includes('--headed');
const PROFILE = path.join(ROOT, `.e2e-spike6-${CASE}`);

const status = () => new Promise((res) => {
  const rq = http.get({ host: '127.0.0.1', port: 3211, path: '/api/browser-ext/status' }, (r) => {
    let d = ''; r.on('data', (c) => d += c); r.on('end', () => res(d));
  });
  rq.on('error', () => res('unreachable'));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  fs.rmSync(PROFILE, { recursive: true, force: true });
  const ctx = await PW.chromium.launchPersistentContext(PROFILE, {
    headless: !HEADED,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run',
      '--no-default-browser-check'],
  });
  let extId = null;
  for (let i = 0; i < 24 && !extId; i++) {
    for (const sw of ctx.serviceWorkers()) {
      const m = /chrome-extension:\/\/([a-z0-9]+)/i.exec(sw.url());
      if (m) extId = m[1];
    }
    if (!extId) await sleep(500);
  }
  if (!extId) { console.log('no ext id'); process.exit(1); }
  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${extId}/popup.html`);
  await popup.waitForTimeout(600);

  const send = (body) => popup.evaluate(
    `chrome.runtime.sendMessage(${JSON.stringify(body).replace("PLACEHOLDER", "x")})`);

  if (CASE === 'dev') {
    console.log('setTarget dev ->', JSON.stringify(await popup.evaluate(
      `chrome.runtime.sendMessage({cmd:'setTarget',target:'dev'})`)));
  } else {
    const url = CASE === 'localhost' ? 'ws://localhost:3211/ws/browser-ext' : 'ws://127.0.0.1:3211/ws/browser-ext';
    console.log(`setWsUrl ${url} ->`, JSON.stringify(await popup.evaluate(
      `chrome.runtime.sendMessage({cmd:'setWsUrl',url:${JSON.stringify(url)}})`)));
    // setWsUrl only stores the endpoint; force the socket now.
    console.log('reconnect ->', JSON.stringify(await popup.evaluate(
      `chrome.runtime.sendMessage({cmd:'reconnect'})`)));
  }
  let landed = false;
  for (let i = 0; i < 6; i++) {
    await sleep(1500);
    const st = await popup.evaluate(`chrome.runtime.sendMessage({cmd:'status'})`).catch(() => null);
    const s = await status();
    console.log(`t=${(i * 1.5).toFixed(1)}s workerConnected=${st && st.connected} server=${s}`);
    if (/"connected":true/.test(s)) { landed = true; break; }
  }
  console.log(`CASE ${CASE}: ${landed ? 'CONNECTED' : 'NOT CONNECTED'}`);
  await ctx.close();
  process.exit(landed ? 0 : 2);
})();
