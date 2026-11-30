// Diagnostic: how do JS dialogs behave for tabs opened BY THE EXTENSION inside
// a Playwright persistent context? Playwright auto-dismisses dialogs it has no
// listener for, which can race the extension's CDP dialog state.
//
// Usage: node scripts/e2e-ax/probe-live-dialog.js [port] [staticPort]
'use strict';
const http = require('http');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const PW = require('playwright');
const fs = require('fs');
const PORT = Number(process.argv[2] || 3211);
const STATIC = Number(process.argv[3] || 3999);
const EXT = path.join(ROOT, 'extension');
const PROFILE = path.join(ROOT, '.e2e-probe-dialog-profile');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const statusOf = (port) => new Promise((res) => {
  const rq = http.get({ host: '127.0.0.1', port, path: '/api/browser-ext/status' }, (r) => {
    let d = ''; r.on('data', (c) => d += c); r.on('end', () => { try { res(JSON.parse(d)); } catch { res(null); } });
  });
  rq.on('error', () => res(null));
});
const cmd = (method, params) => new Promise((res) => {
  const body = JSON.stringify({ method, params: params || {} });
  const rq = http.request({ host: '127.0.0.1', port: PORT, path: '/api/browser-ext/cmd', method: 'POST',
    headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) },
  }, (r) => { let d = ''; r.on('data', (c) => d += c); r.on('end', () => { try { res(JSON.parse(d)); } catch { res({ raw: d }); } }); });
  rq.on('error', () => res({ ok: false, error: 'http' })); rq.write(body); rq.end();
});

(async () => {
  fs.rmSync(PROFILE, { recursive: true, force: true });
  const ctx = await PW.chromium.launchPersistentContext(PROFILE, {
    headless: false,
    args: [`--disable-extensions-except=${EXT}`, `--load-extension=${EXT}`, '--no-first-run',
      '--no-default-browser-check', '--window-size=1200,800'],
  });

  let extId = null;
  for (let i = 0; i < 30 && !extId; i++) {
    for (const sw of ctx.serviceWorkers()) { const m = /chrome-extension:\/\/([a-z0-9]+)/i.exec(sw.url()); if (m) extId = m[1]; }
    if (!extId) await sleep(400);
  }
  console.log('extId:', extId);
  if (!extId) { await ctx.close(); process.exit(1); }

  const pagesSeen = [];
  ctx.on('page', (pg) => {
    pagesSeen.push(pg.url());
    pg.on('dialog', (d) => {
      console.log(`  [pw] DIALOG EVENT url=${pg.url()} type=${d.type()} message=${d.message()}`);
      d.__keep = true; // intentionally do not close
    });
    pg.on('close', () => console.log('  [pw] page closed', pg.url()));
  });

  const popup = await ctx.newPage();
  await popup.goto(`chrome-extension://${extId}/popup.html`);
  await sleep(500);
  const setRes = await popup.evaluate(`chrome.runtime.sendMessage({ cmd: 'setTarget', target: 'dev' })`);
  console.log('setTarget:', JSON.stringify(setRes));
  for (let i = 0; i < 20; i++) { const c = await statusOf(PORT); if (c && c.connected) break; await sleep(500); }
  console.log('connected:', JSON.stringify(await statusOf(PORT)));

  console.log('\npages Playwright currently knows:', ctx.pages().map((p) => p.url()));
  const tab = await cmd('createTab', { url: `http://127.0.0.1:${STATIC}/features.html`, active: true });
  console.log('createTab ->', JSON.stringify(tab));
  const tabId = tab.tabId;
  await sleep(1500);
  console.log('pages seen by Playwright:', pagesSeen);
  console.log('ctx.pages:', ctx.pages().map((p) => p.url()));

  await cmd('attach', { tabId });
  const dl0 = await cmd('dialogList', { tabId });
  console.log('dialogList before alert:', JSON.stringify(dl0 && dl0.result));

  console.log('\n--- trigger alert via extension eval ---');
  await cmd('eval', { tabId, script: 'window.scheduleAlert("Probe alert", 300)' });
  for (const waitMs of [400, 800, 1600]) {
    await sleep(waitMs === 400 ? 400 : 400);
    const d = await cmd('dialogList', { tabId });
    const r = d && d.result;
    console.log(`  t=${waitMs} dialogList -> ok=${d && d.ok} open=${r ? r.open.length : 'n/a'} recent=${JSON.stringify(r ? r.recent : [])}`);
    console.log('  status now:', JSON.stringify(await statusOf(PORT)));
  }

  console.log('\n--- now trigger alert via Playwright page (if one exists) ---');
  const pg = ctx.pages().find((p) => /features\.html/.test(p.url()));
  if (pg) {
    // pg.evaluate would BLOCK forever while a dialog is open, so fire and forget
    // via a timer, then poll the extension.
    const pe = await pg.evaluate('setTimeout(function(){ window.scheduleAlert("PW probe alert", 0); }, 0); "fired"');
    console.log('  evaluate ->', JSON.stringify(pe));
    await sleep(1500);
    const d = await cmd('dialogList', { tabId });
    const r = d && d.result;
    console.log('after PW-triggered alert -> open=', r ? r.open.length : 'n/a', 'recent=', JSON.stringify(r ? r.recent : []));
  } else {
    console.log('no Playwright page for the extension tab -> Playwright cannot manage its dialogs at all');
  }

  console.log('\ndone');
  await ctx.close();
  process.exit(0);
})().catch((e) => { console.log('PROBE ERROR:', e && e.stack || e); process.exit(2); });
