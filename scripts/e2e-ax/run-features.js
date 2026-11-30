// E2E driver for the #8/#9 extension features (dialogs, waits, viewport,
// element screenshot, reading mode, session tab groups).
//
// Drives the DEV server (default port 3211) through POST /api/browser-ext/cmd,
// which relays a raw command to the connected extension and returns structured
// JSON. Requires: dev server up, static server on 3999, extension reloaded and
// pointed at the dev port.
//
// Usage: node scripts/e2e-ax/run-features.js [port] [staticPort]

'use strict';

const PORT = Number(process.argv[2]) || 3211;
const STATIC_PORT = Number(process.argv[3]) || 3999;
// Optional 4th arg: pin the suite to ONE connected browser. The server rejects
// ambiguous commands when several extensions are connected (e.g. your real
// browser is pointed at dev while the e2e browser is too), so the live runner
// passes the id of the browser IT launched. Omit when only one client exists.
const BROWSER_ID = process.argv[4] || null;
const BASE = `http://127.0.0.1:${PORT}`;
const PAGE = `http://127.0.0.1:${STATIC_PORT}/features.html`;

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let passed = 0;
let failed = 0;
const failures = [];

function check(name, cond, detail) {
  if (cond) { passed++; console.log(`  \u2713 ${name}`); }
  else { failed++; failures.push(name + (detail ? ` — ${detail}` : '')); console.log(`  \u2717 ${name}${detail ? ' — ' + detail : ''}`); }
}

