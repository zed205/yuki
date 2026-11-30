// Probe 9c: is the AX "Choose File" button node the <input> itself?
// Answers with plain DOM/Runtime calls, no objectId gymnastics.
'use strict';
const PW = require('playwright');

const HTML = `<!doctype html><html><body style="margin:24px">
<input type="file" id="f1">
<input type="file" id="f2" multiple>
</body></html>`;

(async () => {
  const browser = await PW.chromium.launch();
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await page.goto('data:text/html;charset=utf-8,' + encodeURIComponent(HTML));
  const cdp = await page.context().newCDPSession(page);
  const send = (m, p) => cdp.send(m, p);
  const log = (l, v) => console.log(l + ': ' + JSON.stringify(v));
  for (const m of ['Runtime.enable', 'Page.enable', 'DOM.enable']) await send(m);

  const tree = await send('Accessibility.getFullAXTree', {});
  const btn = (tree.nodes || []).find((n) => n.role && n.role.value === 'button');
  log('AX button', { name: btn.name && btn.name.value, backend: btn.backendDOMNodeId });

  const doc = await send('DOM.getDocument', { depth: -1 });
  const f1 = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#f1' });
  const f1d = await send('DOM.describeNode', { nodeId: f1.nodeId });
  log('the real input', { nodeId: f1.nodeId, backend: f1d.node.backendNodeId });
  log('SAME NODE?', btn.backendDOMNodeId === f1d.node.backendNodeId);

  const bdesc = await send('DOM.describeNode', { backendNodeId: btn.backendDOMNodeId });
  log('describe of the AX button node', { nodeName: bdesc.node.nodeName, attrs: (bdesc.node.attributes || []).slice(0, 4), inputType: bdesc.node.inputFrameId === undefined ? 'n/a' : bdesc.node.inputFrameId });

  // geometry
  log('quads on AX button node', (await send('DOM.getContentQuads', { backendNodeId: btn.backendDOMNodeId })).quads);

  // direct file set on the AX node
  try {
    await send('DOM.setFileInputFiles', { files: ['C:\\Users\\Jordan\\tmp\\e2e-upload-a.txt'], backendNodeId: btn.backendDOMNodeId });
    log('setFileInputFiles on AX button node', 'ACCEPTED');
  } catch (e) { log('setFileInputFiles on AX button node', 'REJECTED: ' + e.message); }
  log('files on #f1', await page.evaluate('(function(){var i=document.getElementById("f1");return {n:i.files.length,name:i.files[0]&&i.files[0].name,size:i.files[0]&&i.files[0].size};})()'));

  // does clicking the AX button open a chooser?
  await send('Page.setInterceptFileChooserDialog', { enabled: true });
  const evs = [];
  cdp.on('Page.fileChooserOpened', (p) => evs.push(p));
  const qu = await send('DOM.getContentQuads', { backendNodeId: btn.backendDOMNodeId });
  const q = qu.quads && qu.quads[0];
  if (q) {
    const cx = Math.round((q[0] + q[2] + q[4] + q[6]) / 4), cy = Math.round((q[1] + q[3] + q[5] + q[7]) / 4);
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1, pointerType: 'mouse' });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1, pointerType: 'mouse' });
    await new Promise((r2) => setTimeout(r2, 400));
    log('chooser after axClick-style click', evs.map((e) => ({ mode: e.mode, node: e.backendNodeId })));
    await send('Page.setInterceptFileChooserDialog', { enabled: false });
  }
  await browser.close();
})().catch((e) => { console.log('FAILED: ' + e.message); process.exit(1); });
