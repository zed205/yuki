// Probe 2: file-chooser interception + setFileInputFiles edge cases.
// Usage: node scripts/e2e-ax/cdp-probe2.js
'use strict';
const PW = require('playwright');

const HTML = `<!doctype html><html><body style="margin:0">
<input type="file" id="f1">
<input type="file" id="f2" multiple>
<label for="f1">Pick a file</label>
<input type="text" id="t1">
<button id="btn" onclick="document.getElementById('f1').click()">go</button>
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

  const events = [];
  cdp.on('Page.fileChooserOpened', (p) => events.push(p));

  // 1) setFileInputFiles on a text input -> what error?
  const doc = await send('DOM.getDocument', { depth: -1 });
  const t1 = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#t1' });
  try { await send('DOM.setFileInputFiles', { files: ['C:\\Users\\Jordan\\tmp\\e2e-upload-a.txt'], backendNodeId: t1.nodeId }); log('set on text input', 'NO ERROR'); }
  catch (e) { log('set on text input ERROR', e.message); }

  // 2) interception: enable, then click the file input with CDP mouse
  await send('Page.setInterceptFileChooserDialog', { enabled: true });
  const f1 = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#f1' });
  const qu = await send('DOM.getContentQuads', { backendNodeId: f1.nodeId });
  const q = qu.quads && qu.quads[0];
  const cx = Math.round((q[0] + q[2] + q[4] + q[6]) / 4);
  const cy = Math.round((q[1] + q[3] + q[5] + q[7]) / 4);
  await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1, pointerType: 'mouse' });
  await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1, pointerType: 'mouse' });
  await new Promise((r) => setTimeout(r, 400));
  log('chooser events after CDP click on input', events);

  // 3) interception via a real page.click (Playwright's own mouse)
  events.length = 0;
  try { await page.click('#f1', { timeout: 2000 }); } catch (e) { log('page.click err', e.message); }
  await new Promise((r) => setTimeout(r, 400));
  log('chooser events after Playwright click', events);

  // 4) objectIds work?
  events.length = 0;
  const objRes = await send('DOM.resolveNode', { backendNodeId: f1.nodeId });
  const oid = objRes.object && objRes.object.objectId;
  try { await send('DOM.setFileInputFiles', { files: ['C:\\Users\\Jordan\\tmp\\e2e-upload-a.txt'], objectId: oid }); log('set by objectId', 'ok'); }
  catch (e) { log('set by objectId ERROR', e.message); }
  log('files after objectId set', (await send('Runtime.evaluate', { expression: '(function(){var i=document.getElementById("f1");return {n:i.files.length,name:i.files[0]&&i.files[0].name,size:i.files[0]&&i.files[0].size};})()', returnByValue: true })).result.value);

  // 5) multiple input + a non-existent path
  try { await send('DOM.setFileInputFiles', { files: ['C:\\Users\\Jordan\\tmp\\does-not-exist.txt'], backendNodeId: f1.nodeId }); log('set missing file', 'NO ERROR'); } catch (e) { log('set missing file ERROR', e.message); }
  log('files after missing path', (await send('Runtime.evaluate', { expression: '(function(){var i=document.getElementById("f1");return {n:i.files.length,name:i.files[0]&&i.files[0].name};})()', returnByValue: true })).result.value);
  try { await send('DOM.setFileInputFiles', { files: ['C:\\Users\\Jordan\\tmp\\e2e-upload-a.txt','C:\\Users\\Jordan\\tmp\\e2e-upload-b.txt'], backendNodeId: f1.nodeId }); } catch (e) { log('two files ERROR', e.message); }
  log('files after two paths on single input', (await send('Runtime.evaluate', { expression: '(function(){var i=document.getElementById("f1");return {n:i.files.length,names:Array.from(i.files).map(f=>f.name)};})()', returnByValue: true })).result.value);
  log('multiple input set', (() => 'n/a'));
  const f2 = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#f2' });
  try { await send('DOM.setFileInputFiles', { files: ['C:\\Users\\Jordan\\tmp\\e2e-upload-a.txt','C:\\Users\\Jordan\\tmp\\e2e-upload-b.txt'], backendNodeId: f2.nodeId }); log('two files on multiple input', 'ok'); } catch (e) { log('two on multiple ERROR', e.message); }
  log('multiple input files', (await send('Runtime.evaluate', { expression: '(function(){var i=document.getElementById("f2");return {n:i.files.length,names:Array.from(i.files).map(f=>f.name)};})()', returnByValue: true })).result.value);
  log('events during all of the above', events);
  await browser.close();
  console.log(out.join('\n'));
})().catch((e) => { console.log('PROBE FAILED: ' + (e && e.message)); process.exit(1); });