async function cmd(method, params) {
  const body = { method, params: params || {} };
  if (BROWSER_ID) body.browserId = BROWSER_ID;
  const res = await fetch(`${BASE}/api/browser-ext/cmd`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(`${method}: ${json.error}`);
  return json.result;
}

/** Like cmd() but returns { ok, result | error } instead of throwing. */
async function tryCmd(method, params) {
  try { return { ok: true, result: await cmd(method, params) }; }
  catch (e) { return { ok: false, error: e.message }; }
}

function pngSize(b64) {
  const buf = Buffer.from(b64, 'base64');
  if (buf.length < 24 || buf.readUInt32BE(0) !== 0x89504e47) return null;
  return { width: buf.readUInt32BE(16), height: buf.readUInt32BE(20), bytes: buf.length };
}

/** Minimal PNG decoder (8-bit RGB/RGBA, all filters) so tests can inspect pixels. */
function pngDecode(b64) {
  const zlib = require('zlib');
  const buf = Buffer.from(b64, 'base64');
  let o = 8, w = 0, h = 0, color = 0;
  const idat = [];
  while (o < buf.length) {
    const len = buf.readUInt32BE(o), type = buf.toString('ascii', o + 4, o + 8);
    const data = buf.slice(o + 8, o + 8 + len);
    if (type === 'IHDR') { w = data.readUInt32BE(0); h = data.readUInt32BE(4); color = data[9]; }
    else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    o += 12 + len;
  }
  const ch = color === 6 ? 4 : color === 2 ? 3 : 1;
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const stride = w * ch;
  const out = Buffer.alloc(h * stride);
  let pos = 0;
  for (let y = 0; y < h; y++) {
    const f = raw[pos++];
    const line = raw.slice(pos, pos + stride); pos += stride;
    const prev = y > 0 ? out.slice((y - 1) * stride, y * stride) : Buffer.alloc(stride);
    const cur = out.slice(y * stride, (y + 1) * stride);
    for (let x = 0; x < stride; x++) {
      const a = x >= ch ? cur[x - ch] : 0, b = prev[x], c = x >= ch ? prev[x - ch] : 0;
      let v = line[x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) {
        const p = a + b - c, pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v += (pa <= pb && pa <= pc) ? a : (pb <= pc ? b : c);
      }
      cur[x] = v & 0xff;
    }
  }
  return { w, h, ch, data: out };
}

/** Colour at (x,y) of a decoded image. */
function pngAt(img, x, y) {
  const i = (y * img.w + x) * img.ch;
  return [img.data[i], img.data[i + 1], img.data[i + 2]];
}

/** Fraction of non-white pixels in a horizontal band. */
function inkRatio(img, y0, y1) {
  let ink = 0, total = 0;
  for (let y = Math.max(0, y0); y < Math.min(y1, img.h); y++) {
    for (let x = 0; x < img.w; x += 3) {
      const [r, g, b] = pngAt(img, x, y);
      total++;
      if (r < 250 || g < 250 || b < 250) ink++;
    }
  }
  return total ? ink / total : 0;
}

(async () => {
  console.log(`\nE2E #8/#9 against ${BASE} (page ${PAGE})\n`);
  const created = [];

  try {
    // ---------------------------------------------------------------- setup
    const status = await cmd('status', {});
    check('status reachable, extension connected', status && status.connected === true);
    check('status exposes session field', 'session' in status);

    const tab = await cmd('createTab', { url: PAGE, active: false });
    created.push(tab.tabId);
    check('createTab returns tabId', typeof tab.tabId === 'number', JSON.stringify(tab));
    await sleep(1200);
    await cmd('attach', { tabId: tab.tabId });
    const tabId = tab.tabId;

    // ------------------------------------------------------------- waitFor
    console.log('\nwaitFor');
    const w1 = await cmd('waitFor', { tabId, condition: 'load', timeoutMs: 8000 });
    check('waitFor load', w1.ok === true, JSON.stringify(w1));

    const w2 = await cmd('waitFor', { tabId, condition: 'element', selector: '#delayed', timeoutMs: 6000 });
    check('waitFor element #delayed (appears after 1.2s)', w2.ok === true, JSON.stringify(w2));

    // Real timing test: the element does not exist yet, so the poll must block.
    await cmd('eval', {
      tabId,
      script: 'setTimeout(function(){ var d = document.createElement("div"); d.id = "timed"; d.textContent = "timed"; document.body.appendChild(d); }, 900); "scheduled"',
    });
    const w2b = await cmd('waitFor', { tabId, condition: 'element', selector: '#timed', timeoutMs: 6000 });
    check('waitFor element polls until it appears (>=400ms)', w2b.ok === true && w2b.waitedMs >= 400, JSON.stringify(w2b));

    const w3 = await cmd('waitFor', { tabId, condition: 'text', text: 'late text arrived', timeoutMs: 6000 });
    check('waitFor text (case-insensitive)', w3.ok === true, JSON.stringify(w3));

    const w4 = await cmd('waitFor', { tabId, condition: 'element', selector: '#article', state: 'visible', timeoutMs: 2000 });
    check('waitFor element visible', w4.ok === true, JSON.stringify(w4));

    const w5 = await cmd('waitFor', { tabId, condition: 'element', selector: '#nope', state: 'detached', timeoutMs: 2000 });
    check('waitFor element detached (absent = satisfied)', w5.ok === true, JSON.stringify(w5));

    const w6 = await cmd('waitFor', { tabId, condition: 'url', url: 'features.html', timeoutMs: 2000 });
    check('waitFor url substring', w6.ok === true, JSON.stringify(w6));

    const w7 = await cmd('waitFor', { tabId, condition: 'url', url: '^http://127\\.0\\.0\\.1:\\d+/features\\.html$', regex: true, timeoutMs: 2000 });
    check('waitFor url regex', w7.ok === true, JSON.stringify(w7));

    const w8 = await cmd('waitFor', { tabId, condition: 'networkIdle', timeoutMs: 8000, idleMs: 300 });
    check('waitFor networkIdle', w8.ok === true, JSON.stringify(w8));

    const w9 = await tryCmd('waitFor', { tabId, condition: 'element', selector: '#never', timeoutMs: 700 });
    check('waitFor times out with a clear error', w9.ok === false && /timed out/i.test(w9.error || ''), w9.error);

    const w10 = await tryCmd('waitFor', { tabId, condition: 'bogus', timeoutMs: 500 });
    check('waitFor rejects unknown condition', w10.ok === false && /unknown waitfor condition/i.test(w10.error || ''), w10.error);

    // -------------------------------------------------------------- dialogs
    console.log('\ndialogs');
    // Chrome suppresses JS dialogs in background tabs, so bring the tab forward
    // first (a real agent hits dialogs on the tab the user is looking at).
    await cmd('focusTab', { tabId });
    await sleep(700);
    const vis = await cmd('eval', { tabId, script: 'document.visibilityState' });
    console.log(`  · tab visibility during dialog tests: ${vis.value}`);

    const d0 = await cmd('dialogList', { tabId });
    check('dialogList empty before any dialog', Array.isArray(d0.open) && d0.open.length === 0, JSON.stringify(d0));

    await cmd('eval', { tabId, script: 'window.scheduleAlert("Hello alert", 250)' });
    await sleep(800);
    const d1 = await cmd('dialogList', { tabId });
    check('alert captured', d1.open.length === 1 && d1.open[0].type === 'alert' && d1.open[0].message === 'Hello alert', JSON.stringify(d1));

    const wBlocked = await tryCmd('waitFor', { tabId, condition: 'element', selector: '#article', timeoutMs: 1000 });
    check('waitFor fails fast while a dialog blocks the page', wBlocked.ok === false && /dialog/i.test(wBlocked.error || ''), wBlocked.error);

    const h1 = await cmd('handleDialog', { tabId, action: 'accept' });
    check('handleDialog accept alert', h1.handled === true && h1.type === 'alert', JSON.stringify(h1));

    const d2 = await cmd('dialogList', { tabId });
    check('dialogList empty after handling', d2.open.length === 0 && d2.recent.length >= 1, JSON.stringify(d2));

    const hNo = await tryCmd('handleDialog', { tabId, action: 'accept' });
    check('handleDialog without a dialog errors clearly', hNo.ok === false && /no dialog is open/i.test(hNo.error || ''), hNo.error);

    await cmd('eval', { tabId, script: 'window.scheduleConfirm("Delete everything?", 250)' });
    await sleep(800);
    const d3 = await cmd('dialogList', { tabId });
    check('confirm captured', d3.open.length === 1 && d3.open[0].type === 'confirm', JSON.stringify(d3));
    await cmd('handleDialog', { tabId, action: 'dismiss' });
    const confirmRes = await cmd('eval', { tabId, script: 'window.__results.confirm' });
    check('confirm dismissed -> false', confirmRes.value === false, JSON.stringify(confirmRes));

    await cmd('eval', { tabId, script: 'window.schedulePrompt("Your name?", "default-name", 250)' });
    await sleep(800);
    const d4 = await cmd('dialogList', { tabId });
    check('prompt captured with defaultPrompt', d4.open.length === 1 && d4.open[0].type === 'prompt' && d4.open[0].defaultPrompt === 'default-name', JSON.stringify(d4));
    const h2 = await cmd('handleDialog', { tabId, action: 'accept', promptText: 'Yuki' });
    check('handleDialog accept prompt with text', h2.handled === true && h2.promptText === 'Yuki', JSON.stringify(h2));
    const promptRes = await cmd('eval', { tabId, script: 'window.__results.prompt' });
    check('prompt returned the typed text', promptRes.value === 'Yuki', JSON.stringify(promptRes));

    await cmd('eval', { tabId, script: 'window.scheduleAlert("Wait for me", 400)' });
    const wDialog = await cmd('waitFor', { tabId, condition: 'dialog', timeoutMs: 5000 });
    check('waitFor dialog', wDialog.ok === true, JSON.stringify(wDialog));
    await cmd('handleDialog', { tabId, action: 'dismiss' });

    // ------------------------------------------------------------ viewport
    console.log('\nsetViewport');
    const base = await cmd('eval', { tabId, script: 'window.innerWidth + "x" + window.innerHeight' });
    const baseSize = String(base.value);
    const v1 = await cmd('setViewport', { tabId, width: 900, height: 600 });
    check('setViewport 900x600', v1.viewport && v1.viewport.width === 900 && v1.viewport.height === 600, JSON.stringify(v1));
    const inner = await cmd('eval', { tabId, script: 'window.innerWidth + "x" + window.innerHeight' });
    check('page sees exactly the emulated viewport (DPR-compensated)', /^900x600$/.test(String(inner.value)), `${inner.value} (requested 900x600)`);
    const v2 = await cmd('setViewport', { tabId, width: 390, height: 844, mobile: true, deviceScaleFactor: 3 });
    check('setViewport mobile', v2.viewport && v2.viewport.mobile === true && v2.viewport.deviceScaleFactor === 3, JSON.stringify(v2));
    const inner2 = await cmd('eval', { tabId, script: 'window.innerWidth + "x" + window.innerHeight' });
    check('page sees exactly the mobile viewport', /^390x844$/.test(String(inner2.value)), `${inner2.value} (requested 390x844)`);
    const v3 = await cmd('setViewport', { tabId, reset: true });
    check('setViewport reset', v3.reset === true, JSON.stringify(v3));
    const inner3 = await cmd('eval', { tabId, script: 'window.innerWidth + "x" + window.innerHeight' });
    check('reset restores the original viewport', String(inner3.value) === baseSize, `${inner3.value} (was ${baseSize})`);
    const vBad = await tryCmd('setViewport', { tabId, width: 0, height: 0 });
    check('setViewport rejects zero size', vBad.ok === false, vBad.error);

    // ------------------------------------------------- element screenshot
    console.log('\naxScreenshot');
    const tree = await cmd('axTree', { tabId });
    const deepMatch = /idx=(\d+)/g;
    const idxs = [];
    let m;
    while ((m = deepMatch.exec(tree.tree))) idxs.push(Number(m[1]));
    check('axTree indexed elements', idxs.length > 0, String(idxs.length));

    const shotSel = await cmd('axScreenshot', { tabId, selector: '#deepBtn' });
    const sizeSel = pngSize(shotSel.data || '');
    const dpr = shotSel.dpr || 1;
    check('axScreenshot by selector returns PNG', !!sizeSel, JSON.stringify({ label: shotSel.label }));
    check('axScreenshot clip matches element size (240x60 ±2)', !!shotSel.clip && Math.abs(shotSel.clip.width - 240) <= 2 && Math.abs(shotSel.clip.height - 60) <= 2, JSON.stringify(shotSel.clip));
    check('axScreenshot image is clip x devicePixelRatio', !!sizeSel && Math.abs(sizeSel.width - Math.round(240 * dpr)) <= 2 && Math.abs(sizeSel.height - Math.round(60 * dpr)) <= 2, `${JSON.stringify(sizeSel)} dpr=${dpr}`);
    check('axScreenshot not clipped', shotSel.clipped === false, JSON.stringify(shotSel.clip));
    check('axScreenshot captured real pixels (not a blank fill)', !!sizeSel && sizeSel.bytes > 1200, JSON.stringify(sizeSel));

    // The clip must agree with the element's viewport-relative rect (CDP clip
    // is measured from the viewport origin, not the document).
    const rect = await cmd('eval', {
      tabId,
      script: '(function(){ var el = document.getElementById("deepBtn"); el.scrollIntoView({block:"center"}); var r = el.getBoundingClientRect(); return { x: Math.round(r.left), y: Math.round(r.top), w: Math.round(r.width), h: Math.round(r.height), scrollY: Math.round(window.scrollY) }; })()',
    });
    const rv = rect.value || {};
    check('axScreenshot clip matches the viewport rect', Math.abs((shotSel.clip?.x ?? -1) - rv.x) <= 2 && Math.abs((shotSel.clip?.y ?? -1) - rv.y) <= 2, `${JSON.stringify(shotSel.clip)} vs ${JSON.stringify(rv)}`);
    check('axScreenshot scrolled the element into view (page was below the fold)', rv.scrollY > 600, JSON.stringify(rv));

    // AX-index variant must agree with the selector variant.
    const tree2 = await cmd('axTree', { tabId });
    const mBtn = /button "Deep button below the fold"[^\n]*idx=(\d+)/.exec(tree2.tree);
    check('axTree exposes the deep button with an index', !!mBtn, mBtn ? mBtn[0] : 'not found');
    if (mBtn) {
      const shotIdx = await cmd('axScreenshot', { tabId, elementIndex: Number(mBtn[1]) });
      const sizeIdx = pngSize(shotIdx.data || '');
      check('axScreenshot by AX index matches the selector shot', !!shotIdx.clip && shotIdx.clip.width === shotSel.clip.width && shotIdx.clip.height === shotSel.clip.height, JSON.stringify(shotIdx.clip));
      check('axScreenshot by AX index has content', !!sizeIdx && sizeIdx.bytes > 1200, JSON.stringify(sizeIdx));
    }

    const shotPad = await cmd('axScreenshot', { tabId, selector: '#deepBtn', padding: 10 });
    const sizePad = pngSize(shotPad.data || '');
    check('axScreenshot padding grows the clip', !!shotPad.clip && Math.abs(shotPad.clip.width - 260) <= 2 && Math.abs(shotPad.clip.height - 80) <= 2, JSON.stringify(shotPad.clip));
    check('axScreenshot padded image has content', !!sizePad && sizePad.bytes > 1200, JSON.stringify(sizePad));

    const badShot = await tryCmd('axScreenshot', { tabId });
    check('axScreenshot without a target errors', badShot.ok === false && /elementindex|selector/i.test(badShot.error || ''), badShot.error);

    // ------------------------------------------- full page + tall stitching
    console.log('\nfullPage + tall element (stitched)');
    const scrollBefore = await cmd('eval', { tabId, script: 'Math.round(window.scrollY)' });
    const full = await cmd('screenshot', { tabId, fullPage: true });
    const fullImg = pngDecode(full.data);
    const pageH = await cmd('eval', { tabId, script: 'document.documentElement.scrollHeight' });
    const cssH = Number(pageH.value);
    check('fullPage returns a tall image', fullImg.h > 2000, JSON.stringify({ w: fullImg.w, h: fullImg.h, slices: full.slices }));
    check('fullPage height matches the page', Math.abs(fullImg.h - Math.round(cssH * (full.scale || 1))) <= 4, `${fullImg.h} vs ${cssH}*${full.scale}`);
    // The button (240 CSS px wide) sits well below the first viewport and must be
    // painted: expect roughly buttonWidth / imageWidth of ink across its rows.
    const btnDoc = await cmd('eval', {
      tabId,
      script: '(function(){ var r = document.getElementById("deepBtn").getBoundingClientRect(); return Math.round(r.top + window.scrollY) + "x" + Math.round(r.height) + "x" + Math.round(r.width); })()',
    });
    const [btnY, btnH, btnW] = String(btnDoc.value).split('x').map(Number);
    const scale = full.scale || 1;
    const bandInk = inkRatio(fullImg, Math.round(btnY * scale), Math.round((btnY + btnH) * scale));
    const expectedInk = (btnW * scale) / fullImg.w;
    check('fullPage painted content below the first viewport', bandInk > expectedInk * 0.6, `button css y=${btnY} ink=${bandInk.toFixed(3)} (expected ~${expectedInk.toFixed(3)})`);
    check('fullPage painted the bottom of the page', inkRatio(fullImg, fullImg.h - 120, fullImg.h - 1) > 0.001, 'ink=' + inkRatio(fullImg, fullImg.h - 120, fullImg.h - 1).toFixed(4));
    const scrollAfter = await cmd('eval', { tabId, script: 'Math.round(window.scrollY)' });
    check('fullPage restores the scroll position', Math.abs(Number(scrollAfter.value) - Number(scrollBefore.value)) <= 2, `${scrollBefore.value} -> ${scrollAfter.value}`);

    // A fixed banner must not repeat down the stitched image.
    let magentaMax = -1;
    for (let y = 0; y < fullImg.h; y++) {
      const [r, g, b] = pngAt(fullImg, Math.round(fullImg.w / 2), y);
      if (r > 200 && g < 90 && b > 200) magentaMax = y;
    }
    check('fixed banner appears once (not repeated per slice)', magentaMax >= 0 && magentaMax < 120, `last magenta row=${magentaMax}`);
    check('fullPage reports the hidden fixed elements', (full.fixedHidden || 0) >= 1, 'fixedHidden=' + full.fixedHidden);

    const tall = await cmd('axScreenshot', { tabId, selector: '#tall' });
    const tallImg = pngDecode(tall.data);
    const tallDpr = tall.dpr || 1;
    check('tall element uses the stitched path', tall.stitched === true, JSON.stringify({ stitched: tall.stitched, clipped: tall.clipped }));
    check('tall element image is the full element height', Math.abs(tallImg.h - Math.round(1500 * tallDpr)) <= 4, `${tallImg.h} vs ${Math.round(1500 * tallDpr)}`);
    const topPx = pngAt(tallImg, Math.round(tallImg.w / 2), 12);
    const botPx = pngAt(tallImg, Math.round(tallImg.w / 2), tallImg.h - 12);
    check('tall element top marker is green', topPx[1] > 120 && topPx[0] < 80, JSON.stringify(topPx));
    check('tall element bottom marker is red', botPx[0] > 120 && botPx[1] < 80, JSON.stringify(botPx));

    // --------------------------------------------------------- reading mode
    console.log('\nreadPage');
    const rd = await cmd('readPage', { tabId });
    const md = String(rd.markdown || '');
    check('readPage returns markdown', md.length > 100, `${rd.chars} chars`);
    check('readPage has the title heading', /# Reading Test/.test(md), md.slice(0, 80));
    check('readPage keeps bold/emphasis inline', /\*\*first\*\*/.test(md) && /\*emphasis\*/.test(md));
    check('readPage preserves spacing around inline tags', /This is the \*\*first\*\* paragraph/.test(md), md.split('\n').find((l) => l.includes('first')));
    check('readPage keeps text in a bare div', /Bare text inside a plain div/.test(md));
    check('readPage converts links', /\[useful link\]\(https:\/\/example\.com\/docs\)/.test(md));
    check('readPage renders bullets', /- bullet one/.test(md) && /- bullet two/.test(md));
    check('readPage renders nested bullets', /\n {2}- nested bullet/.test(md));
    check('readPage renders ordered lists', /1\. first numbered/.test(md));
    check('readPage renders tables', /\| col a \| col b \|/.test(md) && /\| --- \| --- \|/.test(md));
    check('readPage renders code fences', /```[\s\S]*const x = 42;/.test(md));
    check('readPage renders blockquotes', /> Quoted wisdom\./.test(md));
    check('readPage strips nav/aside/footer boilerplate', !/BOILERPLATE/.test(md), md.match(/.*BOILERPLATE.*/)?.[0]);
    const rdBody = await cmd('readPage', { tabId, selector: 'body' });
    check('readPage selector=body still strips boilerplate', !/BOILERPLATE/.test(String(rdBody.markdown || '')), String(rdBody.markdown || '').match(/.*BOILERPLATE.*/)?.[0]);
    check('readPage selector=body keeps the article', /# Reading Test/.test(String(rdBody.markdown || '')));
    const rdSel = await cmd('readPage', { tabId, selector: '#article', maxChars: 60 });
    check('readPage clamps maxChars to a 500-char floor', rdSel.chars <= 500 && rdSel.truncated === false, JSON.stringify({ chars: rdSel.chars, truncated: rdSel.truncated }));

    // ---------------------------------------------------- click hit-testing (#10)
    // The page keeps a log of which element actually received each trusted click,
    // so "we clicked" and "the right element was clicked" are separate assertions.
    console.log('\naxClick hit-test / actionability');
    const clicksOf = async () => {
      const r = await cmd('eval', { tabId, script: 'JSON.stringify(window.__clicks)' });
      return JSON.parse(String(r.value || '[]'));
    };
    // Which element actually *received* the event, not just which handler ran.
    const targetsOf = async () => {
      const r = await cmd('eval', { tabId, script: 'JSON.stringify(window.__targets)' });
      return JSON.parse(String(r.value || '[]'));
    };
    const boxOf = async (sel) => {
      const r = await cmd('eval', {
        tabId,
        script: `JSON.stringify((function(){var r=document.querySelector(${JSON.stringify(sel)}).getBoundingClientRect();return {x:r.left,y:r.top,w:r.width,h:r.height,vw:window.innerWidth,vh:window.innerHeight};})())`,
      });
      return JSON.parse(String(r.value || '{}'));
    };
    let treeHit = await cmd('axTree', { tabId });
    // Match on the accessible name rather than the role: Chrome's role/name
    // spellings for native widgets vary, and a fixture tweak should not
    // silently break the suite.
    const idxNamed = (tree, label) => {
      const line = String(tree.tree || '').split('\n').find((l) => l.includes(label) && /idx=\d+/.test(l));
      if (!line) return null;
      const m = /idx=(\d+)/.exec(line);
      return m ? Number(m[1]) : null;
    };
    const idxBlocked = idxNamed(treeHit, 'Blocked button');
    const idxFree = idxNamed(treeHit, 'Free button');
    const idxPe = idxNamed(treeHit, 'Pointer-events none');
    check('axTree indexes the three click targets', idxBlocked != null && idxFree != null && idxPe != null, JSON.stringify({ idxBlocked, idxFree, idxPe }));

    const blockedBefore = await clicksOf();
    const cBad = await tryCmd('axClick', { tabId, elementIndex: idxBlocked });
    const blockedAfter = await clicksOf();
    check('obscured button refuses to click', cBad.ok === false, JSON.stringify(cBad.error || ''));
    check('refusal names the covering element', /covered by/i.test(cBad.error || ''), cBad.error);
    check('refusal tells the model what to do next', /force:true/i.test(cBad.error || ''), cBad.error);
    check('a refused click reaches nothing', blockedAfter.length === blockedBefore.length, JSON.stringify({ before: blockedBefore, after: blockedAfter }));

    // force:true must click the *point* even though the overlay owns it, which
    // is how the model escapes a false negative without guessing coordinates.
    const cForced = await cmd('axClick', { tabId, elementIndex: idxBlocked, force: true });
    const tForced = await targetsOf();
    check('axClick force:true reports forced', cForced.clicked === true && cForced.forced === true, JSON.stringify(cForced));
    check('forced click reaches the overlay, not the button', tForced[tForced.length - 1] === 'hitOverlay', JSON.stringify(tForced));

    // The overlay's z-index only covers the top 150px of the stage; #freeBtn
    // sits clear of it, so this must succeed and hit-test itself.
    const cFree = await cmd('axClick', { tabId, elementIndex: idxFree });
    const tFree = await targetsOf();
    const boxFree = await boxOf('#freeBtn');
    check('unobstructed click succeeds', cFree.clicked === true, JSON.stringify(cFree));
    check('unobstructed click is hit-tested', cFree.hitTested === true && cFree.attempts >= 1 && cFree.attempts <= 3, JSON.stringify(cFree));
    check('hit-tested click hits the button itself', tFree[tFree.length - 1] === 'freeBtn', JSON.stringify(tFree));
    check('click point is inside the button box', cFree.x >= boxFree.x && cFree.x <= boxFree.x + boxFree.w && cFree.y >= boxFree.y && cFree.y <= boxFree.y + boxFree.h, JSON.stringify({ at: { x: cFree.x, y: cFree.y }, box: boxFree }));
    check('click point is inside the viewport', cFree.x >= 0 && cFree.y >= 0 && cFree.x <= boxFree.vw && cFree.y <= boxFree.vh, JSON.stringify({ at: { x: cFree.x, y: cFree.y }, vw: boxFree.vw, vh: boxFree.vh }));
    const cFreeAgain = await cmd('axClick', { tabId, elementIndex: idxFree, attempts: 99 });
    check('axClick clamps a runaway attempts value', cFreeAgain.attempts === 5, JSON.stringify({ attempts: cFreeAgain.attempts }));
    const cPe = await cmd('axClick', { tabId, elementIndex: idxPe });
    const tPe = await targetsOf();
    check('pointer-events:none click is flagged, not refused', cPe.clicked === true && cPe.pointerEventsNone === true, JSON.stringify(cPe));
    check('pointer-events:none click reaches the element underneath', tPe[tPe.length - 1] !== 'peBtn' && tPe[tPe.length - 1] === 'hitStage', JSON.stringify(tPe));
    const cGone = await tryCmd('axClick', { tabId, elementIndex: 99999 });
    check('stale AX index errors with guidance', cGone.ok === false && /index/i.test(cGone.error || ''), cGone.error);

    // ---------------------------------------------------- select / options (#11)
    console.log('\naxSelectOption / multi-select');
    const selectState = async () => {
      const r = await cmd('eval', {
        tabId,
        script: 'JSON.stringify((function(){var s=document.getElementById("f_fruit"),m=document.getElementById("f_langs");return {v:s.value,sel:Array.from(s.selectedOptions).map(function(o){return o.value;}),langs:Array.from(m.selectedOptions).map(function(o){return o.value;})};})())',
      });
      return JSON.parse(String(r.value || '{}'));
    };
    const treeSel = await cmd('axTree', { tabId });
    const mFruit = /combobox "Favourite fruit"[^\n]*idx=(\d+)/.exec(treeSel.tree);
    check('axTree labels the select with a combobox role', !!mFruit, mFruit ? mFruit[0] : treeSel.tree.split('\n').filter((l) => /fruit|Banana/i.test(l)).join(' | '));
    check('axTree renders option ordinals', /option=0/.test(treeSel.tree) && /option=1/.test(treeSel.tree) && /option=2/.test(treeSel.tree), treeSel.tree.split('\n').filter((l) => /option=/.test(l)).join(' | '));
    const idxFruit = mFruit ? Number(mFruit[1]) : null;
    if (idxFruit != null) {
      const sBanana = await cmd('axSelectOption', { tabId, elementIndex: idxFruit, option: 'Banana' });
      let st = await selectState();
      check('axSelectOption by label selects it', sBanana.selected === true && st.v === 'banana' && st.sel.join() === 'banana', JSON.stringify({ r: sBanana, st }));
      check('option feedback reports ordinal + value', sBanana.option && sBanana.option.index === 1 && sBanana.option.label === 'Banana' && sBanana.option.value === 'banana', JSON.stringify(sBanana.option));
      const sIdx = await cmd('axSelectOption', { tabId, elementIndex: idxFruit, optionIndex: 0 });
      st = await selectState();
      check('axSelectOption by optionIndex selects it', sIdx.selected === true && st.sel.join() === 'apple', JSON.stringify({ r: sIdx, st }));
      const sOOR = await tryCmd('axSelectOption', { tabId, elementIndex: idxFruit, optionIndex: 99 });
      check('out-of-range optionIndex lists the options', sOOR.ok === false && /Available options/.test(sOOR.error || ''), sOOR.error);
      const sDis = await tryCmd('axSelectOption', { tabId, elementIndex: idxFruit, option: 'Cherry' });
      check('disabled option is rejected by name', sDis.ok === false && /disabled/i.test(sDis.error || ''), sDis.error);
      const sNoArg = await tryCmd('axSelectOption', { tabId, elementIndex: idxFruit });
      check('missing option argument lists the options', sNoArg.ok === false && /optionIndex/i.test(sNoArg.error || '') && /Available options/.test(sNoArg.error || ''), sNoArg.error);
      const sDup = await tryCmd('axSelectOption', { tabId, elementIndex: idxFruit, option: 'Nope' });
      check('unknown option says not found and lists options', sDup.ok === false && /No option matches/.test(sDup.error || ''), sDup.error);
      const sViaValue = await tryCmd('axSelectOption', { tabId, elementIndex: idxFruit, value: 'cherry' });
      // 'cherry' is a disabled option: it must be refused, not silently set.
      check('selecting a disabled option by value is refused', sViaValue.ok === false && /disabled/i.test(sViaValue.error || ''), sViaValue.error);
      await cmd('axSelectOption', { tabId, elementIndex: idxFruit, optionIndex: 1 });
      let treeSel2 = await cmd('axTree', { tabId });
      check('axTree marks the current selection', /\|selected/.test(treeSel2.tree), treeSel2.tree.split('\n').filter((l) => /selected/.test(l)).join(' | '));
      // A single-select keeps exactly one option; the extension must not leak.
      const stSingle = await selectState();
      check('single-select retains exactly one option', stSingle.sel.length === 1 && stSingle.sel[0] === 'banana', JSON.stringify(stSingle));
    }
    // axSetValue with an array on <select multiple>
    const treeLang = await cmd('axTree', { tabId });
    // Chrome renders <select multiple> as role=listbox (a plain <select> is
    // combobox), so this is the assertion that matters for #11: the extension
    // has to treat listbox as settable or the multi-select path is dead.
    const mLangs = /listbox "Languages"[^\n]*idx=(\d+)/.exec(treeLang.tree);
    check('axTree indexes the multi-select as a listbox', !!mLangs, mLangs ? mLangs[0] : treeLang.tree.split('\n').filter((l) => /Language/i.test(l)).join(' | '));
    if (mLangs) {
      const idxLangs = Number(mLangs[1]);
      const mv = await cmd('axSetValue', { tabId, elementIndex: idxLangs, value: ['TypeScript', 'Rust'] });
      let st2 = await selectState();
      // st2.langs comes from selectedOptions.map(o => o.value), so compare against
      // the OPTION *values* (ts/rust), not their labels.
      check('axSetValue array fills a multi-select', mv.set === true && st2.langs.sort().join() === 'rust,ts', JSON.stringify({ r: mv, st2 }));
      check('multi-select reports the selected count', mv.option && mv.option.multiple === true && mv.option.selectedCount === 2, JSON.stringify(mv.option));
      check('multi-select lists every option it kept', mv.option && Array.isArray(mv.option.selected) &&
        mv.option.selected.map((s) => s.label).sort().join() === 'Rust,TypeScript', JSON.stringify(mv.option));
      const mv2 = await cmd('axSetValue', { tabId, elementIndex: idxLangs, value: ['Go'] });
      st2 = await selectState();
      check('axSetValue array replaces the whole selection', st2.langs.join() === 'go', JSON.stringify({ r: mv2, st2 }));
      const mvBad = await tryCmd('axSetValue', { tabId, elementIndex: idxLangs, value: 'Cobol' });
      check('unknown multi-select option lists available ones', mvBad.ok === false && /Available options/.test(mvBad.error || ''), mvBad.error);
      const mStr = await cmd('axSetValue', { tabId, elementIndex: idxLangs, value: 'Rust, Go' });
      st2 = await selectState();
      check('comma string also fills a multi-select', st2.langs.sort().join() === 'go,rust', JSON.stringify({ r: mStr, st2 }));
      const mNo = await tryCmd('axSelectOption', { tabId, elementIndex: idxLangs });
      check('multi-select demands an explicit pick', mNo.ok === false && /multi-select/i.test(mNo.error || ''), mNo.error);
    }

    // ---------------------------------------------------- batch autofill (#12)
    console.log('\naxAutoFill');
    const formState = async () => {
      const r = await cmd('eval', {
        tabId,
        script: 'JSON.stringify((function(){var g=function(id){var e=document.getElementById(id);return e?(e.type==="checkbox"?String(e.checked):e.value):null;};return {name:g("f_name"),city:g("f_city"),nick:g("f_aria"),notify:g("f_notify"),ro:g("f_ro"),fruit:(function(){var s=document.getElementById("f_fruit");return Array.from(s.selectedOptions).map(function(o){return o.text.trim();}).join("|");}()),missing:g("nope")};})())',
      });
      return JSON.parse(String(r.value || '{}'));
    };
    const f1 = await cmd('axAutoFill', {
      tabId,
      fields: [
        { label: 'Full name', value: 'Jordan' },
        { label: 'Favourite fruit', value: 'Banana' },
        { label: 'Notify', value: true },
        { label: 'City', value: 'Oslo' },
        { label: 'Nickname', value: 'J' },
      ],
    });
    let fs1 = await formState();
    check('autofill fills every findable field', f1.filled === f1.total && f1.total === 5, JSON.stringify(f1));
    check('autofill text fields took the values', fs1.name === 'Jordan' && fs1.nick === 'J', JSON.stringify(fs1));
    check('autofill select sets the option', fs1.fruit === 'Banana', JSON.stringify(fs1));
    check('autofill checkbox ticks', fs1.notify === 'true', JSON.stringify(fs1));
    check('autofill reports a readback per field', f1.fields.every((x) => x.ok && x.readback), JSON.stringify(f1.fields));
    check('autofill resolves a control by placeholder', fs1.city === 'Oslo', JSON.stringify(fs1));
    const f2 = await cmd('axAutoFill', {
      tabId,
      fields: [
        { name: 'fullName', value: 'K' },
        { selector: '#f_ro', value: 'nope' },
        { label: 'Dup label', value: 'x' },
        { label: 'No such field', value: 'x' },
      ],
    });
    check('autofill counts partial success', f2.filled === 1 && f2.total === 4, JSON.stringify({ filled: f2.filled, total: f2.total }));
    const byField = (name) => f2.fields.find((x) => x.field === name) || {};
    check('read-only field fails with a reason', /read-only/i.test(byField('#f_ro').error || ''), JSON.stringify(byField('#f_ro')));
    check('ambiguous label asks for a selector', /selector/i.test(byField('Dup label').error || ''), JSON.stringify(byField('Dup label')));
    check('missing field reports it is missing', /no control found/i.test(byField('No such field').error || ''), JSON.stringify(byField('No such field')));
    const f3 = await cmd('axAutoFill', {
      tabId,
      fields: [
        { name: 'full name', optional: true },
        { selector: '#nope', value: 'x', optional: true },
        { label: 'Full name', value: 'Jordan' },
      ],
    });
    check('optional missing fields are skipped, not failed', f3.filled === 1 && f3.total === 1 && (f3.skipped || []).length === 2, JSON.stringify(f3));
    const fsCi = await formState();
    check('autofill label lookup is case-insensitive', fsCi.name === 'Jordan', JSON.stringify(fsCi));
    const f4 = await tryCmd('axAutoFill', { tabId, fields: [] });
    check('autofill rejects an empty field list', f4.ok === false && /fields/.test(f4.error || ''), f4.error);
    const f5 = await cmd('axAutoFill', { tabId, fields: [{ label: 'Favourite fruit', value: 'Cherry' }] });
    check('autofill surfaces the disabled-option error', f5.filled === 0 && /disabled/i.test(f5.fields[0].error || ''), JSON.stringify(f5.fields[0]));

    // ---------------------------------------------------- file uploads (#13)
    console.log('\naxUploadFiles');
    const tmpDir = 'C:\\Users\\Jordan\\tmp';
    try { require('fs').mkdirSync(tmpDir, { recursive: true }); } catch { /* exists */ }
    const UP_A = tmpDir + '\\e2e-upload-a.txt';
    const UP_B = tmpDir + '\\e2e-upload-b.txt';
    for (const [path_, body] of [[UP_A, 'upload a'], [UP_B, 'upload b']]) {
      try { require('fs').writeFileSync(path_, body); } catch (e) { console.log(`  ! cannot write ${path_}: ${e.message}`); }
    }
    const fileState = async (sel) => {
      const r = await cmd('eval', {
        tabId,
        script: `JSON.stringify((function(){var i=document.querySelector(${JSON.stringify(sel)});return {id:i.id,n:i.files.length,names:Array.from(i.files).map(function(f){return f.name;}),sizes:Array.from(i.files).map(function(f){return f.size;}),ev:window.__uploadEvents,ch:window.__chooserCount};})())`,
      });
      return JSON.parse(String(r.value || '{}'));
    };
    const treeUp = await cmd('axTree', { tabId });
    const mFile1 = /button "Upload résumé"[^\n]*idx=(\d+)/.exec(treeUp.tree);
    check('axTree exposes the file input as a Choose File button', !!mFile1, mFile1 ? mFile1[0] : treeUp.tree.split('\n').filter((l) => /Upload|file/i.test(l)).join(' | '));
    // Chrome names a bare file input "Choose file" and a multiple one
    // "Choose files" (lowercase 'f' — verify against Chrome, not the docs),
    // so the model can tell them apart in the tree even when the page gives
    // them no label. Match case-insensitively and require the plural form.
    const chooseLines = String(treeUp.tree).split('\n').filter((l) => /choose files?/i.test(l));
    check('axTree distinguishes single vs multiple file inputs',
      chooseLines.some((l) => /"Choose files"/i.test(l)) &&
      chooseLines.some((l) => /"Choose file"(\s|\(|$)/i.test(l)),
      chooseLines.join(' | '));
    if (mFile1) {
      const idxFile1 = Number(mFile1[1]);
      const u1 = await cmd('axUploadFiles', { tabId, elementIndex: idxFile1, files: [UP_A] });
      const st = await fileState('#file1');
      check('upload sets the file', u1.uploaded === true && st.n === 1 && st.names[0] === 'e2e-upload-a.txt', JSON.stringify({ r: u1, st }));
      check('upload readback reports a real byte size', st.sizes[0] > 0 && !u1.warning, JSON.stringify({ sizes: st.sizes, warning: u1.warning }));
      check('CDP fires input+change on the control', st.ev.includes('change:file1') && st.ev.includes('input:file1'), JSON.stringify(st.ev));
      check('upload labels the target for the model', /AX element #/.test(u1.label || ''), u1.label);
      const u2 = await cmd('axUploadFiles', { tabId, elementIndex: idxFile1, files: [UP_A, UP_B] });
      const st2 = await fileState('#file1');
      check('single file input clamps to one file', st2.n === 1 && u2.set === 1 && u2.clamped === 1, JSON.stringify({ r: u2, n: st2.n }));
      const uMiss = await cmd('axUploadFiles', { tabId, elementIndex: idxFile1, files: [tmpDir + '\\e2e-definitely-missing.txt'] });
      const stMiss = await fileState('#file1');
      check('a missing path is surfaced as a size-0 warning', !!uMiss.warning && /size 0/.test(uMiss.warning), JSON.stringify({ sizes: stMiss.sizes, warning: uMiss.warning }));
      const uClear = await cmd('axUploadFiles', { tabId, elementIndex: idxFile1, clear: true });
      const stClear = await fileState('#file1');
      check('clear empties the control', uClear.uploaded === true && uClear.cleared === true && stClear.n === 0, JSON.stringify({ r: uClear, st: stClear }));
      const uAlready = await cmd('axUploadFiles', { tabId, elementIndex: idxFile1, clear: true });
      check('clearing an empty input is a no-op, not an error', uAlready.cleared === true && uAlready.alreadyEmpty === true, JSON.stringify(uAlready));
      const uBad = await tryCmd('axUploadFiles', { tabId, elementIndex: idxFile1 });
      check('upload without files explains the shape', uBad.ok === false && /files:/.test(uBad.error || ''), uBad.error);
      const uSel = await cmd('axUploadFiles', { tabId, selector: '#fileAcc', files: [UP_A] });
      const stAcc = await fileState('#fileAcc');
      check('upload by selector works', uSel.uploaded === true && /#fileAcc/.test(uSel.label || '') && stAcc.n === 1, JSON.stringify({ r: uSel, st: stAcc }));
      check('upload reports the accept list', /\.pdf/.test(uSel.accept || ''), uSel.accept);
      const uHidden = await cmd('axUploadFiles', { tabId, selector: '#hiddenFile', files: [UP_B] });
      const stHidden = await cmd('eval', { tabId, script: 'JSON.stringify((function(){var i=document.getElementById("hiddenFile");return {n:i.files.length,names:Array.from(i.files).map(function(f){return f.name;})};})())' });
      check('upload reaches a display:none input a human cannot reach', uHidden.uploaded === true && JSON.parse(String(stHidden.value)).n === 1, JSON.stringify({ r: uHidden, st: stHidden.value }));
      const uWrong = await tryCmd('axUploadFiles', { tabId, selector: '#f_name', files: [UP_A] });
      check('upload refuses a non-file input', uWrong.ok === false && /file input/i.test(uWrong.error || ''), uWrong.error);
      const uNoTarget = await tryCmd('axUploadFiles', { tabId, files: [UP_A] });
      check('upload without a target explains itself', uNoTarget.ok === false && /elementIndex/.test(uNoTarget.error || ''), uNoTarget.error);
      // The `multiple` input must accept the whole batch - the pair half of the
      // clamping assertion above.
      const uMany = await cmd('axUploadFiles', { tabId, selector: '#file2', files: [UP_A, UP_B] });
      const stMany = await fileState('#file2');
      check('multiple input accepts the whole batch', uMany.uploaded === true && uMany.multiple === true && uMany.set === 2 && stMany.n === 2 && !uMany.clamped, JSON.stringify({ r: uMany, n: stMany.n }));
      check('multiple input keeps both names in order', stMany.names.join() === 'e2e-upload-a.txt,e2e-upload-b.txt', JSON.stringify(stMany.names));
    }

    // ------------------------------------------------ file chooser interception
    console.log('\naxFileChooser (page-owned upload button)');
    const fcArm = await cmd('axFileChooser', { tabId, action: 'arm' });
    // Chrome only opens the chooser UI for a tab it is showing, exactly like
    // JS dialogs, so bring the tab forward first.
    await cmd('focusTab', { tabId });
    await sleep(600);
    check('arm enables chooser interception', fcArm.armed === true, JSON.stringify(fcArm));
    const fcPre = await cmd('axFileChooser', { tabId, action: 'list' });
    check('list before the click reports none open', Array.isArray(fcPre.open) && fcPre.open.length === 0, JSON.stringify(fcPre));
    const treeBtn = await cmd('axTree', { tabId });
    const mProxy = /button "Choose a file"[^\n]*idx=(\d+)/.exec(treeBtn.tree);
    check('axTree indexes the custom upload button', !!mProxy, mProxy ? mProxy[0] : treeBtn.tree.split('\n').filter((l) => /Choose a file/i.test(l)).join(' | '));
    const chBefore = await cmd('eval', { tabId, script: 'window.__chooserCount' });
    if (mProxy) {
      const cProxy = await cmd('axClick', { tabId, elementIndex: Number(mProxy[1]) });
      check('clicking the custom button goes through the hit test', cProxy.clicked === true, JSON.stringify(cProxy));
      const chAfter = await cmd('eval', { tabId, script: 'window.__chooserCount' });
      check('the page opened a file chooser', Number(chAfter.value) > Number(chBefore.value), JSON.stringify({ before: chBefore.value, after: chAfter.value }));
      await sleep(400);
      const fcList = await cmd('axFileChooser', { tabId, action: 'list' });
      check('the interception captured the chooser', Array.isArray(fcList.open) && fcList.open.length === 1, JSON.stringify(fcList));
      check('chooser reports its selection mode + node', fcList.open[0]?.mode === 'selectSingle' && fcList.open[0]?.backendNodeId > 0, JSON.stringify(fcList.open?.[0]));
      const fcAns = await cmd('axFileChooser', { tabId, action: 'answer', files: [UP_A] });
      const stAns = await fileState('#file1');
      check('answering the chooser sets the file', fcAns.answered === true && stAns.names.includes('e2e-upload-a.txt'), JSON.stringify({ r: fcAns, st: stAns }));
      check('answering fires the change handler', stAns.ev.includes('change:file1'), JSON.stringify(stAns.ev));
      const fcAfter = await cmd('axFileChooser', { tabId, action: 'list' });
      check('a chooser is not double-answered', Array.isArray(fcAfter.open) && fcAfter.open.length === 0, JSON.stringify(fcAfter));
      const fcAns2 = await tryCmd('axFileChooser', { tabId, action: 'answer', files: [UP_A] });
      check('answering with nothing open points at the next step', fcAns2.ok === false && /arm/i.test(fcAns2.error || ''), fcAns2.error);
      // Open a second chooser so there is something to cancel.
      await cmd('axClick', { tabId, elementIndex: Number(mProxy[1]) });
      await sleep(400);
      check('a second chooser is captured', (await cmd('axFileChooser', { tabId, action: 'list' })).open.length === 1, 'expected one open');
      // Cancel rather than answer: the extension sends the documented [''] payload.
      const fcCancel = await cmd('axFileChooser', { tabId, action: 'answer', clear: true });
      const stCancel = await fileState('#file1');
      check('answer with clear cancels the selection', fcCancel.answered === true && stCancel.n === 0, JSON.stringify({ r: fcCancel, st: stCancel }));
      const fcList3 = await cmd('axFileChooser', { tabId, action: 'list' });
      check('the pending chooser is gone after cancelling', Array.isArray(fcList3.open) && fcList3.open.length === 0, JSON.stringify(fcList3));
      // A chooser we choose not to answer can only be released by disabling
      // interception - Escape does nothing, and the page is NOT frozen.
      await cmd('axFileChooser', { tabId, action: 'arm' });
      const chPre2 = await cmd('eval', { tabId, script: 'window.__chooserCount' });
      await cmd('axClick', { tabId, elementIndex: Number(mProxy[1]) });
      await sleep(400);
      const fcStuck = await cmd('axFileChooser', { tabId, action: 'list' });
      const fcRel = await cmd('axFileChooser', { tabId, action: 'clear' });
      const fcRel2 = await cmd('axFileChooser', { tabId, action: 'list' });
      const chPost2 = await cmd('eval', { tabId, script: 'window.__chooserCount' });
      check('clearing releases a chooser we cannot answer', fcStuck.open.length === 1 && fcRel.cleared === true && fcRel2.open.length === 0, JSON.stringify({ stuck: fcStuck.open.length, after: fcRel2.open.length }));
      check('the page keeps running while a chooser is pending', Number(chPost2.value) === Number(chPre2.value) + 1, JSON.stringify({ before: chPre2.value, after: chPost2.value }));
      check('list after clear says to arm first', fcRel2.open.length === 0 && /arm/.test(fcRel2.note || ''), JSON.stringify(fcRel2));
      const fcBad = await tryCmd('axFileChooser', { tabId, action: 'bogus' });
      check('unknown chooser action lists the valid ones', fcBad.ok === false && /arm \| list \| answer \| clear/.test(fcBad.error || ''), fcBad.error);
    } else {
      check('axTree exposes the custom upload button', false, 'not found');
    }


    // ------------------------------------------------------------- session
    console.log('\nnameSession / tab groups');
    const s1 = await cmd('nameSession', { name: 'Yuki E2E' });
    check('nameSession sets a session', s1.session === 'Yuki E2E', JSON.stringify(s1));
    check('nameSession groups the active tab', s1.groupId != null, JSON.stringify(s1));

    const tab2 = await cmd('createTab', { url: PAGE + '?second', active: false });
    created.push(tab2.tabId);
    check('createTab joins the session group', tab2.groupId != null && tab2.groupId === s1.groupId, JSON.stringify(tab2));
    check('createTab with active:false keeps focus', tab2.active === false, JSON.stringify(tab2));

    const lt = await cmd('listTabs', {});
    const mine = (lt.tabs || []).filter((t) => created.includes(t.id));
    check('listTabs reports the group name', mine.length >= 2 && mine.every((t) => t.group === 'Yuki E2E'), JSON.stringify(mine.map((t) => ({ id: t.id, group: t.group }))));

    const st2 = await cmd('status', {});
    check('status reports the session name', st2.session === 'Yuki E2E', JSON.stringify(st2.session));

    const s2 = await cmd('nameSession', { name: '' });
    check('nameSession clears', s2.session === null && s2.cleared === true, JSON.stringify(s2));

    // -------------------------------------------------------------- cleanup
    console.log('\ncleanup');
    await cmd('setViewport', { tabId, reset: true });
    // detachAll is in the tool enum: one call to drop the "controlled by
    // automated test software" banner instead of guessing which tabs remain.
    const da = await cmd('detachAll', {});
    check('detachAll releases every attached tab', da.detached === true && Array.isArray(da.tabIds) && da.tabIds.includes(tabId), JSON.stringify(da));
    const da2 = await cmd('detachAll', {});
    check('detachAll with nothing attached is a no-op', da2.detached === true && da2.count === 0, JSON.stringify(da2));
    for (const id of created) {
      const r = await tryCmd('closeTab', { tabId: id });
      check(`closeTab #${id}`, r.ok === true, r.error);
    }
  } catch (e) {
    failed++;
    failures.push('FATAL: ' + e.message);
    console.log('\nFATAL: ' + e.message);
    for (const id of created) { try { await cmd('closeTab', { tabId: id }); } catch { /* ignore */ } }
  }

  console.log(`\n${passed} passed, ${failed} failed`);
  if (failures.length) { console.log('Failures:'); for (const f of failures) console.log('  - ' + f); }
  process.exit(failed ? 1 : 0);
})();
