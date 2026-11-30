// Probe 6b: pending file-chooser vs navigation, over real http:// URLs.
// Usage: node scripts/e2e-ax/cdp-probe6.js
'use strict';
const http = require('http');
const PW = require('playwright');

const PAGE_A = `<!doctype html><html><body style="margin:0">
<input type="file" id="f1"><button id="proxy">p</button><div id="log">idle</div></body></html>`;

const server = http.createServer((req, res) => {
  if ((req.url || '').startsWith('/b')) return res.writeHead(200, { 'Content-Type': 'text/html' }).end('<h1>nav-ok</h1>');
  res.writeHead(200, { 'Content-Type': 'text/html' }).end(PAGE_A);
});

(async () => {
  await new Promise((r) => server.listen(3987, '127.0.0.1', r));
  const browser = await PW.chromium.launch();
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
  const url = (p) => 'http://127.0.0.1:3987/' + p;
  const out = [];
  const log = (l, v) => out.push(l + ': ' + JSON.stringify(v));
  const evs = [];

  await page.goto(url('a'));
  await page.evaluate(`window.__ticks=0; setInterval(function(){window.__ticks++;},30);
    document.getElementById('proxy').addEventListener('click',function(){document.getElementById('f1').click();});`);
  const cdp = await page.context().newCDPSession(page);
  const send = (m, p) => cdp.send(m, p);
  cdp.on('Page.fileChooserOpened', (p) => evs.push(p));
  for (const m of ['DOM.enable', 'Page.enable', 'Runtime.enable']) await send(m);

  // Resolve a CSS selector in the main frame to a backendNodeId.
  const bnd = async (selector) => {
    const doc = await send('DOM.getDocument', { depth: -1 });
    const r = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
    if (!r.nodeId) throw new Error('selector not found: ' + selector);
    const d = await send('DOM.describeNode', { nodeId: r.nodeId });
    return d.node.backendNodeId;
  };
  const clickNode = async (backendNodeId) => {
    await send('DOM.scrollIntoViewIfNeeded', { backendNodeId });
    const q = (await send('DOM.getContentQuads', { backendNodeId })).quads[0];
    const cx = Math.round((q[0] + q[2] + q[4] + q[6]) / 4), cy = Math.round((q[1] + q[3] + q[5] + q[7]) / 4);
    await send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: cx, y: cy, button: 'none', pointerType: 'mouse' });
    await send('Input.dispatchMouseEvent', { type: 'mousePressed', x: cx, y: cy, button: 'left', clickCount: 1, pointerType: 'mouse' });
    await send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: cx, y: cy, button: 'left', clickCount: 1, pointerType: 'mouse' });
  };

  await send('Page.setInterceptFileChooserDialog', { enabled: true });

  // A) navigation while a chooser is pending
  evs.length = 0;
  await clickNode(await bnd('#proxy'));
  await new Promise((r) => setTimeout(r, 400));
  log('A: chooser open', evs.length);
  await page.evaluate('window.location.href = "http://127.0.0.1:3987/b"').catch((e) => log('A nav err', e.message));
  await new Promise((r) => setTimeout(r, 900));
  log('A: url during pending chooser', await page.evaluate('location.href').catch((e) => e.message));

  // B) Escape
  await send('Input.dispatchKeyEvent', { type: 'rawKeyDown', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await send('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27, nativeVirtualKeyCode: 27 });
  await new Promise((r) => setTimeout(r, 800));
  log('B: url after Escape', await page.evaluate('location.href').catch((e) => e.message));

  // C) disable interception -> unblocks?
  await send('Page.setInterceptFileChooserDialog', { enabled: false });
  await new Promise((r) => setTimeout(r, 900));
  log('C: url after disabling interception', await page.evaluate('location.href').catch((e) => e.message));

  // D) interception off: no chooser event, nav free
  await page.goto(url('a'));
  await page.evaluate(`document.getElementById('proxy').addEventListener('click',function(){document.getElementById('f1').click();});`);
  evs.length = 0;
  await clickNode(await bnd('#proxy'));
  await new Promise((r) => setTimeout(r, 400));
  log('D: chooser events with interception off', evs.length);

  // E) re-enable after navigation and confirm capture + answer still work
  await send('Page.setInterceptFileChooserDialog', { enabled: true });
  evs.length = 0;
  await clickNode(await bnd('#proxy'));
  await new Promise((r) => setTimeout(r, 400));
  log('E: chooser after navigation + re-enable', evs.map((e) => ({ mode: e.mode, node: e.backendNodeId })));
  if (evs.length) {
    await send('DOM.setFileInputFiles', { files: ['C:\\Users\\Jordan\\tmp\\e2e-upload-a.txt'], backendNodeId: evs[0].backendNodeId });
    await new Promise((r) => setTimeout(r, 300));
    log('E: files after answering', (await send('Runtime.evaluate', { expression: '(function(){var i=document.getElementById("f1");return i.files.length;})()', returnByValue: true })).result.value);
  }
  // F) navigation free after answering?
  await page.evaluate('window.location.href = "http://127.0.0.1:3987/b"').catch((e) => log('F nav err', e.message));
  await new Promise((r) => setTimeout(r, 700));
  log('F: url after answering then nav', await page.evaluate('location.href').catch((e) => e.message));

  // G) does interception survive navigation (must we re-arm)?
  await page.goto(url('a'));
  await page.evaluate(`document.getElementById('proxy').addEventListener('click',function(){document.getElementById('f1').click();});`);
  evs.length = 0;
  await clickNode(await bnd('#proxy'));
  await new Promise((r) => setTimeout(r, 400));
  log('G: interception persists across navigation (no re-arm needed)', evs.length);

  await browser.close();
  server.close();
  console.log(out.join('\n'));
})().catch((e) => { server.close(); console.log('PROBE FAILED: ' + (e && e.message)); process.exit(1); });
