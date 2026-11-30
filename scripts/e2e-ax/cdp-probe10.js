// Probe 10: do AX option nodes carry backendDOMNodeId (axSelectOption needs it),
// and what does a native <select> look like in the tree?
'use strict';
const PW = require('playwright');

const HTML = `<!doctype html><html><body style="margin:24px">
<select id="s1">
  <option value="a">Apple</option>
  <option value="b" selected>Banana</option>
  <option value="c" disabled>Cherry</option>
</select>
<select id="s2" multiple>
  <option value="x" selected>X</option>
</select>
</body></html>`;

(async () => {
  const browser = await PW.chromium.launch();
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await page.goto('data:text/html;charset=utf-8,' + encodeURIComponent(HTML));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Runtime.enable');
  await cdp.send('DOM.enable');
  const tree = await cdp.send('Accessibility.getFullAXTree', {});
  const doc = await cdp.send('DOM.getDocument', { depth: -1 });
  const s1 = await cdp.send('DOM.querySelector', { nodeId: doc.root.nodeId, selector: '#s1 option[value="b"]' });
  const s1d = await cdp.send('DOM.describeNode', { nodeId: s1.nodeId });
  console.log('real option backendNodeId:', s1d.node.backendNodeId, s1d.node.nodeName);

  for (const n of tree.nodes) {
    const role = n.role && n.role.value;
    if (role !== 'option' && role !== 'combobox' && role !== 'listbox') continue;
    const props = (n.properties || []).map((p) => p.name + '=' + p.value.value).join(' ');
    console.log(JSON.stringify({
      role,
      name: n.name && n.name.value,
      desc: n.description && n.description.value,
      val: n.value && n.value.value,
      backend: n.backendDOMNodeId,
      props,
    }));
  }
  await browser.close();
})().catch((e) => { console.log('FAILED: ' + e.message); process.exit(1); });
