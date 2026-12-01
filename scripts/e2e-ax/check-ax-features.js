// Unit-check the page-side AX helpers that extension/background.js injects, run
// against a real DOM in Playwright's Chromium. No extension or Yuki server needed,
// so this is the fast feedback loop for axSetValue / axSelectOption / hit-test logic.
//
// The helpers are extracted from background.js the same way check-helper.js does
// (template-literal aware), then executed with `this` = the target element and
// the argument object as the first parameter — exactly the shape used by
// Runtime.callFunctionOn in the extension.
//
// Usage: node scripts/e2e-ax/check-select.js
'use strict';
const fs = require('fs');
const path = require('path');
const PW = require('playwright');

const src = fs.readFileSync(path.join(__dirname, '..', '..', 'extension', 'background.js'), 'utf8');

function helperSource(name) {
  const marker = 'const ' + name + ' = `';
  const start = src.indexOf(marker);
  if (start === -1) throw new Error('helper not found in background.js: ' + name);
  const bodyStart = start + marker.length;
  const end = src.indexOf('`;', bodyStart);
  if (end === -1) throw new Error('unterminated helper: ' + name);
  return new Function('return `' + src.slice(bodyStart, end) + '`')();
}

const HTML = `<!doctype html><html><body style="margin:24px">
<label for="s1">Fruit</label>
<select id="s1">
  <option value="a">Apple</option>
  <option value="b">Banana</option>
  <option value="c" disabled>Cherry</option>
</select>
<select id="s2" multiple>
  <option value="x">X</option>
  <option value="y">Y</option>
  <option value="z">Z</option>
</select>
<select id="s3">
  <option value="d1">Dup</option>
  <option value="d2">Dup</option>
</select>
<select id="s4" disabled><option value="q">Q</option></select>
<input type="text" id="t1" value="start" name="nameField">
<label for="t1">Name</label>
<textarea id="ta1">orig</textarea>
<input type="checkbox" id="c1">
<input type="file" id="f1">
<input type="file" id="f2m" multiple>
<input type="file" id="acc" accept=".png,.jpg">
<input id="dupA" name="dup"><input id="dupB" name="dup">
<input id="ph" placeholder="City">
<div role="combobox" id="cb" tabindex="0" aria-label="Pick">Fruit</div>
<div role="listbox" id="lb"><div role="option" id="o1">Apple</div><div role="option" id="o2">Banana</div></div>
<div id="ce" contenteditable="true">old text</div>
<button id="btn" style="width:200px;height:40px">click me</button>
<div style="height:900px"></div>
<div id="deep" style="display:inline-block;width:180px;height:44px;background:#0088ff">deep</div>
<div id="cover" style="position:fixed;inset:0;background:rgba(0,0,0,0.002);z-index:60"></div>
</body></html>`;

let passed = 0, failed = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  \u2713 ' + name); }
  else { failed++; failures.push(name + (detail ? ' \u2614 ' + detail : '')); console.log('  \u2717 ' + name + (detail ? ' \u2614 ' + detail : '')); }
}

const SETV = helperSource('AX_SET_VALUE_HELPER');
const OPT = helperSource('AX_SELECT_OPTION_HELPER');
const HIT = helperSource('AX_HIT_TEST_HELPER');
const AUTOFILL = helperSource('AX_AUTOFILL_BODY');
const AUTOFILL_SRC = src; // kept for the expression rebuild below

// Rebuild the exact page expression axAutoFillCmd sends and validate it parses.
// This is the guard against escape/duplication bugs when splicing helper sources.
// resolve() now calls __q/__qa/__id/__shadowPath, so DEEP_QUERY_BODY must lead
// the expression exactly as the extension splices it — a mismatch here is what
// made the autofill checks fail with values never applied.
function autofillExpr(fields) {
  const start = AUTOFILL_SRC.indexOf('const AX_AUTOFILL_BODY = `');
  const DEEP = helperSource('DEEP_QUERY_BODY');
  return '(function(){\n' + DEEP + '\nvar SET_VALUE = ' + SETV + ';\nvar FIELDS = ' + JSON.stringify(fields) + ';\n' +
    AUTOFILL + '\n})()';
}
{
  const probe = autofillExpr([{ label: 'x', value: 'y' }]);
  try {
    new Function('return ' + probe);
    console.log('  \u2713 axAutoFill page expression parses (' + probe.length + ' chars)');
    passed++;
  } catch (e) {
    console.log('  \u2717 axAutoFill page expression: ' + e.message);
    failed++; failures.push('autofill expression');
  }
}


