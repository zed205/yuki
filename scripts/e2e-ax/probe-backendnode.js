// Which objectId -> backendNodeId path is actually correct, for BOTH a light-DOM
// file input and one inside an OPEN shadow root?
//
// A: DOM.requestNode({objectId}) -> DOM.describeNode({nodeId})  [current code]
// B: DOM.describeNode({objectId}) -> backendNodeId              [candidate fix]
//
// Pass "prime" to call DOM.getDocument first (what the old light-DOM-only code
// did implicitly) and compare.
'use strict';
const path = require('path');
const PW = require('playwright');

const FILE = path.join(__dirname, 'features.html');
const PRIME = process.argv[2] === 'prime';

const HTML = `<!doctype html><meta charset=utf8><title>rn probe</title>
<input type="file" id="lightFile">
<x-widget id="wh"></x-widget>
<script>
  class XWidget extends HTMLElement {
    connectedCallback() {
      const r = this.attachShadow({ mode: 'open' });
      r.innerHTML = '<input type="file" id="deepFile"><button id="deepBtn">deep</button>';
      const inner = document.createElement('yuki-nested');
      r.appendChild(inner);
    }
  }
  class YNested extends HTMLElement {
    connectedCallback() {
      const r = this.attachShadow({ mode: 'closed' });
      r.innerHTML = '<input type="file" id="closedFile">';
    }
  }
  customElements.define('x-widget', XWidget);
  customElements.define('yuki-nested', YNested);
</script>`;

(async () => {
  const browser = await PW.chromium.launch();
  const page = await browser.newPage();
  await page.setContent(HTML);
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Runtime.enable');
  await cdp.send('DOM.enable');
  if (PRIME) await cdp.send('DOM.getDocument', { depth: 0 });
  console.log('prime =', PRIME);

  const probe = `(function(){
    var out = {};
    var l = document.getElementById("lightFile");
    var d = document.querySelector("#wh").shadowRoot.getElementById("deepFile");
    out.light = l.files.length;
    out.deep = d.files.length;
    out.deepName = d.files[0] ? d.files[0].name : null;
    return JSON.stringify(out);
  })()`;

  for (const sel of ['#lightFile', '#deepFile']) {
    const ev = await cdp.send('Runtime.evaluate', {
      expression: `(function(){return document.querySelector("${sel}") || document.querySelector("#wh").shadowRoot.querySelector("${sel}");})()`,
      returnByValue: false,
    });
    const oid = ev.result && ev.result.objectId;
    console.log(`\n== ${sel} == objectId=${!!oid}`);
    if (!oid) continue;

    // A: requestNode -> describeNode(nodeId)
    try {
      const req = await cdp.send('DOM.requestNode', { objectId: oid });
      const d = await cdp.send('DOM.describeNode', { nodeId: req.nodeId });
      console.log('A requestNode->describe:', JSON.stringify(req), '->', d.node.nodeName, 'backendNodeId=' + d.node.backendNodeId);
      await cdp.send('DOM.setFileInputFiles', { files: [FILE], backendNodeId: d.node.backendNodeId });
      console.log('   A setFileInputFiles ->', await page.evaluate(probe));
    } catch (e) { console.log('A FAILED:', e.message); }

    // B: describeNode({objectId})
    try {
      const d2 = await cdp.send('DOM.describeNode', { objectId: oid });
      console.log('B describeNode(objectId):', d2.node.nodeName, 'backendNodeId=' + d2.node.backendNodeId, 'nodeId=' + d2.node.nodeId, 'shadowRootType=' + d2.node.shadowRootType);
      await cdp.send('DOM.setFileInputFiles', { files: [FILE], backendNodeId: d2.node.backendNodeId });
      console.log('   B setFileInputFiles ->', await page.evaluate(probe));
    } catch (e) { console.log('B FAILED:', e.message); }

    // Does Runtime.callFunctionOn accept that backendNodeId for a shadow node?
    try {
      const d3 = await cdp.send('DOM.describeNode', { objectId: oid });
      const fn = await cdp.send('Runtime.callFunctionOn', {
        backendNodeId: d3.node.backendNodeId,
        functionDeclaration: 'function(){return {tag:this.tagName, id:this.id, type:this.type};}',
        returnByValue: true,
      });
      console.log('C callFunctionOn(backendNodeId) ->', JSON.stringify(fn.result && fn.result.value));
    } catch (e) { console.log('C FAILED:', e.message); }

    // D: the path the extension actually uses for probe/readback:
    // DOM.resolveNode({backendNodeId}) -> objectId -> Runtime.callFunctionOn.
    try {
      const d4 = await cdp.send('DOM.describeNode', { objectId: oid });
      const res = await cdp.send('DOM.resolveNode', { backendNodeId: d4.node.backendNodeId });
      console.log('D resolveNode ->', JSON.stringify(res).slice(0, 200));
      const fn = await cdp.send('Runtime.callFunctionOn', {
        objectId: res.object.objectId,
        functionDeclaration: 'function(){return {tag:this.tagName,id:this.id,type:this.type,n:this.files?this.files.length:-1};}',
        returnByValue: true,
      });
      console.log('D resolveNode(backendNodeId)->callFunctionOn:', JSON.stringify(fn.result && fn.result.value));
      const qs = await cdp.send('DOM.getContentQuads', { backendNodeId: d4.node.backendNodeId });
      console.log('D getContentQuads:', (qs.quads || []).length, 'quad(s)');
    } catch (e) { console.log('D FAILED:', e.message); }
  }

  await browser.close();
})();
