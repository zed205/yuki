// Offline gate for the shadow-DOM deep query (gap #11).
//
// Runs the REAL DEEP_QUERY_BODY (and the REAL READ_PAGE_HELPER on top of it)
// from extension/background.js against the REAL features.html fixtures in
// headless Chromium — same page-eval shape the extension uses, but no extension
// or Yuki server needed. If a live-suite shadow check ever fails, this gate
// already says whether the page-side logic or the transport is at fault.
//
// Usage: node scripts/e2e-ax/check-deep-query.js [staticPort]
'use strict';
const fs = require('fs');
const path = require('path');
const PW = require('playwright');

const PORT = Number(process.argv[2]) || 3999;
const src = fs.readFileSync(path.join(__dirname, '..', '..', 'extension', 'background.js'), 'utf8');

function helperSource(name) {
  const marker = 'const ' + name + ' = `';
  const start = src.indexOf(marker);
  if (start === -1) throw new Error('helper not found: ' + name);
  const bodyStart = start + marker.length;
  const end = src.indexOf('`;', bodyStart);
  if (end === -1) throw new Error('helper unterminated: ' + name);
  return new Function('return `' + src.slice(bodyStart, end) + '`')();
}
const DEEP = helperSource('DEEP_QUERY_BODY');
const READ = helperSource('READ_PAGE_HELPER');

