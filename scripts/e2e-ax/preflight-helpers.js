// Pre-flight for the uploads / hit-test / select / autofill e2e suite.
//
// The live suite (run-features.js) needs the extension reloaded and pointed at
// the dev server, which is a manual step. This script exercises the *same* page-side
// helper strings from extension/background.js against the *real* scripts/e2e-ax
// features.html, using Playwright's CDP session and the same callFunctionOn +
// backendNodeId mechanics the extension uses. So role/name guesses, index lookups
// and helper behaviour are all verified before a browser reload is required.
//
// Usage: node scripts/e2e-ax/preflight-helpers.js [staticPort]
'use strict';
const fs = require('fs');
const path = require('path');
const PW = require('playwright');

const STATIC_PORT = Number(process.argv[2]) || 3999;
const src = fs.readFileSync(path.join(__dirname, '..', '..', 'extension', 'background.js'), 'utf8');

function helperSource(name) {
  const marker = 'const ' + name + ' = `';
  const start = src.indexOf(marker);
  if (start === -1) throw new Error('helper not found: ' + name);
  const bodyStart = start + marker.length;
  const end = src.indexOf('`;', bodyStart);
  return new Function('return `' + src.slice(bodyStart, end) + '`')();
}
const HIT = helperSource('AX_HIT_TEST_HELPER');
const SETV = helperSource('AX_SET_VALUE_HELPER');
const PICKOPT = helperSource('AX_SELECT_OPTION_HELPER');
const AUTOFILL = helperSource('AX_AUTOFILL_BODY');
// AX_AUTOFILL_BODY leans on the deep-query primitives (__q/__qa/__id) exactly as
// axAutoFillCmd does, so the preflight has to splice them in the same way.
const DEEP = helperSource('DEEP_QUERY_BODY');
// FILE_INPUT_PROBE / FILE_READBACK are also template literals.
const PROBE = helperSource('FILE_INPUT_PROBE');
const READBACK = helperSource('FILE_READBACK');
// The AX-tree renderer + index bookkeeping, exactly as the extension runs it.
function decl(name) {
  const re = new RegExp('^(?:(async )?function ' + name + '\\(|const ' + name + ' = |let ' + name + ' = )', 'm');
  const m = re.exec(src);
  if (!m) throw new Error('declaration not found: ' + name);
  const rest = src.slice(m.index);
  const next = /^(?:(?:async )?function |const |let |\/\*\*? ?|\/\/ )/m.exec(rest.slice(1));
  return rest.slice(0, next.index + 1).trimEnd() + '\n';
}
const cap = new Function([
  'AX_ACTIONABLE_ROLES', 'AX_SETTABLE_ROLES', 'truncate', 'axNodeProperty', 'axBoolProperty',
  'axNodeActionable', 'axNodeValueSettable',
  'AX_NOISE_ROLES', 'AX_TREE_DEFAULT_LIMIT', 'axIsNoiseRole', 'axLineBrief',
  'axNodeMatchesFilter', 'axUsefulSets', 'captureAxTree',
].map(decl).join('\n') + '\nlet axSeq = 0;\nreturn captureAxTree;')();

const tmpDir = 'C:\\Users\\Jordan\\tmp';
fs.mkdirSync(tmpDir, { recursive: true });
const UP_A = tmpDir + '\\e2e-upload-a.txt';
const UP_B = tmpDir + '\\e2e-upload-b.txt';
fs.writeFileSync(UP_A, 'upload a');
fs.writeFileSync(UP_B, 'upload b longer contents here');

