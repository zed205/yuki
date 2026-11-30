// Probe 5: pending-chooser blocking, cancellation, event dispatch, hidden inputs.
// Usage: node scripts/e2e-ax/cdp-probe5.js
'use strict';
const PW = require('playwright');

const HTML = `<!doctype html><html><body style="margin:0">
<input type="file" id="f1">
<input type="file" id="f2" multiple>
<input type="file" id="hidden1" style="display:none">
<label id="lbl" for="hidden1">Custom choose-file button</label>
<div id="log">idle</div>
</body></html>`;

(async () => {
  const browser = await PW.chromium.launch();
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
  await page.goto('data:text/html;charset=utf-8,' + encodeURIComponent(HTML));
  await page.evaluate(`window.__ev = []; window.__ticks = 0;
    ['input','change'].forEach(function(t){ document.getElementById('f1').addEventListener(t, function(){ window.__ev.push('f1:'+t); }); });
    document.getElementById('lbl').addEventListener('click', function(){ document.getElementById('hidden1').click(); });
    setInterval(function(){ window.__ticks++; document.getElementById('log').textContent = 'tick ' + window.__ticks; }, 30);`);
  const cdp = await page.context().newCDPSession(page);
  const send = (m, p) => cdp.send(m, p);
  const out = [];
  const log = (l, v) => out.push(l + ': ' + JSON.stringify(v));
  const evs = [];
  cdp.on('Page.fileChooserOpened', (p) => evs.push(p));
  for (const m of ['DOM.enable', 'Page.enable', 'Runtime.enable']) await send(m);

  const doc = await send('DOM.getDocument', { depth: -1 });
  const q = async (sel) => {
    const r = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: sel });
    const d = await send('DOM.describeNode', { nodeId: r.nodeId });
    return { nodeId: r.nodeId, backendNodeId: d.node.backendNodeId };
  };
  const clickNode = async (backendNodeId) => {
    await send('DOM.scrollIntoViewIfNeeded', { backendNodeId });
    const qu = await send('DOM.getContentQuads', { backendNodeId });
    const qb = qu.quads[0];
    const cx = Math.round((qb[0] + qb[2] + qb[4] + qb[6]) / 4);
    const cy = Math.round((qb[1] + qb[3] + qb[5] + qb[7]) / 4);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy, button: 'none', pointerType: 'mouse' });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1, pointerType: 'mouse' });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1, pointerType: 'mouse' });
  };
  const withTimeout = (p, ms, label) => Promise.race([p, new Promise((r) => setTimeout(() => r({ timeout: label }), ms))]);
  const state = () => withTimeout(send('Runtime.evaluate', {
    expression: 'JSON.stringify({ticks:window.__ticks,ev:window.__ev,t:document.getElementById("log").textContent})',
    returnByValue: true,
  }), 3000, 'STATE-TIMEOUT').then((r) => (r.timeout ? r : JSON.parse(r.result.value)));

  // 1) events + file readback when setting files directly (no chooser involved)
  const f1 = await q('#f1');
  await send('DOM.setFileInputFiles', { files: ['C:\\Users\\Jordan\\tmp\\e2e-upload-a.txt'], backendNodeId: f1.backendNodeId });
  await new Promise((r) => setTimeout(r, 150));
  log('direct set → events', (await state()).ev);
  log('direct set → files', (await send('Runtime.evaluate', { expression: '(function(){var i=document.getElementById("f1");return Array.from(i.files).map(function(f){return f.name+":"+f.size;});})()', returnByValue: true })).result.value);

  // 2) a MISSING path: what does the page see?
  await send('DOM.setFileInputFiles', { files: ['C:\\Users\\Jordan\\tmp\\nope-missing.txt'], backendNodeId: f1.backendNodeId });
  log('missing path → files', (await send('Runtime.evaluate', { expression: '(function(){var i=document.getElementById("f1");return {n:i.files.length,name:i.files[0]&&i.files[0].name,size:i.files[0]&&i.files[0].size};})()', returnByValue: true })).result.value);

  // 3) hidden input (custom-button flow)
  const hid = await q('#hidden1');
  try {
    await send('DOM.setFileInputFiles', { files: ['C:\\Users\\Jordan\\tmp\\e2e-upload-b.txt'], backendNodeId: hid.backendNodeId });
    log('hidden input set', (await send('Runtime.evaluate', { expression: '(function(){var i=document.getElementById("hidden1");return {n:i.files.length,name:i.files[0]&&i.files[0].name};})()', returnByValue: true })).result.value);
  } catch (e) { log('hidden input ERROR', e.message); }

  // 4) multiple input: mode reported by the chooser
  await send('Page.setInterceptFileChooserDialog', { enabled: true });
  const f2 = await q('#f2');
  evs.length = 0;
  await clickNode(f2.backendNodeId);
  await new Promise((r) => setTimeout(r, 350));
  log('multiple chooser mode', evs.map((e) => e.mode));

  // 5) pending chooser: does the renderer keep ticking?
  evs.length = 0;
  await clickNode(f1.backendNodeId);
  await new Promise((r) => setTimeout(r, 400));
  const s1 = await state();
  await new Promise((r) => setTimeout(r, 500));
  const s2 = await state();
  log('pending chooser: ticks advancing?', { s1: s1.ticks, s2: s2.ticks, blocked: s2.ticks === s1.ticks, chooserEvents: evs.length });
  const evalDuring = await withTimeout(send('Runtime.evaluate', { expression: '2+2', returnByValue: true }), 3000, 'EVAL').then((r) => (r.timeout ? r.timeout : r.result.value));
  log('eval during pending chooser', evalDuring);

  // 6) cancel by disabling interception
  await send('Page.setInterceptFileChooserDialog', { enabled: false });
  await new Promise((r) => setTimeout(r, 300));
  const s3 = await state();
  log('after disabling interception', { ticks: s3.ticks, resumed: s3.ticks > s2.ticks, eval: (await send('Runtime.evaluate', { expression: '3+3', returnByValue: true, timeout: 3000 }).catch((e) => ({ err: e.message }))).result ? 6 : 'BLOCKED' });

  // 7) re-enable and confirm we can capture again
  await send('Page.setInterceptFileChooserDialog', { enabled: true });
  evs.length = 0;
  await clickNode(f1.backendNodeId);
  await new Promise((r) => setTimeout(r, 350));
  log('re-enabled chooser captured', evs.map((e) => ({ mode: e.mode, node: e.backendNodeId, expect: f1.backendNodeId })));
  // answer it with two files on a single input (clamping behaviour)
  await send('DOM.setFileInputFiles', { files: ['C:\\Users\\Jordan\\tmp\\e2e-upload-a.txt', 'C:\\Users\\Jordan\\tmp\\e2e-upload-b.txt'], backendNodeId: evs[0].backendNodeId });
  await new Promise((r) => setTimeout(r, 250));
  log('answered: events+files', { ev: (await state()).ev, files: (await send('Runtime.evaluate', { expression: '(function(){var i=document.getElementById("f1");return Array.from(i.files).map(function(f){return f.name+":"+f.size;});})()', returnByValue: true })).result.value });

  // 8) does an unanswered pending chooser block navigation? (leave one pending, then disable)
  evs.length = 0;
  await clickNode(f1.backendNodeId);
  await new Promise((r) => setTimeout(r, 300));
  log('pending before nav test', evs.length);
  await send('Page.setInterceptFileChooserDialog', { enabled: false });
  await new Promise((r) => setTimeout(r, 200));
  await page.evaluate('location.href = "data:text/html,<h1>nav-ok</h1>";').catch((e) => log('nav err', e.message));
  await new Promise((r) => setTimeout(r, 500));
  log('url after nav with cleared chooser', await page.evaluate('location.href').catch((e) => e.message));

  await browser.close();
  console.log(out.join('\n'));
})().catch((e) => { console.log('PROBE FAILED: ' + (e && e.message)); process.exit(1); });