(async () => {
  const browser = await PW.chromium.launch();
  const page = await browser.newPage({ viewport: { width: 900, height: 600 } });
  await page.goto('data:text/html;charset=utf-8,' + encodeURIComponent(HTML));

  // Call a helper with `this` = the element, argument as first param —
  // exactly the shape Runtime.callFunctionOn uses in the extension.
  const call = async (selector, helper, arg) => {
    try {
      const value = await page.evaluate(
        ([helperSrc, sel, a]) => {
          const fn = new Function('return (' + helperSrc + ')')();
          const el = document.querySelector(sel);
          if (!el) throw new Error('no such element: ' + sel);
          return fn.call(el, a);
        },
        [helper, selector, arg === undefined ? null : arg],
      );
      return { ok: true, value };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  };

  // Extract a top-level declaration from background.js so the pure tree-rendering
// code can be unit-tested without an extension. Slicing to the next top-level
// declaration avoids any brace-matching guesswork.
function decl(name) {
  const re = new RegExp('^(?:(async )?function ' + name + '\\(|const ' + name + ' = |let ' + name + ' = )', 'm');
  const m = re.exec(src);
  if (!m) throw new Error('declaration not found: ' + name);
  const start = m.index;
  const rest = src.slice(start);
  // /** doc comments must terminate a declaration too, otherwise the previous
  // decl swallows the one after it.
  const next = /^(?:(?:async )?function |const |let |\/\*\*? ?|\/\/ )/m.exec(rest.slice(1));
  if (!next) throw new Error('could not find end of ' + name);
  return rest.slice(0, next.index + 1).trimEnd() + '\n';
}

{
  const bundle = [
    decl('AX_ACTIONABLE_ROLES'), decl('AX_SETTABLE_ROLES'), decl('truncate'),
    decl('AX_NOISE_ROLES'), decl('AX_TREE_DEFAULT_LIMIT'), decl('axIsNoiseRole'),
    decl('axNodeProperty'), decl('axBoolProperty'), decl('axNodeActionable'), decl('axNodeValueSettable'),
    decl('axLineBrief'), decl('axNodeMatchesFilter'), decl('axUsefulSets'),
    'let axSeq = 0;', decl('captureAxTree'),
    'globalThis.__cap = captureAxTree;',
  ].join('\n');
  let factory;
  try { factory = new Function(bundle + '\nreturn __cap;'); }
  catch (e) {
    console.log('  \u2717 captureAxTree bundle parses: ' + e.message);
    failed++; failures.push('captureAxTree bundle');
  }
  if (factory) {
    try {
      const cap = factory();
      // Minimal AX nodes mirroring what Chrome emits for a native <select>.
      const N = (id, role, name, props, parent) => ({
        nodeId: id, role: { value: role }, name: name ? { value: name } : undefined,
        properties: (props || []).map((p) => { const [k, v] = p.split('='); return { name: k, value: { value: v } }; }),
        childIds: [], backendDOMNodeId: id * 10, parentId: parent,
      });
      const nodes = [];
      const root = N(1, 'RootWebArea', 'T', [], undefined);
      const cb = N(2, 'combobox', 'Fruit', ['expanded=false'], 1);
      const ml = N(3, 'MenuListPopup', '', [], 2);
      const o1 = N(4, 'option', 'Apple', ['selected=false'], 3);
      const o2 = N(5, 'option', 'Banana', ['selected=true'], 3);
      const o3 = N(6, 'option', 'Cherry', ['disabled=true'], 3);
      root.childIds = [2]; cb.childIds = [3]; ml.childIds = [4, 5, 6];
      nodes.push(root, cb, ml, o1, o2, o3);
      const out = cap(nodes, 'http://x/');
      check('captureAxTree indexes the options', out.tree.includes('idx=') && out.byIndex.size === 4, out.tree.replace(/\n/g, ' | '));
      check('option ordinals rendered 0/1/2', /option=0/.test(out.tree) && /option=1/.test(out.tree) && /option=2/.test(out.tree), out.tree.replace(/\n/g, ' | '));
      check('already-selected option marked', /\|selected/.test(out.tree), out.tree.replace(/\n/g, ' | '));
      const idxs = [...out.byIndex.keys()];
      const banana = idxs.map((k) => out.byIndex.get(k)).find((t) => t.name === 'Banana');
      check('byIndex keeps the option ordinal for axSelectOption', banana && banana.optOrdinal === 1, JSON.stringify(banana));
    } catch (e) {
      console.log('  \u2717 captureAxTree run: ' + e.message);
      failed++; failures.push('captureAxTree run');
    }
  }
}

// ---- axTree filters + the index/truncation invariant (gap #20/#21) ----------
{
  let cap = null;
  try { cap = new Function([
    decl('AX_ACTIONABLE_ROLES'), decl('AX_SETTABLE_ROLES'), decl('truncate'),
    decl('AX_NOISE_ROLES'), decl('AX_TREE_DEFAULT_LIMIT'), decl('axIsNoiseRole'),
    decl('axNodeProperty'), decl('axBoolProperty'), decl('axNodeActionable'), decl('axNodeValueSettable'),
    decl('axLineBrief'), decl('axNodeMatchesFilter'), decl('axUsefulSets'),
    'let axSeq = 0;', decl('captureAxTree'), 'return captureAxTree;',
  ].join('\n'))(); } catch (e) {
    check('filter bundle parses', false, e.message);
  }
  if (cap) {
    const N = (id, role, name, parent) => ({
      nodeId: id, role: { value: role }, name: name ? { value: name } : undefined,
      properties: [], childIds: [], backendDOMNodeId: id * 10, parentId: parent, ignored: role === 'generic',
    });
    // Fixture shaped like a real page:
    //   RootWebArea "Page"
    //     generic "Shell"
    //       generic                        <- pure scaffolding, no name
    //         navigation "Main"
    //           link "Home" / link "Docs"
    //         generic                      <- scaffolding again
    //           StaticText > InlineTextBox <- the text-run pairs Chrome emits
    //                                        by the hundred
    //       heading "Settings"
    //       textbox "Email address"
    //       button "Save"
    const st1 = N(21, 'StaticText', 'Email address is used for sign-in');
    const it1 = N(22, 'InlineTextBox', 'Email address is used for sign-in');
    st1.childIds = [22];
    const inner = N(11, 'generic');
    const nav = N(12, 'navigation', 'Main');
    const home = N(13, 'link', 'Home');
    const docs = N(14, 'link', 'Docs');
    nav.childIds = [13, 14];
    const head = N(15, 'heading', 'Settings');
    const wrap2 = N(16, 'generic');
    wrap2.childIds = [21];
    const email = N(17, 'textbox', 'Email address');
    const save = N(18, 'button', 'Save');
    inner.childIds = [12, 16];
    const shell = N(2, 'generic', 'Shell');
    shell.childIds = [11, 15, 17, 18];
    const root = N(1, 'RootWebArea', 'Page');
    root.childIds = [2];
    const nodes = [root, shell, inner, nav, home, docs, head, wrap2, st1, it1, email, save];

    const d = cap(nodes, 'u');
    check('default tree prunes StaticText/InlineTextBox scaffolding', !/StaticText|InlineTextBox/.test(d.tree), d.tree.replace(/\n/g, ' | '));
    check('default tree keeps actionable nodes', /link "Home"/.test(d.tree) && /button "Save"/.test(d.tree), d.tree.replace(/\n/g, ' | '));
    check('default tree keeps named landmarks', /navigation "Main"/.test(d.tree) && /heading "Settings"/.test(d.tree), d.tree.replace(/\n/g, ' | '));
    check('default tree drops unlabelled wrappers', (d.tree.match(/^- generic/gm) || []).length === 0, d.tree.replace(/\n/g, ' | '));
    check('default tree reports hidden counts', d.meta.dropped.noise > 0 && /\] hidden|line\(s\) hidden/.test(d.tree), JSON.stringify(d.meta.dropped));
    check('actionable count matches AX roles', d.meta.actionable === 4, JSON.stringify({ got: d.meta.actionable }));

    const io = cap(nodes, 'u', { interestingOnly: true });
    // interestingOnly = "controls only". A named *ancestor* of a control is
    // still printed (it is the indentation that says where the control lives),
    // but named things you can't act on — headings, prose — are not.
    check('interestingOnly drops non-actionable landmarks/prose', !/heading "Settings"/.test(io.tree) && !/StaticText/.test(io.tree), io.tree.replace(/\n/g, ' | '));
    check('interestingOnly still keeps the named ancestors of controls', /navigation "Main"/.test(io.tree), io.tree.replace(/\n/g, ' | '));
    check('interestingOnly keeps every actionable node', /button "Save"/.test(io.tree) && /textbox "Email address"/.test(io.tree) && io.meta.indexed === 4, io.tree.replace(/\n/g, ' | '));
    check('interestingOnly is smaller than the default tree', io.meta.shown < d.meta.shown, JSON.stringify({ io: io.meta.shown, def: d.meta.shown }));

    const byRole = cap(nodes, 'u', { role: 'link' });
    check('role filter prints only that role', /link "Home"/.test(byRole.tree) && !/button "Save"/.test(byRole.tree), byRole.tree.replace(/\n/g, ' | '));
    check('role filter indexes only the matches', byRole.meta.indexed === 2, JSON.stringify({ indexed: byRole.meta.indexed }));
    check('role filter adds an ancestor breadcrumb', /\u22EE/.test(byRole.tree), byRole.tree.replace(/\n/g, ' | '));

    const byName = cap(nodes, 'u', { name: 'save' });
    check('name filter is case-insensitive', /button "Save"/.test(byName.tree) && byName.meta.indexed === 1, byName.tree.replace(/\n/g, ' | '));

    // The invariant that made this whole item a bug: a cut tree must never
    // advertise an index whose line was thrown away.
    const cut = cap(nodes, 'u', { limit: 3 });
    const idxLines = (cut.tree.match(/idx=\d+/g) || []).length;
    check('line limit is respected', cut.meta.shown <= 3 + 1 && cut.meta.truncated === true, JSON.stringify({ shown: cut.meta.shown, truncated: cut.meta.truncated }));
    check('every advertised index is actually in the text', idxLines === cut.byIndex.size && cut.meta.indexed === idxLines, JSON.stringify({ lines: idxLines, indexed: cut.meta.indexed, tree: cut.tree.replace(/\n/g, ' | ') }));
    check('truncation explains itself and the way out', /limit/.test(cut.tree) && /indexed/.test(cut.tree), cut.tree.replace(/\n/g, ' | '));

    // Depth cap
    const shallow = cap(nodes, 'u', { maxDepth: 1 });
    check('maxDepth prunes deeper levels', !/button "Save"/.test(shallow.tree) && shallow.meta.dropped.depth > 0, JSON.stringify(shallow.meta.dropped));

    // A cyclic childIds graph must not hang the worker.
    const a = N(90, 'generic'), b = N(91, 'button', 'Loop');
    a.childIds = [91]; b.childIds = [90];
    const cycRoot = N(89, 'RootWebArea', 'C'); cycRoot.childIds = [90];
    let hung = true;
    try { cap([cycRoot, a, b], 'u'); hung = false; } catch { hung = false; }
    check('cyclic childIds does not hang captureAxTree', hung === false, 'still running');

    // maxDepth/limit sanitising happens in axTreeOpts (extension-only path),
    // but the defaults live here.
    check('default limit is the documented one', d.meta.limit === 900, JSON.stringify({ limit: d.meta.limit }));
  }
}

// ---- axTree param sanitising (gap #20) ------------------------------------
// The tree code is deliberately dumb; everything user-supplied is normalised
// here, so this is the part that can hand back a nonsense limit.
{
  let opts = null;
  try {
    opts = new Function([decl('AX_TREE_DEFAULT_LIMIT'), decl('AX_TREE_MAX_LIMIT'),
      decl('axTreeOpts'), '\nreturn axTreeOpts;'].join('\n'))();
    check('axTreeOpts bundle parses', true);
  } catch (e) {
    check('axTreeOpts bundle parses', false, e.message);
  }
  if (opts) {
    check('empty params yield an empty option set', Object.keys(opts({})).length === 0, JSON.stringify(opts({})));
    check('blank role/name are ignored, not turned into a filter',
      Object.keys(opts({ role: '  ', name: '' })).length === 0, JSON.stringify(opts({ role: '  ', name: '' })));
    check('role and name are trimmed', opts({ role: ' Button ', name: '  Save ' }).role === 'Button' && opts({ role: ' Button ', name: '  Save ' }).name === 'Save', JSON.stringify(opts({ role: ' Button ', name: '  Save ' })));
    check('limit is floored and capped at the documented max', opts({ limit: 99999 }).limit === 5000, JSON.stringify(opts({ limit: 99999 })));
    check('limit below 1 is refused rather than silently producing nothing',
      (() => { try { opts({ limit: 0 }); return false; } catch (e) { return /positive integer/.test(e.message); } })(), 'no usable error');
    check('a non-numeric limit is refused too',
      (() => { try { opts({ limit: 'lots' }); return false; } catch { return true; } })(), '');
    check('maxDepth 0 is honoured (not treated as absent)', opts({ maxDepth: 0 }).maxDepth === 0, JSON.stringify(opts({ maxDepth: 0 })));
    check('maxDepth is floored to an integer', opts({ maxDepth: 2.7 }).maxDepth === 2, JSON.stringify(opts({ maxDepth: 2.7 })));
  }
}

// ---- network: filters, numbering and the HAR (gap #14) ---------------------
// Pure functions lifted verbatim out of background.js and driven against a
// synthetic ring buffer. The live suite proves getResponseBody works in a real
// tab; this gate proves the *numbering and shape* a body handle depends on,
// which is where the bugs actually hide.
{
  const REQBUF = [
    { reqId: 'r1', url: 'https://ex.com/index.html', method: 'GET', type: 'Document', status: 200, statusText: 'OK', mimeType: 'text/html', startTs: 1, endTs: 1.25, encodedDataLength: 900, requestHeaders: [{ name: 'Accept', value: 'text/html' }], responseHeaders: [{ name: 'Content-Type', value: 'text/html' }] },
    { reqId: 'r2', url: 'https://ex.com/api/ping', method: 'GET', type: 'XHR', status: 200, mimeType: 'application/json', startTs: 2, endTs: 2.1, encodedDataLength: 40 },
    { reqId: 'r3', url: 'https://ex.com/api/log', method: 'POST', type: 'Fetch', status: 204, startTs: 3, endTs: 3.02 },
    { reqId: 'r4', url: 'https://ex.com/api/status500', method: 'GET', type: 'XHR', status: 500, mimeType: 'application/json', startTs: 4, endTs: 4.4 },
    { reqId: 'r5', url: 'https://ex.com/logo.png', method: 'GET', type: 'Image', status: 200, mimeType: 'image/png', startTs: 5, endTs: 5.9 },
    { reqId: 'r6', url: 'https://ex.com/api/slow', method: 'GET', type: 'XHR', startTs: 6, endTs: 6.321, failed: true, errorText: 'net::ERR_ABORTED' },
    { reqId: 'r7', url: 'https://ex.com/font.woff2', method: 'GET', type: 'Font', startTs: 7 },
  ];
  const bundle = [
    decl('truncate'), decl('XHR_TYPES'), decl('filterNetwork'), decl('findNetwork'), decl('buildHar'),
  ].join('\n');
  let net = null;
  try {
    net = new Function('networkByTab', 'CONFIG', bundle + '\nreturn { filterNetwork, findNetwork, buildHar };')(
      new Map([[7, REQBUF]]), { version: 'test' });
    check('network helpers bundle parses', true);
  } catch (e) {
    check('network helpers bundle parses', false, e.message);
  }
  if (net) {
    check('no filter keeps everything', net.filterNetwork(REQBUF, {}).length === REQBUF.length, String(REQBUF.length));
    check('filter is a case-insensitive URL substring',
      net.filterNetwork(REQBUF, { filter: '/API/Ping' }).map((e) => e.reqId).join() === 'r2', '');
    check('urlIncludes is the same filter under its older name', net.filterNetwork(REQBUF, { urlIncludes: 'api' }).length === 4, '');
    check('status filter', net.filterNetwork(REQBUF, { status: 500 }).map((e) => e.reqId).join() === 'r4', '');
    check('method filter is case-insensitive', net.filterNetwork(REQBUF, { method: 'post' }).map((e) => e.reqId).join() === 'r3', '');
    check('xhr:true drops images and fonts',
      net.filterNetwork(REQBUF, { xhr: true }).every((e) => e.type !== 'Image' && e.type !== 'Font'),
      JSON.stringify(net.filterNetwork(REQBUF, { xhr: true }).map((e) => e.type)));
    check('filters compose', net.filterNetwork(REQBUF, { filter: 'api', xhr: true }).map((e) => e.reqId).join() === 'r2,r3,r4,r6', '');
    check('filters on an empty buffer do not throw', Array.isArray(net.filterNetwork([], { xhr: true })), '');
    check('findNetwork returns the recorded entry', net.findNetwork(7, 'r2') === REQBUF[1], '');
    check('findNetwork on an unknown tab is null', net.findNetwork(99, 'r1') === null, '');
    check('findNetwork on an unknown id is null', net.findNetwork(7, 'nope') === null, '');

    const har = net.buildHar(7, REQBUF);
    check('HAR declares 1.2 and names its creator', har.log.version === '1.2' && /Yuki/.test(har.log.creator.name), JSON.stringify(har.log.creator));
    const entries = har.log.entries;
    check('HAR keeps finished + failed requests only', entries.length === REQBUF.filter((e) => e.status != null || e.failed).length, String(entries.length));
    check('HAR entry shape matches the spec', entries.every((e) =>
      e.startedDateTime && typeof e.time === 'number' && e.request && e.request.url && e.request.method &&
      typeof e.response.status === 'number' && e.response.content && e.timings && typeof e.timings.wait === 'number'),
      JSON.stringify(entries[0] && entries[0].timings));
    const slow = entries.find((e) => e.request.url.includes('/api/slow'));
    check('HAR carries a real duration', slow && slow.time === 321, JSON.stringify(slow && slow.time));
    check('HAR flags what it cannot know instead of inventing it',
      /Bodies are omitted/.test(har.log.comment) && entries.every((e) => e.timings.dns === -1 && e.response.bodySize === -1), har.log.comment);
    check('HAR keeps the CDP requestId under _yuki', entries.every((e) => e._yuki && e._yuki.requestId), JSON.stringify(entries[0] && entries[0]._yuki));
    check('HAR records the failure reason', entries.some((e) => e._yuki.failed && /ERR_ABORTED/.test(e._yuki.errorText || '')), '');
    check('HAR keeps the recorded headers', entries[0].request.headers.length === 1 && entries[0].response.headers[0].name === 'Content-Type', JSON.stringify(entries[0].response.headers));
    check('HAR of an empty buffer is still a valid log', net.buildHar(7, []).log.entries.length === 0, '');
  }
}

console.log('\naxSetValue — single select');
  let r = await call('#s1', SETV, { value: 'b' });
  check('set by value', r.ok === true, r.error);
  let state = await page.evaluate('JSON.stringify((function(){var s=document.getElementById("s1");return {v:s.value,sel:Array.from(s.selectedOptions).map(function(o){return o.value;})};})())').then((s) => JSON.parse(s));
  check('select retained option', state.v === 'b' && state.sel.join(',') === 'b', JSON.stringify(state));

  r = await call('#s1', SETV, { value: 'Apple' });
  state = await page.evaluate('document.getElementById("s1").value').then((v) => ({ v }));
  check('set by visible label', r.ok === true && state.v === 'a', JSON.stringify({ r: r.ok, v: state.v }));

  r = await call('#s1', SETV, { value: 'Kiwi' });
  check('unknown option error lists available options', r.ok === false && /Available options/.test(r.error || '') && /2:"Cherry"/.test(r.error || ''), r.error);

  r = await call('#s3', SETV, { value: 'Dup' });
  check('ambiguous label rejected', r.ok === false && /ambiguous/i.test(r.error || ''), r.error);

  r = await call('#s1', SETV, { value: 'c' });
  check('disabled option rejected', r.ok === false && /disabled/i.test(r.error || ''), r.error);

  r = await call('#s4', SETV, { value: 'q' });
  check('disabled select rejected', r.ok === false && /disabled/i.test(r.error || ''), r.error);

  console.log('\naxSetValue — multi select (was unsupported)');
  r = await call('#s2', SETV, { value: ['x', 'z'] });
  check('multi-select array accepted', r.ok === true, r.error);
  state = await page.evaluate('JSON.stringify(Array.from(document.getElementById("s2").selectedOptions).map(function(o){return o.value;}))').then((s) => JSON.parse(s));
  check('both options selected, others cleared', state.join(',') === 'x,z', JSON.stringify(state));

  r = await call('#s2', SETV, { value: 'y' });
  check('single label works on multiple', r.ok === true, r.error);
  state = await page.evaluate('JSON.stringify(Array.from(document.getElementById("s2").selectedOptions).map(function(o){return o.value;}))').then((s) => JSON.parse(s));
  check('previous selection replaced', state.join(',') === 'y', JSON.stringify(state));

  r = await call('#s2', SETV, { value: ['x', 'nope'] });
  check('bad name in multi-select error lists options', r.ok === false && /Available options/.test(r.error || ''), r.error);

  console.log('\naxSelectOption');
  r = await call('#s1', OPT, { optionIndex: 1 });
  check('pick by optionIndex', r.ok === true && r.value && r.value.index === 1 && r.value.label === 'Banana', JSON.stringify(r.value || r.error));
  state = await page.evaluate('document.getElementById("s1").value').then((v) => ({ v }));
  check('optionIndex selection stuck', state.v === 'b', JSON.stringify(state));

  r = await call('#s1', OPT, { option: 'Apple' });
  check('pick by label returns feedback', r.ok === true && r.value.value === 'a' && r.value.label === 'Apple' && r.value.selectValue === 'a', JSON.stringify(r.value || r.error));

  r = await call('#s1', OPT, { optionIndex: 9 });
  check('out-of-range index lists options', r.ok === false && /out of range/.test(r.error || '') && /Available options/.test(r.error || ''), r.error);

  r = await call('#s1', OPT, { option: 'Cherry' });
  check('disabled option error mentions disabled', r.ok === false && /disabled/i.test(r.error || ''), r.error);

  // option element itself (axTree gives role=option its own index)
  r = await call('#s1 option[value="b"]', OPT, {});
  check('selecting the option element directly', r.ok === true && r.value.index === 1 && r.value.label === 'Banana', JSON.stringify(r.value || r.error));

  // multi-select via the option element: keeps the others
  r = await call('#s2 option[value="z"]', OPT, {});
  check('option element inside multiple', r.ok === true && r.value.multiple === true, JSON.stringify(r.value || r.error));
  state = await page.evaluate('JSON.stringify(Array.from(document.getElementById("s2").selectedOptions).map(function(o){return o.value;}))').then((s) => JSON.parse(s));
  check('multiple keeps prior selection when adding', state.join(',').includes('z') && state.join(',').includes('y'), JSON.stringify(state));

  r = await call('#t1', OPT, { optionIndex: 0 });
  check('non-select control errors clearly', r.ok === false && /does not expose options/i.test(r.error || ''), r.error);

  r = await call('#cb', OPT, { option: 'Apple' });
  check('ARIA combobox asks for clicks', r.ok === false && /ARIA combobox/i.test(r.error || '') && /axTree/i.test(r.error || ''), r.error);

  r = await call('#o1', OPT, {});
  check('ARIA option says click this element', r.ok === false && /ARIA option/i.test(r.error || ''), r.error);

  r = await call('#cb', SETV, { value: 'Apple' });
  check('axSetValue on ARIA combobox explains itself', r.ok === false && /ARIA combobox/i.test(r.error || ''), r.error);

  r = await call('#f1', SETV, { value: 'x' });
  check('file input points at axUploadFiles', r.ok === false && /axUploadFiles/.test(r.error || ''), r.error);

  console.log('\naxAutoFill (batch)');
  const fill = async (fields) => {
    const expr = autofillExpr(fields);
    try { return { ok: true, value: await page.evaluate(expr) }; }
    catch (e) { return { ok: false, error: String((e && e.message) || e) }; }
  };
  r = await fill([{ label: 'Name', value: 'Jordan' }, { label: 'Fruit', value: 'Banana' }]);
  check('autofill expression runs', r.ok === true, r.error);
  check('two fields filled', r.value && r.value.fields.length === 2 && r.value.fields.filter((f) => f.ok).length === 2, JSON.stringify(r.value));
  state = await page.evaluate('document.getElementById("t1").value + "|" + document.getElementById("s1").value').then((v) => ({ v: v }));
  check('values actually applied', state.v === 'Jordan|b', state.v);
  check('readback reports applied state', r.value.fields[0].readback && r.value.fields[0].readback.value === 'Jordan' && r.value.fields[1].readback.value === 'b', JSON.stringify(r.value.fields[1].readback));

  r = await fill([{ label: 'Missing', value: 'zz' }]);
  check('missing field reported, not thrown', r.ok === true && r.value.fields.length === 1 && r.value.fields[0].ok === false && /no control found/.test(r.value.fields[0].error), JSON.stringify(r.value));

  r = await fill([{ selector: '#t1', value: 'via selector' }]);
  check('selector field resolves', r.ok === true && r.value.fields[0].ok === true, JSON.stringify(r.value));

  r = await fill([{ name: 'q', value: 'nope' }]);
  check('unknown name reports per-field error', r.ok === true && r.value.fields[0].ok === false, JSON.stringify(r.value));

  r = await fill([{ name: 'dup', value: 'd1' }]);
  check('ambiguous name reported with candidates', r.ok === true && r.value.fields[0].ok === false && /matches 2 controls/i.test(r.value.fields[0].error), JSON.stringify(r.value.fields[0].error));

  r = await fill([{ label: 'City', value: 'Berlin' }]);
  check('placeholder match fills input', r.ok === true && r.value.fields[0].ok === true, JSON.stringify(r.value.fields[0].error || r.value.fields[0].readback));
  state = await page.evaluate('document.getElementById("ph").value').then((v) => ({ v }));
  check('placeholder field got the value', state.v === 'Berlin', state.v);

  r = await fill([{ label: 'Fruit', value: 'Cherry' }]);
  check('disabled option error surfaced in batch', r.ok === true && r.value.fields[0].ok === false && /disabled/i.test(r.value.fields[0].error), JSON.stringify(r.value.fields[0].error));

  r = await fill([{ label: 'Fruit', value: 'Apple', optional: true }]);
  state = await page.evaluate('document.getElementById("s1").value').then((v) => ({ v }));
  check('optional field still fills when present', r.ok === true && r.value.fields[0].ok === true && state.v === 'a', JSON.stringify({ r: r.value, v: state.v }));

  r = await fill([{ label: 'Fruit', value: ['X', 'Banana'], optional: false }]);
  check('multi-value on a single select errors per field', r.ok === true && r.value.fields[0].ok === false, JSON.stringify(r.value.fields[0].error));

  r = await fill([{ label: 'Nope-optional', value: 'x', optional: true }]);
  check('optional missing field is skipped silently', r.ok === true && r.value.fields.length === 0 && r.value.skipped.length === 1, JSON.stringify(r.value));

  r = await fill([{ label: 'Pick', value: 'ignored' }]);
  check('aria-label target reported (ARIA needs clicks)', r.ok === true && r.value.fields[0].ok === false && /ARIA combobox/.test(r.value.fields[0].error), JSON.stringify(r.value.fields[0].error));

  r = await fill([{ selector: '#t1', value: 'x', optional: true, value: 'y' }]);
  check('duplicate keys tolerated (last wins)', r.ok === true, r.error);

  console.log('\nupload probe/readback helpers');
  const PROBE = helperSource('FILE_INPUT_PROBE');
  const READBACK = helperSource('FILE_READBACK');
  r = await call('#f1', PROBE, null);
  check('file input accepted by probe', r.ok === true && r.value.multiple === false, JSON.stringify(r.value || r.error));
  r = await call('#f2m', PROBE, null);
  check('multiple input reports multiple', r.ok === true && r.value.multiple === true, JSON.stringify(r.value || r.error));
  r = await call('#acc', PROBE, null);
  check('probe surfaces accept + currentFiles', r.ok === true && r.value.accept === '.png,.jpg' && r.value.currentFiles === 0, JSON.stringify(r.value || r.error));
  r = await call('#t1', PROBE, null);
  check('non-file input rejected by name', r.ok === false && /not a file input/i.test(r.error || ''), r.error);
  r = await call('#f1', READBACK, null);
  check('readback shape for a file input', r.ok === true && Array.isArray(r.value.names) && r.value.count === 0, JSON.stringify(r.value || r.error));
  r = await call('#t1', READBACK, null);
  check('readback returns null for non-file', r.ok === true && r.value === null, JSON.stringify(r.value));

  console.log('\naxSetValue — ordinary controls (regression)');
  r = await call('#t1', SETV, { value: 'Jordan' });
  state = await page.evaluate('document.getElementById("t1").value').then((v) => ({ v }));
  check('text input set', r.ok === true && state.v === 'Jordan', JSON.stringify({ ok: r.ok, v: state.v }));
  r = await call('#ta1', SETV, { value: 'new text' });
  state = await page.evaluate('document.getElementById("ta1").value').then((v) => ({ v }));
  check('textarea set', r.ok === true && state.v === 'new text', JSON.stringify({ ok: r.ok, v: state.v }));
  r = await call('#c1', SETV, { value: '1' });
  state = await page.evaluate('document.getElementById("c1").checked').then((v) => ({ v }));
  check('checkbox checked', r.ok === true && state.v === true, JSON.stringify({ ok: r.ok, v: state.v }));
  r = await call('#ce', SETV, { value: 'fresh' });
  state = await page.evaluate('document.getElementById("ce").textContent').then((v) => ({ v }));
  check('contenteditable set', r.ok === true && state.v === 'fresh', JSON.stringify({ ok: r.ok, v: state.v }));

  console.log('\nhit test (AX_HIT_TEST_HELPER)');
  r = await call('#btn', HIT, null);
  check('covered button reported not clickable', r.ok === true && r.value.ready === false, JSON.stringify(r.value));
  check('blocker identifies the covering overlay', r.value && r.value.blocker && r.value.blocker.id === 'cover', JSON.stringify(r.value && r.value.blocker));

  await page.evaluate('document.getElementById("cover").remove()');
  r = await call('#deep', HIT, null);
  check('below-the-fold element became clickable (scrollIntoView)', r.ok === true && r.value.ready === true, JSON.stringify(r.value));
  check('click point is inside the viewport', r.value && r.value.x > 0 && r.value.y > 0 && r.value.y < 600, JSON.stringify(r.value));

  r = await call('#deep', HIT, null);
  check('click point hits the element itself', await page.evaluate('(function(){var e=document.elementFromPoint(' + r.value.x + ',' + r.value.y + ');return e ? (e.id||e.tagName) : null;})()') === 'deep', JSON.stringify(r.value));

  r = await call('#nope', HIT, null);
  check('missing selector errors', r.ok === false, r.error);

  await browser.close();
  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failures.length) { console.log('Failures:'); for (const f of failures) console.log('  - ' + f); }
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.log('FATAL: ' + (e && e.message)); process.exit(1); });
