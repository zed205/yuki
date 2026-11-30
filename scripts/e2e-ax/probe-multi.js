// Focused probe: what element does the listbox AX index resolve to, and what
// does axSelectOption with no option arg report on a <select multiple>?
// Usage: node scripts/e2e-ax/probe-multi.js [port] [staticPort] [browserIdArg?]
'use strict';
const http = require('http');
const PORT = Number(process.argv[2] || 3211);
const STATIC = Number(process.argv[3] || 3999);

async function cmd(method, params) {
  const body = JSON.stringify({ method, params: params || {} });
  return new Promise((resolve) => {
    const rq = http.request({ host: '127.0.0.1', port: PORT, path: '/api/browser-ext/cmd', method: 'POST',
      headers: { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(body) } },
    (r) => {
      let d = '';
      r.on('data', (c) => { d += c; });
      r.on('end', () => {
        let j;
        try { j = JSON.parse(d); } catch { resolve({ __raw: d }); return; }
        resolve(j.ok ? j.result : { __err: j.error });
      });
    });
    rq.on('error', () => resolve({ __err: 'http' }));
    rq.write(body);
    rq.end();
  });
}

(async () => {
  const tab = await cmd('createTab', { url: `http://127.0.0.1:${STATIC}/features.html`, active: false });
  console.log('createTab:', JSON.stringify(tab));
  const tabId = tab.tabId;
  await new Promise((r) => setTimeout(r, 1500));
  await cmd('attach', { tabId });

  const tree = await cmd('axTree', { tabId });
  if (tree.__err) { console.log('axTree failed:', tree.__err); process.exit(1); }
  const lines = String(tree.tree).split('\n');
  console.log('--- tree lines mentioning Languages / listbox ---');
  console.log(lines.filter((l) => /Language|listbox|combobox|Favourite/i.test(l)).join('\n'));
  const mLangs = /listbox "Languages"[^\n]*idx=(\d+)/.exec(tree.tree);
  const idx = mLangs ? Number(mLangs[1]) : null;
  console.log('resolved idx =', idx);
  console.log('--- the tree line at that idx ---');
  console.log(lines.filter((l) => l.includes('idx=' + idx)).join('\n') || '(none)');

  const setR = await cmd('axSetValue', { tabId, elementIndex: idx, value: ['TypeScript', 'Rust'] });
  console.log('axSetValue ->', JSON.stringify(setR));

  const probeEl = await cmd('eval', { tabId, script: 'JSON.stringify((function(){var s=document.getElementById("f_langs");return {tag:s.tagName,multiple:!!s.multiple,selected:Array.from(s.selectedOptions).map(function(o){return o.value})};})())' });
  console.log('DOM state of f_langs ->', probeEl.value);

  const noArg = await cmd('axSelectOption', { tabId, elementIndex: idx });
  console.log('axSelectOption(no arg) ->', JSON.stringify(noArg));

  // also try with the fruit (single) select for comparison
  const mFruit = /combobox "Favourite fruit"[^\n]*idx=(\d+)/.exec(tree.tree);
  const noArg2 = await cmd('axSelectOption', { tabId, elementIndex: Number(mFruit[1]) });
  console.log('axSelectOption(single,no arg) ->', JSON.stringify(noArg2));

  // --- #4 ground truth: what accessible name does Chrome give the file inputs?
  const chooseLines = lines.filter((l) => /Choose File/i.test(l));
  console.log('--- file-input AX lines ---\n' + (chooseLines.join('\n') || '(none)'));
  const plural = chooseLines.filter((l) => /"Choose Files"/.test(l)).length;
  const single = chooseLines.filter((l) => /"Choose File"(\s|\(|$)/.test(l)).length;
  console.log('plural(Choose Files) lines =', plural, ' exact-single lines =', single);

  // Does a select-option pick work on the multi-select when given optionIndex?
  const withIdx = await cmd('axSelectOption', { tabId, elementIndex: idx, optionIndex: 2 });
  console.log('axSelectOption(multi, optionIndex=2) ->', JSON.stringify(withIdx));

  // Instrument the helper: prove which guard path fired for the no-arg multi call.
  const probe = await cmd('axSelectOption', { tabId, elementIndex: idx, option: 'Go' });
  console.log('axSelectOption(multi, option="Go") ->', JSON.stringify(probe));



  await cmd('detachAll', {});
  await cmd('closeTab', { tabId });
  console.log('done');
  process.exit(0);
})().catch((e) => { console.log('ERR', e && e.stack || e); process.exit(2); });
