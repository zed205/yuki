// Static wiring check: popup.html ids vs popup.js lookups vs background.js cmds.
'use strict';
const fs = require('fs');
const dir = __dirname;
const html = fs.readFileSync(dir + '/../../extension/popup.html', 'utf8');
const js = fs.readFileSync(dir + '/../../extension/popup.js', 'utf8');
const bg = fs.readFileSync(dir + '/../../extension/background.js', 'utf8');

const htmlIds = [...html.matchAll(/id="([^"]+)"/g)].map((m) => m[1]);
const jsIds = [...js.matchAll(/getElementById\('([^']+)'\)/g)].map((m) => m[1]);
const missing = jsIds.filter((i) => !htmlIds.includes(i));
const unused = htmlIds.filter((i) => !jsIds.includes(i));

console.log('html ids : ' + htmlIds.join(', '));
console.log('js reads : ' + jsIds.join(', '));
console.log(missing.length ? 'MISSING IN HTML -> ' + missing.join(', ') : 'OK: every js id exists in html');
console.log('html ids with no js handler: ' + (unused.join(', ') || '(none)'));

const sent = [...js.matchAll(/cmd: '([A-Za-z]+)'/g)].map((m) => m[1]);
const handled = [...bg.matchAll(/msg\.cmd === '([A-Za-z]+)'/g)].map((m) => m[1]);
const unhandled = sent.filter((c) => !handled.includes(c));
console.log('popup sends : ' + sent.join(', '));
console.log('worker handles: ' + handled.join(', '));
console.log(unhandled.length ? 'UNHANDLED -> ' + unhandled.join(', ') : 'OK: every popup cmd is handled by the worker');

// icon files referenced by CONFIG must exist on disk
const iconRefs = [...bg.matchAll(/'(icons\/[^']+)'/g)].map((m) => m[1]);
const absent = iconRefs.filter((r) => !fs.existsSync(dir + '/../../extension/' + r));
console.log('icon files referenced: ' + iconRefs.length + (absent.length ? ' MISSING -> ' + absent.join(', ') : ' all present'));
