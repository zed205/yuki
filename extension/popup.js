/* Yuki Browser Control - popup logic. Talks to the background service worker. */
'use strict';

function setDot(cls) {
  document.getElementById('dot').className = 'dot' + (cls ? ' ' + cls : '');
}

async function refresh() {
  let st;
  try {
    st = await chrome.runtime.sendMessage({ cmd: 'status' });
  } catch (e) {
    setDot('off');
    document.getElementById('state').textContent = 'Extension error';
    document.getElementById('info').innerHTML =
      '<b>' + (e && e.message ? e.message : String(e)) + '</b>';
    return;
  }
  const connected = !!st.connected;
  const enabled = st.enabled !== false;
  const target = st.target || 'live';

  // Dot mirrors the toolbar icon: green connected, orange not.
  setDot(connected ? 'on' : 'off');
  document.getElementById('state').textContent = connected
    ? 'Connected'
    : enabled ? 'Not connected' : 'Disconnected';

  const url = st.wsUrl || (target === 'dev' ? st.devWsUrl : st.liveWsUrl) || '-';
  const attached = (st.attachedTabs || []).length;
  const info = [];
  if (connected) {
    info.push('browser <b>' + (st.browserId || '.') + '</b>');
    info.push('active tab <b>' + (st.activeTabId != null ? st.activeTabId : '-') + '</b> &middot; ' +
      'debugger on <b>' + attached + '</b> tab(s)');
  } else if (enabled) {
    info.push('waiting for a Yuki server at <b>' + url + '</b>');
    info.push('start it, press <b>Retry now</b>, or switch server');
  } else {
    info.push('connection is off - press <b>Connect</b> to resume');
  }
  document.getElementById('info').innerHTML = info.join('<br>');

  // Server picker: highlight the active one.
  for (const [id, name] of [['t-live', 'live'], ['t-dev', 'dev'], ['t-custom', 'custom']]) {
    const btn = document.getElementById(id);
    if (!btn) continue;
    btn.classList.toggle('sel', target === name);
  }
  const targetUrl = document.getElementById('targetUrl');
  if (targetUrl) {
    const port = (url.match(/:(\d+)\//) || [])[1];
    targetUrl.innerHTML = '<b>' + target + '</b> &rarr; ' + url + (port ? ' (port ' + port + ')' : '');
  }

  // Connection picker.
  const on = document.getElementById('c-on');
  const off = document.getElementById('c-off');
  if (on) on.classList.toggle('sel', enabled);
  if (off) off.classList.toggle('sel', !enabled);
}

function post(msg) {
  try {
    const r = chrome.runtime.sendMessage(msg);
    if (r && typeof r.catch === 'function') r.catch(() => { /* worker may be waking up */ });
  } catch { /* worker may be waking up */ }
}

function pickTarget(name, url) {
  post({ cmd: 'setTarget', target: name, url: url });
  setTimeout(refresh, 500);
}

document.getElementById('t-live').addEventListener('click', () => pickTarget('live'));
document.getElementById('t-dev').addEventListener('click', () => pickTarget('dev'));
document.getElementById('t-custom').addEventListener('click', () => {
  const input = document.getElementById('customUrl');
  const value = (input.value || '').trim();
  if (!/^wss?:\/\//i.test(value)) {
    input.placeholder = 'Enter a ws:// URL first, then press Custom again';
    return;
  }
  pickTarget('custom', value);
});

document.getElementById('c-on').addEventListener('click', () => {
  post({ cmd: 'setEnabled', enabled: true });
  setTimeout(refresh, 700);
});
document.getElementById('c-off').addEventListener('click', () => {
  post({ cmd: 'setEnabled', enabled: false });
  setTimeout(refresh, 400);
});
document.getElementById('retry').addEventListener('click', () => {
  post({ cmd: 'reconnect' });
  setTimeout(refresh, 600);
});
document.getElementById('detachAll').addEventListener('click', () => {
  post({ cmd: 'detachAll' });
  setTimeout(refresh, 300);
});

// Keep the panel live so status changes show up while it is open.
refresh();
setInterval(refresh, 1500);
