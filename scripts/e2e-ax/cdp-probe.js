// Local CDP semantics probe (no extension needed): uses Playwright's own Chromium
// so we can confirm coordinate spaces, hit-testing, file-input setting and
// file-chooser interception behave as background.js assumes.
//
// Usage: node scripts/e2e-ax/cdp-probe.js
'use strict';

const PW = require('playwright');

const HTML = `<!doctype html><html><body style="margin:0">
<div style="height:700px"></div>
<div id="cover" style="position:fixed;top:0;left:0;width:100px;height:40px;background:#f00"></div>
<button id="deepBtn" style="width:240px;height:60px;display:block;margin:40px auto">Deep button</button>
<label id="lbl" for="f1">Pick a file</label>
<input type="file" id="f1">
<select id="s1"><option value="a">Apple</option><option value="b">Banana</option><option value="c" disabled>Cherry</option></select>
<select id="s2" multiple>
  <option value="x">X</option><option value="y">Y</option><option value="z">Z</option>
</select>
<input type="text" id="t1" value="start">
<button id="covBtn" style="width:120px;height:40px">Covered button</button>
<div id="overlay" style="position:fixed;top:0;left:0;width:1000px;height:1000px;background:rgba(0,0,0,0.001);pointer-events:auto;z-index:50"></div>
</body></html>`;

