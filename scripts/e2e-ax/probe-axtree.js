// Pre-flight for the e2e suite: render extension/background.js's own captureAxTree
// against the real features.html (via Playwright's CDP session) so the suite's
// expectations about roles, accessible names, option ordinals and indices are
// validated without needing the extension reloaded against the dev server.
//
// Usage: node scripts/e2e-ax/probe-axtree.js [staticPort]
'use strict';
const fs = require('fs');
const path = require('path');
const PW = require('playwright');

const STATIC_PORT = Number(process.argv[2]) || 3999;
const src = fs.readFileSync(path.join(__dirname, '..', '..', 'extension', 'background.js'), 'utf8');

function decl(name) {
  const ci = src.indexOf('const ' + name + ' = ');
  if (ci >= 0) {
    const end = src.indexOf('\n', src.indexOf(';', ci));
    return src.slice(ci, end + 1);
  }
  const fi = src.indexOf('\nfunction ' + name + '(');
  if (fi < 0) throw new Error('decl not found: ' + name);
  let i = src.indexOf('{', fi);
  let depth = 0;
  for (let j = i; j < src.length; j++) {
    if (src[j] === '{') depth++;
    else if (src[j] === '}' && --depth === 0) return src.slice(fi + 1, j + 1);
  }
  throw new Error('unbalanced decl: ' + name);
}

const names = ['AX_ACTIONABLE_ROLES', 'AX_SETTABLE_ROLES', 'truncate', 'axNodeProperty', 'axBoolProperty',
  'axNodeActionable', 'axNodeValueSettable', 'AX_NOISE_ROLES', 'AX_TREE_DEFAULT_LIMIT', 'axIsNoiseRole',
  'axLineBrief', 'axNodeMatchesFilter', 'axUsefulSets', 'captureAxTree'];
let bundle = names.map((n) => decl(n)).join('\n');
bundle += '\nlet axSeq = 0;\nglobalThis.__cap = captureAxTree;';

let cap;
try { cap = new Function(bundle + '\nreturn __cap;')(); }
catch (e) { console.log('BUNDLE PARSE FAILED: ' + e.message); process.exit(1); }

(async () => {
  const browser = await PW.chromium.launch();
  const page = await browser.newPage({ viewport: { width: 1280, height: 900 } });
  await page.goto(`http://127.0.0.1:${STATIC_PORT}/features.html`);
  await page.waitForTimeout(600);
  const cdp = await page.context().newCDPSession(page);
  const tree = await cdp.send('Accessibility.getFullAXTree', {});
  const out = cap(tree.nodes, page.url());
  // Geometry for the hit-test fixtures (viewport-relative, like CDP quads).
  const geo = await page.evaluate(`(function(){
    var g = function(id){ var e = document.getElementById(id); if(!e) return null;
      var r = e.getBoundingClientRect(); var cs = getComputedStyle(e);
      return {id:id,x:Math.round(r.left),y:Math.round(r.top),w:Math.round(r.width),h:Math.round(r.height),pe:cs.pointerEvents,z:cs.zIndex}; };
    return JSON.stringify({vw:innerWidth,vh:innerHeight,free:g('freeBtn'),blocked:g('blockedBtn'),pe:g('peBtn'),overlay:g('hitOverlay'),stage:g('hitStage')});
  })()`);
  console.log('\n=== hit-test geometry ===');
  console.log(geo);
  // Does the AX tree mark the current selection once one is made?
  await page.evaluate(`(function(){var s=document.getElementById('f_fruit');s.options[1].selected=true;
    var m=document.getElementById('f_langs');m.options[0].selected=true;m.options[2].selected=true;})()`);
  const tree2 = await cdp.send('Accessibility.getFullAXTree', {});
  const out2 = cap(tree2.nodes, page.url());
  console.log('\n=== tree after selecting (selected markers) ===');
  out2.tree.split('\n').forEach((l) => { if (/option=|selected|Favourite|Languages/i.test(l)) console.log(l); });
  const props = (n) => (n.properties || []).map((p) => p.name + '=' + (p.value && p.value.value)).join(' ');
  console.log('\n=== settable? (axNodeValueSettable is what axSetValue gates on) ===');
  const byId2 = new Map((tree2.nodes || []).map((n) => [n.nodeId, n]));
  for (const [k, v] of out2.byIndex) {
    if (/combobox|listbox|menu$/.test(v.role)) console.log(k, v.role, JSON.stringify(v.name), 'settable=' + v.isValueSettable);
  }
  console.log('\n=== raw AX nodes after selection (role/name/props) ===');
  console.log('\n=== which DOM node each AX index resolves to (describeNode) ===');
  const want = [24, 25, 26, 27, 28, 29, 30, 35, 39, 40].filter((k) => out2.byIndex.has(k));
  const firstTree = cap(tree.nodes, page.url());
  for (const [k, v] of firstTree.byIndex) {
    if (!/Upload|Choose|Blocked|Free|Pointer|Favourite|Languages|TypeScript|Banana/.test(v.name || '')) continue;
    let d;
    try { d = await cdp.send('DOM.describeNode', { backendNodeId: v.backendNodeId }); } catch (e) { d = null; }
    console.log('idx=' + k, v.role, JSON.stringify(v.name), '->', d && d.node ? d.node.nodeName : '(unresolved)',
      d && d.node ? (d.node.attributes || []).join(' ').slice(0, 60) : '');
  }
  const fileState = await page.evaluate(`(function(){var g=function(id){var e=document.getElementById(id);return e?id+"("+e.type+":"+e.files.length+")":id+"(gone)"};return [g("file1"),g("file2"),g("hiddenFile"),g("f_fruit")+":"+document.getElementById("f_fruit").value,[Array.from(document.getElementById("f_langs").selectedOptions).map(function(o){return o.value;})].join("/")].join("  ")})()`);
  console.log('\n=== DOM state after selecting ===');
  console.log(fileState);
  (tree2.nodes || []).filter((n) => n.role && ['combobox', 'listbox', 'menu', 'menulist', 'menuitem', 'option'].includes(n.role.value))
    .forEach((n) => console.log(n.role.value, JSON.stringify(n.name && n.name.value), '[' + props(n) + ']'));
  const interesting = /Blocked button|Free button|Pointer-events|Favourite fruit|Languages|Apple|Banana|Cherry|TypeScript|Rust|Upload|Choose a file|Full name|Nickname|Notify|file/i;
  console.log('=== lines the e2e suite cares about ===');
  out.tree.split('\n').forEach((l) => { if (interesting.test(l)) console.log(l); });

  console.log('\n=== byIndex records for those lines ===');
  for (const [k, v] of out.byIndex) {
    if (interesting.test(v.name || '') || /option|button/.test(v.role)) {
      console.log(k, JSON.stringify(v));
    }
  }
  console.log('\nindexed total:', out.byIndex.size);
  await browser.close();
})();
