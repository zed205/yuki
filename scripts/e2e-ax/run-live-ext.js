// Runs the LIVE e2e suite without touching your real browser.
//
// Launches Playwright's own Chromium in a THROWAWAY profile with extension/ loaded
// unpacked, points it at the dev server, waits for the socket, then runs run-features.js
// as a child process against it. Headed is REQUIRED: headless Chromium never registers
// the extension at all (verified), and dialogs/choosers need a visible tab anyway.
//
// Usage: node scripts/e2e-ax/run-live-ext.js [port] [--keep] [--headed]
//   --keep     leave the browser open after the run (to inspect what happened)
//   --script X run X instead of run-features.js (a probe/diagnostic script)
//   --headed defaults ON; pass --headless to confirm it fails fast
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');
const { spawn } = require('child_process');
const PW = require('playwright');

const ROOT = path.join(__dirname, '..', '..');
const EXT = path.join(ROOT, 'extension');
const PORT = Number(process.argv[2] || 3211);
const STATIC = Number(process.argv[3] || 3999);
const PROFILE = path.join(ROOT, '.e2e-live-ext-profile');
const KEEP = process.argv.includes('--keep');
const HEADLESS = process.argv.includes('--headless');
// --script <file>: run any child script against the pinned live client
// (used by the probe/diagnostic harnesses), instead of run-features.js.
const SCRIPT_I = process.argv.indexOf('--script');
const CHILD_SCRIPT = SCRIPT_I > 0 ? path.join(__dirname, process.argv[SCRIPT_I + 1]) : path.join(__dirname, 'run-features.js');

const statusOf = (port) => new Promise((res) => {
  const rq = http.get({ host: '127.0.0.1', port, path: '/api/browser-ext/status' }, (r) => {
    let d = ''; r.on('data', (c) => d += c); r.on('end', () => { try { res(JSON.parse(d)); } catch { res(null); } });
  });
  rq.on('error', () => res(null));
});
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

(async () => {
  if (HEADLESS) {
    console.log('headless: Chromium does not register unpacked extensions at all - this mode is '
      + 'only here to document why the default is headed.');
  }
  // Fresh profile so a stored wsTarget/wsUrl from an earlier run can't silently
  // re-point the extension and make the result meaningless.
  fs.rmSync(PROFILE, { recursive: true, force: true });

  // Snapshot pre-existing connections so we can tell OUR browser apart from any
  // other client (e.g. your real browser pointed at the same dev port).
  const pre = await statusOf(PORT);
  const preIds = new Set(((pre && pre.connections) || []).map((c) => c.browserId));
  if (pre && pre.connected) {
    console.log(`WARNING: port ${PORT} already has an extension connected `
      + `(${pre.count}). That is probably your real browser. This run adds a second `
      + 'client and pins all commands to its own browserId, so the result stays unambiguous.');
  }

  const ctx = await PW.chromium.launchPersistentContext(PROFILE, {
    headless: HEADLESS,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run',
      '--no-default-browser-check', '--window-size=1280,900'],
  });
  // IMPORTANT: Playwright attaches its own CDP session to every page in the context.
  // If nothing handles a JS dialog at the Playwright level, Playwright AUTO-DISMISS
  // it (cancels it via CDP) before the extension's Page.javascriptDialogOpening
  // state can be observed by the suite. That made the dialog section fail in
  // isolation even though the extension code is correct. Registering a page-level
  // dialog listener tells Playwright "the app handles dialogs": Playwright then
  // leaves the dialog OPEN, and our extension-side CDP handleDialog is the one
  // that resolves it — exactly the path the suite asserts.
  // Note: the extension tab / popup pages are chrome-extension:// and are NOT
  // exposed as ctx pages, so this cannot interfere with extension operation.
  ctx.on('page', (pg) => {
    pg.on('dialog', (d) => {
      // Do NOT accept/dismiss here. Just acknowledge, and keep the reference so
      // Playwright cannot GC/reap the dialog. The extension handles it.
      pg.__yukiDialogHeld = d;
    });
  });

  let extId = null;
  for (let i = 0; i < 30 && !extId; i++) {
    for (const sw of ctx.serviceWorkers()) {
      const m = /chrome-extension:\/\/([a-z0-9]+)/i.exec(sw.url());
      if (m) extId = m[1];
    }
    if (!extId) await sleep(400);
  }
  if (!extId) {
    console.log('FAIL: extension never registered. Headed mode is required '
      + '(-\-headless was not passed, so something else is wrong: check manifest.json).');
    await ctx.close();
    process.exit(1);
  }
  console.log('extension loaded:', extId);

  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${extId}/popup.html`);
  await popup.waitForTimeout(500);
  const setRes = await popup.evaluate(`chrome.runtime.sendMessage({ cmd: 'setTarget', target: 'dev' })`)
    .catch(() => null);
  console.log('setTarget(dev) ->', JSON.stringify(setRes));

  // Wait for OUR OWN client: a browserId that was not already connected before
  // we launched. (If a prior run's browser is still lingering, its id will be
  // in preIds and must not be mistaken for ours.)
  let conn = null;
  let browserId = null;
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    conn = await statusOf(PORT);
    const fresh = ((conn && conn.connections) || [])
      .map((c) => c.browserId).filter((b) => b && !preIds.has(b));
    if (fresh.length === 1) { browserId = fresh[0]; break; }
    if (fresh.length > 1) {
      console.log('FAIL: more than one fresh client connected:', fresh.join(', '));
      await ctx.close();
      process.exit(1);
    }
  }
  if (!browserId) {
    console.log('FAIL: our extension never appeared as a distinct client. server says:',
      JSON.stringify(conn), 'pre-existing:', JSON.stringify([...preIds]));
    await ctx.close();
    process.exit(1);
  }
  console.log('connected to dev server as', browserId,
    `(other clients still connected: ${((conn && conn.connections) || [])
      .map((c) => c.browserId).filter((b) => b && preIds.has(b)).join(', ') || 'none'})`);

  console.log(`\n--- running ${path.basename(CHILD_SCRIPT)} ${PORT} ${STATIC} ${browserId} ---\n`);
  const code = await new Promise((res) => {
    const child = spawn(process.execPath,
      [CHILD_SCRIPT, String(PORT), String(STATIC), browserId],
      { cwd: ROOT, stdio: 'inherit' });
    child.on('exit', (c) => res(c));
  });

  // Post-run: the extension should still be alive and reporting sane state.
  const post = await statusOf(PORT);
  console.log(`\nserver after suite: connected=${post && post.connected} `
    + `attachedTabs=${JSON.stringify(post && post.attachedTabs)}`);
  if (KEEP) console.log('--keep: leaving the browser open; press Ctrl+C to close.');
  else await ctx.close();
  console.log(`\nrun-features exit: ${code}`);
  process.exit(code);
})();