let passed = 0, failed = 0;
const fails = [];
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  \u2713 ${name}`); }
  else { failed++; fails.push(name); console.log(`  \u2717 ${name}${detail ? ' - ' + detail : ''}`); }
}

// ---- static gate: every pageEval body that reads `el` must go through the
// *El variant (or declare el itself). Live-only proof: axScreenshot{selector}
// blew up with "el is not defined" the day the deep-query routing replaced
// selectorPageRect's old call — no offline gate covered the plumbing, so a
// passing shadow-DOM suite still shipped a broken action.
// Splits a call's argument list, honouring string literals and nesting, so the
// body argument can be inspected on its own (a regex over the whole call would
// match the selector argument too).
function splitCallArgs(text, openIdx) {
  let depth = 0, q = null, cur = '', out = [];
  for (let i = openIdx; i < text.length; i++) {
    const c = text[i], prev = text[i - 1];
    if (q) { cur += c; if (c === q && prev !== '\\') q = null; continue; }
    if (c === '"' || c === "'" || c === '`') { q = c; cur += c; continue; }
    if (c === '(' || c === '[' || c === '{') { depth++; if (depth === 1) continue; cur += c; continue; }
    if (c === ')' || c === ']' || c === '}') { depth--; if (depth === 0) { out.push(cur); return out; } cur += c; continue; }
    if (c === ',' && depth === 1) { out.push(cur); cur = ''; continue; }
    cur += c;
  }
  return out;
}
// pageEval(tabId, body, args…) binds only a0…; pageEvalEl(tabId, selector,
// body…) binds `el` on top of that. So a body that touches `el` must either
// declare it or be handed to the *El variant.
function findElOffenders(text) {
  const offenders = [];
  let checked = 0;
  const re = /\bpageEval\(/g;
  let m;
  while ((m = re.exec(text))) {
    if (/function pageEval\(/.test(text.slice(Math.max(0, m.index - 12), m.index + 'pageEval('.length))) continue;
    const body = splitCallArgs(text, m.index + 'pageEval'.length)[1] || '';
    checked++;
    if (/\b(?:var|let|const)\s+el\b|function\s*\(\s*el\b|\(\s*el\s*\)\s*=>/.test(body)) continue;
    if (!/(^|[^.\w])el\s*(\.|\[|\)|;|,|\s*\?)/.test(body)) continue;
    offenders.push('line ' + text.slice(0, m.index).split('\n').length);
  }
  return { offenders, checked };
}
{
  console.log('\npageEval plumbing (static)');
  // Positive control first: a detector that cannot see the known bug is not a
  // gate, it is decoration.
  const control = findElOffenders(
    'pageEval(tabId,\n    \'el.scrollIntoView({ block: "center" }); return el.getBoundingClientRect();\', [selector], true);');
  check('the detector catches the bug it exists for', control.offenders.length === 1, JSON.stringify(control));
  check('the detector lets a body that declares el through',
    findElOffenders('pageEval(tabId, \'var el = __q(a0); el.scrollIntoView(); return !!el;\', [sel])').offenders.length === 0, '');
  check('the detector lets a light-DOM body with no el through',
    findElOffenders('pageEval(tabId, \'return __inner();\')').offenders.length === 0, '');
  const real = findElOffenders(src);
  check('every pageEval() body that reads `el` binds it first',
    real.offenders.length === 0, real.offenders.join(' | '));
  check('the gate sees real call sites (not vacuous)', real.checked >= 8, 'checked ' + real.checked + ' call sites');
  check('selector actions do route through pageEvalEl',
    /\bpageEvalEl\(tabId/.test(src), 'pageEvalEl not found at all');
}

// ---- static gate: the selector -> backendNodeId hop must not use the
// DOM.requestNode round trip. requestNode answers `nodeId: 0` unless the
// frontend node index was already built by a DOM.getDocument, and
// describeNode({ nodeId: 0 }) then dies with "Could not find node with given
// id". The pre-#11 flow happened to call getDocument, so it worked; routing the
// selector path through the deep query removed that priming call and every
// selector-based upload failed live ("Could not map "#fileAcc" to a DOM node").
// DOM.describeNode({ objectId }) needs no priming and resolves nodes inside open
// shadow roots too — probe-backendnode.js is the proof.
{
  console.log('\nselector -> backendNodeId resolution (static)');
  const i = src.indexOf('async function selectorBackendNode(');
  check('selectorBackendNode exists', i > -1, '');
  const body = i > -1 ? src.slice(i, src.indexOf('\n}\n', i)) : '';
  check('no DOM.requestNode round trip', !/DOM\.requestNode/.test(body), 'requestNode returns nodeId 0 without a getDocument priming call');
  check('describes the object directly', /DOM\.describeNode\',\s*\{\s*objectId\s*\}/.test(body), body.slice(0, 0) || 'expected DOM.describeNode({ objectId })');
  check('refuses a missing backendNodeId instead of returning 0', /backendNodeId/.test(body), '');
  // Positive control: the detector is not just asserting the current text.
  const broken = "async function selectorBackendNode(tabId, s) { const r = await cdp(tabId, 'DOM.requestNode', { objectId }); return (await cdp(tabId, 'DOM.describeNode', { nodeId: r.nodeId })).node.backendNodeId; }";
  check('the check would flag the broken form', /DOM\.requestNode/.test(broken) && !/DOM\.describeNode\',\s*\{\s*objectId\s*\}/.test(broken), '');
}

(async () => {
  const browser = await PW.chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  const resp = await page.goto(`http://127.0.0.1:${PORT}/features.html`);
  if (!resp || resp.status() !== 200) {
    console.log(`FATAL: features.html -> ${resp && resp.status()}. Is the static server up?  node scripts/e2e-ax/serve.js ${PORT}`);
    await browser.close();
    process.exit(1);
  }
  await page.waitForTimeout(500);

  // Same shape as the extension's pageEval: helpers first, args bound a0…
  const ev = (body, args) => {
    const n = args ? args.length : 0;
    const sig = Array.from({ length: n }, (_, i) => 'a' + i).join(', ');
    const expression = '(function(' + sig + '){' + DEEP + ' ' + body + ' })(' + (args || []).map((a) => JSON.stringify(a)).join(',') + ')';
    return page.evaluate(expression);
  };
  // And readPageCmd's shape: helpers, then the helper itself invoked.
  const readPage = (opts) => page.evaluate('(function(){' + DEEP + ' return (' + READ + ')(' + JSON.stringify(opts) + '); })()');

  console.log('\nroots & discovery');
  const roots = await ev('return __roots().length;');
  check('three open roots found (closed one is not enumerable)', roots === 4, `roots=${roots} (document + 3)`);

  console.log('\n__q pierces open shadow roots');
  const inner = await ev('var el=__q("#shadowInput"); return el ? { tag: el.tagName, ph: el.placeholder, shadow: __shadowPath(el) } : null;');
  check('finds an input one shadow root deep', inner && inner.tag === 'INPUT' && inner.ph === 'Shadow name', JSON.stringify(inner));
  check('__shadowPath names the host chain', inner && inner.shadow === '<yuki-widget>#shadowHost', JSON.stringify(inner));
  const nested = await ev('var el=__q("#nestedBtn"); return el ? { tag: el.tagName, shadow: __shadowPath(el) } : null;');
  check('recurses two shadow roots deep', nested && nested.tag === 'BUTTON', JSON.stringify(nested));
  check('nested __shadowPath lists the whole chain', nested && /yuki-widget[\s\S]*yuki-nested/.test(nested.shadow), JSON.stringify(nested));
  const closed = await ev('return __q("#closedField");');
  check('closed root: honest null, no throw', closed === null, JSON.stringify(closed));

  console.log('\nlight DOM wins first (no shadow can shadow a real match)');
  const light = await ev('var el=__q("#proxyBtn"); return el ? { tag: el.tagName, shadow: __shadowPath(el) } : null;');
  check('light-DOM selector matches with empty shadow path', light && light.tag === 'BUTTON' && light.shadow === '', JSON.stringify(light));
  const dup = await ev(
    'document.body.insertAdjacentHTML("beforeend", "<div id=\\"dupHost\\"></div>");' +
    'var h=document.getElementById("dupHost"); var r=h.attachShadow({mode:"open"});' +
    'r.innerHTML="<button id=\\"dupBtn\\">Shadow twin</button>";' +
    'var lightBtn=document.createElement("button"); lightBtn.id="dupBtn"; lightBtn.textContent="Light twin"; document.body.appendChild(lightBtn);' +
    'var got=__q("#dupBtn"); return { text: got && got.textContent, shadow: got && __shadowPath(got) };');
  check('same id in BOTH trees -> light DOM is returned', dup && dup.text === 'Light twin' && dup.shadow === '', JSON.stringify(dup));
  check('and the shadow twin is still findable via a scoped root',
    await ev('var r=document.getElementById("dupHost").shadowRoot; return !!r.querySelector("#dupBtn");'), 'shadow twin unreachable');

  console.log('\n__qa collects across roots');
  const qall = await ev('var b=__qa("button"); return { total: b.length, shadow: b.filter(function(x){return !!__shadowPath(x);}).map(function(x){return x.id;}).sort() };');
  check('__qa includes shadow buttons', qall && qall.shadow.includes('shadowBtn') && qall.shadow.includes('nestedBtn'), JSON.stringify(qall));
  // Playwright's own CSS engine pierces open shadow roots, so locator().count()
  // is not a light-DOM baseline — measure the light DOM with plain document JS.
  const lightCount = await page.evaluate('document.querySelectorAll("button").length');
  check('__qa total > light-DOM-only count', qall && qall.total > lightCount, JSON.stringify({ deep: qall && qall.total, light: lightCount }));
  const bad = await ev('try { __q("##bad selector{{"); return { noThrow: true }; } catch (e) { return { threw: true, msg: e.message }; }');
  check('invalid selector throws a typed error (not undefined)', bad && bad.threw === true && /invalid selector/.test(bad.msg || ''), JSON.stringify(bad));

  console.log('\n__inner (innerText across roots, no double-count)');
  const txt = await ev(
    'var t=__inner();' +
    'return { prose: t.indexOf("Shadow prose for text reads")!==-1, nested: t.indexOf("Nested shadow prose")!==-1,' +
    ' chrome: t.indexOf("Shadow chrome text")!==-1, slotted: (t.match(/Slotted unique text for dedupe/g)||[]).length };');
  check('shadow prose present', txt.prose && txt.nested, JSON.stringify(txt));
  check('shadow chrome present', txt.chrome, JSON.stringify(txt));
  check('slotted text counted exactly once', txt.slotted === 1, JSON.stringify(txt));

  console.log('\n__id is shadow-scoped (for= and aria-labelledby)');
  const scoped = await ev(
    'var lab=__qa("label").filter(function(l){return (l.textContent||"").trim()==="Shadow field";})[0];' +
    'if(!lab) return { noLabel: true };' +
    'return { scoped: !!__id(lab.htmlFor, lab), doc: !!document.getElementById(lab.htmlFor) };');
  check('label[for] inside a root resolves via scoped __id', scoped.scoped === true, JSON.stringify(scoped));
  check('...and proves document.getElementById could NOT (the bug this fixes)', scoped.doc === false, JSON.stringify(scoped));

  console.log('\nreadPage inlines shadow content (cloneNode does not)');
  // Reading mode picks the <article> as its root (correct behaviour), so force
  // the whole page through the deep clone with an explicit body selector.
  const rp = await readPage({ selector: 'body', maxChars: 20000 });
  check('markdown contains shadow prose', /Shadow prose for text reads/.test(rp.markdown), rp.markdown.slice(0, 200));
  check('markdown contains nested prose', /Nested shadow prose/.test(rp.markdown), '');
  check('shadowRoots counted', rp.shadowRoots >= 3, JSON.stringify({ n: rp.shadowRoots }));
  check('reading mode still prefers the article', /Reading Test/.test((await readPage({ selector: null, maxChars: 20000 })).markdown), '');
  const rpSel = await readPage({ selector: '#shadowHost', maxChars: 20000 });
  check('selector root also deep-clones', /Shadow prose for text reads/.test(rpSel.markdown), JSON.stringify(rpSel.markdown.slice(0, 120)));
  // Regression: light-DOM reading is untouched by the deep clone.
  const rpArt = await readPage({ selector: '#article', maxChars: 20000 });
  check('regression: article still reads with inline markup', /\*\*first\*\*/.test(rpArt.markdown) && /This is the \*\*first\*\* paragraph/.test(rpArt.markdown), rpArt.markdown.slice(0, 200));
  check('regression: no shadow text inside the light-DOM article', !/Shadow prose/.test(rpArt.markdown), '');

  console.log('\nAX already crossed the boundary (the premise of #11)');
  const cdp = await page.context().newCDPSession(page);
  await cdp.send('Accessibility.enable').catch(() => {});
  const tree = await cdp.send('Accessibility.getFullAXTree', {});
  const axNames = new Set((tree.nodes || []).map((n) => (n.name && n.name.value) || ''));
  check('AX tree sees the shadow button', axNames.has('Shadow button'), '');
  check('AX tree sees the nested button', axNames.has('Nested button'), '');

  // ---- AX_FOCUS_HELPER must verify focus inside a shadow root --------------
  // It used to answer with document.activeElement === this. For a node inside a
  // shadow root, activeElement is retargeted to the HOST, so that is never true
  // and axFocus threw "Could not focus accessibility element" on a focus that
  // actually succeeded - every AX type/set-value by elementIndex would have
  // failed on a shadow control. Same call shape the extension uses.
  console.log('\nAX focus verification inside a shadow root');
  const FOCUS = helperSource('AX_FOCUS_HELPER');
  await cdp.send('Runtime.enable');
  await cdp.send('DOM.enable');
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
  const deepShadowInput = '(function(){var out=[document];for(var i=0;i<out.length;i++){' +
    'var a=out[i].querySelectorAll("*");for(var j=0;j<a.length;j++) if(a[j].shadowRoot) out.push(a[j].shadowRoot);}' +
    'for(var k=1;k<out.length;k++){var g=out[k].querySelector("#shadowInput");if(g)return g;}return null;})()';
  check('a shadow input reports focus success (was a false negative)',
    (await runFocus(deepShadowInput)) === true, 'AX_FOCUS_HELPER returned false for a focus that worked');
  check('a light-DOM input still reports focus success',
    (await runFocus('document.getElementById("f_name")')) === true, '');
  // Positive control: the old comparison really is broken, so this gate would
  // catch a regression rather than merely describing the current code.
  const oldShape = await page.evaluate(`(function(){
    var el = document.querySelector("#shadowHost").shadowRoot.querySelector("#shadowInput");
    el.focus();
    return document.activeElement === el;
  })()`);
  check('the old document.activeElement check is still the wrong answer',
    oldShape === false, 'if this is true the fixture no longer exercises the bug');

  // Focus moving between two controls in the SAME root is invisible at the
  // document level (no boundary crossed, nothing dispatched outside the root),
  // which is why the fixture watches each root.
  console.log('\nfocus inside one root is only visible from that root');
  const moved = await page.evaluate(`(function(){
    window.__shadowFocus = [];
    var root = document.querySelector("#shadowHost").shadowRoot;
    root.querySelector("#shadowBtn").focus();
    root.querySelector("#shadowInput").focus();
    return (window.__shadowFocus||[]).join(",");
  })()`);
  check('the per-root listener names the control focus moved to',
    /shadowHost:shadowInput/.test(moved), moved);

  await browser.close();
  console.log(`\n${passed} passed, ${failed} failed`);
  if (fails.length) console.log('Failures:\n  - ' + fails.join('\n  - '));
  process.exit(failed ? 1 : 0);
})().catch((e) => { console.error('FATAL', e); process.exit(1); });