let passed = 0, failed = 0;
const fails = [];
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  \u2713 ${name}`); }
  else { failed++; fails.push(name); console.log(`  \u2717 ${name}${detail ? ' - ' + detail : ''}`); }
}

(async () => {
  const browser = await PW.chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(`http://127.0.0.1:${STATIC_PORT}/features.html`);
  await page.waitForTimeout(700);
  const cdp = await page.context().newCDPSession(page);
  for (const m of ['Runtime.enable', 'Page.enable', 'DOM.enable', 'Accessibility.enable']) {
    try { await cdp.send(m); } catch { /* ignore */ }
  }

  // Faithful port of the extension's axTarget + callFunctionOn path.
  let axByTab = null;
  async function axTree() {
    const res = await cdp.send('Accessibility.getFullAXTree', {});
    axByTab = cap(res.nodes, page.url());
    return axByTab;
  }
  // Faithful port of the extension's callFunctionOn: resolveNode -> objectId ->
  // callFunctionOn (the protocol has no backendNodeId form, so this is the
  // only shape, and the extension gets it right).
  async function callOn(backendNodeId, fn, arg) {
    const resolve = await cdp.send('DOM.resolveNode', { backendNodeId });
    const objectId = resolve && resolve.object && resolve.object.objectId;
    if (!objectId) throw new Error('Could not resolve backendNodeId ' + backendNodeId);
    try {
      const r = await cdp.send('Runtime.callFunctionOn', {
        objectId, functionDeclaration: fn, arguments: [{ value: arg }],
        returnByValue: true, userGesture: true,
      });
      if (r.exceptionDetails) {
        const d = r.exceptionDetails;
        throw new Error((d.exception && d.exception.description) || d.text || 'page error');
      }
      return r.result ? r.result.value : undefined;
    } finally {
      try { await cdp.send('Runtime.releaseObject', { objectId }); } catch { /* ignore */ }
    }
  }
  const lineFor = (tree, label) => String(tree.tree).split('\n').find((l) => l.includes(label) && /idx=\d+/.test(l)) || '';
  const idxFor = (tree, label) => {
    const m = /idx=(\d+)/.exec(lineFor(tree, label));
    return m ? axByTab.byIndex.get(Number(m[1])) : null;
  };

  // ---- hit test ----------------------------------------------------------
  console.log('\nhit test (page-side, real fixture)');
  let tree = await axTree();
  console.log('  ' + lineFor(tree, 'Blocked button').trim());
  let tBlocked = idxFor(tree, 'Blocked button');
  let tFree = idxFor(tree, 'Free button');
  let tPe = idxFor(tree, 'Pointer-events none');
  check('all three click targets resolve', !!tBlocked && !!tFree && !!tPe);

  const hBlocked = await callOn(tBlocked.backendNodeId, HIT, null);
  check('blocked button is reported not ready', hBlocked.ready === false, JSON.stringify(hBlocked));
  check('blocker is the transparent overlay', hBlocked.blocker && hBlocked.blocker.id === 'hitOverlay', JSON.stringify(hBlocked.blocker));
  check('blocker paints nothing yet still blocks', hBlocked.blocker && !hBlocked.blocker.text, JSON.stringify(hBlocked.blocker));
  const hFree = await callOn(tFree.backendNodeId, HIT, null);
  check('free button is ready', hFree.ready === true, JSON.stringify(hFree));
  check('free click point hits the button', hFree.tried >= 1, JSON.stringify(hFree));
  const hPe = await callOn(tPe.backendNodeId, HIT, null);
  check('pointer-events:none is ready + flagged', hPe.ready === true && hPe.pointerEventsNone === true, JSON.stringify(hPe));

  // The point the hit test picks must be the point the click lands on.
  const hitAt = await page.evaluate(`(function(){return document.elementFromPoint(${hFree.x},${hFree.y}).id})()`);
  check('the chosen point resolves to #freeBtn', hitAt === 'freeBtn', hitAt);

  // ---- select / option ---------------------------------------------------
  console.log('\nselect + option (page-side)');
  tree = await axTree();
  const tFruit = idxFor(tree, 'Favourite fruit');
  check('single select is role=combobox', tFruit && tFruit.role === 'combobox', tFruit && tFruit.role);
  check('option ordinals present', /option=0/.test(lineFor(tree, 'Apple')) && /option=2/.test(lineFor(tree, 'Cherry')), lineFor(tree, 'Cherry').trim());
  check('disabled option marked in the tree', /\|disabled/.test(lineFor(tree, 'Cherry')), lineFor(tree, 'Cherry').trim());
  let pick = await callOn(tFruit.backendNodeId, PICKOPT, { optionIndex: null, option: 'Banana', value: null });
  check('axSelectOption by label', pick.label === 'Banana' && pick.value === 'banana' && pick.index === 1, JSON.stringify(pick));
  let pickBad;
  try { pickBad = await callOn(tFruit.backendNodeId, PICKOPT, { optionIndex: 99, option: null, value: null }); }
  catch (e) { pickBad = { err: e.message }; }
  check('out-of-range index lists options', /Available options/.test(pickBad.err || ''), (pickBad.err || '').slice(0, 120));
  let pickDis;
  try { pickDis = await callOn(tFruit.backendNodeId, PICKOPT, { optionIndex: null, option: 'Cherry', value: null }); }
  catch (e) { pickDis = { err: e.message }; }
  check('disabled option rejected by name', /Cherry.*disabled|disabled/.test(pickDis.err || ''), (pickDis.err || '').slice(0, 120));

  const tLangs = idxFor(tree, 'Languages');
  check('multi select is role=listbox', tLangs && tLangs.role === 'listbox', tLangs && tLangs.role);
  check('listbox is settable', tLangs && tLangs.isValueSettable === true, JSON.stringify(tLangs));
  let mv = await callOn(tLangs.backendNodeId, SETV, { value: ['TypeScript', 'Rust'], optionIndex: null, option: null });
  check('multi-select array set', mv.kind === 'option' && mv.multiple === true && mv.selectedCount === 2, JSON.stringify(mv));
  check('multi-select lists what it kept', mv.selected.map((s) => s.label).sort().join() === 'Rust,TypeScript' &&
    mv.selected.map((s) => s.value).sort().join() === 'rust,ts', JSON.stringify(mv.selected));
  mv = await callOn(tLangs.backendNodeId, SETV, { value: 'Rust, Go', optionIndex: null, option: null });
  check('comma string sets the same way', mv.selectedCount === 2 && mv.selected.map((s) => s.value).sort().join() === 'go,rust', JSON.stringify(mv));
  let mvBad;
  try { mvBad = await callOn(tLangs.backendNodeId, SETV, { value: 'Cobol', optionIndex: null, option: null }); }
  catch (e) { mvBad = { err: e.message }; }
  check('unknown multi option lists options', /Available options/.test(mvBad.err || ''), (mvBad.err || '').slice(0, 120));
  const singleNow = await page.evaluate('(function(){var s=document.getElementById("f_fruit");return Array.from(s.selectedOptions).map(function(o){return o.value;}).join()})()');
  check('single select kept exactly one option', singleNow === 'banana', singleNow);

  // ---- axSetValue return shapes ------------------------------------------
  console.log('\naxSetValue return shapes');
  const tName = idxFor(tree, 'Full name');
  let sv = await callOn(tName.backendNodeId, SETV, { value: 'Jordan', optionIndex: null, option: null });
  check('text input reports kind+value', sv.kind === 'input' && sv.value === 'Jordan', JSON.stringify(sv));
  const tCb = idxFor(tree, 'Notify');
  sv = await callOn(tCb.backendNodeId, SETV, { value: '1', optionIndex: null, option: null });
  check('checkbox reports kind+checked', sv.kind === 'checkbox' && sv.checked === true, JSON.stringify(sv));
  const tFile = idxFor(tree, 'Upload résumé');
  let svFile;
  try { svFile = await callOn(tFile.backendNodeId, SETV, { value: 'x', optionIndex: null, option: null }); }
  catch (e) { svFile = { err: e.message }; }
  check('file input points at axUploadFiles', /axUploadFiles/.test(svFile.err || ''), (svFile.err || '').slice(0, 120));
  const tAria = idxFor(tree, 'Nickname');
  sv = await callOn(tAria.backendNodeId, SETV, { value: 'J', optionIndex: null, option: null });
  check('aria-label input set', sv.kind === 'input' && sv.value === 'J', JSON.stringify(sv));

  // ---- autofill ----------------------------------------------------------
  console.log('\nautofill (page-side, real fixture)');
  const expr = '(function(){\n' + DEEP + '\nvar SET_VALUE = ' + SETV + ';\nvar FIELDS = ' + JSON.stringify([
    { selector: null, label: 'Full name', name: null, value: 'Jordan', optional: false },
    { selector: null, label: 'Favourite fruit', name: null, value: 'Banana', optional: false },
    { selector: null, label: 'Notify', name: null, value: '1', optional: false },
    { selector: null, label: 'City', name: null, value: 'Oslo', optional: false },
    { selector: null, label: 'Nickname', name: null, value: 'J', optional: false },
    { selector: '#f_ro', label: null, name: null, value: 'nope', optional: false },
    { selector: null, label: 'Dup label', name: null, value: 'x', optional: false },
    { selector: null, label: 'No such field', name: null, value: 'x', optional: false },
    { selector: '#nope', label: null, name: null, value: 'x', optional: true },
  ]) + ';\n' + AUTOFILL + '\n})()';
  const af = await page.evaluate(expr);
  console.log('  fields: ' + af.fields.map((f) => (f.ok ? 'ok' : 'FAILED') + ' ' + f.field).join(' | '));
  check('autofill filled the five findable fields', af.fields.filter((f) => f.ok).length === 5, JSON.stringify(af.fields.map((f) => f.field + ':' + f.ok)));
  // #11: the same call must now reach a control that only exists inside a shadow root.
  const afShadow = await page.evaluate('(function(){\n' + DEEP + '\nvar SET_VALUE = ' + SETV + ';\nvar FIELDS = ' +
    JSON.stringify([{ selector: null, label: 'Shadow field', name: null, value: 'deep', optional: false }]) +
    ';\n' + AUTOFILL + '\n})()');
  const shadowField = (afShadow.fields || [])[0] || {};
  check('autofill reaches a label inside a shadow root', shadowField.ok === true && shadowField.readback && shadowField.readback.value === 'deep', JSON.stringify(shadowField));
  check('and reports which component it landed in', typeof shadowField.shadow === 'string' && /yuki-widget/.test(shadowField.shadow), JSON.stringify(shadowField.shadow));
  const byF = (n) => af.fields.find((f) => f.field === n) || {};
  check('placeholder lookup resolves', byF('City').ok === true && byF('City').readback.value === 'Oslo', JSON.stringify(byF('City')));
  check('select readback reports the option', byF('Favourite fruit').readback.selected.join() === 'Banana', JSON.stringify(byF('Favourite fruit').readback));
  check('read-only fails with a reason', /read-only/i.test(byF('#f_ro').error || ''), byF('#f_ro').error);
  check('ambiguous label asks for a selector', /selector/i.test(byF('Dup label').error || ''), byF('Dup label').error);
  check('missing label reports no control', /no control found/i.test(byF('No such field').error || ''), byF('No such field').error);
  check('optional missing selector is skipped', af.skipped.includes('#nope'), JSON.stringify(af.skipped));

  // ---- uploads ------------------------------------------------------------
  console.log('\nuploads (page-side + setFileInputFiles on the AX node)');
  tree = await axTree();
  const tUp = idxFor(tree, 'Upload résumé');
  check('file input is an AX button node', tUp && tUp.role === 'button', tUp && tUp.role);
  const fp = await callOn(tUp.backendNodeId, PROBE, null);
  check('probe accepts it as a file input', fp && fp.multiple === false && fp.accept === null, JSON.stringify(fp));
  await cdp.send('DOM.setFileInputFiles', { files: [UP_A], backendNodeId: tUp.backendNodeId });
  let fr = await callOn(tUp.backendNodeId, READBACK, null);
  check('file landed with a real size', fr.count === 1 && fr.names[0] === 'e2e-upload-a.txt' && fr.sizes[0] > 0, JSON.stringify(fr));
  const evAfterSet = await page.evaluate('JSON.stringify(window.__uploadEvents)');
  check('CDP fired input+change', /input:file1/.test(evAfterSet) && /change:file1/.test(evAfterSet), evAfterSet);
  await cdp.send('DOM.setFileInputFiles', { files: [UP_A, UP_B], backendNodeId: tUp.backendNodeId });
  fr = await callOn(tUp.backendNodeId, READBACK, null);
  check('single input clamped to one file', fr.count === 1, JSON.stringify(fr));
  await cdp.send('DOM.setFileInputFiles', { files: [tmpDir + '\\e2e-definitely-missing.txt'], backendNodeId: tUp.backendNodeId });
  fr = await callOn(tUp.backendNodeId, READBACK, null);
  check('missing path lands as size 0 (the warning tell)', fr.count === 1 && fr.sizes[0] === 0, JSON.stringify(fr));
  // Order matters: prove files:[] leaves the selection ALONE, then that ['']
  // is the payload that actually empties it. (Doing it the other way round
  // makes both checks vacuous on an already-empty input.)
  await cdp.send('DOM.setFileInputFiles', { files: [UP_A], backendNodeId: tUp.backendNodeId });
  await cdp.send('DOM.setFileInputFiles', { files: [], backendNodeId: tUp.backendNodeId });
  fr = await callOn(tUp.backendNodeId, READBACK, null);
  check('files:[] does NOT clear the control (CDP quirk)', fr.count === 1, JSON.stringify(fr));
  await cdp.send('DOM.setFileInputFiles', { files: [''], backendNodeId: tUp.backendNodeId });
  fr = await callOn(tUp.backendNodeId, READBACK, null);
  check("clearing uses [''] and empties the input", fr.count === 0, JSON.stringify(fr));
  const tMany = idxFor(tree, 'Choose Files');
  await cdp.send('DOM.setFileInputFiles', { files: [UP_A, UP_B], backendNodeId: tMany.backendNodeId });
  fr = await callOn(tMany.backendNodeId, READBACK, null);
  check('multiple input keeps the whole batch in order', fr.count === 2 && fr.names.join() === 'e2e-upload-a.txt,e2e-upload-b.txt', JSON.stringify(fr));
  let probeWrong;
  try { probeWrong = await callOn(idxFor(tree, 'Full name').backendNodeId, PROBE, null); }
  catch (e) { probeWrong = { err: e.message }; }
  check('probe refuses a text input', /not a file input/.test(probeWrong.err || ''), (probeWrong.err || '').slice(0, 120));

  // ---- chooser interception ------------------------------------------------
  console.log('\nchooser interception (Page.setInterceptFileChooserDialog)');
  await cdp.send('Page.setInterceptFileChooserDialog', { enabled: true });
  const opened = [];
  cdp.on('Page.fileChooserOpened', (p) => opened.push(p));
  const tProxy = idxFor(tree, 'Choose a file');
  const chBefore = await page.evaluate('window.__chooserCount');
  // The extension's trusted click is Input.dispatchMouseEvent at the hit-test
  // point; replicate it.
  const hProxy = await callOn(tProxy.backendNodeId, HIT, null);
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(hProxy.x), y: Math.round(hProxy.y), button: 'none', pointerType: 'mouse' });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: Math.round(hProxy.x), y: Math.round(hProxy.y), button: 'left', clickCount: 1, pointerType: 'mouse' });
  await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: Math.round(hProxy.x), y: Math.round(hProxy.y), button: 'left', clickCount: 1, pointerType: 'mouse' });
  await page.waitForTimeout(500);
  const chAfter = await page.evaluate('window.__chooserCount');
  check('the page opened a chooser', chAfter === chBefore + 1, JSON.stringify({ before: chBefore, after: chAfter }));
  check('the chooser event was captured', opened.length === 1, JSON.stringify(opened));
  check('chooser carries backendNodeId + mode', opened[0] && opened[0].backendNodeId > 0 && /selectSingle|selectMultiple/.test(opened[0].mode), JSON.stringify(opened[0]));
  const stateWhileOpen = await page.evaluate('window.__chooserCount');
  check('the page keeps running while a chooser is pending', stateWhileOpen === chAfter, JSON.stringify({ open: opened.length, count: stateWhileOpen }));
  await cdp.send('DOM.setFileInputFiles', { files: [UP_A], backendNodeId: opened[0].backendNodeId });
  const afterAnswer = await page.evaluate('JSON.stringify({ev:window.__uploadEvents,names:Array.from(document.getElementById("file1").files).map(function(f){return f.name;})})');
  check('answering via the chooser node set the file', /e2e-upload-a\.txt/.test(afterAnswer), afterAnswer);

  // The live suite asserts *which element received* each click via the fixture's
  // capture listener; prove that plumbing here so a live failure is not ambiguous.
  const tFreeBtn = idxFor(await axTree(), 'Free button');
  const hT = await callOn(tFreeBtn.backendNodeId, HIT, null);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await cdp.send('Input.dispatchMouseEvent', { type, x: Math.round(hT.x), y: Math.round(hT.y), button: type === 'mouseMoved' ? 'none' : 'left', clickCount: 1, pointerType: 'mouse' });
  }
  await page.waitForTimeout(150);
  const targets = await page.evaluate('JSON.stringify(window.__targets)');
  const clicksLog = await page.evaluate('JSON.stringify(window.__clicks)');
  check('fixture logs the click target element', /freeBtn/.test(targets), targets);
  check('fixture logs the handler that ran', /freeBtn/.test(clicksLog), clicksLog);
  const tPe2 = idxFor(axByTab, 'Pointer-events none');
  const hPe2 = await callOn(tPe2.backendNodeId, HIT, null);
  for (const type of ['mouseMoved', 'mousePressed', 'mouseReleased']) {
    await cdp.send('Input.dispatchMouseEvent', { type, x: Math.round(hPe2.x), y: Math.round(hPe2.y), button: 'left', clickCount: 1, pointerType: 'mouse' });
  }
  await page.waitForTimeout(150);
  const peTargets = JSON.parse(await page.evaluate('JSON.stringify(window.__targets)'));
  check('pointer-events:none click lands on the element underneath', peTargets[peTargets.length - 1] === 'hitStage', JSON.stringify(peTargets));
  await cdp.send('Page.setInterceptFileChooserDialog', { enabled: false });
  await cdp.send('DOM.setFileInputFiles', { files: [''], backendNodeId: tUp.backendNodeId });

  console.log(`\n${passed} passed, ${failed} failed`);
  if (fails.length) { console.log('Failures:'); for (const f of fails) console.log('  - ' + f); }
  await browser.close();
  process.exit(failed ? 1 : 0);
})();
