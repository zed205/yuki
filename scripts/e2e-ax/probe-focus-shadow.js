// Why shadow-root focus behaves the way it does, and what a test fixture has to
// do to observe it. Written after two live failures that looked like extension
// bugs but were not, plus one that WAS an extension bug.
//
//  1. document.activeElement is RETARGETED to the host once focus is inside a
//     shadow root, so `activeElement === el` is never true for a shadow control.
//     That made AX_FOCUS_HELPER report failure for a focus that worked.
//  2. focusin at the document level cannot see focus move BETWEEN two controls
//     in the same root — no boundary is crossed, so nothing is dispatched
//     outside it. Observing that needs a listener inside the root.
//  3. An inline style="display:none" outranks a stylesheet :hover rule, so a
//     hover-reveal fixture written that way can never reveal anything (the
//     hover itself works: :hover matches and mouseover fires).
//
// Usage: node scripts/e2e-ax/probe-focus-shadow.js [staticPort]
'use strict';
const fs = require('fs');
const path = require('path');
const PW = require('playwright');

const PORT = Number(process.argv[2]) || 3999;
const src = fs.readFileSync(path.join(__dirname, '..', '..', 'extension', 'background.js'), 'utf8');
function helperSource(name) {
  const marker = 'const ' + name + ' = `';
  const s = src.indexOf(marker);
  if (s === -1) throw new Error('helper not found: ' + name);
  const e = src.indexOf('`;', s + marker.length);
  return new Function('return `' + src.slice(s + marker.length, e) + '`')();
}
const FOCUS = helperSource('AX_FOCUS_HELPER');

// Find #shadowInput through the deep-query walk, as the extension does.
const DEEP_Q = '(function(){var out=[document];for(var i=0;i<out.length;i++){' +
  'var a=out[i].querySelectorAll("*");for(var j=0;j<a.length;j++) if(a[j].shadowRoot) out.push(a[j].shadowRoot);}' +
  'for(var k=1;k<out.length;k++){var g=out[k].querySelector("#shadowInput");if(g)return g;}return null;})()';

(async () => {
  const browser = await PW.chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const resp = await page.goto(`http://127.0.0.1:${PORT}/features.html`);
  if (!resp || resp.status() !== 200) {
    console.log(`FATAL: features.html -> ${resp && resp.status()}. Static server up?  node scripts/e2e-ax/serve.js ${PORT}`);
    await browser.close(); process.exit(1);
  }
  await page.waitForTimeout(400);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Runtime.enable');
  await cdp.send('DOM.enable');

  console.log('=== 1. activeElement retargeting (the AX_FOCUS_HELPER bug) ===');
  const runFocus = async (expr) => {
    const ev = await cdp.send('Runtime.evaluate', { expression: expr, returnByValue: false });
    const dn = await cdp.send('DOM.describeNode', { objectId: ev.result.objectId });
    const rn = await cdp.send('DOM.resolveNode', { backendNodeId: dn.node.backendNodeId });
    const r = await cdp.send('Runtime.callFunctionOn', {
      objectId: rn.object.objectId, functionDeclaration: FOCUS,
      arguments: [{ value: { requireEditable: true } }], returnByValue: true, userGesture: true,
    });
    return r.result && r.result.value;
  };
  console.log('  AX_FOCUS_HELPER on a shadow input :', await runFocus(DEEP_Q));
  console.log('  AX_FOCUS_HELPER on a light input  :', await runFocus('document.getElementById("f_name")'));
  const oldWay = await page.evaluate(`(function(){
    var el = document.querySelector("#shadowHost").shadowRoot.querySelector("#shadowInput");
    el.focus();
    return { activeElementIsEl: document.activeElement === el,
             activeElementIs: document.activeElement.id || document.activeElement.tagName,
             rootActiveIs: el.getRootNode().activeElement && el.getRootNode().activeElement.id };
  })()`);
  console.log('  old comparison would say         :', JSON.stringify(oldWay));

  console.log('\n=== 2. focus moving inside one root ===');
  const moves = await page.evaluate(`(function(){
    var atDoc = [], atRoot = [];
    document.addEventListener('focusin', function (e) { atDoc.push((e.composedPath()[0].id) + ' (target=' + e.target.id + ')'); }, true);
    var root = document.querySelector('#shadowHost').shadowRoot;
    root.addEventListener('focusin', function (e) { atRoot.push(e.target.id); });
    root.querySelector('#shadowBtn').focus();
    root.querySelector('#shadowInput').focus();
    return { docSaw: atDoc, rootSaw: atRoot,
             docActive: document.activeElement.id || document.activeElement.tagName };
  })()`);
  console.log('  document-level listener saw      :', JSON.stringify(moves.docSaw));
  console.log('  in-root listener saw             :', JSON.stringify(moves.rootSaw));
  console.log('  (docActive never changed, so Chrome dispatched nothing at the document)');

  console.log('\n=== 3. hover reveal: inline style beats a :hover rule ===');
  await page.evaluate(`document.getElementById("hoverTrigger").scrollIntoView({block:"center"})`);
  await page.waitForTimeout(200);
  const t = await page.evaluate(`(function(){var r=document.getElementById("hoverTrigger").getBoundingClientRect();return {x:Math.round(r.left+r.width/2),y:Math.round(r.top+r.height/2)};})()`);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: t.x, y: t.y, button: 'none', pointerType: 'mouse' });
  await page.waitForTimeout(150);
  const hov = await page.evaluate(`(function(){
    var c = document.getElementById("hoverCard"), b = document.getElementById("hoverOnlyBtn");
    return { cardMatchesHover: c.matches(":hover"), buttonDisplay: getComputedStyle(b).display,
             hoverEvents: (window.__hovers||[]).length };
  })()`);
  console.log('  after one mouseMoved             :', JSON.stringify(hov));
  const inlineWouldBreak = await page.evaluate(`(function(){
    var b = document.getElementById("hoverOnlyBtn");
    b.setAttribute("style", "display:none;width:180px;height:40px");
    var v = getComputedStyle(b).display;
    b.removeAttribute("style");
    return { withInlineNone: v, afterRemovingInline: getComputedStyle(b).display };
  })()`);
  console.log('  with an inline display:none      :', JSON.stringify(inlineWouldBreak));

  await browser.close();
})().catch((e) => { console.log('PROBE ERROR:', e.message); process.exit(1); });
