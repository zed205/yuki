// Throwaway probe: run the REAL DEEP_QUERY_BODY from background.js against the
// REAL features.html in headless Chromium, and print ground truth for the
// shadow-DOM behaviour (roles, nesting, closed roots, innerText dedupe).
'use strict';
const fs = require('fs');
const path = require('path');
const PW = require('playwright');

const src = fs.readFileSync(path.join(__dirname, '..', '..', 'extension', 'background.js'), 'utf8');
function helperSource(name) {
  const marker = 'const ' + name + ' = `';
  const start = src.indexOf(marker);
  if (start === -1) throw new Error('helper not found: ' + name);
  const bodyStart = start + marker.length;
  const end = src.indexOf('`;', bodyStart);
  return new Function('return `' + src.slice(bodyStart, end) + '`')();
}
const DEEP = helperSource('DEEP_QUERY_BODY');
const PORT = Number(process.argv[2]) || 3999;

(async () => {
  const browser = await PW.chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const resp = await page.goto(`http://127.0.0.1:${PORT}/features.html`);
  console.log('features.html status', resp && resp.status());
  await page.waitForTimeout(500);

  const ev = (body, args) => {
    const n = args ? args.length : 0;
    const sig = Array.from({ length: n }, (_, i) => 'a' + i).join(', ');
    const expression = '(function(' + sig + '){' + DEEP + ' ' + body + ' })(' + (args || []).map((a) => JSON.stringify(a)).join(',') + ')';
    return page.evaluate(expression);
  };

  console.log('\n--- __roots count ---');
  console.log(await ev('return __roots().length;'));

  console.log('\n--- __q("#shadowInput") ---');
  console.log(await ev('var el=__q("#shadowInput"); return el ? { tag: el.tagName, id: el.id, ph: el.placeholder, shadow: __shadowPath(el) } : null;'));

  console.log('\n--- __q("#nestedBtn") (two levels deep) ---');
  console.log(await ev('var el=__q("#nestedBtn"); return el ? { tag: el.tagName, shadow: __shadowPath(el) } : null;'));

  console.log('\n--- __q("#closedField") (closed root, expect null) ---');
  console.log(await ev('return __q("#closedField");'));

  console.log('\n--- __qa("button") count + how many in shadow ---');
  console.log(await ev('var b=__qa("button"); return { total: b.length, shadow: b.filter(function(x){return !!__shadowPath(x);}).map(function(x){return x.id||x.textContent.trim();}) };'));

  console.log('\n--- __inner() has shadow prose? dedupe slotted? ---');
  console.log(await ev('var t=__inner(); return { hasShadowProse: t.indexOf("Shadow prose for text reads")!==-1, hasNested: t.indexOf("Nested shadow prose")!==-1, hasSlotted: t.indexOf("Slotted unique text for dedupe")!==-1, slottedCount: (t.match(/Slotted unique text for dedupe/g)||[]).length, hasShadowChrome: t.indexOf("Shadow chrome text")!==-1 };'));

  console.log('\n--- light-DOM-first: #proxyBtn found normally, shadow empty ---');
  console.log(await ev('var el=__q("#proxyBtn"); return el ? { tag: el.tagName, shadow: __shadowPath(el) } : null;'));

  console.log('\n--- __id scoped: label for= inside shadow root resolves to the shadow input ---');
  console.log(await ev(
    'var lab=__qa("label").filter(function(l){return (l.textContent||"").trim()==="Shadow field";})[0];' +
    'if(!lab) return { noLabel: true };' +
    'var byScopedId = __id(lab.htmlFor, lab);' +
    'var byDocId = document.getElementById(lab.htmlFor);' +
    'return { htmlFor: lab.htmlFor, scopedFound: !!byScopedId, scopedId: byScopedId && byScopedId.id, docFound: !!byDocId };'));

  // AX: confirm Chrome's flattened AX tree DOES see shadow content (the whole
  // premise of #11: AX already crossed the boundary, selectors did not).
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Accessibility.enable').catch(() => {});
  const tree = await cdp.send('Accessibility.getFullAXTree', {});
  const names = (tree.nodes || []).map((n) => (n.name && n.name.value) || '').filter(Boolean);
  console.log('\n--- AX sees shadow buttons? ---');
  console.log({ shadowBtn: names.includes('Shadow button'), nestedBtn: names.includes('Nested button') });

  // getFullAXTree shadow inclusion under DOM.enable vs not (the real ensureAttached
  // enables Runtime/Page/Network/DOM). Compare node counts.
  await cdp.send('DOM.enable').catch(() => {});
  const tree2 = await cdp.send('Accessibility.getFullAXTree', {});
  console.log('AX node count: without DOM.enable =', (tree.nodes || []).length, ' with DOM.enable =', (tree2.nodes || []).length);

  await browser.close();
})().catch((e) => { console.error('PROBE FAILED', e); process.exit(1); });
