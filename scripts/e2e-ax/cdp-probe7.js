// Probe 7: clearing a file input, selector resolution, and label/ARIA probes.
// Usage: node scripts/e2e-ax/cdp-probe7.js
'use strict';
const PW = require('playwright');

const HTML = `<!doctype html><html><body style="margin:0">
<input type="file" id="f1">
<input type="file" id="f2" multiple>
<input type="file" id="hid" style="display:none">
<div role="combobox" id="cb" tabindex="0" aria-expanded="false">pick</div>
<div role="listbox" id="lb"><div role="option" id="o1">Apple</div><div role="option" id="o2">Banana</div></div>
<div class="widget"><input type="text" id="nested" aria-label="Zip code"></div>
</body></html>`;

(async () => {
  const browser = await PW.chromium.launch();
  const page = await browser.newPage({ viewport: { width: 800, height: 600 }, deviceScaleFactor: 1 });
  await page.goto('data:text/html;charset=utf-8,' + encodeURIComponent(HTML));
  const cdp = await page.context().newCDPSession(page);
  const send = (m, p) => cdp.send(m, p);
  const out = [];
  const log = (l, v) => out.push(l + ': ' + JSON.stringify(v));
  // NOTE: deliberately NOT calling DOM.enable, to mirror background.js's ensureAttached.
  for (const m of ['Runtime.enable', 'Page.enable', 'Network.enable']) await send(m);

  const evs = [];
  cdp.on('Page.fileChooserOpened', (p) => evs.push(p));

  // DOM.* works without DOM.enable?
  try {
    const doc = await send('DOM.getDocument', { depth: -1 });
    log('DOM.getDocument without DOM.enable', doc && doc.root ? 'works root=' + doc.root.nodeId : 'empty');
  } catch (e) { log('DOM.getDocument ERROR', e.message); }

  const bnd = async (selector) => {
    const doc = await send('DOM.getDocument', { depth: -1 });
    const r = await send('DOM.querySelector', { nodeId: doc.root.nodeId, selector });
    if (!r.nodeId) return null;
    const d = await send('DOM.describeNode', { nodeId: r.nodeId });
    return d.node.backendNodeId;
  };
  const f1 = await bnd('#f1');
  log('resolve #f1', f1);

  // file probe helper
  const filesOf = (sel) => send('Runtime.evaluate', {
    expression: `(function(){var i=document.querySelector(${JSON.stringify(sel)});return {n:i.files.length,names:Array.from(i.files).map(function(f){return f.name;})};})()`,
    returnByValue: true,
  }).then((r) => r.result.value);

  const A = 'C:\\Users\\Jordan\\tmp\\e2e-upload-a.txt';
  const B = 'C:\\Users\\Jordan\\tmp\\e2e-upload-b.txt';
  await send('DOM.setFileInputFiles', { files: [A], backendNodeId: f1 });
  log('after set A', await filesOf('#f1'));
  // replace semantics
  await send('DOM.setFileInputFiles', { files: [B], backendNodeId: f1 });
  log('after replace with B', await filesOf('#f1'));
  // clear: empty array
  let err = null;
  try { await send('DOM.setFileInputFiles', { files: [], backendNodeId: f1 }); } catch (e) { err = e.message; }
  log('clear with files:[]', { err, files: await filesOf('#f1') });
  // re-set then clear with ['']
  await send('DOM.setFileInputFiles', { files: [A], backendNodeId: f1 });
  try { await send('DOM.setFileInputFiles', { files: [''], backendNodeId: f1 }); log('clear with [""]', 'no error'); } catch (e) { log('clear with [""] ERROR', e.message); }
  log('files after [""]', await filesOf('#f1'));
  // clear page-side
  try {
    await send('Runtime.evaluate', { expression: '(function(){var i=document.querySelector("#f1"); i.value=""; return i.files.length;})()', returnByValue: true });
  } catch (e) { log('page-side clear ERROR', e.message); }
  log('files after page-side value=""', await filesOf('#f1'));

  // hidden input: still a file input for setFileInputFiles?
  const hid = await bnd('#hid');
  try {
    await send('DOM.setFileInputFiles', { files: [A, B], backendNodeId: hid });
    log('hidden input two files', await filesOf('#hid'));
  } catch (e) { log('hidden input ERROR', e.message); }

  // multiple input: two files OK; three files on single input clamps?
  const f2 = await bnd('#f2');
  await send('DOM.setFileInputFiles', { files: [A, B], backendNodeId: f2 });
  log('multiple input', await filesOf('#f2'));
  await send('DOM.setFileInputFiles', { files: [A, B], backendNodeId: f1 }).catch((e) => log('two on single ERROR', e.message));
  log('two files on single input', await filesOf('#f1'));

  // label + ARIA probes for axAutoFill / ARIA combobox
  const probe = await send('Runtime.evaluate', {
    expression: `(function(){
      var el = document.getElementById('nested');
      var lab = el.labels && el.labels.length ? el.labels[0].textContent : null;
      var cb = document.getElementById('cb');
      var role = cb.getAttribute('role');
      var opts = Array.from(document.querySelectorAll('[role=option]')).map(function(o){ return { text:(o.textContent||'').trim(), selected:o.getAttribute('aria-selected'), id:o.id }; });
      var nestedFromRoot = document.querySelector('.widget #nested') ? 'nested selector works' : 'FAILED';
      var ariaLabel = el.getAttribute('aria-label');
      var nameAttr = (function(){ var i=document.getElementById('f1'); return { hasFor: !!(document.querySelector('label[for=f1]')) }; })();
      return { lab: lab, role: role, opts: opts, nestedFromRoot: nestedFromRoot, ariaLabel: ariaLabel, f1label: nameAttr };
    })()`,
    returnByValue: true,
  });
  log('label/ARIA probe', probe.result.value);

  await browser.close();
  console.log(out.join('\n'));
})().catch((e) => { console.log('PROBE FAILED: ' + (e && e.message)); process.exit(1); });
