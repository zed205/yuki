// Probe 8: what AX roles/properties does Chrome expose for file inputs, selects
// and options? (Decides whether axTree indexes them and what we can render.)
'use strict';
const PW = require('playwright');

const HTML = `<!doctype html><html><body>
<input type="file" id="f1">
<input type="file" id="f2" multiple>
<input type="file" id="hid" style="display:none">
<select id="s1">
  <option value="a">Apple</option>
  <option value="b" selected>Banana</option>
  <option value="c" disabled>Cherry</option>
</select>
<select id="s2" multiple>
  <option value="x" selected>X</option>
  <option value="z" selected>Z</option>
</select>
<input type="checkbox" id="c1" checked>
<div role="combobox" id="cb" aria-label="Fruit">pick</div>
<div role="listbox" id="lb"><div role="option" id="o1">Apple</div></div>
</body></html>`;

(async () => {
  const browser = await PW.chromium.launch();
  const page = await browser.newPage({ viewport: { width: 800, height: 600 } });
  await page.goto('data:text/html;charset=utf-8,' + encodeURIComponent(HTML));
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Runtime.enable');
  const res = await cdp.send('Accessibility.getFullAXTree', {});
  const nodes = res.nodes || [];
  const idsOf = new Map();
  for (const n of nodes) {
    const role = n.role && n.role.value;
    const name = (n.name && n.name.value) || '';
    if (!['file input', 'button', 'combobox', 'listbox', 'option', 'checkbox', 'textbox', 'menu'].includes(role)) continue;
    const props = (n.properties || []).map((p) => p.name + '=' + p.value.value);
    console.log([
      'role=' + role,
      'name=' + JSON.stringify(name),
      'desc=' + JSON.stringify((n.description && n.description.value) || ''),
      'props=' + props.join(' '),
      'focusable=' + (n.focusable && n.focusable.value),
      'attrs=' + JSON.stringify((n.attributes || []).map((a) => a.name + ':' + a.value.value)),
    ].join(' | '));
  }
  console.log('--- all roles ---');
  console.log(nodes.map((n) => (n.role && n.role.value) || '?').join(','));
  await browser.close();
})().catch((e) => { console.log('FAILED: ' + e.message); process.exit(1); });
