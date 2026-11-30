/*
 * Verifies the extension popup: extension/popup.html + extension/popup.js are
 * loaded verbatim into a normal page (with the real <style> intact), chrome.runtime
 * is stubbed with a *stateful* fake worker, and the resulting DOM/CSS/wiring is
 * asserted programmatically. chrome-extension:// pages can't be debugger-attached,
 * so this is how the popup gets checked without eyeballing a screenshot.
 *
 *   node scripts/e2e-ax/verify-popup.js [port]
 *
 * Opens one **focused** tab (background tabs throttle their timers, which broke
 * the popup's self-refresh), stubs chrome.runtime only inside that tab (cannot
 * touch the real extension's state), then closes the tab.
 */
'use strict';
const fs = require('fs');
const path = require('path');
const ROOT = path.join(__dirname, '..', '..');
const PORT = Number(process.argv[2]) || 3211;
const BASE = 'http://127.0.0.1:' + PORT;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

let passed = 0, failed = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { passed++; console.log('  \u2713 ' + name); }
  else {
    failed++;
    failures.push(name + (detail ? ' - ' + detail : ''));
    console.log('  \u2717 ' + name + (detail ? ' - ' + detail : ''));
  }
}

async function cmd(method, params) {
  const res = await fetch(BASE + '/api/browser-ext/cmd', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ method, params: params || {} }),
  });
  const j = await res.json();
  if (!j.ok) throw new Error(method + ': ' + j.error);
  return j.result;
}
async function evalJs(tabId, script) {
  const r = await cmd('eval', { tabId, script });
  return r && r.value;
}

// ---- build the harness: the real popup.html with popup.js swapped for a stub
const HTML = fs.readFileSync(path.join(ROOT, 'extension/popup.html'), 'utf8');
const SRC = fs.readFileSync(path.join(ROOT, 'extension/popup.js'), 'utf8');

if (HTML.indexOf('<script src="popup.js"></script>') < 0) {
  throw new Error('popup.html no longer references popup.js - update this harness');
}

