// Focused probe: which CDP params make window.innerWidth x innerHeight equal
// the requested CSS size for a "mobile" narrow viewport? Mirrors the combos Playwright
// uses (fixedLayout, setScreenSizeOverride, setOrientationOverride) vs our current
// mobile:true approach.
// Usage: node scripts/e2e-ax/probe-viewport.js  (run under run-live-ext --script)
'use strict';
const http = require('http');
const PORT = Number(process.argv[2] || 3211);
const STATIC = Number(process.argv[3] || 3999);

async function cmd(method, params) {
  const body = JSON.stringify({ method, params: params || {} });
  return new Promise((resolve) => {
    const rq = http.request({ host: '127.0.0.1', port: PORT, path: '/api/browser-ext/cmd', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
    (r) => { let d = ''; r.on('data', (c) => { d += c; });
      r.on('end', () => { let j; try { j = JSON.parse(d); } catch { resolve({ __raw: d }); return; } resolve(j.ok ? j.result : { __err: j.error }); }); });
    rq.on('error', () => resolve({ __err: 'http' }));
    rq.write(body); rq.end();
  });
}

(async () => {
  const tab = await cmd('createTab', { url: `http://127.0.0.1:${STATIC}/features.html`, active: true });
  const tabId = tab.tabId;
  await new Promise((r) => setTimeout(r, 1500));
  await cmd('attach', { tabId });

  const inner = async () => {
    const r = await cmd('eval', { tabId, script: '[window.innerWidth, window.innerHeight, window.devicePixelRatio].join("x")' });
    return r.value;
  };
  await cmd('eval', { tabId, script: '"x"' }); // settle
  console.log('baseline inner ->', await inner());

  const combos = [
    { name: 'mobile:true dsf3',         metrics: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true } },
    { name: 'fixedLayout:true dsf3',    metrics: { width: 390, height: 844, deviceScaleFactor: 3, fixedLayout: true } },
    { name: 'fixedLayout:true dsf1',    metrics: { width: 390, height: 844, deviceScaleFactor: 1, fixedLayout: true } },
    { name: 'mobile:true+screenOv',     metrics: { width: 390, height: 844, deviceScaleFactor: 1, mobile: true, screenOrientation: { type: 'portraitPrimary', angle: 0 } } },
  ];
  for (const c of combos) {
    const set = await cmd('eval', { tabId, script: '1' }); // noop
    const r = await cmd('raw', { __cdp: 'Emulation.setDeviceMetricsOverride', ...c.metrics }).catch(() => null);
    // The server has no 'raw' passthrough; emulate by sending via a dedicated action if present.
    console.log(c.name, '-> set via', r ? (r.__err || 'ok') : 'no raw passthrough');
  }

  // Use the supported setViewport action with mobile, then re-measure after a delay
  const v1 = await cmd('setViewport', { tabId, width: 390, height: 844, mobile: true, deviceScaleFactor: 3 });
  console.log('setViewport mobile returned:', JSON.stringify(v1));
  console.log('  inner right after ->', await inner());
  await new Promise((r) => setTimeout(r, 400));
  console.log('  inner after 400ms ->', await inner());

  const v2 = await cmd('setViewport', { tabId, width: 390, height: 844, mobile: true, deviceScaleFactor: 1 });
  console.log('setViewport mobile dsf1 returned:', JSON.stringify(v2));
  await new Promise((r) => setTimeout(r, 400));
  console.log('  inner ->', await inner());

  const v3 = await cmd('setViewport', { tabId, width: 390, height: 844 });
  console.log('setViewport desktop 390 returned:', JSON.stringify(v3));
  await new Promise((r) => setTimeout(r, 400));
  console.log('  inner ->', await inner());

  await cmd('detachAll', {});
  await cmd('closeTab', { tabId });
  console.log('done');
  process.exit(0);
})().catch((e) => { console.log('ERR', e && e.stack || e); process.exit(2); });
