// Unit-check the server-side formatting of the new ext_browser actions.
// No extension or browser needed — calls BrowserExtension#formatResult directly
// with representative payloads from the extension.
//
// Usage: node scripts/e2e-ax/check-format.js

'use strict';

const { BrowserExtension } = require('../../dist/server/browser-ext.js');

const ext = new BrowserExtension();
// formatResult is private in TS but a plain method at runtime.
const fmt = (action, result) => ext.formatResult(action, result);

let passed = 0;
let failed = 0;
function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  \u2713 ${name}`); }
  else { failed++; console.log(`  \u2717 ${name}${detail ? ' — ' + detail : ''}`); }
}

console.log('\next_browser formatResult — #6/#7/#8/#9 actions\n');

// dialogList (open + recent)
const dl = fmt('dialogList', {
  open: [{ tabId: 7, type: 'confirm', message: 'Delete everything?', defaultPrompt: '', url: 'http://x/', openMs: 2400 }],
  recent: [{ tabId: 7, type: 'alert', message: 'Hello', action: 'accept', at: 1 }],
});
check('dialogList shows the open dialog', /OPEN dialogs/.test(dl) && /CONFIRM: "Delete everything\?"/.test(dl), dl);
check('dialogList hints handleDialog', /handleDialog/.test(dl), dl);
check('dialogList shows recent', /Recently handled/.test(dl) && /alert "Hello" → accept/.test(dl), dl);
check('dialogList empty case', /\(no dialogs/.test(fmt('dialogList', { open: [], recent: [] })));

// handleDialog
check('handleDialog accept', /Accepted PROMPT dialog: "Name\?" \(entered: "Yuki"\)/.test(
  fmt('handleDialog', { handled: true, action: 'accept', type: 'prompt', message: 'Name?', promptText: 'Yuki' })));
check('handleDialog dismiss', /Dismissed ALERT dialog: "Boom"/.test(
  fmt('handleDialog', { handled: true, action: 'dismiss', type: 'alert', message: 'Boom' })));

// waitFor
check('waitFor success', /Waited 1234ms — element ready \(visible: "hi"\)/.test(
  fmt('waitFor', { ok: true, condition: 'element', waitedMs: 1234, detail: 'visible: "hi"' })));

// nameSession
check('nameSession active', /Session "Yuki" active \(tab group #12\)/.test(fmt('nameSession', { session: 'Yuki', groupId: 12, note: 'x' })));
check('nameSession cleared', /Session cleared/.test(fmt('nameSession', { session: null, cleared: true, groupId: null })));

// setViewport
check('setViewport mobile', /Viewport set to 390x844 @3x \(mobile\)/.test(
  fmt('setViewport', { viewport: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true } })));
check('setViewport reset', /Viewport reset/.test(fmt('setViewport', { reset: true })));
check('setViewport reports a mismatch', /page reports 980x2121/.test(
  fmt('setViewport', { viewport: { width: 390, height: 844, deviceScaleFactor: 3, mobile: true }, achieved: { width: 980, height: 2121 }, matched: false, note: 'no meta viewport' })));
check('setViewport silent when matched', !/page reports/.test(
  fmt('setViewport', { viewport: { width: 900, height: 600, deviceScaleFactor: 1, mobile: false }, achieved: { width: 900, height: 600 }, matched: true })));

// axScreenshot must return raw base64 (so agent.ts wraps it as an image)
const b64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8AAAwAB/AF+p0hRAAAAAElFTkSuQmCC';
check('axScreenshot returns raw base64', fmt('axScreenshot', { data: b64, mimeType: 'image/png', label: 'x' }) === b64);

// readPage
const rp = fmt('readPage', { title: 'Doc', url: 'http://x/doc', markdown: '# Head\n\nbody', chars: 13, blocks: 2, truncated: false });
check('readPage header + body', /^# Doc\nhttp:\/\/x\/doc\n\(13 chars, 2 blocks\)\n\n# Head\n\nbody$/.test(rp), JSON.stringify(rp));
check('readPage truncated flag', /truncated/.test(fmt('readPage', { title: 'D', url: 'u', markdown: 'x', chars: 1, blocks: 1, truncated: true })));

// listTabs now shows the group
const lt = fmt('listTabs', { tabs: [{ id: 3, active: true, title: 'T', url: 'http://x', group: 'Yuki E2E' }], session: 'Yuki E2E' });
check('listTabs shows the tab group', /\(group: Yuki E2E\)/.test(lt), lt);

// axUploadFiles / axFileChooser / axSelectOption / axAutoFill / axClick extras
const up = fmt('axUploadFiles', {
  uploaded: true, label: 'AX element #4 (button)', requested: 3, set: 1,
  files: ['invoice.pdf'], sizes: [20], multiple: false, accept: '.pdf',
  clamped: 2, warning: '1 file(s) landed with size 0 — the path likely does not exist',
});
check('axUploadFiles reports what landed', /Set 1 file\(s\) on AX element #4 \(button\): invoice\.pdf/.test(up), up);
check('axUploadFiles explains clamping', /clamped: that input is not "multiple", so only the first of 3 was kept/.test(up), up);
check('axUploadFiles surfaces the size warning', /warning: 1 file\(s\) landed with size 0/.test(up), up);
check('axUploadFiles shows accept', /input accepts: \.pdf/.test(up), up);
check('axUploadFiles cleared', /^Cleared the file selection on .* \(it was already empty\)$/.test(
  fmt('axUploadFiles', { uploaded: true, cleared: true, label: 'element "#f1"', alreadyEmpty: true })));

const fcArm = fmt('axFileChooser', { action: 'arm', armed: true, tabId: 12 });
const fcList = fmt('axFileChooser', { action: 'list', open: [{ mode: 'selectMultiple', backendNodeId: 42, openMs: 2400, stale: true }], armed: true });
const fcAns = fmt('axFileChooser', { action: 'answer', answered: true, mode: 'selectSingle', files: ['a.txt'] });
const fcClear = fmt('axFileChooser', { action: 'clear', cleared: true, tabId: 12 });
const fcNone = fmt('axFileChooser', { action: 'list', open: [], armed: false, note: 'Not armed. Call action:"arm" before clicking an upload button.' });
check('axFileChooser arm', /File chooser armed on tab #12/.test(fcArm), fcArm);
check('axFileChooser list is not confused with arm', /multiple selection, backendNodeId 42/.test(fcList) && !/File chooser armed/.test(fcList), fcList);
check('axFileChooser list flags stale', /STALE: page navigated/.test(fcList), fcList);
check('axFileChooser list hints the answer call', /answer with axFileChooser/.test(fcList), fcList);
check('axFileChooser answer', /Answered the open file chooser \(selectSingle\) with a\.txt/.test(fcAns), fcAns);
check('axFileChooser clear', /interception cleared on tab #12/.test(fcClear), fcClear);
check('axFileChooser empty hints arming', /\(no file chooser open\)/.test(fcNone) && /action:"arm"/.test(fcNone), fcNone);
check('axFileChooser unknown sub-action falls back to JSON', /^\{/.test(fmt('axFileChooser', { nonsense: true })));

const so = fmt('axSelectOption', { selected: true, elementIndex: 7, role: 'combobox', option: { index: 1, label: 'Banana', value: 'b', selectValue: 'b', multiple: false, selectedCount: 1 } });
check('axSelectOption reports option + control value', /Selected option #1 "Banana" \(value=b\) on AX element #7/.test(so) && /control value: b/.test(so), so);
check('axSelectOption multi feedback', /multi-select, 2 now selected/.test(
  fmt('axSelectOption', { selected: true, elementIndex: 3, option: { index: 0, label: 'X', value: 'x', multiple: true, selectedCount: 2 } })));
const soAria = fmt('axSelectOption', { selected: true, aria: true, elementIndex: 9, role: 'option', at: { x: 10, y: 20 }, note: 'Clicked the ARIA option itself (trusted click).' });
check('axSelectOption ARIA click path', /Clicked ARIA option at \(10,20\)/.test(soAria) && /only respond to real clicks/.test(soAria), soAria);

const af = fmt('axAutoFill', {
  filled: 1, total: 3,
  fields: [
    { field: 'Name', ok: true, value: 'Jordan', tag: 'input#t1', readback: { kind: 'input', value: 'Jordan' } },
    { field: 'Fruit', ok: false, error: 'Select option not found. Available options: 0:"Apple"', tag: 'select#s1' },
    { field: 'Ghost', ok: false, error: 'no control found for this label' },
  ],
  skipped: ['Maybe'],
});
check('axAutoFill summary counts', /^Autofill: 1 of 3 field\(s\) set/.test(af), af);
check('axAutoFill shows the win with readback', /ok   Name \[input#t1\] = "Jordan" → now "Jordan"/.test(af), af);
check('axAutoFill shows failures', /FAILED Fruit \[select#s1\]: Select option not found/.test(af) && /FAILED Ghost: no control found/.test(af), af);
check('axAutoFill lists skipped optional', /Skipped \(optional, not found\): Maybe/.test(af), af);
check('axAutoFill hints a retry', /Retry the failures individually/.test(af), af);
check('axAutoFill all-good omits the retry hint', !/Retry the failures/.test(fmt('axAutoFill', { filled: 2, total: 2, fields: [{ field: 'a', ok: true, value: 1, tag: 'input#a' }, { field: 'b', ok: true, value: 2, tag: 'input#b' }], skipped: [] })));

check('axSetValue array value joined', /to: X, Z/.test(fmt('axSetValue', { set: true, elementIndex: 2, role: 'combobox', value: ['X', 'Z'] })));
check('axSetValue option feedback appended', /option #1 "Banana" \(value=b\)/.test(
  fmt('axSetValue', { set: true, elementIndex: 2, role: 'combobox', value: 'Banana', option: { index: 1, label: 'Banana', value: 'b', multiple: false, selectedCount: 1 } })));
check('axSetValue multi-select lists every kept option', /2 selected: #0 "X" \(value=x\), #2 "Z" \(value=z\)/.test(
  fmt('axSetValue', { set: true, elementIndex: 2, role: 'listbox', value: ['X', 'Z'],
    option: { kind: 'option', multiple: true, selectedCount: 2, selected: [{ index: 0, label: 'X', value: 'x' }, { index: 2, label: 'Z', value: 'z' }] } })));

const ckHit = fmt('axClick', { clicked: true, elementIndex: 4, role: 'button', x: 10, y: 20, hitTested: true });
const ckForced = fmt('axClick', { clicked: true, elementIndex: 4, role: 'button', x: 10, y: 20, forced: true });
const ckPe = fmt('axClick', { clicked: true, elementIndex: 4, role: 'button', x: 10, y: 20, hitTested: true, pointerEventsNone: true });
check('axClick hit-test confirmation', /\(hit-tested\)/.test(ckHit), ckHit);
check('axClick forced flagged', /forced, hit-test ignored/.test(ckForced), ckForced);
check('axClick pointer-events note', /pointer-events:none, the click landed underneath/.test(ckPe), ckPe);

// axTree with the new filter/truncation meta (gap #20/#21)
const axPlain = fmt('axTree', { tree: '- button "Save"  idx=1', indexed: 1,
  meta: { total: 40, shown: 12, actionable: 4, indexed: 1, dropped: { noise: 28, filtered: 0, depth: 0, limit: 0 }, truncated: false, filter: {}, interestingOnly: false } });
check('axTree plain header counts indexed', /\[1 actionable element\(s\) indexed in this view/.test(axPlain), axPlain);
check('axTree plain does not claim a filter', !/filtered:/.test(axPlain) && !/CUT/.test(axPlain), axPlain);
const axFiltered = fmt('axTree', { tree: '- link "Home"  idx=1', indexed: 2,
  meta: { total: 400, shown: 3, actionable: 2, indexed: 2, dropped: { noise: 0, filtered: 397, depth: 0, limit: 0 }, truncated: false, limit: 900, filter: { role: 'link', name: 'home' }, interestingOnly: false } });
check('axTree filtered shows the filter + scan counts', /\[filtered: role=link, name~"home" — 400 AX node\(s\) scanned, 3 line\(s\) shown\]/.test(axFiltered), axFiltered);
const axCut = fmt('axTree', { tree: 'x', indexed: 5,
  meta: { total: 900, shown: 900, actionable: 5, indexed: 5, dropped: { noise: 0, filtered: 0, depth: 0, limit: 12 }, truncated: true, limit: 900, filter: {}, interestingOnly: false } });
check('axTree truncation warns indices past the cut do not exist', /CUT at 900 lines — indices past the cut do not exist/.test(axCut), axCut);
check('axTree interestingOnly labelled', /\[filtered: interestingOnly/.test(fmt('axTree', { tree: 'x', indexed: 1,
  meta: { total: 9, shown: 4, actionable: 1, indexed: 1, dropped: { noise: 5, filtered: 0, depth: 0, limit: 0 }, truncated: false, filter: {}, interestingOnly: true } })));

// network: the list, a body, a truncated body, binary, HAR, and the empty note
const nl = fmt('network', { requests: [
  { n: 7, id: '1234.5', url: 'http://api/x', method: 'GET', status: 200, type: 'XHR', ms: 42, size: 120, bodyAvailable: true },
  { n: 8, id: '1234.6', url: 'http://api/y', method: 'POST', status: 'failed', type: 'Fetch', bodyAvailable: false, errorText: 'net::ERR_ABORTED' },
], matched: 2, scanned: 40, note: 'Pass bodyOf:"<id>" (or bodyFor:<n>) to network to read a response body.' });
check('network list numbers + ids each request', /#7 GET 200 http:\/\/api\/x \(42ms, 120b\) \[XHR\]\n    id=1234.5/.test(nl), nl);
check('network list flags a failed request', /#8 POST failed http:\/\/api\/y \[Fetch\] ✗ net::ERR_ABORTED/.test(nl), nl);
check('network list flags a missing body', /id=1234\.6 \(no body available\)/.test(nl), nl);
check('network list reports the filter ratio', /2 of 40 captured request\(s\) match the filter/.test(nl), nl);
check('network list ends with the bodyOf hint', /bodyOf:"<id>"/.test(nl), nl);
check('network empty explains when capture starts', /\(no captured requests yet\) Traffic is only captured while the debugger/.test(
  fmt('network', { requests: [], note: 'Traffic is only captured while the debugger is attached, so navigate (or reload) after attaching' })));
const nb = fmt('network', { body: '{"ok":true}', requestId: '1234.5', url: 'http://api/x', status: 200, mimeType: 'application/json', bytes: 11, encoding: 'utf8', totalChars: 11 });
check('network body prints status + url + id', new RegExp('Response body of 200 http://api/x\\n  id=1234\\.5 \\u00b7 application/json \\u00b7 11 bytes on the wire').test(nb), nb);
check('network body shows the payload', /\{"ok":true\}/.test(nb), nb);
check('network truncated body says how to widen', /first 100 of 5000 chars — re-run with a larger maxChars/.test(
  fmt('network', { body: 'x', requestId: 'a', url: 'u', status: 200, encoding: 'utf8', truncated: true, totalChars: 5000, maxChars: 100 })));
check('network binary body is described not dumped', /base64 2048-byte image\/png body \(not decoded into text\)/.test(
  fmt('network', { body: '', requestId: 'a', url: 'logo.png', status: 200, mimeType: 'image/png', encoding: 'base64', binaryNote: 'base64 2048-byte image/png body (not decoded into text)' })));
const nh = fmt('network', { har: { log: { version: '1.2', entries: [{ request: { method: 'GET', url: 'u' }, response: { status: 200 } }] } }, entries: 1 });
check('network HAR notes bodies are omitted', /HAR 1\.2 log for this tab — 1 entry \(bodies omitted; use network\{bodyOf\} per request\)/.test(nh), nh);

// Regression: existing actions still format
check('regression: axClick', /Clicked AX element #4 \(button\) at \(10,20\)/.test(fmt('axClick', { clicked: true, elementIndex: 4, role: 'button', x: 10, y: 20 })));
check('regression: axSetValue plain', /Set AX element #6 \(textbox\) to: hello/.test(fmt('axSetValue', { set: true, elementIndex: 6, role: 'textbox', value: 'hello' })));
check('regression: screenshot passthrough', fmt('screenshot', { data: b64 }) === b64);
check('regression: unknown action falls back to JSON', /"anything"/.test(fmt('whatever', { x: 'anything' })));

// shadow DOM surfacing (#11): a reader who sees a control they cannot find in
// document.querySelectorAll needs to know it lives in a web component.
const ve = fmt('visibleElements', { elements: [
  { tag: 'input', text: '', x: 10, y: 20, width: 120, height: 24 },
  { tag: 'button', text: 'Shadow button', x: 30, y: 40, width: 90, height: 24, shadow: '<yuki-widget>#shadowHost' },
] });
check('visibleElements names the component a shadow element came from', /<button> "Shadow button" @ \(30,40\) 90x24 \[in <yuki-widget>#shadowHost\]/.test(ve), ve);
check('visibleElements leaves light-DOM rows alone', /<input> "" @ \(10,20\) 120x24\n/.test(ve + '\n', ), ve);
const ps = fmt('pageStructure', { title: 'T', url: 'u', readyState: 'complete', linkCount: 3, formCount: 1, captcha: false,
  headings: [{ t: 'h1', text: 'Hi' }], shadowRoots: 3, customElements: ['yuki-widget', 'yuki-nested'] });
check('pageStructure reveals web components', /shadow roots: 3 · custom elements: yuki-widget, yuki-nested/.test(ps), ps);
check('pageStructure omits the shadow clause when there are none', !/shadow roots/.test(
  fmt('pageStructure', { title: 'T', url: 'u', readyState: 'complete', linkCount: 0, formCount: 0, captcha: false, headings: [] })));
const hShadow = fmt('html', { html: '<button>Shadow button</button>', shadow: '<yuki-widget>#shadowHost' });
check('html names the component a deep-query fragment came from', /^From inside <yuki-widget>#shadowHost:\n<button>/.test(hShadow), hShadow);
check('regression: html without a shadow path is unchanged', fmt('html', { html: '<p>x</p>' }) === '<p>x</p>');

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed ? 1 : 0);