(async () => {
  const browser = await PW.chromium.launch();
  const page = await browser.newPage({ viewport: { width: 900, height: 600 }, deviceScaleFactor: 1 });
  await page.goto('data:text/html;charset=utf-8,' + encodeURIComponent(HTML));
  const cdp = await page.context().newCDPSession(page);
  const send = (m, p) => cdp.send(m, p);
  await send('DOM.enable'); await send('Page.enable'); await send('Runtime.enable');

  const out = [];
  const log = (label, v) => out.push(label + ': ' + JSON.stringify(v));

  // --- coordinate space: quads vs document position -------------------------
  const doc = await send('Runtime.evaluate', { expression: '(function(){var r=document.getElementById("deepBtn").getBoundingClientRect(); return {top:Math.round(r.top),left:Math.round(r.left),y:Math.round(window.scrollY)};})()', returnByValue: true });
  log('deepBtn before scroll rect+scrollY', doc.result.value);
  // find backendNodeId of #deepBtn
  const dq = await send('DOM.getDocument', { depth: -1 });
  const q = await send('DOM.querySelector', { nodeId: dq.root.nodeId, selector: '#deepBtn' });
  const btnBackend = q.nodeId;
  await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: btnBackend });
  const after = await send('Runtime.evaluate', { expression: '(function(){var r=document.getElementById("deepBtn").getBoundingClientRect(); return {top:Math.round(r.top),left:Math.round(r.left),w:Math.round(r.width),scrollY:Math.round(window.scrollY)};})()', returnByValue: true });
  log('deepBtn after scrollIntoView rect', after.result.value);
  const quads = await send('DOM.getContentQuads', { backendNodeId: btnBackend });
  const cq = quads.quads && quads.quads[0];
  const cx = Math.round((cq[0] + cq[2] + cq[4] + cq[6]) / 4);
  const cy = Math.round((cq[1] + cq[3] + cq[5] + cq[7]) / 4);
  log('quad center (viewport coords?)', { cx, cy, quads: quads.quads });
  const box = await send('DOM.getBoxModel', { backendNodeId: btnBackend });
  log('boxModel border', box.model && box.model.border);

  // --- hit test at that point ---------------------------------------------
  const hit = await send('DOM.getNodeForLocation', { x: cx, y: cy, includeUserAgentShadowDOM: false });
  const desc = await send('DOM.describeNode', { backendNodeId: hit.backendNodeId });
  log('hitTest at quad center', { hitBackend: hit.backendNodeId, target: btnBackend, nodeName: desc.node && desc.node.nodeName, nodeId: desc.nodeId });
  const descTarget = await send('DOM.describeNode', { backendNodeId: btnBackend });
  log('target describe', { nodeName: descTarget.node && descTarget.node.nodeName, attrs: descTarget.node && descTarget.node.attributes });

  // --- covered element: hit test returns the overlay ------------------------
  const cbq = await send('DOM.querySelector', { nodeId: dq.root.nodeId, selector: '#covBtn' });
  await send('DOM.scrollIntoViewIfNeeded', { backendNodeId: cbq.nodeId });
  const cbbox = await send('DOM.getContentQuads', { backendNodeId: cbq.nodeId });
  const bq = cbbox.quads[0];
  const bcx = Math.round((bq[0] + bq[2] + bq[4] + bq[6]) / 4);
  const bcy = Math.round((bq[1] + bq[3] + bq[5] + bq[7]) / 4);
  const hit2 = await send('DOM.getNodeForLocation', { x: bcx, y: bcy, includeUserAgentShadowDOM: false });
  const d2 = await send('DOM.describeNode', { backendNodeId: hit2.backendNodeId });
  log('covered click point hit test', { expected: cbq.nodeId, got: hit2.backendNodeId, node: d2.node && { name: d2.node.nodeName, attrs: d2.node.attributes } });

  // --- click actually lands on the right element ----------------------------
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1, pointerType: 'mouse' });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1, pointerType: 'mouse' });
  const clicked = await send('Runtime.evaluate', { expression: 'window.__lastClick ? window.__lastClick : (document.activeElement && document.activeElement.id)', returnByValue: true });
  log('activeElement after click', clicked.result.value);

  // --- setFileInputFiles + readback ---------------------------------------
  const f1 = await send('DOM.querySelector', { nodeId: dq.root.nodeId, selector: '#f1' });
  try {
    await send('DOM.setFileInputFiles', { files: [process.env.TESTFILE1 || 'C:\\Users\\Jordan\\tmp\\e2e-upload-a.txt', process.env.TESTFILE2 || 'C:\\Users\\Jordan\\tmp\\e2e-upload-b.txt'], backendNodeId: f1.nodeId });
    log('setFileInputFiles', 'ok');
  } catch (e) { log('setFileInputFiles ERROR', e.message); }
  const files = await send('Runtime.evaluate', {
    expression: '(function(){var i=document.getElementById("f1"); return {n:i.files.length, names:Array.from(i.files).map(f=>f.name), sizes:Array.from(i.files).map(f=>f.size)};})()',
    returnByValue: true,
  });
  log('input.files after setFileInputFiles', files.result.value);
  // does it fire input/change events?
  const evs = await send('Runtime.evaluate', { expression: 'window.__ev || "none"', returnByValue: true });
  log('window.__ev (should be none — events not dispatched)', evs.result.value);
  // clear
  try { await send('DOM.setFileInputFiles', { files: [], backendNodeId: f1.nodeId }); log('clear files', 'ok'); } catch (e) { log('clear ERROR', e.message); }
  const filesAfterClear = await send('Runtime.evaluate', { expression: 'document.getElementById("f1").files.length', returnByValue: true });
  log('input.files after clear', filesAfterClear.result.value);

  // --- file chooser interception -------------------------------------------
  const opened = [];
  cdp.on('Page.fileChooserOpened', (p) => opened.push(p));
  await send('Page.setInterceptFileChooserDialog', { enabled: true });
  const frect = await send('DOM.getContentQuads', { backendNodeId: f1.nodeId });
  const fq = frect.quads[0];
  const fx = Math.round((fq[0] + fq[2] + fq[4] + fq[6]) / 4);
  const fy = Math.round((fq[1] + fq[3] + fq[5] + fq[7]) / 4);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: fx, y: fy, button: 'left', clickCount: 1, pointerType: 'mouse' });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: fx, y: fy, button: 'left', clickCount: 1, pointerType: 'mouse' });
  await new Promise((r) => setTimeout(r, 300));
  log('fileChooserOpened after clicking file input', opened);
  if (opened.length) {
    try { await send('DOM.setFileInputFiles', { files: [process.env.TESTFILE1 || 'C:\\Users\\Jordan\\tmp\\e2e-upload-a.txt'], backendNodeId: opened[0].backendNodeId }); log('set on chooser node', 'ok'); } catch (e) { log('set on chooser ERROR', e.message); }
    log('files after chooser set', (await send('Runtime.evaluate', { expression: '(function(){var i=document.getElementById("f1");return {n:i.files.length,name:i.files[0]&&i.files[0].name, ev:window.__ev||null};})()', returnByValue: true })).result.value);
  }

  // --- multi-select semantics ---------------------------------------------
  const multi = await send('Runtime.evaluate', {
    expression: `(function(){
      var s = document.getElementById('s2');
      var out = [];
      s.selectedOptions[0] && out.push('pre:'+Array.from(s.selectedOptions).map(o=>o.value).join('|'));
      // native loop
      var sset = Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype,'selected').set;
      var opts = Array.from(s.options);
      sset.call(opts[0], true); sset.call(opts[2], true);
      out.push('loop:'+Array.from(s.selectedOptions).map(o=>o.value).join('|')+' val:'+s.value);
      s.options[1].selected = true;   // single assignment on multiple clears?
      out.push('after single:'+Array.from(s.selectedOptions).map(o=>o.value).join('|'));
      s.selectedIndex = -1;
      out.push('after deselectAll:'+Array.from(s.selectedOptions).map(o=>o.value).join('|'));
      return out;
    })()`,
    returnByValue: true,
  });
  log('multi-select behavior', multi.result.value);

  // --- single select via native setter (current approach) ------------------
  const single = await send('Runtime.evaluate', {
    expression: `(function(){
      var s=document.getElementById('s1');
      var sset=Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype,'selected').set;
      sset.call(s.options[1], true);
      return {sel:Array.from(s.selectedOptions).map(o=>o.value+'#'+o.label), value:s.value, disabledLabel:s.options[2].label};
    })()`,
    returnByValue: true,
  });
  log('single select native set', single.result.value);

  // --- contenteditable-free input value readback (autofill probe) ---------
  const fill = await send('Runtime.evaluate', {
    expression: `(function(){
      var i=document.getElementById('t1');
      var vs=Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set;
      vs.call(i,'filled by autofill');
      var lbls=Array.from(document.querySelectorAll('label[for]')).map(l=>l.textContent.trim()+'->'+l.htmlFor);
      return {value:i.value, labels:lbls};
    })()`,
    returnByValue: true,
  });
  log('autofill value + label map', fill.result.value);

  await browser.close();
  console.log(out.join('\n'));
})().catch((e) => { console.log('PROBE FAILED: ' + (e && e.message)); process.exit(1); });