// A literal </script> inside an embedded payload terminates the surrounding
// inline script early; that bug cost a debugging round-trip, so escape "</".
const esc = (s) => JSON.stringify(s).replace(/<\//g, '<\\/');

// Stateful fake worker: mutates the same shape background.js replies with, so
// popup transitions can be observed (not just the click being sent).
const FAKE = [
  'window.__sent=[];',
  'window.st={connected:false,enabled:true,target:"live",',
  'wsUrl:"ws://localhost:3210/ws/browser-ext",',
  'liveWsUrl:"ws://localhost:3210/ws/browser-ext",devWsUrl:"ws://localhost:3211/ws/browser-ext",',
  'browserId:"brw-harness",activeTabId:1,attachedTabs:[7,8]};',
  'window.chrome={runtime:{sendMessage:function(m){window.__sent.push(m);',
  'if(m.cmd==="setTarget"){st.target=m.target;',
  'st.wsUrl=m.target==="dev"?st.devWsUrl:(m.target==="live"?st.liveWsUrl:m.url);}',
  'if(m.cmd==="setEnabled"){st.enabled=!!m.enabled;}',
  'if(m.cmd==="toggle"){st.enabled=!st.enabled;}',
  'if(m.cmd==="reconnect"){st.connected=true;}',
  'return Promise.resolve(st)}}};',
].join('');

const RUNNER = FAKE +
  'try{new Function(' + esc(SRC) + ')();window.__ran="ok";}catch(e){window.__ran=String(e&&e.message||e)};';

const HARNESS = HTML.replace(
  '<script src="popup.js"></script>',
  '<script>' + RUNNER + '</script>',
);

// ---- run -------------------------------------------------------------------
(async () => {
  let tab;
  try {
    const created = await cmd('createTab', { url: 'about:blank', active: true });
    tab = created.tabId;
    await cmd('eval', { tabId: tab, script: 'document.open();document.write(' + JSON.stringify(HARNESS) + ');document.close();' });
    await cmd('waitFor', { tabId: tab, condition: 'element', selector: '#t-dev', timeoutMs: 6000 });
    await sleep(400); // let popup.js' first refresh() settle

    const ran = await evalJs(tab, 'window.__ran');
    check('popup.js executed cleanly', ran === 'ok', 'threw: ' + ran);

    const styles = Number(await evalJs(tab, 'document.querySelectorAll("style").length'));
    check('popup CSS loaded (own styles, not a substitute)', styles >= 1, 'count=' + styles);

    const state = await evalJs(tab, 'document.getElementById("state").textContent');
    check('state label = "Not connected" for stub status', /Not connected/.test(String(state)), 'state=' + state);

    const info = await evalJs(tab, 'document.getElementById("info").textContent');
    check('info line points at the expected server', /waiting for a Yuki server/i.test(String(info)) && /3210/.test(String(info)), 'info=' + info);

    const sel = await evalJs(tab, '(function(){var o=[];["t-live","t-dev","t-custom"].forEach(function(id){var b=document.getElementById(id);o.push(id+":"+(b&&b.classList.contains("sel")))});return o.join(",")})()');
    check('Live pre-selected, Dev/Custom not', sel === 't-live:true,t-dev:false,t-custom:false', 'got ' + sel);

    const conn = await evalJs(tab, '(function(){var o=[];["c-on","c-off"].forEach(function(id){var b=document.getElementById(id);o.push(id+":"+(b&&b.classList.contains("sel")))});return o.join(",")})()');
    check('Connect highlighted (enabled by default)', conn === 'c-on:true,c-off:false', 'got ' + conn);

    const targetUrl = await evalJs(tab, 'document.getElementById("targetUrl").textContent');
    check('target line resolves to live URL + port', /ws:\/\/localhost:3210/.test(String(targetUrl)) && /3210/.test(String(targetUrl)), 'text=' + targetUrl);

    const geo = await evalJs(tab, '(function(){var bs=Array.from(document.querySelectorAll("button"));var r=bs.map(function(x){return x.getBoundingClientRect().right});return {body:document.body.scrollWidth,right:Math.max.apply(null,r),n:bs.length}})()');
    check('7 control buttons rendered', Number(geo.n) >= 7, 'count=' + geo.n);
    check('no button overflows the panel width', geo.right <= Number(geo.body) + 2, 'right=' + geo.right + ' body=' + geo.body);

    const dotCss = await evalJs(tab, '(function(){var c=getComputedStyle(document.getElementById("dot"));return c.width+";"+c.height+";"+c.backgroundColor})()');
    check('dot is a 10px circle in the off-orange', /10px;10px/.test(dotCss) && /232, 131, 58/.test(dotCss), 'computed=' + dotCss);

    const customVisible = await evalJs(tab, '(function(){var i=document.getElementById("customUrl");return String(i.getBoundingClientRect().width>50)+";"+i.placeholder})()');
    check('custom URL field is visible with a hint', /^true;/.test(String(customVisible)) && /ws:\/\//.test(String(customVisible)), 'field=' + customVisible);

    // --- interactions (stateful stub lets us watch the result) ---
    await evalJs(tab, 'document.getElementById("t-dev").click()');
    await sleep(800);
    const sent = await evalJs(tab, 'JSON.stringify(window.__sent)');
    check('Dev click posts setTarget{dev}', /"cmd":"setTarget","target":"dev"/.test(String(sent)), 'sent=' + sent);
    const sel2 = await evalJs(tab, '(function(){var o=[];["t-live","t-dev"].forEach(function(id){var b=document.getElementById(id);o.push(id+":"+(b&&b.classList.contains("sel")))});return o.join(",")})()');
    check('Dev becomes the highlighted target', sel2 === 't-live:false,t-dev:true', 'got ' + sel2);
    const targetUrl2 = await evalJs(tab, 'document.getElementById("targetUrl").textContent');
    check('target line follows through to the dev port', /3211/.test(String(targetUrl2)), 'text=' + targetUrl2);

    await evalJs(tab, 'document.getElementById("c-off").click()');
    await sleep(600);
    const sent2 = await evalJs(tab, 'JSON.stringify(window.__sent)');
    check('Disconnect posts setEnabled{false}', /"cmd":"setEnabled","enabled":false/.test(String(sent2)), 'sent=' + sent2);
    const state2 = await evalJs(tab, 'document.getElementById("state").textContent');
    check('state switches to "Disconnected"', /Disconnected/.test(String(state2)), 'state=' + state2);
    const offHint = await evalJs(tab, 'document.getElementById("info").textContent');
    check('info explains how to resume', /press Connect to resume/i.test(String(offHint)), 'info=' + offHint);
    const conn2 = await evalJs(tab, '(function(){var o=[];["c-on","c-off"].forEach(function(id){var b=document.getElementById(id);o.push(id+":"+(b&&b.classList.contains("sel")))});return o.join(",")})()');
    check('Disconnect highlighted once disabled', conn2 === 'c-on:false,c-off:true', 'got ' + conn2);

    const targetPosts = '(function(){var n=0;window.__sent.forEach(function(m){if(m.cmd==="setTarget")n++});return n})()';
    const before = Number(await evalJs(tab, targetPosts));
    await evalJs(tab, 'document.getElementById("t-custom").click()');
    await cmd('focusTab', { tabId: tab });
    await sleep(700);
    const after = Number(await evalJs(tab, targetPosts));
    check('Custom with empty field sends no setTarget', after === before, 'before=' + before + ' after=' + after);
    const ph = await evalJs(tab, 'document.getElementById("customUrl").placeholder');
    check('Custom prompts for a URL first', /Enter a ws/.test(String(ph)), 'placeholder=' + ph);

    await evalJs(tab, 'document.getElementById("customUrl").value="ws://localhost:3300/ws/browser-ext";document.getElementById("t-custom").click()');
    await sleep(800);
    const sent3 = await evalJs(tab, 'JSON.stringify(window.__sent)');
    check('valid custom URL posts setTarget{custom,url}', /"target":"custom"/.test(String(sent3)) && /localhost:3300/.test(String(sent3)), 'sent=' + sent3);

    await evalJs(tab, 'document.getElementById("retry").click()');
    await sleep(600);
    const sent4 = await evalJs(tab, 'JSON.stringify(window.__sent)');
    check('Retry posts reconnect', /"cmd":"reconnect"/.test(String(sent4)), 'sent=' + sent4);
    const state3 = await evalJs(tab, 'document.getElementById("state").textContent');
    check('state reaches "Connected" after reconnect', /Connected/.test(String(state3)), 'state=' + state3);
    const dotOn = await evalJs(tab, '(document.getElementById("dot")||{}).className');
    check('dot flips to the green on-class', /on/.test(String(dotOn)), 'class=' + dotOn);
  } catch (e) {
    failed++;
    failures.push('harness threw: ' + (e && e.message));
    console.log('  \u2717 harness threw: ' + (e && e.message));
  } finally {
    if (tab) { try { await cmd('closeTab', { tabId: tab }); } catch { /* ignore */ } }
  }

  console.log('\n' + passed + ' passed, ' + failed + ' failed');
  if (failures.length) failures.forEach((f) => console.log(' ! ' + f));
  process.exit(failed ? 1 : 0);
})();
