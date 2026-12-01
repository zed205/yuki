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


    // ------------------------------------------------- axTree filters (#20/#21)
    // The tree is a *view* of the page: the point of the filters is that nothing
    // is printed or indexed that the filter did not ask for, and that the counts
    // in the header match the lines on the page.
    console.log('\naxTree filters + truncation (#20 / #21)');
    const treeFull = await cmd('axTree', { tabId });
    const idxLinesOf = (t) => String(t.tree || '').split('\n').filter((l) => /idx=\d+/.test(l));
    const idxSetOf = (t) => new Set(idxLinesOf(t).map((l) => Number(/idx=(\d+)/.exec(l)[1])));
    check('axTree default indexes something', treeFull.indexed > 0 && treeFull.meta.total > treeFull.meta.shown,
      JSON.stringify({ indexed: treeFull.indexed, total: treeFull.meta.total, shown: treeFull.meta.shown }));
    check('axTree counts what it pruned instead of losing it',
      treeFull.meta.dropped.noise > 0 && treeFull.meta.total >= treeFull.meta.shown + treeFull.meta.dropped.noise,
      JSON.stringify(treeFull.meta.dropped));

    const treeRoleBtn = await cmd('axTree', { tabId, role: 'button' });
    const btnIdx = idxLinesOf(treeRoleBtn);
    check('role filter prints only that role', btnIdx.length > 0 && btnIdx.every((l) => /- button /.test(l)),
      btnIdx.map((l) => l.trim()).join(' | '));
    check('role filter keeps the buttons it matched', /button "Free button"/.test(treeRoleBtn.tree) && /button "Choose a file"/.test(treeRoleBtn.tree), '');
    check('role filter drops other controls', !/combobox "Favourite fruit"/.test(treeRoleBtn.tree) && !/textbox "Full name"/.test(treeRoleBtn.tree), '');
    check('role filter indexes exactly the printed lines', treeRoleBtn.indexed === btnIdx.length && treeRoleBtn.meta.indexed === btnIdx.length,
      JSON.stringify({ indexed: treeRoleBtn.indexed, printed: btnIdx.length }));
    check('role filter scanned the whole tree to find them', treeRoleBtn.meta.total >= treeFull.meta.total,
      JSON.stringify({ filteredScan: treeRoleBtn.meta.total, fullScan: treeFull.meta.total }));

    const treeNamed = await cmd('axTree', { tabId, name: 'CHOOSE A FILE' });
    check('name filter matches the accessible name, case-insensitively',
      /button "Choose a file"/.test(treeNamed.tree) && idxLinesOf(treeNamed).length >= 1,
      treeNamed.tree.split('\n').filter((l) => /Choose/.test(l)).join(' | '));
    check('a name filter still indexes only what it printed', treeNamed.indexed === idxLinesOf(treeNamed).length,
      JSON.stringify({ indexed: treeNamed.indexed }));
    const treeNope = await cmd('axTree', { tabId, name: 'definitely-not-on-this-page' });
    check('a name filter that matches nothing says so without inventing lines',
      idxLinesOf(treeNope).length === 0 && treeNope.indexed === 0 && /filtered|scanned|0/.test(String(treeNope.tree) + JSON.stringify(treeNope.meta)),
      JSON.stringify({ meta: treeNope.meta }));

    const treeIO = await cmd('axTree', { tabId, interestingOnly: true });
    check('interestingOnly is smaller than the default view', treeIO.meta.shown < treeFull.meta.shown,
      JSON.stringify({ io: treeIO.meta.shown, full: treeFull.meta.shown }));
    check('interestingOnly still indexes every actionable node', treeIO.indexed === treeFull.indexed,
      JSON.stringify({ io: treeIO.indexed, full: treeFull.indexed }));
    // The point of keeping ancestors is orientation: a bare list of controls does
    // not say which section they live in. Assert a structural line sits ABOVE the
    // first indexed line (the old regex demanded "main " with a trailing space,
    // which the tree never prints, so a correct tree failed).
    const ioLines = String(treeIO.tree).split('\n');
    const ioFirstIdx = ioLines.findIndex((l) => /idx=\d+/.test(l));
    const ioAncestry = ioLines.slice(0, Math.max(0, ioFirstIdx)).join('\n');
    check('interestingOnly keeps the ancestry that shows where a control lives',
      ioFirstIdx > 0 && /\b(main|article|form|navigation|list)\b|[\u2026\u22EE]/.test(ioAncestry),
      ioLines.slice(0, 6).join(' | '));

    const treeShallow = await cmd('axTree', { tabId, maxDepth: 1 });
    check('maxDepth prunes deeper levels and says how many',
      treeShallow.meta.dropped.depth > 0 && idxLinesOf(treeShallow).length === 0,
      JSON.stringify(treeShallow.meta.dropped));
    const treeVerbose = await cmd('axTree', { tabId, verbose: true });
    check('verbose shows the scaffolding the default prunes', treeVerbose.meta.shown > treeFull.meta.shown,
      JSON.stringify({ verbose: treeVerbose.meta.shown, def: treeFull.meta.shown }));

    // The gap #21 bug in one assertion: a cut tree must never advertise an index
    // whose line was thrown away.
    // A tiny limit is honest but useless — the cut can land entirely on the header
    // and ancestry lines, printing no indices at all (that silently passed here
    // once, as `0 === 0`, and then handed an undefined index to axClick). So
    // assert that case explicitly, then pick a limit that is guaranteed to
    // contain at least one real index.
    const treeTiny = await cmd('axTree', { tabId, limit: 4 });
    check('a cut before any control prints nothing and indexes nothing',
      idxLinesOf(treeTiny).length === 0 && treeTiny.indexed === 0 && treeTiny.meta.truncated === true,
      JSON.stringify({ shown: treeTiny.meta.shown, indexed: treeTiny.indexed, truncated: treeTiny.meta.truncated }));

    const fullLines = String(treeFull.tree).split('\n');
    const firstIdxLine = fullLines.findIndex((l) => /idx=\d+/.test(l));
    const cutLimit = firstIdxLine > 0 ? firstIdxLine + 1 : 20;
    const treeCut = await cmd('axTree', { tabId, limit: cutLimit });
    const cutIdx = idxSetOf(treeCut);
    check('a line limit truncates and admits it', treeCut.meta.truncated === true && treeCut.meta.shown <= cutLimit + 1,
      JSON.stringify({ shown: treeCut.meta.shown, truncated: treeCut.meta.truncated, cutLimit }));
    check('the cut still contains at least one index (no vacuous pass)', cutIdx.size > 0,
      JSON.stringify({ printed: cutIdx.size, cutLimit }));
    check('truncated tree indexes nothing it did not print',
      cutIdx.size === treeCut.indexed && cutIdx.size <= treeCut.meta.shown,
      JSON.stringify({ printed: cutIdx.size, indexed: treeCut.indexed }));
    check('truncated tree explains the cut and the way out',
      new RegExp('cut at the ' + cutLimit + '-line limit|past the cut', 'i').test(String(treeCut.tree)),
      String(treeCut.tree).split('\n').slice(-2).join(' | '));
    const firstCut = [...cutIdx][0];
    check('the truncated tree yields a usable index', Number.isInteger(firstCut), String(firstCut));
    // Prove the cut index resolves to a real node through the same axTarget path
    // every other AX action uses — but with hover, NOT axClick. Clicking the
    // lowest index of a tiny cut hits a top-of-page link, which navigated the tab
    // off features.html and made every section after this one run against the
    // wrong page (raised:0, shadowRoots:0, "#shadowBtn not found").
    const hovCut = await cmd('hover', { tabId, elementIndex: firstCut });
    check('an index from a truncated tree still resolves to a real node',
      hovCut.hovered === true && typeof hovCut.x === 'number', JSON.stringify(hovCut));
    await cmd('hover', { tabId, x: 5, y: 5 });
    check('the suite is still on the fixture page',
      /features\.html/.test(String((await cmd('eval', { tabId, script: 'location.href' })).value || '')),
      'a check navigated the tab away - later sections would be meaningless');
    const cutBad = await tryCmd('axClick', { tabId, elementIndex: Math.max(...cutIdx) + 1 });
    check('an index past the cut does not exist (and says to re-run)',
      cutBad.ok === false && /index|axTree/i.test(cutBad.error || ''), cutBad.error);
    const cutRaise = await cmd('axTree', { tabId, limit: 4000 });
    check('raising limit reaches further into the page', cutRaise.indexed > treeCut.indexed,
      JSON.stringify({ raised: cutRaise.indexed, cut: treeCut.indexed }));
    const badLimit = await tryCmd('axTree', { tabId, limit: 0 });
    check('a nonsense limit is refused with guidance', badLimit.ok === false && /positive integer/i.test(badLimit.error || ''), badLimit.error);

    // ------------------------------------------------------------- hover (#19)
    // Hover is routinely a precondition, not the goal: menus, tooltips and
    // hover-only toolbars do not exist in the AX tree until the pointer is on
    // their trigger. hover{elementIndex} has to reach the same nodes axClick does.
    console.log('\nhover by elementIndex (#19)');
    const hoverState = async () => {
      const r = await cmd('eval', {
        tabId,
        script: 'JSON.stringify((function(){var b=document.getElementById("hoverOnlyBtn");return {display:getComputedStyle(b).display, clicks:(window.__hoverClicks||[])};})())',
      });
      return JSON.parse(String(r.value || '{}'));
    };
    const hvBefore = await hoverState();
    check('the hover-only button does not exist yet (display:none)', hvBefore.display === 'none', JSON.stringify(hvBefore));
    const treeHov = await cmd('axTree', { tabId, role: 'button' });
    const cardLine = String(treeHov.tree).split('\n').find((l) => /Hover trigger/.test(l) && /idx=\d+/.test(l));
    const idxCard = cardLine ? Number(/idx=(\d+)/.exec(cardLine)[1]) : null;
    check('axTree has an index for the hover trigger', idxCard != null, cardLine || String(treeHov.tree).split('\n').filter((l) => /Hover/.test(l)).join(' | '));
    if (idxCard != null) {
      const hov = await cmd('hover', { tabId, elementIndex: idxCard });
      check('hover{elementIndex} moves the pointer', hov.hovered === true && typeof hov.x === 'number' && typeof hov.y === 'number', JSON.stringify(hov));
      check('hover names the AX node it measured', /AX element #\d+/.test(hov.element || '') && hov.elementIndex === idxCard, JSON.stringify(hov));
      const hvAfter = await hoverState();
      check('the hover revealed a control that was not there before', hvAfter.display !== 'none', JSON.stringify(hvAfter));
      // Only now can the button be found by the AX layer at all.
      const treeAfter = await cmd('axTree', { tabId });
      const hoverBtnLine = String(treeAfter.tree).split('\n').find((l) => /Hover-only button/.test(l) && /idx=\d+/.test(l));
      check('the hover-gated button is now actionable', !!hoverBtnLine, hoverBtnLine || 'not indexed after hover');
      if (hoverBtnLine) {
        const idxHoverBtn = Number(/idx=(\d+)/.exec(hoverBtnLine)[1]);
        const cHover = await cmd('axClick', { tabId, elementIndex: idxHoverBtn });
        const hvClicks = await hoverState();
        check('clicking the hover-revealed button works', cHover.clicked === true && hvClicks.clicks.includes('hoverOnlyBtn'), JSON.stringify(hvClicks));
      }
      // hover{selector} still works, and a selector inside the same stage is fine.
      const hovSel = await cmd('hover', { tabId, selector: '#hoverCard' });
      check('hover{selector} still works', hovSel.hovered === true, JSON.stringify(hovSel));
    }
    const hovBad = await tryCmd('hover', { tabId });
    check('hover with nothing to aim at lists what it accepts',
      hovBad.ok === false && /elementIndex.*selector.*x,y/s.test(hovBad.error || ''), hovBad.error);
    // Leave the page in its unhovered state for the sections that follow.
    await cmd('hover', { tabId, x: 5, y: 5 });
    check('moving the pointer away re-hides the hover-only control', (await hoverState()).display === 'none', '');

    // --------------------------------------------------------- shadow DOM (#11)
    // Every selector below is unreachable from document.querySelector, so a pass
    // is proof the command pierced the boundary rather than found a light-DOM
    // twin. The fixtures' own click/focus loggers say which element actually got
    // the trusted event.
    console.log('\nshadow DOM / web components (#11)');
    const shadowLog = async (name) => {
      const r = await cmd('eval', { tabId, script: 'JSON.stringify(window.' + name + '||[])' });
      return JSON.parse(String(r.value || '[]'));
    };
    const shadowVal = async () => {
      const r = await cmd('eval', {
        tabId,
        script: 'JSON.stringify((function(){var s=document.getElementById("shadowHost").shadowRoot;var i=s.getElementById("shadowInput");return {v:i.value, ph:i.placeholder};})())',
      });
      return JSON.parse(String(r.value || '{}'));
    };
    check('the shadow control really is unreachable from the document',
      await cmd('eval', { tabId, script: 'document.querySelector("#shadowInput")' }).then((r) => r.value === null), '');

    const ps = await cmd('pageStructure', { tabId });
    check('pageStructure reveals the web components on the page',
      ps.shadowRoots >= 3 && (ps.customElements || []).includes('yuki-widget') && (ps.customElements || []).includes('yuki-nested'),
      JSON.stringify({ shadowRoots: ps.shadowRoots, customElements: ps.customElements }));

    const ve = await cmd('visibleElements', { tabId });
    const veShadow = (ve.elements || []).filter((e) => e.shadow);
    check('visibleElements reaches inside open shadow roots',
      veShadow.some((e) => e.text === 'Shadow button' && /yuki-widget/.test(e.shadow)),
      JSON.stringify(veShadow.map((e) => e.tag + ':' + e.text).slice(0, 6)));
    check('visibleElements names the component each element came from',
      veShadow.every((e) => /<yuki-/.test(e.shadow)), JSON.stringify(veShadow.map((e) => e.shadow)));
    check('visibleElements keeps light-DOM rows unmarked',
      (ve.elements || []).some((e) => e.text === 'Free button' && !e.shadow), '');

    const txt = await cmd('text', { tabId });
    check('text includes shadow prose', /Shadow prose for text reads/.test(txt.text || ''), (txt.text || '').length + ' chars');
    check('text includes nested-root prose too', /Nested shadow prose/.test(txt.text || ''), '');
    check('text does not double-count slotted light-DOM text',
      (String(txt.text || '').match(/Slotted unique text for dedupe/g) || []).length === 1,
      JSON.stringify((String(txt.text || '').match(/Slotted unique text for dedupe/g) || []).length));

    const rdDeep = await cmd('readPage', { tabId, selector: 'body' });
    check('readPage inlines shadow content (cloneNode alone drops it)',
      /Shadow prose for text reads/.test(rdDeep.markdown || '') && rdDeep.shadowRoots >= 3,
      JSON.stringify({ shadowRoots: rdDeep.shadowRoots, has: /Shadow prose/.test(rdDeep.markdown || '') }));

    const htmlDeep = await cmd('html', { tabId, selector: '#shadowBtn' });
    check('html{selector} resolves inside a shadow root', /Shadow button/.test(htmlDeep.html || ''), JSON.stringify(htmlDeep).slice(0, 120));
    check('html says which component the fragment came from', /yuki-widget/.test(htmlDeep.shadow || ''), JSON.stringify(htmlDeep.shadow));

    const wShEl = await tryCmd('waitFor', { tabId, condition: 'element', selector: '#shadowInput', timeoutMs: 1500 });
    check('waitFor{element} finds a control inside a shadow root', wShEl.ok === true, JSON.stringify(wShEl.result || wShEl.error));
    check('...and names the component it found it in', /yuki-widget/.test((wShEl.result && wShEl.result.shadow) || ''), JSON.stringify(wShEl.result));
    const wShTxt = await tryCmd('waitFor', { tabId, condition: 'text', text: 'nested shadow prose', timeoutMs: 1500 });
    check('waitFor{text} reads across the shadow boundary', wShTxt.ok === true, JSON.stringify(wShTxt.result || wShTxt.error));

    const stSh = await tryCmd('scrollTo', { tabId, selector: '#nestedBtn' });
    check('scrollTo reaches an element two shadow roots deep', stSh.ok === true, JSON.stringify(stSh.result || stSh.error));

    const clickBefore = await shadowLog('__shadowClicks');
    const cSh = await cmd('click', { tabId, selector: '#shadowBtn' });
    const clickAfter = await shadowLog('__shadowClicks');
    check('click{selector} lands on a button inside a shadow root',
      cSh.clicked === true && clickAfter.length === clickBefore.length + 1 && clickAfter[clickAfter.length - 1] === 'shadowBtn',
      JSON.stringify({ before: clickBefore, after: clickAfter }));

    const fSh = await cmd('fill', { tabId, selector: '#shadowInput', value: 'Deep fill' });
    const shVal = await shadowVal();
    check('fill{selector} writes into a shadow-root input', fSh.filled === true && shVal.v === 'Deep fill', JSON.stringify({ r: fSh, v: shVal }));
    const focusSh = await shadowLog('__shadowFocus');
    check('and focused that exact shadow control', focusSh.some((f) => /shadowHost:shadowInput/.test(f)), JSON.stringify(focusSh.slice(-3)));
    await cmd('type', { tabId, selector: '#shadowInput', text: '!' });
    check('type{selector} keeps typing into the same shadow control', (await shadowVal()).v === 'Deep fill!', JSON.stringify(await shadowVal()));

    const afSh = await cmd('axAutoFill', { tabId, fields: [{ label: 'Shadow field', value: 'By label' }] });
    check('axAutoFill resolves a <label for> scoped to a shadow root',
      afSh.filled === 1 && afSh.fields[0].readback.value === 'By label', JSON.stringify(afSh.fields[0]));
    check('axAutoFill reports which component it landed in', /yuki-widget/.test(afSh.fields[0].shadow || ''), JSON.stringify(afSh.fields[0].shadow));

    // The AX path into a shadow root. fill/type above resolve through the deep
    // query; axType/axSetValue resolve through an axTree index and focus via
    // AX_FOCUS_HELPER, which verified with document.activeElement === el. For a
    // shadow element activeElement is retargeted to the HOST, so that check was
    // always false and axFocus threw "Could not focus accessibility element" on
    // a focus that had actually worked. Without this check the bug was invisible
    // to the live suite: only the offline gate called the helper directly.
    const treeSh = await cmd('axTree', { tabId, role: 'textbox' });
    // Accessible name comes from the label inside the root ("Shadow field");
    // fall back to any indexed textbox line mentioning the component, so a
    // Chrome naming change shows up as a clear detail rather than a mystery.
    const shLines = String(treeSh.tree).split('\n').filter((l) => /idx=\d+/.test(l) && /Shadow/i.test(l));
    const shLine = shLines.find((l) => /Shadow field/i.test(l)) || shLines[0];
    const idxShadowInput = shLine ? Number(/idx=(\d+)/.exec(shLine)[1]) : null;
    check('axTree indexes the control inside the shadow root', idxShadowInput != null,
      shLine || 'no indexed textbox matched /Shadow/ — ' + String(treeSh.tree).split('\n').filter((l) => /idx=\d+/.test(l)).slice(0, 8).join(' | '));
    if (idxShadowInput != null) {
      const tSh = await tryCmd('axType', { tabId, elementIndex: idxShadowInput, text: 'AX' });
      const vSh = await shadowVal();
      check('axType by elementIndex reaches the shadow control (focus verified correctly)',
        tSh.ok === true && /AX/.test(vSh.v || ''), JSON.stringify({ r: tSh.result || tSh.error, v: vSh.v }));
      const sSh = await tryCmd('axSetValue', { tabId, elementIndex: idxShadowInput, value: 'AX path' });
      const vSh2 = await shadowVal();
      check('axSetValue by elementIndex writes the shadow control',
        sSh.ok === true && vSh2.v === 'AX path', JSON.stringify({ r: sSh.result || sSh.error, v: vSh2.v }));
    }

    const hovSh = await tryCmd('hover', { tabId, selector: '#nestedBtn' });
    check('hover{selector} pierces too', hovSh.ok === true, JSON.stringify(hovSh.result || hovSh.error));

    // A closed root is opaque to page JS by design; the only honest answer is
    // "not found", with no crash and no invented diagnosis.
    const closed = await tryCmd('click', { tabId, selector: '#closedField' });
    check('a closed shadow root reports an honest not-found',
      closed.ok === false && /not found/i.test(closed.error || ''), closed.error);
    const closedRead = await tryCmd('html', { tabId, selector: '#closedField' });
    check('and reads report the same, not a guess', closedRead.ok === false && /not found/i.test(closedRead.error || ''), closedRead.error);

    // ----------------------------------------- response bodies + HAR (#14)
    // The most valuable thing an extension attached to a signed-in browser can
    // do: read the JSON the page itself already fetched, in that session.
    console.log('\nnetwork response bodies + HAR (#14)');
    await cmd('network', { tabId, clear: true });
    const cleared = await cmd('network', { tabId });
    check('clear empties the buffer and explains when capture starts',
      cleared.requests.length === 0 && /while the debugger is attached|navigate/i.test(cleared.note || ''), JSON.stringify(cleared.note));
    await cmd('reload', { tabId });
    await cmd('waitFor', { tabId, condition: 'load', timeoutMs: 8000 });
    await cmd('eval', { tabId, script: 'window.fetchJson("/api/ping"); window.fetchJson("/api/big"); "fired"' });
    await cmd('waitFor', { tabId, condition: 'networkIdle', timeoutMs: 8000, idleMs: 400 });
    const nl = await cmd('network', { tabId, filter: '/api/', xhr: true });
    check('list captures the requests the page made', nl.requests.length >= 2, JSON.stringify(nl.requests.map((r) => r.url)));
    check('every row carries a handle + a request id', nl.requests.every((r) => r.n >= 1 && r.id), JSON.stringify(nl.requests[0]));
    check('rows carry method/status/type/size/duration',
      nl.requests.every((r) => r.method === 'GET' && r.status === 200 && r.type && typeof r.ms === 'number' && typeof r.size === 'number'),
      JSON.stringify(nl.requests[0]));
    check('rows say whether a body can be read at all', nl.requests.every((r) => r.bodyAvailable === true), '');
    const pingRow = nl.requests.find((r) => /\/api\/ping/.test(r.url));
    check('the filter reports matched vs scanned when they differ',
      nl.matched != null && nl.scanned != null && nl.matched <= nl.scanned, JSON.stringify({ matched: nl.matched, scanned: nl.scanned }));

    const body = await cmd('network', { tabId, bodyOf: pingRow.id });
    check('bodyOf returns the recorded JSON', /"answer":42/.test(body.body || '') && body.status === 200, JSON.stringify({ url: body.url, len: (body.body || '').length }));
    check('the body echoes the request it resolved', body.requestId === pingRow.id && /application\/json/.test(body.mimeType || ''), JSON.stringify({ id: body.requestId, mime: body.mimeType }));
    const byNum = await cmd('network', { tabId, filter: '/api/ping', bodyFor: 1 });
    check('bodyFor numbers the filtered list', /"message":"pong"/.test(byNum.body || '') && byNum.resolvedFrom, JSON.stringify({ len: (byNum.body || '').length, from: byNum.resolvedFrom }));
    const newest = await cmd('network', { tabId, filter: '/api/', bodyFor: -1 });
    check('a negative bodyFor counts from the newest match', newest.body && newest.url, JSON.stringify({ url: newest.url }));

    const bigBody = await cmd('network', { tabId, filter: '/api/big', bodyFor: 1, maxChars: 300 });
    check('a long body is cut, and says where the cut is',
      bigBody.truncated === true && bigBody.totalChars > 300 && (bigBody.body || '').length === 300,
      JSON.stringify({ chars: (bigBody.body || '').length, total: bigBody.totalChars }));

    await cmd('eval', { tabId, script: 'fetch("/api/status500").then(function(r){return r.json();}).then(function(j){window.__s500=j.ok;}); "fired"' });
    await cmd('waitFor', { tabId, condition: 'networkIdle', timeoutMs: 6000, idleMs: 300 });
    const s500 = await cmd('network', { tabId, status: 500 });
    check('status filter isolates the failing request', s500.requests.length === 1 && s500.requests[0].status === 500, JSON.stringify(s500.requests));
    const errBody = await cmd('network', { tabId, bodyOf: s500.requests[0].id });
    check('an error response still has a readable body', /"error":"boom"/.test(errBody.body || ''), JSON.stringify(errBody.body));

    await cmd('eval', { tabId, script: 'fetch("/api/ping",{method:"POST"}); "fired"' });
    await cmd('waitFor', { tabId, condition: 'networkIdle', timeoutMs: 6000, idleMs: 300 });
    const posts = await cmd('network', { tabId, method: 'POST' });
    check('method filter works', posts.requests.length >= 1 && posts.requests.every((r) => r.method === 'POST'), JSON.stringify(posts.requests.map((r) => r.url)));

    const har = await cmd('network', { tabId, har: true, filter: '/api/' });
    check('har:true returns a HAR 1.2 log', har.har && har.har.log.version === '1.2' && har.entries >= 2, JSON.stringify({ entries: har.entries }));
    check('HAR entries are shaped like HAR', har.har.log.entries.every((e) => e.startedDateTime && e.request.url && typeof e.response.status === 'number' && e.timings), '');
    check('HAR states plainly that bodies are not in it', /Bodies are omitted/.test(har.har.log.comment || ''), har.har.log.comment);

    const badBody = await tryCmd('network', { tabId, bodyOf: 'no-such-request-id' });
    check('a body for an unknown id points at the list command',
      badBody.ok === false && /network\{/.test(badBody.error || ''), badBody.error);
    const oobBody = await tryCmd('network', { tabId, filter: '/api/ping', bodyFor: 99 });
    check('an out-of-range bodyFor explains the numbering',
      oobBody.ok === false && /1-based/.test(oobBody.error || ''), oobBody.error);
    // A streamed/blob body is the one thing Chrome's body cache genuinely does
    // not keep. The honest outcome is a refusal that says why and names the
    // workaround — never a silently empty "success".
    await cmd('eval', { tabId, script: 'fetch("/api/blob"); "fired"' });
    await cmd('waitFor', { tabId, condition: 'networkIdle', timeoutMs: 6000, idleMs: 300 });
    const blobList = await cmd('network', { tabId, filter: '/api/blob' });
    check('the streamed request is still recorded', blobList.requests.length === 1, JSON.stringify(blobList.requests));
    if (blobList.requests.length) {
      const bb = await tryCmd('network', { tabId, bodyOf: blobList.requests[0].id });
      check('a streamed body is returned or refused with a fix, never blanked',
        // tryCmd wraps: the payload is under .result, so `bb.body` was always
        // undefined and this failed on a response that came back fine.
        bb.ok === true ? !!(bb.result && bb.result.body) : /re-navigate|fetch\(|cache/i.test(bb.error || ''),
        JSON.stringify(bb).slice(0, 220));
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
