// Cross-checks the three places the ext_browser vocabulary has to agree:
//   1. src/server/tools.ts        - the enum the model is allowed to call
//   2. extension/background.js    - the switch that actually implements it
//   3. src/server/browser-ext.ts  - the formatter that renders the result
// A name in the enum but not the dispatch is a tool the model can call and the
// extension will reject; a result with no formatter case falls back to raw JSON.
//
// Usage: node scripts/e2e-ax/check-method-parity.js
'use strict';
const fs = require('fs');
const path = require('path');
const root = path.join(__dirname, '..', '..');
const read = (p) => fs.readFileSync(path.join(root, p), 'utf8');

const tools = read('src/server/tools.ts');
const bg = read('extension/background.js');
const svc = read('src/server/browser-ext.ts');
const ALL = (re, s) => Array.from(s.matchAll(re), (m) => m[1]);

function enumNames() {
  const i = tools.indexOf("name: 'ext_browser'");
  if (i < 0) throw new Error('ext_browser tool not found');
  // The enum lives *after* `parameters:` (the description precedes it), so
  // slice forward from there rather than up to it.
  const p = tools.indexOf('parameters:', i);
  const seg = tools.slice(p, p + 6000);
  const arr = /enum:\s*\[([\s\S]*?)\]/.exec(seg);
  return arr ? ALL(/'([a-zA-Z]+)'/g, arr[1]) : [];
}
function dispatchCases() {
  const i = bg.indexOf('async function dispatch(');
  if (i < 0) throw new Error('dispatch() not found in background.js');
  return ALL(/case '([a-zA-ZA-Za-z_]+)'/g, bg.slice(i));
}
function formatterCases() {
  const i = svc.indexOf('formatResult');
  return ALL(/case '([a-zA-Z_]+)'/g, svc.slice(i));
}

const enums = enumNames();
const impl = new Set(dispatchCases());
const fmt = new Set(formatterCases());
let fail = 0;
const bad = (m) => { console.log('  \u2717 ' + m); fail++; };
const ok = (m) => console.log('  \u2713 ' + m);

console.log(`counts: enum=${enums.length} dispatch=${impl.size} formatter=${fmt.size}`);

const missingImpl = enums.filter((n) => !impl.has(n));
if (missingImpl.length) bad('enum names the extension cannot handle: ' + missingImpl.join(', '));
else ok('every enum name is implemented by the extension');

// Only insist on a formatter case for the actions with a rich payload; anything
// else may legitimately fall back to JSON. axScreenshot is excluded because it
// returns raw base64 ahead of the switch (agent.ts wraps it as an image).
const EXPECT_FORMATTED = ['axUploadFiles', 'axFileChooser', 'axAutoFill', 'axSelectOption', 'axSetValue', 'axClick',
  'axTree', 'dialogList', 'handleDialog', 'waitFor', 'nameSession', 'setViewport', 'readPage',
  'network', 'pageStructure', 'visibleElements'];
const unformatted = EXPECT_FORMATTED.filter((n) => !fmt.has(n));
if (unformatted.length) bad('expected formatter cases missing: ' + unformatted.join(', '));
else ok('every rich action has a formatter case');

const internalOnly = new Set(['hello']);
const hidden = [...impl].filter((n) => !enums.includes(n) && !internalOnly.has(n));
if (hidden.length) console.log('  · implemented but not in the enum: ' + hidden.join(', '));

for (const n of ['axUploadFiles', 'axFileChooser', 'axAutoFill', 'axSelectOption']) {
  const parts = [enums.includes(n) ? 'enum' : null, impl.has(n) ? 'dispatch' : null, fmt.has(n) ? 'formatter' : null]
    .filter(Boolean);
  if (parts.length === 3) ok(`${n} wired end-to-end (${parts.join(' + ')})`);
  else bad(`${n} only wired in: ${parts.join(', ') || 'nothing'}`);
}

// PROTOCOL.md is the contract the extension is written against; a name the model
// can call that the protocol never mentions is documentation drift waiting to
// bite whoever edits background.js next.
const proto = read('extension/PROTOCOL.md');
const undocumented = enums.filter((n) => !new RegExp('`' + n + '`').test(proto));
if (undocumented.length) bad('in the enum but absent from PROTOCOL.md: ' + undocumented.join(', '));
else ok('every enum name is documented in PROTOCOL.md');

// ---- extension version: manifest vs CONFIG ---------------------------------
// background.js reports CONFIG.version to the server and the popup, while Chrome
// shows the manifest version. They drift silently otherwise, and the manifest
// number is the only way to confirm the unpacked extension actually reloaded
// after a deploy - a stale extension is otherwise invisible, since the socket
// still connects and older actions still work.
const manifestVer = (JSON.parse(read('extension/manifest.json')).version || '').trim();
// Scoped to the CONFIG block on purpose: buildHar also writes a literal
// `version: '1.2'` (the HAR spec version), which an unanchored search would
// happily pick up instead of the extension's own version.
const cfgBlock = (/const CONFIG\s*=\s*\{[\s\S]*?\n\};/.exec(bg) || [''])[0];
const configVer = ((/\bversion:\s*'([^']+)'/.exec(cfgBlock) || [])[1] || '').trim();
if (!manifestVer || !configVer) bad('could not read an extension version (manifest: ' + (manifestVer || 'none') + ', CONFIG: ' + (configVer || 'none') + ')');
else if (manifestVer !== configVer) bad('extension version mismatch: manifest.json says ' + manifestVer + ' but CONFIG in background.js says ' + configVer);
else ok('manifest.json and CONFIG agree on the extension version (' + manifestVer + ')');

console.log(`\n${fail ? fail + ' FAILED' : 'OK'}`);
process.exit(fail ? 1 : 0);
