// Probe 4: correct id spaces (nodeId vs backendNodeId) + hit-testing truth.
// Usage: node scripts/e2e-ax/cdp-probe4.js
'use strict';
const PW = require('playwright');

const HTML = `<!doctype html><html><body style="margin:0">
<div id="spacer" style="height:700px"></div>
<button id="deepBtn" style="width:240px;height:60px;display:block;margin:40px auto">Deep button</button>
<input type="file" id="f1">
<div id="overlay" style="position:fixed;top:0;left:0;width:100%;height:100%;background:rgba(0,0,0,0.001);z-index:50"></div>
</body></html>`;

(async () => {
  const browser = await PW.chromium.launch();
  const page = await browser.newPage({ viewport: { width: 900, height: 600 }, deviceScaleFactor: 1 });
  await page.goto('data:text/html;charset=utf-8,' + encodeURIComponent(HTML));
  await page.evaluate(`window.__clicks = [];
    document.getElementById('deepBtn').addEventListener('click', function(){ window.__clicks.push('deepBtn'); });
    document.getElementById('overlay').addEventListener('click', function(){ window.__clicks.push('overlay'); });`);
  const cdp = await page.context().newCDPSession(page);
  const send = (m, p) => cdp.send(m, p);
  const out = [];
  const log = (l, v) => out.push(l + ': ' + JSON.stringify(v));
  for (const m of ['DOM.enable', 'Page.enable', 'Runtime.enable']) await send(m);

  const doc = await send('DOM.getDocument', { depth: -1 });
  const q = async (sel) => {
    const r = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: sel });
    const d = await send('DOM.describeNode', { nodeId: r.nodeId });
    return { nodeId: r.nodeId, backendNodeId: d.node.backendNodeId, name: d.node.nodeName };
  };
  const btn = await q('#deepBtn');
  const ov = await q('#overlay');
  const f1 = await q('#f1');
  log('ids', { btn, ov, f1 });

  // 1) quads after scrollIntoView: viewport coords?
  await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: btn.backendNodeId });
  const rect = await send('Runtime.evaluate', { expression: '(function(){var r=document.getElementById("deepBtn").getBoundingClientRect();return {top:Math.round(r.top),left:Math.round(r.left),scrollY:Math.round(window.scrollY),iw:window.innerWidth,ih:window.innerHeight};})()', returnByValue: true });
  const qu = await send('DOM.getContentQuads', { backendNodeId: btn.backendNodeId });
  const qb = qu.quads[0];
  const cx = Math.round((qb[0] + qb[2] + qb[4] + qb[6]) / 4);
  const cy = Math.round((qb[1] + qb[3] + qb[5] + qb[7]) / 4);
  log('rect vs quads', { rect: rect.result.value, quad: qb, center: [cx, cy] });

  // 2) hit test at that point: overlay covers everything (fixed, z-index 50)
  const hit = await send('DOM.getNodeForLocation', { x: cx, y: cy, includeUserAgentShadowDOM: false });
  const dh = await send('DOM.describeNode', { backendNodeId: hit.backendNodeId });
  log('getNodeForLocation at center', { gotBackend: hit.backendNodeId, gotName: dh.node.nodeName, gotId: dh.nodeId, overlayBackend: ov.backendNodeId, btnBackend: btn.backendNodeId });
  const efp = await send('Runtime.evaluate', { expression: `(function(){var e=document.elementFromPoint(${cx},${cy});return e ? (e.id||e.tagName) : null;})()`, returnByValue: true });
  log('elementFromPoint at center', efp.result.value);

  // 3) does a raw CDP click land on the overlay (i.e. does the button NOT fire)?
  await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy, button: 'none', pointerType: 'mouse' });
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1, pointerType: 'mouse' });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1, pointerType: 'mouse' });
  log('clicks recorded (overlay expected)', (await send('Runtime.evaluate', { expression: 'window.__clicks', returnByValue: true })).result.value);

  // 4) with the overlay gone, the same click must hit the button
  await page.evaluate('document.getElementById("overlay").remove()');
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1, pointerType: 'mouse' });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1, pointerType: 'mouse' });
  log('clicks after overlay removed (deepBtn expected)', (await send('Runtime.evaluate', { expression: 'window.__clicks', returnByValue: true })).result.value);

  // 5) file input: setFileInputFiles via backendNodeId + chooser with correct ids
  await send('Page.setInterceptFileChooserDialog', { enabled: true });
  const evs = [];
  cdp.on('Page.fileChooserOpened', (p) => evs.push(p));
  const fq = await send('DOM.getContentQuads', { backendNodeId: f1.backendNodeId });
  const fq0 = fq.quads[0];
  const fx = Math.round((fq0[0] + fq0[2] + fq0[4] + fq0[6]) / 4);
  const fy = Math.round((fq0[1] + fq0[3] + fq0[5] + fq0[7]) / 4);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: fx, y: fy, button: 'left', clickCount: 1, pointerType: 'mouse' });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: fx, y: fy, button: 'left', clickCount: 1, pointerType: 'mouse' });
  await new Promise((r) => setTimeout(r, 350));
  log('chooser event (backendNodeId should equal f1 backend)', { evs: evs.map((e) => ({ mode: e.mode, node: e.backendNodeId })), f1Backend: f1.backendNodeId });
  await send('DOM.setFileInputFiles', { files: ['C:\\Users\\Jordan\\tmp\\e2e-upload-a.txt'], backendNodeId: evs[0].backendNodeId });
  await new Promise((r) => setTimeout(r, 200));
  log('files after answering chooser', (await send('Runtime.evaluate', { expression: '(function(){var i=document.getElementById("f1");return {n:i.files.length,names:Array.from(i.files).map(function(f){return f.name;})};})()', returnByValue: true })).result.value);
  await browser.close();
  console.log(out.join('\n'));
})().catch((e) => { console.log('PROBE FAILED: ' + (e && e.message)); process.exit(1); });
