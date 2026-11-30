// Probe 3: does an intercepted (pending) file chooser block the page, and how
// do we cancel/clear it? Usage: node scripts/e2e-ax/cdp-probe3.js
'use strict';
const PW = require('playwright');

const HTML = `<!doctype html><html><body style="margin:0">
<input type="file" id="f1">
<button id="proxy">custom button</button>
<div id="log">idle</div>
</body></html>`;

(async () => {
  const browser = await PW.chromium.launch();
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
  await page.goto('data:text/html;charset=utf-8,' + encodeURIComponent(HTML));
  const cdp = await page.context().newCDPSession(page);
  const send = (m, p) => cdp.send(m, p);
  const out = [];
  const log = (l, v) => out.push(l + ': ' + JSON.stringify(v));
  for (const m of ['DOM.enable', 'Page.enable', 'Runtime.enable']) await send(m);
  await page.evaluate(`window.__ev = [];
    ['input','change'].forEach(function(t){ document.getElementById('f1').addEventListener(t, function(){ window.__ev.push(t); }); });
    document.getElementById('proxy').addEventListener('click', function(){ document.getElementById('f1').click(); });
    setInterval(function(){ document.getElementById('log').textContent = 'tick ' + Date.now(); }, 50);`);

  const evs = [];
  cdp.on('Page.fileChooserOpened', (p) => evs.push(p));
  await send('Page.setInterceptFileChooserDialog', { enabled: true });

  const doc = await send('DOM.getDocument', { depth: -1 });
  const f1 = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#f1' });
  const proxy = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#proxy' });

  // helper: click an element by backendNodeId using CDP mouse
  const clickNode = async (backendNodeId) => {
    await send('DOM.scrollIntoViewIfNeeded', { backendNodeId });
    const qu = await send('DOM.getContentQuads', { backendNodeId });
    const q = qu.quads && qu.quads[0];
    if (!q) throw new Error('no quads');
    const cx = Math.round((q[0] + q[2] + q[4] + q[6]) / 4);
    const cy = Math.round((q[1] + q[3] + q[5] + q[7]) / 4);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy, button: 'none', pointerType: 'mouse' });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1, pointerType: 'mouse' });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1, pointerType: 'mouse' });
  };

  // 1) open chooser via the proxy button (custom-button flow)
  await clickNode(proxy);
  await new Promise((r) => setTimeout(r, 350));
  log('chooser from proxy click', evs.map((e) => ({ mode: e.mode, node: e.backendNodeId, frame: !!e.frameId })));
  log('proxy backendNodeId vs chooser', { proxyNode: proxy.nodeId, chooserNode: evs[0] && evs[0].backendNodeId, f1Node: f1.nodeId });

  // 2) is the page blocked while the chooser is pending?
  const t0 = Date.now();
  const alive = await send('Runtime.evaluate', { expression: 'document.getElementById("log").textContent', returnByValue: true });
  log('page alive during pending chooser', { text: alive.result.value, ms: Date.now() - t0 });
  const canEval = await send('Runtime.evaluate', { expression: '1+1', returnByValue: true });
  log('eval during pending chooser', canEval.result.value);
  const evNow = await send('Runtime.evaluate', { expression: 'window.__ev', returnByValue: true });
  log('input/change events during pending chooser', evNow.result.value);

  // 3) second click while pending -> another event?
  evs.length = 0;
  await clickNode(proxy);
  await new Promise((r) => setTimeout(r, 300));
  log('second chooser event while pending', evs.length);

  // 4) answer the pending chooser with setFileInputFiles
  try {
    await send('DOM.setFileInputFiles', { files: ['C:\\Users\\Jordan\\tmp\\e2e-upload-a.txt'], backendNodeId: f1.nodeId });
    log('set files while pending', 'ok');
  } catch (e) { log('set while pending ERROR', e.message); }
  await new Promise((r) => setTimeout(r, 250));
  log('events after answering', (await send('Runtime.evaluate', { expression: 'window.__ev', returnByValue: true })).result.value);
  log('files after answering', (await send('Runtime.evaluate', { expression: '(function(){var i=document.getElementById("f1");return {n:i.files.length,names:Array.from(i.files).map(function(f){return f.name;})};})()', returnByValue: true })).result.value);

  // 5) reopen then CANCEL by toggling interception off/on
  evs.length = 0;
  await clickNode(proxy);
  await new Promise((r) => setTimeout(r, 300));
  log('third chooser event', evs.length);
  await send('Page.setInterceptFileChooserDialog', { enabled: false });
  await new Promise((r) => setTimeout(r, 200));
  const aliveAfter = await send('Runtime.evaluate', { expression: '1+1', returnByValue: true });
  log('eval after disabling interception', aliveAfter.result.value);
  evs.length = 0;
  await send('Page.setInterceptFileChooserDialog', { enabled: true });
  await clickNode(proxy);
  await new Promise((r) => setTimeout(r, 300));
  log('chooser event after re-enable', evs.length);
  // 6) does an unanswered pending chooser block navigation?
  const nav = await page.evaluate('window.location.href = "data:text/html,<h1>ok</h1>"; "nav-started"');
  log('navigation attempt with pending chooser', nav);
  await new Promise((r) => setTimeout(r, 400));
  log('url after nav attempt', await page.evaluate('location.href'));
  await browser.close();
  console.log(out.join('\n'));
})().catch((e) => { console.log('PROBE FAILED: ' + (e && e.message)); process.exit(1); });
