/*
 * Yuki Browser Control — background service worker (MV3).
 *
 * Runs in ANY Chromium browser (Chrome / Edge / Brave / ...). Opens a WebSocket
 * to the local Yuki server (live: ws://localhost:3210, dev: ws://localhost:3211)
 * and lets the server drive this browser via the Chrome DevTools Protocol
 * (chrome.debugger) plus chrome.tabs for tab management.
 *
 * Which server to talk to, and whether to connect at all, are user settings
 * exposed in the extension popup (Live / Dev, Connect / Disconnect). The toolbar
 * icon turns orange whenever this extension is not connected.
 *
 * Implements the protocol described in PROTOCOL.md (same directory).
 *
 * Plain ES5-ish JS, no build step — load this folder as an unpacked extension.
 */

'use strict';

const CONFIG = {
  // Two named endpoints. The popup switches between them.
  liveWsUrl: 'ws://localhost:3210/ws/browser-ext',
  devWsUrl: 'ws://localhost:3211/ws/browser-ext',
  protocol: 1,
  version: '1.1.0',
  reconnectBaseMs: 1000,
  reconnectMaxMs: 15000,
  heartbeatMs: 15000,
  heartbeatCheckMs: 5000,
  keepaliveAlarmMinutes: 0.5, // 30s (Chrome clamps periodic alarms to >= 30s)
  iconOn: { 16: 'icons/icon16.png', 32: 'icons/icon32.png', 48: 'icons/icon48.png', 128: 'icons/icon128.png' },
  iconOff: { 16: 'icons/icon16-off.png', 32: 'icons/icon32-off.png', 48: 'icons/icon48-off.png', 128: 'icons/icon128-off.png' },
};

// ---- module state ----------------------------------------------------------
let ws = null;
let wsUrl = CONFIG.liveWsUrl;
let target = 'live';      // 'live' | 'dev' | 'custom'
let enabled = true;       // user connect/disconnect toggle
let connectedIconShown = null; // which icon state we last painted
let browserId = null;

let connecting = false;
let reconnectAttempt = 0;
let lastMessageAt = 0;
let heartbeatTimer = null;
let reconnectTimer = null;

const attachedTabs = new Set();      // tabIds with an active CDP debugger
const networkByTab = new Map();      // tabId -> Array<req>
const consoleByTab = new Map();      // tabId -> Array<msg>
let tabsChangedTimer = null;

// Accessibility-tree action layer: tabId -> { url, byIndex: Map<index, AXTarget> }
// AXTarget = { backendNodeId, role, isValueSettable, isEditable, name }
const axByTab = new Map();
let axSeq = 0;

// JS dialogs (alert/confirm/prompt/beforeunload) currently blocking a tab.
// tabId -> { type, message, defaultPrompt, url, at }
const dialogsByTab = new Map();
// Recently handled dialogs, per tab (ring buffer) so the agent can see what it missed.
const dialogLogByTab = new Map();
const DIALOG_LOG_MAX = 20;

// Agent session: a named Chrome tab group so tabs opened by the agent stay
// together and (optionally) in the background without stealing focus.
let sessionName = null;
const sessionGroups = new Map(); // windowId -> groupId

// Roles we consider clickable / actionable from the AX tree.
const AX_ACTIONABLE_ROLES = new Set([
  'button', 'link', 'menuitem', 'menuitemcheckbox', 'menuitemradio', 'checkbox',
  'radio', 'switch', 'textbox', 'searchbox', 'combobox', 'listbox', 'option',
  'tab', 'slider', 'spinbutton', 'treeitem', 'search',
]);

// Roles whose value can be set via axSetValue (plus contenteditable nodes).
const AX_SETTABLE_ROLES = new Set([
  'textbox', 'searchbox', 'combobox', 'spinbutton', 'slider', 'checkbox',
  'radio', 'switch', 'menuitemcheckbox', 'menuitemradio',
  // Chrome exposes a <select multiple> as role=listbox (a plain <select> is
  // combobox), and a custom dropdown as menu — all of them are settable by
  // AX_SET_VALUE_HELPER, which picks the option(s) by value/label. Without
  // these the multi-select path was rejected before it could even run.
  'listbox', 'menu',
]);

// Roles that are layout/text scaffolding rather than something a caller reads
// or acts on. Chrome emits them in quantity (every text run is a StaticText
// wrapping an InlineTextBox), and they are what made whole-page trees eat the
// context window. They can never carry an idx= (they are not actionable), so
// dropping one costs nothing but indentation context.
const AX_NOISE_ROLES = new Set([
  'generic', 'genericcontainer', 'none', 'paragraph', 'statictext',
  'inlinetextbox', 'linebreak', 'embeddedobject', 'image', 'svgroot',
  'graphics-document', 'graphics-symbol', 'scrollarea', 'contents',
]);

// axTree defaults. Tree limit is a *line* budget, deliberately separate from
// the server's character cap (see the double-truncation note in
// docs/codex-browser-gap.md #21): a line budget is what keeps every actionable
// element visible, which a char cut cannot promise.
const AX_TREE_DEFAULT_LIMIT = 900;
const AX_TREE_MAX_LIMIT = 5000;

// ---- tiny helpers ----------------------------------------------------------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
function truncate(s, n) { s = String(s); return s.length > n ? s.slice(0, n) + '\u2026' : s; }
function jstr(v) { try { return JSON.stringify(v); } catch { return String(v); } }

function send(obj) {
  try {
    if (ws && ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(obj));
  } catch (e) { /* socket gone; reconnect handles it */ }
}

async function getBrowserId() {
  if (!browserId) {
    try {
      const res = await chrome.storage.local.get('browserId');
      if (res && res.browserId) {
        browserId = res.browserId;
      } else {
        browserId = 'brw-' + Math.random().toString(36).slice(2, 10) + Date.now().toString(36).slice(-4);
        await chrome.storage.local.set({ browserId });
      }
    } catch {
      browserId = 'brw-' + Math.random().toString(36).slice(2, 10);
    }
  }
  return browserId;
}

async function getWsUrl() {
  try {
    const res = await chrome.storage.local.get(['wsTarget', 'wsUrl']);
    if (res && res.wsTarget && typeof res.wsTarget === 'string') target = res.wsTarget;
    if (res && res.wsUrl && typeof res.wsUrl === 'string' && res.wsUrl.length) wsUrl = res.wsUrl;
  } catch { /* keep in-memory defaults */ }
  // target is the source of truth; a stored wsUrl only matters for 'custom'.
  if (target === 'dev' || target === 'live') wsUrl = urlForTarget(target);
  return wsUrl;
}


async function getActiveTabId() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  return tabs && tabs.length ? tabs[0].id : null;
}

async function resolveTabId(tabId) {
  if (typeof tabId === 'number' && tabId > 0) return tabId;
  const id = await getActiveTabId();
  if (id == null) throw new Error('No active tab found and no tabId provided');
  return id;
}

// ---- toolbar icon ----------------------------------------------------------
function isConnected() { return !!(ws && ws.readyState === WebSocket.OPEN); }

async function paintIcon() {
  const on = isConnected();
  const key = String(on) + '|' + (enabled ? 'on' : 'off');
  if (key === connectedIconShown) return;
  connectedIconShown = key;
  const set = on ? CONFIG.iconOn : CONFIG.iconOff;
  try {
    await chrome.action.setIcon({
      path: { 16: set[16], 32: set[32], 48: set[48], 128: set[128] },
    });
  } catch { /* off-variant files missing in an older load - keep the manifest icon */
    try { await chrome.action.setIcon({}); } catch { /* ignore */ }
  }
  const title = on
    ? 'Yuki Browser Control \u2E7E connected'
    : enabled
      ? 'Yuki Browser Control \u2E7E not connected'
      : 'Yuki Browser Control \u2E7E disconnected';
  try { await chrome.action.setTitle({ title }); } catch { /* ignore */ }
}

// ---- connection lifecycle --------------------------------------------------
async function connect() {
  if (!enabled) return;
  if (connecting) return;
  if (ws && (ws.readyState === WebSocket.OPEN || ws.readyState === WebSocket.CONNECTING)) return;
  connecting = true;
  const url = await getWsUrl();
  let socket;
  try {
    socket = new WebSocket(url);
  } catch (e) {
    connecting = false;
    scheduleReconnect();
    return;
  }
  ws = socket;

  socket.onopen = async () => {
    connecting = false;
    reconnectAttempt = 0;
    lastMessageAt = Date.now();
    const id = await getBrowserId();
    let activeTabId = null;
    try { activeTabId = await getActiveTabId(); } catch { /* ignore */ }
    send({
      type: 'event', method: 'hello',
      payload: { browserId: id, browser: navigator.userAgent, protocol: CONFIG.protocol, version: CONFIG.version, activeTabId },
    });
    startHeartbeat();
    paintIcon();
  };

  socket.onmessage = (e) => {
    lastMessageAt = Date.now();
    handleServerMessage(e.data);
  };

  socket.onclose = () => {
    connecting = false;
    stopHeartbeat();
    // reset cached attach state on a full reconnect (browser may have restarted)
    paintIcon();
    scheduleReconnect();
  };

  socket.onerror = () => {
    try { socket.close(); } catch { /* ignore */ }
    paintIcon();
  };
}

function scheduleReconnect() {
  if (!enabled) return;
  if (reconnectTimer) return;
  const delay = Math.min(CONFIG.reconnectBaseMs * Math.pow(2, reconnectAttempt), CONFIG.reconnectMaxMs);
  reconnectAttempt += 1;
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    connect();
  }, delay);
}

function startHeartbeat() {
  stopHeartbeat();
  heartbeatTimer = setInterval(() => {
    if (ws && ws.readyState === WebSocket.OPEN && Date.now() - lastMessageAt > CONFIG.heartbeatMs) {
      send({ type: 'event', method: 'ping', payload: { t: Date.now() } });
    }
  }, CONFIG.heartbeatCheckMs);
}

function stopHeartbeat() {
  if (heartbeatTimer) { clearInterval(heartbeatTimer); heartbeatTimer = null; }
}

// ---- user settings (popup-driven) ------------------------------------------
/**
 * Resolve the endpoint for a named target. CONFIG keys are `liveWsUrl` / `devWsUrl`,
 * NOT `CONFIG.live` / `CONFIG.dev`: indexing CONFIG with the bare target name yields
 * undefined, and the WebSocket then silently never opens - which is exactly how the
 * Live/Dev picker came across as "broken" (verified with scripts/e2e-ax/spike6-host.js:
 * setTarget('dev') never lands a socket, setWsUrl with the same URL does).
 */
function urlForTarget(name) {
  if (name === 'dev') return CONFIG.devWsUrl;
  if (name === 'live') return CONFIG.liveWsUrl;
  return wsUrl; // custom
}

async function setEnabled(on) {
  enabled = !!on;
  try {
    await chrome.storage.local.set({
      enabled,
      wsTarget: target,
      wsUrl: target === 'custom' ? wsUrl : urlForTarget(target),
    });
  } catch { /* ignore */ }
  if (!enabled) {
    // Disconnect: drop the debugger from every tab we attached, close the socket,
    // and stop trying to reconnect until the user turns it back on.
    stopHeartbeat();
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    connecting = false;
    try {
      await detachAll();
    } catch { /* ignore */ }
    try { if (ws) ws.close(); } catch { /* ignore */ }
    ws = null;
    reconnectAttempt = 0;
  } else {
    reconnectAttempt = 0;
    connect();
  }
  paintIcon();
}

async function setTarget(name, customUrl) {
  if (name !== 'live' && name !== 'dev' && name !== 'custom') return;
  target = name;
  wsUrl = name === 'custom' ? String(customUrl || '') : urlForTarget(name);
  try { await chrome.storage.local.set({ wsTarget: target, wsUrl }); } catch { /* ignore */ }
  // Re-point the socket at the newly selected server.
  stopHeartbeat();
  if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
  connecting = false;
  try { if (ws) ws.close(); } catch { /* ignore */ }
  ws = null;
  reconnectAttempt = 0;
  if (enabled) connect();
  paintIcon();
}

// ---- CDP helper ------------------------------------------------------------
function cdp(tabId, method, params) {
  return new Promise((resolve, reject) => {
    try {
      chrome.debugger.sendCommand({ tabId }, method, params || {}, (result) => {
        const err = chrome.runtime.lastError;
        if (err) reject(new Error(err.message || 'CDP error'));
        else resolve(result);
      });
    } catch (e) {
      reject(e);
    }
  });
}

async function ensureAttached(tabId) {
  if (!attachedTabs.has(tabId)) {
    await new Promise((resolve, reject) => {
      try {
        chrome.debugger.attach({ tabId }, '1.3', () => {
          const err = chrome.runtime.lastError;
          if (err) reject(new Error('Attach failed: ' + (err.message || 'unknown')));
          else { attachedTabs.add(tabId); resolve(); }
        });
      } catch (e) { reject(e); }
    });
    // Enable the domains we rely on for monitoring + input. Best-effort.
    // DOM.enable is required by DOM.getContentQuads / getBoxModel /
    // resolveNode / setFileInputFiles; it used to be missing, which silently
    // pushed axClick's click-point maths into its "no quads" fallback.
    for (const m of ['Runtime.enable', 'Page.enable', 'Network.enable', 'DOM.enable']) {
      try { await cdp(tabId, m, {}); } catch { /* ignore */ }
    }
  }
  return tabId;
}

function detachTab(tabId) {
  attachedTabs.delete(tabId);
  // Any cached AX indices, armed file choosers or dialog bookkeeping for this
  // tab are meaningless once the debugger is gone.
  axByTab.delete(tabId);
  chooserArmed.delete(tabId);
  choosersByTab.delete(tabId);
  return new Promise((resolve) => {
    try {
      chrome.debugger.detach({ tabId }, () => { void chrome.runtime.lastError; resolve(); });
    } catch { resolve(); }
  });
}

async function detachAll() {
  await Promise.all(Array.from(attachedTabs).map((t) => detachTab(t)));
}

// CDP key resolution (name -> key/code/virtual keycode)
const KEY_MAP = {
  Enter: { key: 'Enter', code: 'Enter', vk: 13 },
  Tab: { key: 'Tab', code: 'Tab', vk: 9 },
  Escape: { key: 'Escape', code: 'Escape', vk: 27 },
  Backspace: { key: 'Backspace', code: 'Backspace', vk: 8 },
  Delete: { key: 'Delete', code: 'Delete', vk: 46 },
  Space: { key: ' ', code: 'Space', vk: 32 },
  ArrowUp: { key: 'ArrowUp', code: 'ArrowUp', vk: 38 },
  ArrowDown: { key: 'ArrowDown', code: 'ArrowDown', vk: 40 },
  ArrowLeft: { key: 'ArrowLeft', code: 'ArrowLeft', vk: 37 },
  ArrowRight: { key: 'ArrowRight', code: 'ArrowRight', vk: 39 },
  Home: { key: 'Home', code: 'Home', vk: 36 },
  End: { key: 'End', code: 'End', vk: 35 },
  PageUp: { key: 'PageUp', code: 'PageUp', vk: 33 },
  PageDown: { key: 'PageDown', code: 'PageDown', vk: 34 },
};

function resolveKey(name) {
  const k = String(name == null ? '' : name);
  if (KEY_MAP[k]) return KEY_MAP[k];
  if (k.length === 1) {
    const isUpper = k === k.toUpperCase() && k !== k.toLowerCase();
    return { key: k, code: 'Key' + k.toUpperCase(), vk: k.toUpperCase().charCodeAt(0) };
  }
  return { key: k, code: k, vk: 0 };
}

// ---- shadow-DOM-piercing selector helpers (gap #11) ------------------------
/**
 * Page-side deep query, injected **verbatim** into every selector-based command
 * so there is one definition and no chance of drift (same discipline as
 * AX_SET_VALUE_HELPER / AX_AUTOFILL_BODY).
 *
 * Why this exists: the AX layer already reaches inside web components (a
 * backendNodeId + quads do not care about frames of reference), but every
 * selector-based command used document.querySelector, which stops dead at a
 * shadow boundary. The result was the confusing pair "axClick worked, fill did
 * nothing".
 *
 * Order matters: light DOM is tried **first**, so a page that answers
 * document.querySelector behaves exactly as before and a deep match can never
 * silently win. Only **open** shadow roots are walkable — a closed root is
 * opaque to page JS by design, and is indistinguishable from "no shadow root"
 * (there is no probe for it), so a missing element inside one simply reports
 * as not found. __shadowPath() is the honest counterpart: when an element IS
 * found, it names the component it lives in.
 */
const DEEP_QUERY_BODY = `
  function __roots() {
    var out = [document], i = 0;
    while (i < out.length) {
      var r = out[i++], all;
      try { all = r.querySelectorAll('*'); } catch (e) { continue; }
      for (var j = 0; j < all.length; j++) { if (all[j].shadowRoot) out.push(all[j].shadowRoot); }
    }
    return out;
  }
  function __bad(sel) { throw new Error("invalid selector: " + sel); }
  function __q(sel) {
    var near = null;
    try { near = document.querySelector(sel); } catch (e) { __bad(sel); }
    if (near) return near;
    var roots = __roots();
    for (var i = 1; i < roots.length; i++) {
      var got;
      try { got = roots[i].querySelector(sel); } catch (e) { continue; }
      if (got) return got;
    }
    return null;
  }
  function __qa(sel) {
    var hits = [], roots = __roots();
    for (var i = 0; i < roots.length; i++) {
      var got;
      try { got = roots[i].querySelectorAll(sel); } catch (e) { __bad(sel); }
      for (var j = 0; j < got.length; j++) hits.push(got[j]);
    }
    return hits;
  }
  // getElementById, scoped to the tree the referrer lives in. "for=" and
  // aria-labelledby resolve inside the same shadow root as the referrer, never
  // across the document — so a global document.getElementById is wrong here.
  function __id(id, from) {
    var root = from && from.getRootNode ? from.getRootNode() : document;
    if (!root || !root.getElementById) return document.getElementById(id);
    return root.getElementById(id);
  }
  // "inside <my-widget> / <x-panel>" for the element's shadow ancestry, or ""
  // when it is plain light DOM. Reported so the caller knows the answer came
  // from a component rather than guessing why a selector "worked elsewhere".
  function __shadowPath(el) {
    var bits = [], n = el, guard = 0;
    while (n && guard++ < 30) {
      var root = n.getRootNode ? n.getRootNode() : null;
      if (!root || root === document) break;
      var host = root.host || null;
      if (!host) break;
      bits.unshift("<" + String(host.tagName || "node").toLowerCase() + ">" + (host.id ? "#" + host.id : ""));
      n = host;
    }
    return bits.join(" ");
  }
  // innerText across every root we can reach. A closed root's text is invisible
  // to page JS (as it is to a screen reader), so it is genuinely absent here.
  // Only the outermost elements of each shadow root are read so nested roots do
  // not repeat their host's content, and an exact-substring check skips content
  // already counted in the light DOM (a slotted node is still a document node).
  function __inner() {
    var joined = document.body ? (document.body.innerText || "") : "";
    var roots = __roots();
    for (var j = 1; j < roots.length; j++) {
      var sr = roots[j], kids;
      try { kids = sr.querySelectorAll("*"); } catch (e) { continue; }
      for (var k = 0; k < kids.length; k++) {
        var el = kids[k];
        // Skip anything that a parent inside THIS shadow root already covered.
        var p = el.parentElement;
        if (p && p.getRootNode() === sr) continue;
        var txt = el.innerText;
        if (!txt || joined.indexOf(txt) !== -1) continue;
        joined += "\\n" + txt;
      }
    }
    return joined;
  }`;

/**
 * Run `body` in the page with the deep-query helpers in scope. Values are
 * passed as `args` (bound to a0, a1, …) rather than interpolated, so a selector
 * or needle containing quotes cannot break the expression.
 */
async function pageEval(tabId, body, args, throwOnException) {
  const n = args ? args.length : 0;
  const sig = Array.from({ length: n }, (_, i) => 'a' + i).join(', ');
  const expression = '(function(' + sig + '){' + DEEP_QUERY_BODY + ' ' + body + ' })(' +
    (args || []).map((a) => jstr(a)).join(',') + ')';
  const res = await cdp(tabId, 'Runtime.evaluate', { expression, returnByValue: true });
  if (res && res.exceptionDetails && throwOnException) {
    const d = res.exceptionDetails;
    throw new Error((d.exception && d.exception.description) || d.text || 'Page evaluation failed');
  }
  if (res && res.exceptionDetails) return undefined;
  return res && res.result ? res.result.value : undefined;
}

/**
 * Same, but resolves `selector` first and binds the result to `el` (throwing
 * the standard "Element not found" when nothing matches). This is the shape
 * almost every selector-based action wants.
 */
async function pageEvalEl(tabId, selector, body, throwOnException) {
  return pageEval(tabId,
    'var el = __q(a0); if (!el) throw new Error("Element not found: " + a0); ' + body,
    [selector], throwOnException !== false);
}

// ---- command implementations ----------------------------------------------
async function statusCmd() {
  const tabs = await chrome.tabs.query({});
  const armed = [];
  for (const tid of chooserArmed) {
    const list = choosersByTab.get(tid) || [];
    if (list.length) armed.push({ tabId: tid, open: list.length });
  }
  return {
    connected: true,
    browserId: await getBrowserId(),
    version: CONFIG.version,
    protocol: CONFIG.protocol,
    tabCount: tabs.length,
    activeTabId: await getActiveTabId(),
    attachedTabs: Array.from(attachedTabs),
    session: sessionName || null,
    openDialogs: Array.from(dialogsByTab.keys()),
    fileChoosers: armed.length ? armed : undefined,
  };
}

async function listTabsCmd() {
  const tabs = await chrome.tabs.query({});
  const groups = await sessionGroupTitles();
  return {
    tabs: tabs.map((t) => ({
      id: t.id, windowId: t.windowId, url: t.url, title: t.title, active: t.active, pinned: t.pinned, index: t.index,
      groupId: t.groupId != null && t.groupId >= 0 ? t.groupId : null,
      group: t.groupId != null && t.groupId >= 0 && groups.get(t.groupId) ? groups.get(t.groupId).title : null,
    })),
    session: sessionName || null,
  };
}

async function getActiveTabCmd() {
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  if (!tabs || !tabs.length) return { error: 'No active tab' };
  return { id: tabs[0].id, url: tabs[0].url, title: tabs[0].title };
}

async function createTabCmd(p) {
  const tab = await chrome.tabs.create({ url: p.url, active: p.active !== false });
  let groupId = null;
  if (sessionName && p.group !== false) {
    groupId = await ensureSessionGroup(tab.id, sessionName, p.color);
  }
  return { tabId: tab.id, active: !!tab.active, session: sessionName || null, groupId };
}

async function focusTabCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await chrome.tabs.update(tabId, { active: true });
  const tab = await chrome.tabs.get(tabId);
  if (tab && tab.windowId != null) { try { await chrome.windows.update(tab.windowId, { focused: true }); } catch { /* ignore */ } }
  return { focused: true, tabId };
}

async function closeTabCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await chrome.tabs.remove(tabId);
  return { closed: true, tabId };
}

// ---- session / tab-group hygiene -------------------------------------------
/**
 * Put `tabId` into the session's Chrome tab group, creating the group (and
 * naming it after the session) on first use. Returns the groupId or null when
 * tab groups are unavailable (e.g. the permission was not granted).
 */
async function ensureSessionGroup(tabId, name, color) {
  if (tabId == null || !name) return null;
  try {
    const tab = await chrome.tabs.get(tabId);
    const windowId = tab.windowId;
    let groupId = sessionGroups.get(windowId);
    if (groupId != null) {
      try { await chrome.tabGroups.get(groupId); } catch { groupId = null; sessionGroups.delete(windowId); }
    }
    if (groupId == null) {
      groupId = await chrome.tabs.group({ tabIds: [tabId], createProperties: { windowId } });
    } else {
      await chrome.tabs.group({ tabIds: [tabId], groupId });
    }
    sessionGroups.set(windowId, groupId);
    try { await chrome.tabGroups.update(groupId, { title: name, color: color || 'blue' }); } catch { /* title is cosmetic */ }
    return groupId;
  } catch { return null; }
}

async function sessionGroupTitles() {
  const map = new Map();
  try {
    const groups = await chrome.tabGroups.query({});
    for (const g of groups) map.set(g.id, { title: g.title, color: g.color, collapsed: g.collapsed, windowId: g.windowId });
  } catch { /* no tabGroups permission */ }
  return map;
}

async function nameSessionCmd(p) {
  const raw = p.name == null ? '' : String(p.name).trim();
  const clear = p.clear === true || raw === '';
  sessionName = clear ? null : truncate(raw, 60);
  try { await chrome.storage.local.set({ sessionName: sessionName }); } catch { /* ignore */ }
  let groupId = null;
  if (sessionName) {
    groupId = await ensureSessionGroup(await getActiveTabId(), sessionName, p.color);
  }
  return {
    session: sessionName,
    cleared: clear,
    groupId: groupId,
    grouped: groupId != null,
    note: clear
      ? 'Session cleared — new tabs will no longer be grouped.'
      : (groupId != null
        ? 'Tabs opened from now on join the "' + sessionName + '" tab group (background unless active:true).'
        : 'Session name set, but tab grouping is unavailable (grant the "tabGroups" permission by reloading the extension).'),
  };
}

async function attachCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  return { attached: true, tabId };
}

async function detachCmd(p) {
  let tabId = (typeof p.tabId === 'number' && p.tabId > 0) ? p.tabId : await getActiveTabId();
  if (tabId == null) throw new Error('No active tab to detach');
  await detachTab(tabId);
  return { detached: true, tabId };
}

/**
 * Release the debugger from every tab this extension attached. Exposed because
 * `detachAll` is in the tool enum - the model needs a way to drop the "being
 * controlled by automated test software" banner from all tabs at once instead of
 * guessing which ones are still attached.
 */
async function detachAllCmd(p) {
  const tabs = Array.from(attachedTabs);
  await detachAll();
  return { detached: true, tabIds: tabs, count: tabs.length };
}

async function waitForTabComplete(tabId, timeoutMs) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    let t; try { t = await chrome.tabs.get(tabId); } catch { return true; }
    if (t && t.status === 'complete') return true;
    await sleep(120);
  }
  return false;
}

async function navigateCmd(p) {
  if (!p.url) throw new Error('navigate requires url');
  const tabId = await resolveTabId(p.tabId);
  await chrome.tabs.update(tabId, { url: p.url });
  const loadComplete = p.waitFor === false ? null : await waitForTabComplete(tabId, 8000);
  return { navigated: true, url: p.url, tabId, loadComplete };
}

async function backCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  await cdp(tabId, 'Runtime.evaluate', { expression: 'history.go(-1)', returnByValue: false });
  return { back: true, tabId };
}

async function forwardCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  await cdp(tabId, 'Runtime.evaluate', { expression: 'history.go(1)', returnByValue: false });
  return { forward: true, tabId };
}

async function reloadCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await chrome.tabs.reload(tabId);
  return { reloaded: true, tabId };
}

async function screenshotCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  if (p.fullPage) {
    const cap = await captureFullPage(tabId, p);
    const st = await stitchSlices(cap.slices, cap.contentW, cap.contentH, cap.vw);
    return {
      data: st.data, mimeType: 'image/png', fullPage: true,
      width: st.width, height: st.height, scale: st.scale,
      slices: cap.slices.length, cssHeight: cap.contentH, truncated: cap.truncated,
      fixedHidden: cap.fixedHidden,
    };
  }
  const shot = await cdp(tabId, 'Page.captureScreenshot', { format: 'png' });
  return { data: shot.data, mimeType: 'image/png', fullPage: false };
}

// ---- full-page capture (stitched) -------------------------------------------
// Chrome 158 ignores `captureBeyondViewport`: a clip larger than the viewport
// comes back at the right size with only the first viewport painted (white
// below), and a small clip comes back blank. So we scroll the page, capture the
// viewport at each offset, and stitch the slices with OffscreenCanvas. This also
// makes element screenshots work for elements taller than the viewport.
const FULLPAGE_MAX_CSS_HEIGHT = 8000;
const FULLPAGE_MAX_SLICES = 40;

async function getScroll(tabId) {
  try {
    const r = await cdp(tabId, 'Runtime.evaluate', {
      expression: '[window.scrollX || 0, window.scrollY || 0].join("|")',
      returnByValue: true,
    });
    const parts = String((r && r.result && r.result.value) || '0|0').split('|').map(Number);
    return { x: parts[0] || 0, y: parts[1] || 0 };
  } catch {
    return { x: 0, y: 0 };
  }
}

async function setScroll(tabId, x, y) {
  try {
    await cdp(tabId, 'Runtime.evaluate', {
      expression: 'window.scrollTo(' + Math.round(x) + ',' + Math.round(y) + ')',
      returnByValue: false,
    });
  } catch { /* ignore */ }
}

/**
 * Hide (or restore) fixed/sticky elements so they are not repeated in every
 * stitched slice. `visibility:hidden` keeps the layout intact.
 */
async function setFixedVisibility(tabId, hide) {
  // Deep query: a sticky header inside a web component would otherwise repeat
  // in every stitched slice, which is exactly what this function exists to stop.
  try {
    return (await pageEval(tabId,
      'var roots = __roots(), els = [];' +
      'for (var ri = 0; ri < roots.length; ri++) {' +
      '  var scope = roots[ri];' +
      '  var sel = (ri === 0) ? "body *" : "*";' +
      '  var got; try { got = scope.querySelectorAll(sel); } catch (e) { continue; }' +
      '  for (var z = 0; z < got.length; z++) els.push(got[z]);' +
      '}' +
      'var n = 0;' +
      'for (var i = 0; i < els.length; i++) {' +
      '  var el = els[i], cs = getComputedStyle(el);' +
      '  if (cs.position !== "fixed" && cs.position !== "sticky") continue;' +
      '  if (a0) {' +
      '    if (el.hasAttribute("data-yuki-vis")) continue;' +
      '    el.setAttribute("data-yuki-vis", el.style.visibility || "");' +
      '    el.style.visibility = "hidden"; n++;' +
      '  } else {' +
      '    if (!el.hasAttribute("data-yuki-vis")) continue;' +
      '    el.style.visibility = el.getAttribute("data-yuki-vis");' +
      '    el.removeAttribute("data-yuki-vis"); n++;' +
      '  }' +
      '}' +
      'return n;', [!!hide])) || 0;
  } catch {
    return 0;
  }
}

/** Scroll + capture the viewport until the whole page is covered. */
async function captureFullPage(tabId, p) {
  const m = await cdp(tabId, 'Page.getLayoutMetrics', {});
  const content = m.cssContentSize || m.contentSize || { width: 1280, height: 800 };
  const vp = m.cssLayoutViewport || m.cssVisualViewport || { clientWidth: 1280, clientHeight: 800 };
  // Prefer the page's own innerWidth/innerHeight: the layout metrics' clientWidth
  // excludes the scrollbar, which would skew the stitch scale (~0.8% on a 14px
  // scrollbar) and make cropped images slightly too tall.
  let vw = Math.round(vp.clientWidth || vp.width || 1280);
  let vh = Math.max(1, Math.round(vp.clientHeight || vp.height || 800));
  try {
    const r = await cdp(tabId, 'Runtime.evaluate', {
      expression: '[window.innerWidth, window.innerHeight].join("|")',
      returnByValue: true,
    });
    const parts = String((r && r.result && r.result.value) || '').split('|').map(Number);
    if (parts[0] > 0) vw = Math.round(parts[0]);
    if (parts[1] > 0) vh = Math.max(1, Math.round(parts[1]));
  } catch { /* keep layout metrics */ }
  const contentW = Math.ceil(content.width || vw);
  const fullH = Math.ceil(content.height || vh);
  const maxH = Number(p.maxHeight) > 0 ? Number(p.maxHeight) : FULLPAGE_MAX_CSS_HEIGHT;
  const contentH = Math.min(fullH, maxH);
  const orig = await getScroll(tabId);

  const slices = [];
  let target = 0;
  let fixedHidden = false;
  let stickyCount = 0;
  try {
    while (slices.length < FULLPAGE_MAX_SLICES) {
      // Keep fixed/sticky chrome out of every slice but the first one.
      if (slices.length >= 1 && !fixedHidden) {
        stickyCount = await setFixedVisibility(tabId, true);
        fixedHidden = true;
        await sleep(40);
      }
      await setScroll(tabId, 0, target);
      await sleep(70); // let the scroll settle and the frame update
      const at = await getScroll(tabId);
      const shot = await cdp(tabId, 'Page.captureScreenshot', { format: 'png' });
      slices.push({ y: Math.round(at.y), data: shot.data });
      if (at.y + vh >= contentH - 1) break;
      if (at.y < target - 1 && slices.length > 1) break; // scroll refused: stop
      target = at.y + vh;
    }
  } finally {
    if (fixedHidden) await setFixedVisibility(tabId, false);
    await setScroll(tabId, orig.x, orig.y);
  }
  return { slices, vw, vh, contentW, contentH, truncated: fullH > contentH, fixedHidden: stickyCount };
}

/** Stitch viewport slices into one image (device px, cropped to the content width). */
async function stitchSlices(slices, contentW, contentH, cssViewportWidth) {
  const first = await createImageBitmap(new Blob([b64ToBytes(slices[0].data)], { type: 'image/png' }));
  const scale = cssViewportWidth > 0 ? first.width / cssViewportWidth : 1;
  const srcW = Math.max(1, Math.min(first.width, Math.round(contentW * scale)));
  const outH = Math.max(1, Math.round(contentH * scale));
  const canvas = new OffscreenCanvas(srcW, outH);
  const ctx = canvas.getContext('2d');
  ctx.fillStyle = '#ffffff';
  ctx.fillRect(0, 0, srcW, outH);
  for (let i = 0; i < slices.length; i++) {
    let bmp = first;
    if (i > 0) bmp = await createImageBitmap(new Blob([b64ToBytes(slices[i].data)], { type: 'image/png' }));
    ctx.drawImage(bmp, 0, 0, srcW, bmp.height, 0, Math.round(slices[i].y * scale), srcW, bmp.height);
    if (i > 0 && typeof bmp.close === 'function') bmp.close();
  }
  if (typeof first.close === 'function') first.close();
  const blob = await canvas.convertToBlob({ type: 'image/png' });
  return { data: bytesToB64(new Uint8Array(await blob.arrayBuffer())), width: srcW, height: outH, scale };
}

// ---- #8a: JS dialogs (alert / confirm / prompt / beforeunload) -------------
function pushDialogLog(tabId, entry) {
  let arr = dialogLogByTab.get(tabId);
  if (!arr) { arr = []; dialogLogByTab.set(tabId, arr); }
  arr.push(entry);
  if (arr.length > DIALOG_LOG_MAX) arr.splice(0, arr.length - DIALOG_LOG_MAX);
}

async function dialogListCmd(p) {
  const only = (typeof p.tabId === 'number' && p.tabId > 0) ? p.tabId : null;
  const now = Date.now();
  const open = [];
  for (const [tid, d] of dialogsByTab) {
    if (only != null && tid !== only) continue;
    open.push({ tabId: tid, type: d.type, message: d.message, defaultPrompt: d.defaultPrompt || '', url: d.url, openMs: now - d.at });
  }
  const recent = [];
  for (const [tid, arr] of dialogLogByTab) {
    if (only != null && tid !== only) continue;
    for (const e of arr) recent.push({ tabId: tid, ...e });
  }
  recent.sort((a, b) => a.at - b.at);
  return { open, recent: recent.slice(-10) };
}

async function handleDialogCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  const action = p.action === 'dismiss' ? 'dismiss' : 'accept';
  await ensureAttached(tabId);
  const d = dialogsByTab.get(tabId);
  if (!d) {
    const recent = (dialogLogByTab.get(tabId) || []).slice(-1)[0];
    throw new Error('No dialog is open on tab ' + tabId + '.' +
      (recent ? ' The last dialog (' + recent.type + ': "' + truncate(recent.message, 120) + '") was already ' + recent.action + 'ed.' : ' Use dialogList to check.'));
  }
  const promptText = typeof p.promptText === 'string' ? p.promptText : (d.defaultPrompt || '');
  // Mark it so the javascriptDialogClosed event does not double-log it.
  d.pending = action;
  try {
    await cdp(tabId, 'Page.handleJavaScriptDialog', {
      accept: action === 'accept',
      promptText: d.type === 'prompt' ? promptText : undefined,
    });
  } catch (e) {
    delete d.pending;
    throw new Error('Could not ' + action + ' the ' + d.type + ' dialog: ' + ((e && e.message) || e));
  }
  dialogsByTab.delete(tabId);
  pushDialogLog(tabId, { type: d.type, message: d.message, action, promptText: d.type === 'prompt' ? promptText : undefined, at: Date.now() });
  return {
    handled: true, action, type: d.type, message: d.message,
    promptText: d.type === 'prompt' ? promptText : undefined, tabId,
  };
}

// ---- #8b: waitFor ----------------------------------------------------------
const WAIT_DEFAULT_MS = 5000;
const WAIT_MAX_MS = 60000;

function describeWait(condition, p) {
  switch (condition) {
    case 'element': return 'element "' + (p.selector || '?') + '" to be ' + (p.state || 'visible');
    case 'text': return 'text "' + truncate(p.text || '?', 80) + '" to appear';
    case 'url': return 'URL to match "' + (p.url || '?') + '"';
    case 'networkIdle': return 'network to go idle';
    case 'load': return 'the page to finish loading';
    case 'dialog': return 'a ' + (p.dialogType || 'JS') + ' dialog to open';
    default: return condition;
  }
}

/** One non-throwing check of the wait condition. Returns { ok, detail }. */
async function waitCheck(tabId, condition, p) {
  if (condition === 'dialog') {
    const d = dialogsByTab.get(tabId);
    if (!d) return { ok: false, detail: 'no dialog open' };
    if (p.dialogType && String(d.type) !== String(p.dialogType)) return { ok: false, detail: 'dialog is ' + d.type };
    return { ok: true, detail: d.type + ': ' + truncate(d.message, 160) };
  }

  if (condition === 'load') {
    let t = null;
    try { t = await chrome.tabs.get(tabId); } catch { /* tab gone */ }
    if (!t || t.status !== 'complete') return { ok: false, detail: 'tab status: ' + (t ? t.status : 'gone') };
    try {
      const res = await cdp(tabId, 'Runtime.evaluate', { expression: 'document.readyState', returnByValue: true });
      const rs = res && res.result && res.result.value;
      return rs === 'complete' ? { ok: true, detail: 'readyState complete' } : { ok: false, detail: 'readyState: ' + rs };
    } catch (e) {
      return { ok: false, detail: 'evaluate failed: ' + ((e && e.message) || e) };
    }
  }

  if (condition === 'networkIdle') {
    const idleMs = Number(p.idleMs) > 0 ? Number(p.idleMs) : 500;
    const arr = networkByTab.get(tabId) || [];
    const now = Date.now();
    const inflight = arr.filter((e) => !e.finished);
    if (inflight.length) return { ok: false, detail: inflight.length + ' request(s) in flight' };
    const last = arr.length ? (arr[arr.length - 1].at || 0) : 0;
    if (last && now - last < idleMs) return { ok: false, detail: 'last request ' + (now - last) + 'ms ago' };
    return { ok: true, detail: 'network idle' };
  }

  // The remaining conditions all need page JS.
  let expr;
  if (condition === 'element') {
    const state = String(p.state || 'visible').toLowerCase();
    try {
      const v = await pageEval(tabId,
        'var el = __q(a0); if (!el) return { found: false }; var r = el.getBoundingClientRect(); var s = getComputedStyle(el); ' +
        'var visible = r.width > 1 && r.height > 1 && s.visibility !== "hidden" && s.display !== "none" && Number(s.opacity) > 0; ' +
        'return { found: true, visible: visible, shadow: __shadowPath(el), text: ((el.innerText || el.value || "") + "").trim().slice(0, 120) };',
        [p.selector]);
      const vv = v || { found: false };
      const ok = state === 'attached' ? vv.found
        : state === 'hidden' ? (vv.found && !vv.visible)
          : state === 'detached' ? !vv.found
            : (vv.found && vv.visible);
      return { ok: !!ok, detail: vv.found ? (vv.visible ? 'visible: "' + truncate(vv.text, 80) + '"' : 'present but hidden') : 'not in DOM', shadow: vv.shadow || undefined };
    } catch (e) {
      return { ok: false, detail: 'evaluate failed: ' + ((e && e.message) || e) };
    }
  }

  if (condition === 'text') {
    const needle = String(p.text == null ? '' : p.text);
    if (!needle) throw new Error('waitFor condition "text" requires text');
    const ci = p.ignoreCase !== false;
    try {
      // innerText is blind to open shadow roots, so "text not present" used to
      // be a lie on any page built from web components. __qa('') walks every
      // root we can see; innerText (not textContent) keeps it WYSIWYG, so
      // display:none subtrees stay excluded.
      const v = await pageEval(tabId,
        'var t = __inner(); var hay = ' + (ci ? 't.toLowerCase()' : 't') + ', needle = ' + (ci ? 'String(a0).toLowerCase()' : 'a0') + '; ' +
        'var i = hay.indexOf(needle); return { hit: i !== -1, around: i === -1 ? "" : t.slice(Math.max(0, i - 40), i + needle.length + 40) };',
        [needle]);
      const vv = v || { hit: false };
      return { ok: !!vv.hit, detail: vv.hit ? 'found: "' + truncate(vv.around, 120) + '"' : 'text not present' };
    } catch (e) {
      return { ok: false, detail: 'evaluate failed: ' + ((e && e.message) || e) };
    }
  }

  if (condition === 'url') {
    const want = String(p.url == null ? '' : p.url);
    if (!want) throw new Error('waitFor condition "url" requires url');
    const cur = await currentTabUrl(tabId);
    if (!cur) return { ok: false, detail: 'no URL yet' };
    let ok;
    if (p.regex === true) {
      try { ok = new RegExp(want).test(cur); } catch (e) { throw new Error('Invalid url regex: ' + ((e && e.message) || e)); }
    } else if (p.exact === true) {
      ok = cur === want;
    } else {
      ok = cur.indexOf(want) !== -1;
    }
    return { ok, detail: 'current URL: ' + truncate(cur, 160) };
  }

  throw new Error('Unknown waitFor condition "' + condition + '". Use element | text | url | networkIdle | load | dialog.');
}

async function waitForCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  const raw = String(p.condition || p.for || (p.selector ? 'element' : p.text ? 'text' : p.url ? 'url' : '')).toLowerCase();
  // Conditions are matched case-insensitively but 'networkIdle' is camelCase internally.
  const condition = raw === 'networkidle' ? 'networkIdle' : raw;
  if (!condition) throw new Error('waitFor requires a condition: element | text | url | networkIdle | load | dialog');
  if (condition === 'element' && !p.selector) throw new Error('waitFor condition "element" requires a selector');
  const timeoutMs = Math.min(Math.max(Number(p.timeoutMs) || WAIT_DEFAULT_MS, 100), WAIT_MAX_MS);
  const intervalMs = Math.min(Math.max(Number(p.intervalMs) || 150, 50), 2000);
  const started = Date.now();
  let lastDetail = '';
  while (true) {
    // A dialog blocks page JS — surface it instead of polling into the void.
    const blocked = dialogsByTab.get(tabId);
    if (blocked && condition !== 'dialog') {
      throw new Error('A ' + blocked.type + ' dialog is blocking tab ' + tabId + ': "' + truncate(blocked.message, 160) +
        '". Handle it with handleDialog (accept/dismiss) and retry the wait.');
    }
    const r = await waitCheck(tabId, condition, p);
    if (r.ok) {
      const waitedMs = Date.now() - started;
      // Carry the shadow attribution through: "found it" is far less useful if
      // the caller cannot tell a light-DOM match from one that only became
      // reachable because the deep query crossed a component boundary.
      return { ok: true, condition, waitedMs, detail: r.detail, shadow: r.shadow || undefined, tabId };
    }
    if (r.detail) lastDetail = r.detail;
    if (Date.now() - started >= timeoutMs) {
      throw new Error('waitFor timed out after ' + timeoutMs + 'ms waiting for ' + describeWait(condition, p) +
        (lastDetail ? ' — last check: ' + lastDetail : ''));
    }
    await sleep(intervalMs);
  }
}

// ---- #9b: viewport control -------------------------------------------------
// Chrome sizes the tab's widget in *device* pixels, so a plain
// setDeviceMetricsOverride({width:900}) lands on 900/devicePixelRatio CSS pixels
// (818x545 on a 1.1x display). We compensate by the display's real DPR, which is
// stable per display, and remember the original size so reset can restore it.
const viewportByTab = new Map(); // tabId -> { dpr, width, height } (pre-override)

async function measureViewport(tabId) {
  try {
    const r = await cdp(tabId, 'Runtime.evaluate', {
      expression: '[window.devicePixelRatio || 1, window.innerWidth, window.innerHeight].join("|")',
      returnByValue: true,
    });
    const parts = String((r && r.result && r.result.value) || '1|0|0').split('|').map(Number);
    return { dpr: parts[0] > 0 ? parts[0] : 1, width: parts[1] || 0, height: parts[2] || 0 };
  } catch {
    return { dpr: 1, width: 0, height: 0 };
  }
}

async function setViewportCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  const rec = viewportByTab.get(tabId);

  if (p.reset === true) {
    try { await cdp(tabId, 'Emulation.clearDeviceMetricsOverride', {}); } catch { /* already clear */ }
    // Clearing the override does not restore the widget size Chrome shrank, so
    // re-apply the size the tab had before we touched it.
    let restored = null;
    if (rec && rec.width > 0 && rec.height > 0) {
      try {
        await cdp(tabId, 'Emulation.setDeviceMetricsOverride', {
          width: Math.round(rec.width * rec.dpr),
          height: Math.round(rec.height * rec.dpr),
          deviceScaleFactor: 1,
          mobile: false,
        });
        restored = { width: rec.width, height: rec.height };
      } catch { /* best effort */ }
    }
    viewportByTab.delete(tabId);
    return { reset: true, tabId, restored };
  }

  const width = Math.round(Number(p.width));
  const height = Math.round(Number(p.height));
  if (!(width > 0) || !(height > 0)) throw new Error('setViewport requires positive width and height (or reset:true)');
  const base = rec || await measureViewport(tabId);
  if (!rec && base.width > 0) viewportByTab.set(tabId, base);

  const dsf = Number(p.deviceScaleFactor) > 0 ? Number(p.deviceScaleFactor) : 1;
  const mobile = p.mobile === true;
  // How to ask for a CSS viewport. Desktop emulation sizes the widget in *device*
  // pixels, so the CSS size comes out request/DPR — we compensate by the display's
  // DPR. Mobile emulation is different: Chrome's "mobile: true" flag re-runs meta-
  // viewport fitting and paints a scale() on the page (so 390 asked becomes ~704
  // reported with devicePixelRatio 1.8 — exactly what the live suite saw). Playwright
  // does NOT use that flag for a real desktop tab; it pins the layout viewport with
  // `fixedLayout: true`, declares a screen size, and sets orientation separately.
  // We mirror that: fixedLayout gives width/height as exact CSS px, so no DPR
  // compensation is needed on the mobile path.
  let reqW = mobile ? Math.round(width) : Math.round(width * base.dpr);
  let reqH = mobile ? Math.round(height) : Math.round(height * base.dpr);
  // This Chrome build treats `mobile` as a mandatory positional param on
  // setDeviceMetricsOverride, so it must always be present. "Narrow/mobile" is
  // expressed with `fixedLayout: true` (pins the CSS layout viewport to width/
  // height) while keeping mobile:false, which avoids the meta-viewport auto-
  // fit/scale the mobile flag triggers.
  const build = () => {
    const o = { width: reqW, height: reqH, deviceScaleFactor: dsf, mobile: false };
    if (mobile) o.fixedLayout = true;
    return o;
  };
  await cdp(tabId, 'Emulation.setDeviceMetricsOverride', build());
  if (mobile) {
    // Declare the physical screen so mobile layout has something to lay out into,
    // and pin portrait orientation. Best-effort: older Chrome may reject these.
    try { await cdp(tabId, 'Page.setScreenSizeOverride', { width, height }); } catch { /* older Chrome */ }
    try { await cdp(tabId, 'Emulation.setOrientationOverride', { angle: width > height ? 90 : 0 }); } catch { /* older Chrome */ }
  }

  let actual = await measureViewport(tabId);
  let corrected = false;
  if (actual.width > 0 && actual.height > 0 &&
      (Math.abs(actual.width - width) > 1 || Math.abs(actual.height - height) > 1)) {
    reqW = Math.round(reqW * (width / actual.width));
    reqH = Math.round(reqH * (height / actual.height));
    await cdp(tabId, 'Emulation.setDeviceMetricsOverride', build());
    actual = await measureViewport(tabId);
    corrected = true;
  }

  const matched = Math.abs(actual.width - width) <= 1 && Math.abs(actual.height - height) <= 1;
  return {
    viewport: { width, height, deviceScaleFactor: dsf, mobile },
    achieved: { width: actual.width, height: actual.height },
    matched, corrected,
    dpr: base.dpr,
    original: base.width > 0 ? { width: base.width, height: base.height } : null,
    note: matched ? undefined
      : 'The page reports ' + actual.width + 'x' + actual.height + ' instead of ' + width + 'x' + height +
        (mobile ? ' — a page without <meta name="viewport"> uses a 980px layout viewport on mobile emulation.' : '.'),
    tabId,
  };
}

async function evalCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  if (!p.script) throw new Error('eval requires script');
  await ensureAttached(tabId);
  const res = await cdp(tabId, 'Runtime.evaluate', {
    expression: p.script, returnByValue: true, awaitPromise: p.awaitPromise !== false,
  });
  if (res && res.exceptionDetails) {
    const d = res.exceptionDetails;
    return { exception: true, text: (d.exception && d.exception.description) || d.text || 'JS exception' };
  }
  let value = res && res.result ? res.result.value : undefined;
  if (typeof value === 'undefined') value = res && res.result ? (res.result.description || null) : null;
  return { value, type: res && res.result ? res.result.type : 'undefined' };
}

function axNodeProperty(node, name) {
  if (!node || !Array.isArray(node.properties)) return undefined;
  const p = node.properties.find((x) => x.name === name);
  return p && p.value ? p.value.value : undefined;
}

/**
 * Read an AX boolean property. Chrome sends AXValue{type:'boolean',value:true}
 * for selected/checked/disabled (NOT the string 'true'), so a '=== "true"'
 * comparison silently never matched on a real browser - the e2e probe caught
 * this. Strings still show up in synthetic trees, so accept both.
 */
function axBoolProperty(node, name) {
  const v = axNodeProperty(node, name);
  return v === true || v === 'true';
}

function axNodeActionable(node) {
  if (node.ignored) return false;
  const role = node.role && node.role.value;
  if (!role) return false;
  if (AX_ACTIONABLE_ROLES.has(role)) return true;
  // contenteditable regions expose an "editable" property.
  const editable = axNodeProperty(node, 'editable');
  if (editable != null && editable !== false && editable !== 'false') return true;
  return false;
}

function axNodeValueSettable(node) {
  const role = node.role && node.role.value;
  if (AX_SETTABLE_ROLES.has(role)) return true;
  const editable = axNodeProperty(node, 'editable');
  if (editable != null && editable !== false && editable !== 'false') return true;
  return false;
}

function axIsNoiseRole(role) {
  return AX_NOISE_ROLES.has(String(role || '').toLowerCase());
}

/** One-line description of a node we skipped, used as a breadcrumb. */
function axLineBrief(node) {
  const role = (node.role && node.role.value) || 'node';
  const name = ((node.name && node.name.value) || '').trim();
  return role + (name ? ' "' + truncate(name, 40) + '"' : '');
}

/** Does the node satisfy an explicit role/name filter? opts._text is a RegExp. */
function axNodeMatchesFilter(node, opts) {
  if (opts._role && ((node.role && node.role.value) || '').toLowerCase().replace(/[\s_-]/g, '') !== opts._role) return false;
  if (!opts._text) return true;
  return opts._text.test(((node.name && node.name.value) || '').trim());
}

/**
 * Bottom-up pass over the AX forest deciding what deserves a line.
 *   .actionable — actionable nodes and their ancestors
 *   .named      — the above, plus named non-scaffold nodes and their ancestors
 * An unlabelled wrapper is only interesting because of what hangs off it, which
 * is why this has to be computed from the leaves up (a top-down rule would keep
 * every `<div>` on the page).
 */
function axUsefulSets(nodes) {
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const action = new Set();
  const named = new Set();
  const visiting = new Set();
  const visit = (node) => {
    // childIds is a tree in practice, but a cyclic/aliased graph would hang
    // the worker forever, so guard it.
    if (visiting.has(node.nodeId)) return;
    visiting.add(node.nodeId);
    for (const cid of (node.childIds || [])) {
      const c = byId.get(cid);
      if (c) visit(c);
    }
    const role = (node.role && node.role.value) || 'node';
    const hasName = !!(((node.name && node.name.value) || '').trim());
    // An actionable node is always worth a line. A purely presentational
    // wrapper is not — but it must still be printed if it is the route to
    // something that is, which is what the child loop below decides.
    if (axNodeActionable(node)) { action.add(node.nodeId); named.add(node.nodeId); }
    for (const cid of (node.childIds || [])) {
      const c = byId.get(cid);
      if (!c) continue;
      if (action.has(c.nodeId)) action.add(node.nodeId);
      if (named.has(c.nodeId)) named.add(node.nodeId);
    }
    if (hasName && !axIsNoiseRole(role)) named.add(node.nodeId);
  };
  for (const n of nodes) visit(n);
  return { actionable: action, named };
}

/**
 * Capture the accessibility tree and assign a stable element_index to every
 * actionable node. Records index -> { backendNodeId, ... } in axByTab so the
 * AX action methods (axClick / axSetValue / axType / ...) can act on indices.
 */
function captureAxTree(nodes, url, opts) {
  opts = opts || {};
  const limit = opts.limit == null ? AX_TREE_DEFAULT_LIMIT : opts.limit;
  const meta = { total: 0, shown: 0, actionable: 0, indexed: 0, dropped: { noise: 0, filtered: 0, depth: 0, limit: 0 }, truncated: false };
  if (!nodes || !nodes.length) return { tree: '(empty accessibility tree)', byIndex: new Map(), meta };
  const byId = new Map(nodes.map((n) => [n.nodeId, n]));
  const byIndex = new Map();
  let out = '';
  let lines = 0;
  let stopped = false;
  if (opts.name) opts._text = new RegExp(String(opts.name).replace(/[.*+?^${}()|[\]\\]/g, '\\$&'), 'i');
  if (opts.role) opts._role = String(opts.role).toLowerCase().replace(/[\s_-]/g, '');
  opts.filter = !!(opts._role || opts._text);
  // optOrdinal is assigned while walking siblings, so it is the option's position
  // among the option-role children of its AX parent (native <select> nests its
  // options under a MenuListPopup node, so parentId alone is not enough).
  const OPTION_ROLES = new Set(['option', 'menuitemradio', 'menuitemcheckbox']);
  const keep = axUsefulSets(nodes);
  const showSet = opts.interestingOnly ? keep.actionable : keep.named;
  const hiddenPath = [];
  const seen = new Set();
  const walk = (node, depth, optOrdinal, inside) => {
    if (stopped) return;
    // childIds is a tree in practice, but a cyclic/aliased graph would recurse
    // forever and hang the service worker, so mark what we've entered.
    if (seen.has(node.nodeId)) return;
    seen.add(node.nodeId);
    if (lines >= limit) { stopped = true; meta.dropped.limit++; return; }
    if (opts.maxDepth != null && depth > opts.maxDepth) { meta.dropped.depth++; return; }
    meta.total++;

    const role = (node.role && node.role.value) || 'node';
    const name = ((node.name && node.name.value) || '').trim();
    const act = axNodeActionable(node);
    if (act) meta.actionable++;

    // Two independent modes:
    //   explicit role/name filter -> print *only* matching nodes, their whole
    //     subtree (the `inside` flag, so role:"combobox" keeps its options), and
    //     an "…" breadcrumb of the named wrappers skipped on the way down.
    //   no filter -> prune: actionable + ancestors (interestingOnly) or those
    //     plus named landmarks (default).
    const matched = !!opts.filter && axNodeMatchesFilter(node, opts);
    const show = opts.verbose || inside || (opts.filter ? matched : showSet.has(node.nodeId));
    if (!show) {
      meta.dropped[opts.filter && !matched ? 'filtered' : 'noise']++;
      if (opts.filter && keep.named.has(node.nodeId)) {
        hiddenPath.push(axLineBrief(node));
        if (hiddenPath.length > 4) hiddenPath.shift();
      }
      // Still descend: a hidden wrapper may contain something worth printing.
      let nextOpt = 0;
      for (const cid of (node.childIds || [])) {
        const c = byId.get(cid);
        if (!c) continue;
        walk(c, depth + 1, OPTION_ROLES.has((c.role && c.role.value) || 'node') ? nextOpt++ : null, inside);
        if (stopped) return;
      }
      return;
    }

    // Ancestor breadcrumbs: filter output is otherwise a list of orphans, so
    // lead in with the chain of wrappers we skipped over.
    if (opts.filter && hiddenPath.length) {
      out += '  '.repeat(depth) + '  \u22EE ' + hiddenPath.join(' \u203A ') + '\n';
      lines++;
      hiddenPath.length = 0;
    }

    const val = axNodeProperty(node, 'value');
    let line = '  '.repeat(depth) + '- ' + role + (name ? ' "' + truncate(name, 80) + '"' : '');
    if (val != null && val !== '') line += ' value="' + truncate(String(val), 60) + '"';
    if (act) {
      // Index only nodes whose line is really in the output — that is the whole
      // point of the line budget (gap #21).
      const index = ++axSeq;
      byIndex.set(index, {
        backendNodeId: node.backendDOMNodeId,
        role,
        isValueSettable: axNodeValueSettable(node),
        isEditable: axNodeProperty(node, 'editable') != null && axNodeProperty(node, 'editable') !== false && axNodeProperty(node, 'editable') !== 'false',
        name,
        optOrdinal: optOrdinal == null ? null : optOrdinal,
      });
      line += '  \u269Fidx=' + index;
      if (optOrdinal != null) line += ' option=' + optOrdinal;
      // Surface the current selection so the model can confirm it took, and
      // say which options cannot be picked at all.
      if (axBoolProperty(node, 'selected') || axBoolProperty(node, 'checked')) line += ' |selected';
      if (axBoolProperty(node, 'disabled')) line += ' |disabled';
    }
    out += line + '\n';
    lines++;

    let nextOpt = 0;
    for (const cid of (node.childIds || [])) {
      const c = byId.get(cid);
      if (!c) continue;
      walk(c, depth + 1, OPTION_ROLES.has((c.role && c.role.value) || 'node') ? nextOpt++ : null,
        inside || (opts.filter ? matched : false));
      if (stopped) return;
    }
  };
  const root = nodes.find((n) => n.rootId === n.nodeId) || nodes[0];
  walk(root, 0, null, false);
  meta.shown = lines;
  meta.indexed = byIndex.size;
  meta.limit = limit;
  meta.truncated = stopped;
  if (stopped) {
    out += '[tree cut at the ' + limit + '-line limit — nothing past the cut was indexed; ' +
      're-run axTree with role/name/interestingOnly or a larger limit to reach the rest]\n';
  }
  const hiddenTotal = meta.dropped.noise + meta.dropped.filtered + meta.dropped.depth;
  if (hiddenTotal > 0) {
    out += '[' + hiddenTotal + ' line(s) hidden (' +
      ['noise', 'filtered', 'depth'].map((k) => meta.dropped[k] ? meta.dropped[k] + ' ' + k : null).filter(Boolean).join(', ') + ')' +
      (opts.filter || opts.interestingOnly ? ' \u2014 verbose:true shows them' : '') + ']\n';
  }
  return { tree: out, byIndex, meta };
}

/** Normalise the axTree filter/limit params once, so the tree code stays dumb. */
function axTreeOpts(p) {
  const o = {};
  if (p.role != null && String(p.role).trim() !== '') o.role = String(p.role).trim();
  if (p.name != null && String(p.name).trim() !== '') o.name = String(p.name).trim();
  if (p.interestingOnly) o.interestingOnly = true;
  if (p.verbose) o.verbose = true;
  if (p.maxDepth != null && Number(p.maxDepth) >= 0) o.maxDepth = Math.floor(Number(p.maxDepth));
  if (p.limit != null) {
    const n = Math.floor(Number(p.limit));
    if (!(n >= 1)) throw new Error('axTree limit must be a positive integer (or omit it for the default of ' + AX_TREE_DEFAULT_LIMIT + ' lines)');
    o.limit = Math.min(n, AX_TREE_MAX_LIMIT);
  }
  return o;
}

async function axTreeCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  const url = await currentTabUrl(tabId);
  const res = await cdp(tabId, 'Accessibility.getFullAXTree', {});
  const o = axTreeOpts(p);
  const { tree, byIndex, meta } = captureAxTree(res && res.nodes, url, o);
  // Indexed nodes must stay actionable: a filtered tree is a *view* of the page,
  // and it would be worse than useless if an index from it pointed somewhere the
  // full tree never had. So the whole mapping is kept, but only the printed
  // subset is advertised.
  axByTab.set(tabId, { url, byIndex, at: Date.now() });
  meta.filter = {
    ...(o.role ? { role: o.role } : {}),
    ...(o.name ? { name: o.name } : {}),
  };
  meta.interestingOnly = !!o.interestingOnly;
  if (o.maxDepth != null) meta.maxDepth = o.maxDepth;
  return { tree, indexed: byIndex.size, meta };
}

async function currentTabUrl(tabId) {
  try { const t = await chrome.tabs.get(tabId); return t && t.url ? t.url : null; } catch { return null; }
}

/** Resolve an element_index to its recorded AX target, guarding staleness. */
async function axTarget(tabId, elementIndex) {
  if (!Number.isInteger(elementIndex)) throw new Error('elementIndex must be an integer');
  const rec = axByTab.get(tabId);
  if (!rec) {
    throw new Error('No accessibility tree captured for this tab. Run axTree first to get element indices.');
  }
  const t = rec.byIndex.get(elementIndex);
  if (!t) {
    throw new Error('No accessibility element with index ' + elementIndex + '. Re-run axTree to get fresh indices (the page may have changed).');
  }
  const cur = await currentTabUrl(tabId);
  if (cur && rec.url && cur !== rec.url) {
    // Page navigated since capture — indices are stale.
    axByTab.delete(tabId);
    throw new Error('The page navigated since axTree was captured. Re-run axTree to get fresh element indices.');
  }
  return t;
}

/**
 * Run a helper function inside the page bound to the resolved AX node
 * (`this` = the DOM element), with user-gesture privileges. This mirrors how
 * ChatGPT's browser-use resolves an accessibility index to a node and then
 * calls a semantic helper via Runtime.callFunctionOn.
 */
async function callFunctionOn(tabId, target, fnDeclaration, arg) {
  const resolve = await cdp(tabId, 'DOM.resolveNode', { backendNodeId: target.backendNodeId });
  const objectId = resolve && resolve.object && resolve.object.objectId;
  if (!objectId) throw new Error('Could not resolve accessibility element to a DOM node (it may be stale). Re-run axTree.');
  try {
    const res = await cdp(tabId, 'Runtime.callFunctionOn', {
      objectId,
      functionDeclaration: fnDeclaration,
      arguments: [{ value: arg }],
      returnByValue: true,
      userGesture: true,
    });
    if (res && res.exceptionDetails) {
      const d = res.exceptionDetails;
      throw new Error((d.exception && d.exception.description) || d.text || 'AX action failed in the page');
    }
    return res && res.result ? res.result.value : undefined;
  } finally {
    try { await cdp(tabId, 'Runtime.releaseObject', { objectId }); } catch { /* ignore */ }
  }
}

/** Focus an AX node (optionally require it to be editable). */
async function axFocus(tabId, target, requireEditable) {
  const res = await callFunctionOn(tabId, target, AX_FOCUS_HELPER, { requireEditable: !!requireEditable });
  if (res === false) throw new Error('Could not focus accessibility element (it may be obscured or stale). Re-run axTree.');
  return res;
}

const AX_FOCUS_HELPER = `function(argument){
  if (!this.isConnected) throw new Error("Element is no longer connected");
  var editable = (this instanceof HTMLInputElement) || (this instanceof HTMLTextAreaElement) ||
    (this instanceof HTMLSelectElement) || (this instanceof HTMLElement && this.isContentEditable);
  if (argument && argument.requireEditable && !editable) throw new Error("Element is not editable");
  if (this instanceof HTMLElement) { try { this.scrollIntoView({ block: "center", inline: "center" }); } catch (e) {} }
  if (typeof this.focus === "function") this.focus();
  // Verification cannot use document.activeElement === this: for anything inside
  // a shadow root, activeElement is retargeted to the HOST, so that comparison is
  // always false and a focus that actually worked reads as a failure (axFocus
  // would then throw "Could not focus accessibility element" on every shadow
  // control). Ask the element's own root, which reports the focused node inside
  // it. getRootNode() returns a closed root too (we hold one of its elements), so
  // this works for closed roots as well.
  var root = this.getRootNode ? this.getRootNode() : document;
  if (root && root.activeElement === this) return true;
  if (document.activeElement === this) return true;
  var ae = document.activeElement;
  return !!(ae && ae.isContentEditable);
}`;

// ---- AX actions ------------------------------------------------------------

async function dispatchClickAt(tabId, x, y, opts) {
  const button = (opts && opts.button) || 'left';
  const clickCount = Math.max(1, (opts && opts.clickCount) || 1);
  const rx = Math.round(x), ry = Math.round(y);
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: rx, y: ry, button: 'none', pointerType: 'mouse' });
  for (let i = 0; i < clickCount; i++) {
    const cc = i + 1;
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x: rx, y: ry, button, clickCount: cc, pointerType: 'mouse' });
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x: rx, y: ry, button, clickCount: cc, pointerType: 'mouse' });
    if (i < clickCount - 1) await sleep(80);
  }
  return { x: rx, y: ry };
}

/**
 * Page-side actionability check + hit test, run with `this` bound to the AX
 * node. Mirrors Playwright's "element is obscured" diagnostics: it validates
 * the box, then probes candidate points with elementFromPoint and keeps the
 * first one that resolves to the element itself (or one of its descendants).
 * boxFrom: quads/boxModel (CDP) and getBoundingClientRect agree — both are
 * viewport-relative — so either source is safe here.
 */
const AX_HIT_TEST_HELPER = `function(argument){
  var o = argument || {};
  var el = this instanceof Element ? this : this.parentElement;
  if (this.isConnected === false || (!el) || el.isConnected === false) throw new Error("Element is no longer connected");
  if (!el.getBoundingClientRect) throw new Error("Element has no box to click (text or comment node)");
  var cs = window.getComputedStyle(el);
  var reasons = [];
  if (cs.display === 'none') reasons.push("display:none");
  if (cs.visibility === 'hidden' || cs.visibility === 'collapse') reasons.push("visibility:" + cs.visibility);
  if (cs.opacity === '0') reasons.push("opacity:0");
  if (typeof el.matches === "function" && el.matches(":disabled")) reasons.push("disabled");
  if (typeof el.getAttribute === "function" && el.getAttribute("aria-hidden") === "true") reasons.push("aria-hidden");
  try { el.scrollIntoView({ block: "center", inline: "center" }); } catch (e) {}
  var r = el.getBoundingClientRect();
  var box = { x: r.left, y: r.top, width: r.width, height: r.height };
  if (r.width < 1 || r.height < 1) reasons.push("no visible box (" + Math.round(r.width) + "x" + Math.round(r.height) + ")");
  var vw = window.innerWidth, vh = window.innerHeight;
  // Candidate points: center first, then a widening grid inside the box.
  var cands = [[0.5, 0.5]];
  var offs = [[0.5,0.25],[0.5,0.75],[0.25,0.5],[0.75,0.5],[0.25,0.25],[0.75,0.25],[0.25,0.75],[0.75,0.75],[0.5,0.1],[0.5,0.9]];
  for (var k = 0; k < offs.length; k++) cands.push(offs[k]);
  var blocker = null;
  var tried = 0;
  for (var i = 0; i < cands.length; i++) {
    var px = box.x + box.width * cands[i][0];
    var py = box.y + box.height * cands[i][1];
    if (px < 0 || py < 0 || px > vw || py > vh) continue;
    tried++;
    var hit = document.elementFromPoint(Math.round(px), Math.round(py));
    if (!hit) continue;
    if (hit === el || el.contains(hit)) {
      return { ready: true, x: px, y: py, box: box, tried: tried, reasons: reasons, blocker: null };
    }
    if (!blocker) {
      blocker = {
        tag: hit.tagName ? String(hit.tagName).toLowerCase() : "",
        id: hit.id || "",
        cls: (typeof hit.className === "string" ? hit.className : "").slice(0, 80),
        text: (hit.innerText || hit.textContent || "").replace(/\\s+/g, " ").trim().slice(0, 60),
        coversTarget: (typeof hit.contains === "function" && hit.contains(el)) || false
      };
    }
  }
  var pe = cs.pointerEvents;
  if (pe === 'none') {
    // The element is click-through by design: the event lands underneath it,
    // which is what a real user's click would do too.
    return { ready: true, x: box.x + box.width / 2, y: box.y + box.height / 2, box: box, tried: tried, reasons: reasons, blocker: null, pointerEventsNone: true };
  }
  return { ready: false, x: box.x + box.width / 2, y: box.y + box.height / 2, box: box, tried: tried, reasons: reasons, blocker: blocker };
}`;

async function axClickCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  const t = await axTarget(tabId, p.elementIndex);

  // Retries give transient overlays (tooltips, cookie banners, animations) a
  // chance to move or disappear; the helper re-scrolls and re-measures each pass.
  const attempts = Math.min(5, Math.max(1, p.force ? 1 : (p.attempts || 3)));
  let check = null;
  for (let i = 0; i < attempts; i++) {
    check = await callFunctionOn(tabId, t, AX_HIT_TEST_HELPER, null);
    if (check && check.ready) break;
    if (i < attempts - 1) await sleep(150);
  }
  if (!check) throw new Error('Hit test failed for accessibility element ' + p.elementIndex);

  if (!check.ready && !p.force) {
    const b = check.blocker;
    const why = (check.reasons && check.reasons.length) ? check.reasons.join(', ') : '';
    if (b) {
      const desc = '<' + (b.tag || 'element') + '>' + (b.id ? '#' + b.id : '') + (b.cls ? '.' + b.cls.split(/\s+/)[0] : '') + (b.text ? ' "' + b.text + '"' : '');
      throw new Error('AX element ' + p.elementIndex + ' is not clickable: it is covered by ' + desc +
        (b.coversTarget ? ' (an ancestor of the target)' : '') +
        '. ' + (why ? 'Other notes: ' + why + '. ' : '') +
        'Scroll it out from under the overlay first (axTree + axClick on the right spot), or pass force:true to click this point anyway.');
    }
    throw new Error('AX element ' + p.elementIndex + ' is not clickable' + (why ? ': ' + why : '') + ' (pass force:true to click anyway)');
  }

  const point = await dispatchClickAt(tabId, check.x, check.y, { button: p.button, clickCount: p.clickCount });
  return {
    clicked: true,
    x: point.x, y: point.y,
    elementIndex: p.elementIndex,
    role: t.role,
    button: p.button || 'left',
    clickCount: Math.max(1, p.clickCount || 1),
    hitTested: true,
    attempts: attempts,
    forced: !!p.force || undefined,
    pointerEventsNone: check.pointerEventsNone || undefined,
    obscured: check.ready ? (check.blocker ? 'partial' : undefined) : undefined,
  };
}

async function axSetValueCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  const t = await axTarget(tabId, p.elementIndex);
  if (t.isValueSettable === false && t.role !== 'option') {
    throw new Error('Accessibility element ' + p.elementIndex + ' (' + (t.role || 'node') + ') has no settable value');
  }
  const arg = {
    value: p.value,
    optionIndex: p.optionIndex == null ? null : p.optionIndex,
    option: p.option == null ? null : String(p.option),
  };
  const res = await callFunctionOn(tabId, t, AX_SET_VALUE_HELPER, arg);
  return {
    set: true,
    elementIndex: p.elementIndex,
    role: t.role,
    value: p.value,
    // The helper reports what actually landed (which option, and how many are
    // selected on a multi-select) so a mis-pick is visible immediately.
    option: res && typeof res === 'object' && res.kind === 'option' ? res : undefined,
    kind: res && typeof res === 'object' ? res.kind : undefined,
  };
}

/**
 * Pick an <option> on an AX-indexed control and report what got selected.
 * Works three ways, in this preference order:
 *   1. the AX element *is* an <option> (role="option" is actionable in axTree)
 *   2. an explicit optionIndex / option label / option value on a <select>
 *   3. an ARIA combobox/listbox: click the trigger, then click the option node
 * On a miss, the error lists the available options so the model can retry
 * with a real one instead of guessing again.
 */
async function axSelectOptionCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  const t = await axTarget(tabId, p.elementIndex);
  const arg = {
    optionIndex: p.optionIndex == null ? null : p.optionIndex,
    option: p.option == null ? null : String(p.option),
    value: p.value == null ? null : p.value,
  };
  let res;
  try {
    res = await callFunctionOn(tabId, t, AX_SELECT_OPTION_HELPER, arg);
  } catch (e) {
    const msg = (e && e.message) || String(e);
    // ARIA widgets only respond to trusted clicks. If the AX node is an ARIA
    // option, click it directly (its own index); if it is the trigger, click
    // the trigger so the widget opens, and tell the model to click the option
    // index next.
    if (/ARIA combobox\/listbox|ARIA option/i.test(msg)) {
      const check = await callFunctionOn(tabId, t, AX_HIT_TEST_HELPER, null);
      if (!check || !check.ready) throw e;
      const at = await dispatchClickAt(tabId, check.x, check.y, { button: p.button, clickCount: p.clickCount });
      return {
        selected: true,
        aria: true,
        elementIndex: p.elementIndex,
        role: t.role,
        clicked: true,
        at: { x: at.x, y: at.y },
        note: /ARIA option/i.test(msg)
          ? 'Clicked the ARIA option itself (trusted click). If the control was collapsed, click its trigger first, then retry here.'
          : 'Clicked the ARIA control to open it. Now axTree and axClick the option you want.',
      };
    }
    throw e;
  }
  return { selected: true, elementIndex: p.elementIndex, role: t.role, option: res };
}

const AX_SELECT_OPTION_HELPER = `function(argument){
  var o = argument || {};
  var self = this;
  if (!self.isConnected) throw new Error("Element is no longer connected");
  var pick = function(sel, want) {
    var opts = Array.from(sel.options);
    var opt = null;
    if (want.index != null && want.index !== false) {
      if (want.index < 0 || want.index >= opts.length) throw new Error("Option index " + want.index + " is out of range (" + opts.length + " options). " + describe(opts));
      opt = opts[want.index];
    } else if (want.label != null && want.label !== false) {
      var lab = String(want.label);
      var byLabel = opts.filter(function (x) { return (x.text || x.label || "").trim() === lab || (x.label || "").trim() === lab; });
      if (byLabel.length === 0) throw new Error("No option matches \\"" + lab + "\\". " + describe(opts));
      if (byLabel.length > 1) throw new Error("Option label \\"" + lab + "\\" is ambiguous (" + byLabel.length + " matches). Use optionIndex. " + describe(opts));
      opt = byLabel[0];
    } else if (want.value != null && want.value !== false) {
      var v = String(want.value);
      var byVal = opts.filter(function (x) { return x.value === v; });
      if (byVal.length !== 1) throw new Error("Option value \\"" + v + "\\" " + (byVal.length ? "is ambiguous" : "not found") + ". " + describe(opts));
      opt = byVal[0];
    }
    if (!opt) {
      // On a multiple-select the intended action is usually to set a SET of
      // options, so say so — the model can switch to axSetValue with an array
      // instead of guessing an optionIndex again.
      throw new Error("axSelectOption needs optionIndex, option (label) or value" +
        (sel.multiple ? " (this is a multi-select: use axSetValue with an array to set many options, or pass one optionIndex)" : "") +
        ". " + describe(opts));
    }
    if (opt.disabled) throw new Error("Option \\"" + (opt.text || opt.label || "") + "\\" is disabled. " + describe(opts));
    return { opt: opt, opts: opts };
  };
  function describe(opts) {
    return "Available options: " + opts.map(function (x, i) { return i + ":\\"" + ((x.text || x.label || "").trim()) + "\\"(value=" + x.value + (x.disabled ? ",disabled" : "") + ")"; }).join(" ");
  }
  var sset = Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, "selected").set;
  if (!sset) throw new Error("native selected setter unavailable");

  // 1) the AX element is itself an <option>
  if (self instanceof HTMLOptionElement) {
    var host = self.closest ? self.closest("select") : null;
    if (!host) throw new Error("Option is not inside a <select> (ARIA option? click the option element instead)");
    sset.call(self, true);
    if (!host.isConnected || Array.from(host.selectedOptions).indexOf(self) === -1) throw new Error("Select did not retain the requested option");
    self.dispatchEvent(new Event("change", { bubbles: true }));
    return { kind: "option", index: Array.prototype.indexOf.call(host.options, self), label: (self.text || self.label || "").trim(), value: self.value, selectValue: host.value, multiple: host.multiple, selectedCount: host.selectedOptions.length };
  }

  // 2) native <select>
  if (self instanceof HTMLSelectElement) {
    if (self.matches(":disabled")) throw new Error("Select is disabled");
    var want = { index: o.optionIndex, label: o.option, value: o.value };
    if (want.index === null && want.label === null && want.value === null) want.value = o.value;
    if (self.multiple && want.index === null && want.label === null) {
      throw new Error("This is a multi-select: pass optionIndex/option (multiple:true is only for value)");
    }
    var picked = pick(self, want);
    // Assigning .selected on one option of a single-select clears the others;
    // on a multiple-select it adds. Either way, verify the wanted one stuck.
    sset.call(picked.opt, true);
    if (!self.isConnected || Array.from(self.selectedOptions).indexOf(picked.opt) === -1) throw new Error("Select did not retain the requested option");
    self.focus();
    self.dispatchEvent(new Event("change", { bubbles: true }));
    return { kind: "option", index: Array.prototype.indexOf.call(self.options, picked.opt), label: (picked.opt.text || picked.opt.label || "").trim(), value: picked.opt.value, selectValue: self.value, multiple: self.multiple, selectedCount: self.selectedOptions.length };
  }

  // 3) ARIA combobox / listbox / option — no programmatic path, only clicks.
  var role = (self.getAttribute && self.getAttribute("role")) || "";
  if (role === "option" || self.matches("[role=option]")) {
    throw new Error("ARIA option: cannot be selected programmatically (needs a trusted click on this element).");
  }
  if (role === "combobox" || role === "listbox" || role === "menu" || role === "radiolist" || role === "tree" || role === "treeitem") {
    throw new Error("ARIA combobox/listbox: cannot be set programmatically. Click this control, then click the option element (each is a separate axTree index).");
  }
  throw new Error("Accessibility element does not expose options");
}`;

const AX_SET_VALUE_HELPER = `function(argument){
  var t = argument && argument.value;
  var self = this;
  var check = function(label, readonly) {
    if (!self.isConnected) throw new Error(label + " is no longer connected");
    if (self.matches(":disabled") || self.getAttribute("aria-disabled") === "true") throw new Error(label + " is disabled");
    if (readonly && (self instanceof HTMLInputElement || self instanceof HTMLTextAreaElement) && self.readOnly) throw new Error(label + " is read-only");
  };
  var notify = function() {
    self.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    self.dispatchEvent(new Event("change", { bubbles: true }));
  };
  var role = self.getAttribute("role");

  if (self instanceof HTMLInputElement && (self.type === "checkbox" || self.type === "radio")) {
    if (!["0","1","false","true"].includes(t)) throw new Error("Checkbox/radio value must be 0, 1, false, or true");
    check("Checkbox");
    var want = t === "1" || t === "true";
    var changed = self.checked !== want || (self.type === "checkbox" && self.indeterminate);
    var setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "checked").set;
    if (!setter) throw new Error("native checked setter unavailable");
    self.focus();
    setter.call(self, want);
    if (self.type === "checkbox") {
      var iset = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "indeterminate").set;
      if (iset) iset.call(self, false);
    }
    if (changed) notify();
    if (!self.isConnected || self.checked !== want) throw new Error("Checkbox did not retain the requested state");
    return { kind: self.type, checked: want };
  }

  if (self instanceof HTMLSelectElement) {
    check("Select");
    var opts = Array.from(self.options);
    var list = function () {
      return "Available options: " + opts.map(function (x, i) {
        return i + ":\\"" + ((x.text || x.label || "").trim()) + "\\"(value=" + x.value + (x.disabled ? ",disabled" : "") + ")";
      }).join(" ");
    };
    var sset = Object.getOwnPropertyDescriptor(HTMLOptionElement.prototype, "selected").set;
    if (!sset) throw new Error("native selected setter unavailable");

    // Multi-select: pass an array (or a "a, b" string) and every named option
    // is selected in one call; anything not named is deselected.
    if (self.multiple) {
      var wanted = Array.isArray(t) ? t : String(t == null ? "" : t).split(/[,|]/);
      if (!wanted.length) throw new Error("Multi-select needs at least one option. " + list());
      var chosen = [];
      for (var wi = 0; wi < wanted.length; wi++) {
        var w = String(wanted[wi]).trim();
        var byVal = opts.filter(function (x) { return x.value === w; });
        var byLbl = opts.filter(function (x) { return (x.text || x.label || "").trim() === w || (x.label || "").trim() === w; });
        var found = byVal.length === 1 ? byVal[0] : (byLbl.length === 1 ? byLbl[0] : null);
        if (!found) throw new Error("No option matches \\"" + w + "\\" (" + (wi + 1) + " of " + wanted.length + "). " + list());
        if (byVal.length > 1 || byLbl.length > 1) throw new Error("Option \\"" + w + "\\" is ambiguous. Use optionIndex with axSelectOption. " + list());
        if (found.disabled) throw new Error("Option \\"" + ((found.text || found.label || "").trim()) + "\\" is disabled. " + list());
        if (chosen.indexOf(found) === -1) chosen.push(found);
      }
      self.focus();
      for (var oi = 0; oi < opts.length; oi++) sset.call(opts[oi], chosen.indexOf(opts[oi]) !== -1);
      var selNow = Array.from(self.selectedOptions);
      if (selNow.length !== chosen.length) throw new Error("Multi-select kept " + selNow.length + " of " + chosen.length + " options");
      for (var ci = 0; ci < chosen.length; ci++) if (selNow.indexOf(chosen[ci]) === -1) throw new Error("Multi-select did not retain option \\"" + ((chosen[ci].text || chosen[ci].label || "").trim()) + "\\"");
      self.dispatchEvent(new Event("change", { bubbles: true }));
      // Report the picks so the model can confirm which options landed.
      return { kind: "option", multiple: true, selectedCount: selNow.length,
        selected: chosen.map(function (x) { return { index: opts.indexOf(x), label: (x.text || x.label || "").trim(), value: x.value }; }) };
    }

    var opt = opts.find(function (x) { return x.value === t; });
    if (!opt) {
      var byLabel = opts.filter(function (x) { return (x.text || x.label || "").trim() === String(t) || (x.label || "").trim() === String(t); });
      if (byLabel.length === 0) throw new Error("Select option not found. " + list());
      if (byLabel.length > 1) throw new Error("Select option label is ambiguous (" + byLabel.length + " matches). Use optionIndex with axSelectOption. " + list());
      opt = byLabel[0];
    }
    if (opt.disabled) throw new Error("Select option is disabled. " + list());
    var changedOpt = !opt.selected;
    self.focus();
    sset.call(opt, true);
    // selectedOptions is a live HTMLCollection (no indexOf) — copy it first.
    if (!self.isConnected || Array.from(self.selectedOptions).indexOf(opt) === -1) throw new Error("Select did not retain the requested option");
    if (changedOpt) notify();
    // Report the pick so the model can confirm the right option landed
    // (axSelectOption and the server formatter both surface this).
    return { kind: "option", index: opts.indexOf(opt), label: (opt.text || opt.label || "").trim(), value: opt.value,
             selectValue: self.value, multiple: false, selectedCount: 1 };
  }

  // ARIA widgets expose a "value" in the AX tree but cannot be set programmatically.
  if (!(self instanceof HTMLInputElement || self instanceof HTMLSelectElement || self instanceof HTMLTextAreaElement) &&
      self.getAttribute && /^(combobox|listbox|menu|radiolist|menuitem|tree|treeitem|table|row|rowheader|rowgroup|cell|columnheader|grid)$/.test(self.getAttribute("role") || "")) {
    throw new Error("ARIA " + self.getAttribute("role") + " cannot take a programmatic value. Click its options instead (axTree gives each option its own index, then axClick).");
  }

  if (self instanceof HTMLInputElement || self instanceof HTMLTextAreaElement) {
    var label = self instanceof HTMLTextAreaElement ? "Text area" : "Input";
    if (self instanceof HTMLInputElement && self.type === "file") {
      throw new Error("File inputs cannot be set with axSetValue; use axUploadFiles (elementIndex + files).");
    }
    check(label, true);
    self.focus();
    var proto = self instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
    var vset = Object.getOwnPropertyDescriptor(proto, "value").set;
    if (!vset) throw new Error("native value setter unavailable");
    var kb = function () {
      ["keydown","keypress","keyup"].forEach(function (k) {
        self.dispatchEvent(new KeyboardEvent(k, { bubbles: true, composed: true }));
      });
    };
    var prev = self.value;
    var next = t == null ? "" : String(t);
    kb();
    if (!self.isConnected || !self.matches(":focus")) throw new Error(label + " lost focus before setting its value");
    vset.call(self, next);
    if (self.value !== next) throw new Error(label + " rejected value");
    kb();
    if (prev !== self.value) notify();
    return { kind: self instanceof HTMLTextAreaElement ? "textarea" : "input", value: self.value };
  }

  if (self instanceof HTMLElement && self.isContentEditable) {
    check("Editable element");
    self.focus();
    var old = self.textContent || "";
    var nextCe = t == null ? "" : String(t);
    self.textContent = nextCe;
    if (old !== nextCe) {
      self.dispatchEvent(new InputEvent("input", { bubbles: true, composed: true, data: nextCe, inputType: "insertText" }));
      self.dispatchEvent(new Event("change", { bubbles: true }));
    }
    return { kind: "editable", value: nextCe };
  }

  throw new Error("Accessibility element does not expose a settable value (role=" + (self.tagName ? self.tagName.toLowerCase() : "node") + ")");
}`;

/**
 * Batch form autofill: one round trip that resolves N fields by label / selector
 * / name / placeholder and sets each with the same rules axSetValue uses (the
 * helper source is injected verbatim, so the two can never drift apart).
 * Reports a per-field result so the model knows which ones it still has to fix.
 */
async function axAutoFillCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  const raw = p.fields;
  if (!Array.isArray(raw) || !raw.length) {
    throw new Error('axAutoFill requires fields: [{ label|selector|name, value }, ...]');
  }
  const fields = raw.map((f) => ({
    selector: f && typeof f.selector === 'string' ? f.selector : null,
    label: f && f.label != null ? String(f.label) : (f && f.text != null ? String(f.text) : null),
    name: f && f.name != null ? String(f.name) : null,
    value: f && f.value != null ? (typeof f.value === 'boolean' ? (f.value ? '1' : '0') : f.value) : '',
    optional: !!(f && f.optional),
  }));
  const setSrc = AX_SET_VALUE_HELPER;
  // Both pieces are plain strings whose escapes have already been resolved by
  // the outer template literal, so splicing them into one page expression is
  // safe. Injecting the real helper verbatim means autofill rules can never
  // drift from axSetValue's.
  const expr = '(function(){\n' +
    DEEP_QUERY_BODY + '\n' +
    'var SET_VALUE = ' + setSrc + ';\n' +
    'var FIELDS = ' + JSON.stringify(fields) + ';\n' +
    AX_AUTOFILL_BODY +
    '\n})()';
  const res = await cdp(tabId, 'Runtime.evaluate', { expression: expr, returnByValue: true });
  if (res && res.exceptionDetails) {
    const d = res.exceptionDetails;
    throw new Error((d.exception && d.exception.description) || d.text || 'autofill failed in the page');
  }
  const v = (res && res.result && res.result.value) || {};
  const list = Array.isArray(v.fields) ? v.fields : [];
  const filled = list.filter((f) => f.ok).length;
  return {
    filled,
    total: list.length,
    fields: list,
    skipped: Array.isArray(v.skipped) ? v.skipped : [],
  };
}

const AX_AUTOFILL_BODY = `
  function eq(a, b) {
    a = String(a == null ? "" : a).replace(/\\s+/g, " ").trim().toLowerCase();
    b = String(b == null ? "" : b).replace(/\\s+/g, " ").trim().toLowerCase();
    return a !== "" && a === b;
  }
  function desc(el) {
    var tag = el.tagName ? String(el.tagName).toLowerCase() : "node";
    return tag + (el.id ? "#" + el.id : "") + (el.name ? "[name=" + el.name + "]" : "");
  }
  function resolve(f) {
    if (f.selector) {
      var bySel = null;
      try { bySel = __q(f.selector); } catch (e) { return { err: "invalid selector: " + e.message }; }
      if (!bySel) return { err: "selector not found: " + f.selector };
      return { el: bySel, shadow: __shadowPath(bySel) || undefined };
    }
    var want = f.label != null ? f.label : (f.name != null ? f.name : null);
    if (want == null) return { err: "field needs selector, label or name" };
    var found = [];
    var seen = [];
    function add(el) { if (el && seen.indexOf(el) === -1) { seen.push(el); found.push(el); } }
    // <label for=x> and labels wrapping a control. "for" and id references are
    // scoped to the shadow root the referrer lives in, hence __id(el, ...).
    var labels = __qa("label");
    for (var i = 0; i < labels.length; i++) {
      var lab = labels[i];
      if (eq(lab.textContent, want)) {
        if (lab.htmlFor) add(__id(lab.htmlFor, lab.getRootNode()));
        var inner = lab.querySelector("input,select,textarea,button");
        if (inner) add(inner);
      }
    }
    // aria-label / aria-labelledby
    var aria = __qa("[aria-label],[aria-labelledby]");
    for (var j = 0; j < aria.length; j++) {
      var a = aria[j];
      var label = a.getAttribute("aria-label") || "";
      if (!label && a.getAttribute("aria-labelledby")) {
        var ref = __id(a.getAttribute("aria-labelledby"), a.getRootNode());
        label = ref ? ref.textContent : "";
      }
      if (eq(label, want)) add(a);
    }
    // name= and placeholder=
    var named = __qa("[name]");
    for (var k = 0; k < named.length; k++) if (eq(named[k].getAttribute("name"), want)) add(named[k]);
    var ph = __qa("[placeholder]");
    for (var m = 0; m < ph.length; m++) if (eq(ph[m].getAttribute("placeholder"), want)) add(ph[m]);
    if (found.length === 0) return { err: "no control found for this label" };
    if (found.length > 1) {
      var descs = [];
      for (var n = 0; n < found.length; n++) descs.push(desc(found[n]));
      return { err: "label matches " + found.length + " controls (" + descs.join(", ") + "); use selector" };
    }
    return { el: found[0], shadow: __shadowPath(found[0]) || undefined };
  }
  function apply(el, value) {
    var ok = true, err = null;
    try { SET_VALUE.call(el, { value: value }); } catch (e) { ok = false; err = ((e && e.message) || String(e)) || "set failed"; }
    return { ok: ok, err: err };
  }
  function readback(el) {
    if (el instanceof HTMLSelectElement) {
      var sel = Array.from(el.selectedOptions).map(function (o) { return (o.text || o.label || "").trim(); });
      return { kind: "select", value: el.value, selected: sel };
    }
    if (el instanceof HTMLInputElement && el.type === "checkbox") return { kind: "checkbox", value: el.checked ? "1" : "0" };
    if (el instanceof HTMLInputElement && el.type === "radio") return { kind: "radio", value: el.checked ? "1" : "0" };
    if (el instanceof HTMLInputElement) return { kind: "input", value: el.value };
    if (el instanceof HTMLTextAreaElement) return { kind: "textarea", value: el.value };
    if (el.isContentEditable) return { kind: "editable", value: (el.textContent || "").trim() };
    return { kind: "node", value: null };
  }
  var results = [];
  var skipped = [];
  for (var q = 0; q < FIELDS.length; q++) {
    var f = FIELDS[q];
    var wantTxt = f.label != null ? f.label : (f.name != null ? f.name : (f.selector || ""));
    var r = resolve(f);
    if (r.err) {
      if (f.optional) skipped.push(wantTxt);
      else results.push({ field: wantTxt, ok: false, error: r.err });
      continue;
    }
    if (f.value === "" && f.optional) { skipped.push(wantTxt); continue; }
    var el = r.el;
    // ARIA widgets need clicks, not values; report it instead of throwing the
    // whole batch.
    var role = el.getAttribute && el.getAttribute("role");
    if (role && ["combobox", "listbox", "menu", "radiolist", "tree", "treeitem"].indexOf(role) !== -1 &&
        !(el instanceof HTMLInputElement || el instanceof HTMLSelectElement || el instanceof HTMLTextAreaElement)) {
      results.push({ field: wantTxt, ok: false, error: "ARIA " + role + " needs clicks (axTree + axClick on each option)", kind: "aria" });
      continue;
    }
    var applied = apply(el, f.value);
    if (!applied.ok) { results.push({ field: wantTxt, ok: false, error: applied.err, tag: desc(el) }); continue; }
    var rb = readback(el);
    results.push({ field: wantTxt, ok: true, value: f.value, tag: desc(el), readback: rb, shadow: r.shadow || undefined });
  }
  return { fields: results, skipped: skipped };
`;

// ---- file uploads ----------------------------------------------------------
//
// Facts verified against a real Chromium (scripts/e2e-ax/cdp-probe*.js):
//   * DOM.setFileInputFiles accepts backendNodeId / nodeId / objectId.
//   * It DOES fire input + change on the control (no manual dispatch needed).
//   * A single <input type=file> clamps to one file; `multiple` accepts many.
//   * A path that does not exist is accepted silently and arrives with size 0
//     (the extension has no filesystem, so this is the tell we surface).
//   * files: [] does NOT clear the control — the documented way is [''].
//   * Page.setInterceptFileChooserDialog + Page.fileChooserOpened capture the
//     chooser a real "Choose file" button opens, with its backendNodeId and
//     mode ('selectSingle' | 'selectMultiple'). The interception setting
//     survives navigation, but a pending chooser does NOT freeze the page (unlike
//     JS dialogs) and cannot be cancelled with Escape — disabling interception
//     is what releases it.
//
// Uploads are the one case where clicking is not enough: a page's own button
// opens a chooser that would otherwise sit unanswered, so the pair below covers
// both paths.

// tabId -> { url } recorded when interception was armed
const chooserArmed = new Set();
const chooserUrl = new Map();

/** tabId -> Array<{ backendNodeId, mode, frameId, at, url }> */
const choosersByTab = new Map();

/**
 * Resolve a CSS selector to a backendNodeId — **shadow-piercing**.
 * DOM.querySelector on the light-DOM root cannot see inside a web component,
 * which would reintroduce the exact "axUploadFiles by index works, by selector
 * silently misses" asymmetry #11 set out to remove. So we run the shared deep
 * query, get the element as a RemoteObject (objectId), and convert that back to
 * a backendNodeId.
 *
 * Use DOM.describeNode({ objectId }) directly. The tempting DOM.requestNode →
 * DOM.describeNode({ nodeId }) round trip is a trap: requestNode hands back
 * nodeId **0** unless the frontend DOM node index has already been built (i.e.
 * something called DOM.getDocument first), and `describeNode({ nodeId: 0 })`
 * then dies with "Could not find node with given id". The pre-#11 code got away
 * with it because DOM.getDocument was part of its flow; the deep-query rewrite
 * removed that priming call and every selector-based upload broke (live:
 * `axUploadFiles: Could not map "#fileAcc" to a DOM node`). describeNode({objectId})
 * returns a real backendNodeId with no priming at all, and it is correct for
 * nodes inside open shadow roots too — verified against light-DOM, open-shadow
 * and nested-shadow fixtures (see scripts/e2e-ax/probe-backendnode.js).
 */
async function selectorBackendNode(tabId, selector) {
  const expression = '(function(sel){' + DEEP_QUERY_BODY + ' return __q(sel); })(' + jstr(selector) + ')';
  const ev = await cdp(tabId, 'Runtime.evaluate', { expression, returnByValue: false });
  if (ev && ev.exceptionDetails) {
    const d = ev.exceptionDetails;
    throw new Error('invalid selector "' + selector + '": ' + ((d.exception && d.exception.description) || d.text || 'error'));
  }
  const objectId = ev && ev.result && ev.result.objectId;
  if (!objectId) throw new Error('No element matches selector "' + selector + '" (searched open shadow roots too)');
  try {
    const d = await cdp(tabId, 'DOM.describeNode', { objectId });
    if (!d || !d.node) throw new Error('Could not describe "' + selector + '"');
    if (!d.node.backendNodeId) {
      throw new Error('Could not map "' + selector + '" to a DOM node (CDP returned no backendNodeId for the match)');
    }
    return d.node.backendNodeId;
  } finally {
    try { await cdp(tabId, 'Runtime.releaseObject', { objectId }); } catch { /* ignore */ }
  }
}

async function fileChooserState(tabId) {
  const list = choosersByTab.get(tabId) || [];
  let url = null;
  try { const t = await chrome.tabs.get(tabId); url = t && t.url ? t.url : null; } catch { /* gone */ }
  return list.map((c) => ({
    backendNodeId: c.backendNodeId,
    mode: c.mode,
    frameId: c.frameId,
    openMs: Date.now() - c.at,
    stale: !!(c.url && url && c.url !== url),
  }));
}

async function axFileChooserCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  const action = p.action || 'status';

  if (action === 'arm') {
    await cdp(tabId, 'Page.setInterceptFileChooserDialog', { enabled: true });
    chooserArmed.add(tabId);
    const url = await currentTabUrl(tabId);
    if (url) chooserUrl.set(tabId, url);
    return { action: 'arm', armed: true, tabId, note: 'Click the page\u2019s upload button next, then read this back with action:"list" and answer it.' };
  }

  if (action === 'clear') {
    // Releases a chooser the model can\u2019t answer (Escape does nothing).
    await cdp(tabId, 'Page.setInterceptFileChooserDialog', { enabled: false });
    chooserArmed.delete(tabId);
    choosersByTab.delete(tabId);
    return { action: 'clear', cleared: true, tabId };
  }

  if (action === 'answer') {
    const files = Array.isArray(p.files) ? p.files.filter((f) => typeof f === 'string' && f.length) : [];
    const list = choosersByTab.get(tabId) || [];
    if (!list.length) throw new Error('No pending file chooser on this tab. Arm it first (action:"arm"), click the upload button, then action:"list".');
    const c = list[0];
    if (!files.length && p.clear !== true) throw new Error('answer needs files: ["/abs/path", ...] (or clear:true to cancel)');
    const target = p.clear === true ? [''] : files;
    await cdp(tabId, 'DOM.setFileInputFiles', { files: target, backendNodeId: c.backendNodeId });
    choosersByTab.delete(tabId);
    return { action: 'answer', answered: true, mode: c.mode, files: target, backendNodeId: c.backendNodeId };
  }

  if (action === 'list' || action === 'status') {
    const list = await fileChooserState(tabId);
    return {
      action: 'list',
      open: list,
      armed: chooserArmed.has(tabId),
      note: list.length
        ? 'Answer with action:"answer" and files:[...], or action:"clear" to cancel.'
        : (chooserArmed.has(tabId)
          ? 'Armed but nothing has opened yet — click the upload control (axClick or click) to trigger the chooser.'
          : 'Not armed. Call action:"arm" before clicking an upload button.'),
    };
  }
  throw new Error('axFileChooser action must be arm | list | answer | clear');
}

const FILE_INPUT_PROBE = `function(){
  if (!(this instanceof HTMLInputElement) || this.type !== "file") {
    throw new Error("Element is not a file input (" + (this.tagName ? this.tagName.toLowerCase() : "node") + ")");
  }
  if (this.matches(":disabled") || this.getAttribute("aria-disabled") === "true") throw new Error("File input is disabled");
  return { multiple: !!this.multiple, accept: this.accept || null, currentFiles: this.files.length };
}`;

const FILE_READBACK = `function(){
  if (!(this instanceof HTMLInputElement) || this.type !== "file") return null;
  return {
    count: this.files.length,
    names: Array.from(this.files).map(function(f){ return f.name; }),
    sizes: Array.from(this.files).map(function(f){ return f.size; }),
    types: Array.from(this.files).map(function(f){ return f.type || null; }),
    multiple: !!this.multiple
  };
}`;

async function axUploadFilesCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);

  const files = Array.isArray(p.files) ? p.files.filter((f) => typeof f === 'string' && f.length) : [];
  const clearing = p.clear === true || (files.length === 0 && p.files != null);
  if (!files.length && !clearing) {
    throw new Error('axUploadFiles requires files: ["/absolute/path", ...] (pass clear:true to empty the control)');
  }

  let target;
  let label;
  if (p.elementIndex != null) {
    const t = await axTarget(tabId, p.elementIndex);
    target = t;
    label = 'AX element #' + p.elementIndex + ' (' + (t.role || 'node') + ')';
  } else if (p.selector) {
    const backendNodeId = await selectorBackendNode(tabId, p.selector);
    target = { backendNodeId };
    label = 'element "' + p.selector + '"';
  } else {
    throw new Error('axUploadFiles requires elementIndex (from axTree) or selector');
  }

  const probe = await callFunctionOn(tabId, target, FILE_INPUT_PROBE, null);
  if (probe === false || !probe) throw new Error('Target is not a usable file input');
  if (!files.length && clearing && !probe.currentFiles) {
    return { uploaded: true, cleared: true, files: [], alreadyEmpty: true, label };
  }
  // CDP replaces the whole selection, and a single input keeps only the first
  // file — say so instead of letting the model count files that never landed.
  const effective = probe.multiple ? files : files.slice(0, 1);
  const payload = clearing ? [''] : effective;
  await cdp(tabId, 'DOM.setFileInputFiles', { files: payload, backendNodeId: target.backendNodeId });

  const back = await callFunctionOn(tabId, target, FILE_READBACK, null);
  const empty = clearing || payload.length === 0;
  const zeroSize = !empty && back && back.sizes && back.sizes.filter((s) => s === 0).length;
  return {
    uploaded: true,
    label,
    requested: files.length,
    set: effective.length,
    cleared: clearing || undefined,
    multiple: probe.multiple,
    accept: probe.accept || undefined,
    files: back ? back.names : [],
    sizes: back ? back.sizes : [],
    count: back ? back.count : 0,
    events: 'input+change dispatched by CDP',
    clamped: !probe.multiple && files.length > 1 ? files.length - 1 : undefined,
    warning: zeroSize
      ? (zeroSize + ' file(s) landed with size 0 — the path likely does not exist (CDP accepts missing paths silently); the extension cannot read your disk, so re-check the path on your machine')
      : undefined,
  };
}

/**
 * Editor-aware trusted typing. Mirrors ChatGPT's typeText: for each character
 * dispatch Input.dispatchKeyEvent with rawKeyDown (+ editor commands for
 * newline/tab) then a trusted `char` event with the text, then keyUp. This is
 * what contenteditable editors (e.g. Confluence's ProseMirror) actually accept.
 */
async function typeTextTrusted(tabId, text) {
  const chars = String(text == null ? '' : text).replace(/\r\n?/g, '\n').split('');
  for (const a of chars) {
    const isSpecial = (a === '\n' || a === '\t');
    const common = { key: isSpecial ? 'Unidentified' : a, windowsVirtualKeyCode: 0 };
    const down = { type: 'rawKeyDown', ...common };
    if (isSpecial) down.commands = [a === '\n' ? 'insertParagraph' : 'insertTab'];
    await cdp(tabId, 'Input.dispatchKeyEvent', down);
    if (!isSpecial) {
      await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'char', key: a, text: a, unmodifiedText: a });
    }
    await cdp(tabId, 'Input.dispatchKeyEvent', { type: 'keyUp', ...common });
  }
}

async function axTypeCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  if (p.elementIndex != null) {
    const t = await axTarget(tabId, p.elementIndex);
    await axFocus(tabId, t, true);
  }
  await typeTextTrusted(tabId, p.text);
  return { typed: true, elementIndex: p.elementIndex == null ? null : p.elementIndex, text: p.text };
}

async function axPressKeyCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  if (p.elementIndex != null) {
    const t = await axTarget(tabId, p.elementIndex);
    await axFocus(tabId, t, false);
  }
  const k = resolveKey(p.key);
  let text = (typeof p.text === 'string' && p.text !== '') ? p.text : null;
  if (text == null) {
    const raw = String(p.key == null ? '' : p.key);
    if (raw.length === 1 && !KEY_MAP[raw] && (p.modifiers || 0) === 0) text = raw;
  }
  await sendKeyCombo(tabId, {
    key: k.key, code: k.code, modifiers: p.modifiers || 0, text,
    windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk,
  });
  return { pressed: p.key, elementIndex: p.elementIndex == null ? null : p.elementIndex, modifiers: p.modifiers || 0, inserted: text || undefined };
}

async function axSelectTextCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  const t = await axTarget(tabId, p.elementIndex);
  await callFunctionOn(tabId, t, AX_SELECT_TEXT_HELPER, {
    text: p.text, prefix: p.prefix, suffix: p.suffix,
    selectionType: p.selectionType || 'text',
  });
  return { selected: true, elementIndex: p.elementIndex, text: p.text, selectionType: p.selectionType || 'text' };
}

const AX_SELECT_TEXT_HELPER = `function(argument){
  var e = argument;
  if (!this.isConnected) throw new Error("Cannot select text in a detached element");
  var el = this instanceof Element ? this : this.parentElement;
  if (el && el.matches(":disabled")) throw new Error("Cannot select text in a disabled element");
  if (!e.text || e.text.length === 0) throw new Error("Text to select must not be empty");
  var input = (this instanceof HTMLInputElement || this instanceof HTMLTextAreaElement) ? this : undefined;
  var hay = input ? input.value : (this.textContent || "");
  var prefix = e.prefix || ""; var suffix = e.suffix || "";
  var needle = prefix + e.text + suffix;
  var idx = hay.indexOf(needle);
  if (idx === -1) throw new Error("Text to select was not found");
  if (hay.indexOf(needle, idx + 1) !== -1) throw new Error("Text to select matches multiple locations");
  var s = idx + prefix.length;
  var st = e.selectionType === "cursor_after" ? s + e.text.length : s;
  var en = e.selectionType === "text" ? st + e.text.length : st;
  if (el instanceof HTMLElement) el.focus();
  if (input) { input.setSelectionRange(st, en); return true; }
  var walker = document.createTreeWalker(this, NodeFilter.SHOW_TEXT);
  var range = document.createRange(); var acc = 0; var placed = false;
  var node = this instanceof Text ? this : walker.nextNode();
  while (node) {
    var nlen = (node.textContent || "").length;
    if (!placed && st <= acc + nlen) { range.setStart(node, Math.max(st - acc, 0)); placed = true; }
    if (placed && en <= acc + nlen) {
      range.setEnd(node, Math.max(en - acc, 0));
      var sel = window.getSelection(); if (!sel) throw new Error("Could not access selection");
      sel.removeAllRanges(); sel.addRange(range); return true;
    }
    acc += nlen; node = walker.nextNode();
  }
  throw new Error("Selection range is outside the target element");
}`;

// ---- #9c: element screenshot ----------------------------------------------
// Measure the element in viewport CSS pixels after scrolling it into view.
// NOTE: CDP's Page.captureScreenshot `clip` is unreliable here (it is offset by
// the browser window chrome, so clips land on the wrong region and come back
// blank). Instead we capture the whole viewport and crop it with OffscreenCanvas,
// which is exact regardless of device pixel ratio.
const AX_RECT_HELPER = `function(){
  if (!this.isConnected) throw new Error("Element is no longer connected");
  var el = this instanceof Element ? this : this.parentElement;
  if (!el) throw new Error("Element has no box");
  try { el.scrollIntoView({ block: "center", inline: "center" }); } catch (e) {}
  var r = el.getBoundingClientRect();
  if (r.width < 1 || r.height < 1) throw new Error("Element has no visible box (" + Math.round(r.width) + "x" + Math.round(r.height) + ")");
  return {
    x: r.left, y: r.top, width: r.width, height: r.height,
    scrollX: window.scrollX || 0, scrollY: window.scrollY || 0,
    viewportWidth: window.innerWidth, viewportHeight: window.innerHeight,
    dpr: window.devicePixelRatio || 1,
  };
}`;

async function selectorPageRect(tabId, selector) {
  // pageEvalEl (not pageEval): the body reads `el`, which only the *El* variant
  // binds — deep-querying the selector and throwing the standard
  // "Element not found" when nothing matches, shadow roots included.
  return pageEvalEl(tabId, selector,
    'el.scrollIntoView({ block: "center", inline: "center" }); var r = el.getBoundingClientRect(); ' +
    'if (r.width < 1 || r.height < 1) throw new Error("Element has no visible box"); ' +
    'return { x: r.left, y: r.top, width: r.width, height: r.height, ' +
    'scrollX: window.scrollX || 0, scrollY: window.scrollY || 0, ' +
    'viewportWidth: window.innerWidth, viewportHeight: window.innerHeight, dpr: window.devicePixelRatio || 1 };');
}

function b64ToBytes(b64) {
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function bytesToB64(bytes) {
  let s = '';
  const CHUNK = 0x8000; // avoid "too many arguments" on apply()
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(s);
}

/** Crop a CSS-pixel rect out of a full-viewport PNG (scaled by devicePixelRatio). */
async function cropPng(b64, rect, dpr) {
  const blob = new Blob([b64ToBytes(b64)], { type: 'image/png' });
  const bmp = await createImageBitmap(blob);
  const sx = Math.max(0, Math.min(bmp.width - 1, Math.round(rect.x * dpr)));
  const sy = Math.max(0, Math.min(bmp.height - 1, Math.round(rect.y * dpr)));
  const sw = Math.max(1, Math.min(bmp.width - sx, Math.round(rect.width * dpr)));
  const sh = Math.max(1, Math.min(bmp.height - sy, Math.round(rect.height * dpr)));
  const canvas = new OffscreenCanvas(sw, sh);
  const ctx = canvas.getContext('2d');
  ctx.drawImage(bmp, sx, sy, sw, sh, 0, 0, sw, sh);
  if (typeof bmp.close === 'function') bmp.close();
  const outBlob = await canvas.convertToBlob({ type: 'image/png' });
  const buf = await outBlob.arrayBuffer();
  return { data: bytesToB64(new Uint8Array(buf)), width: sw, height: sh };
}

async function axScreenshotCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  let rect = null;
  let label;
  if (p.elementIndex != null) {
    const t = await axTarget(tabId, p.elementIndex);
    rect = await callFunctionOn(tabId, t, AX_RECT_HELPER, null);
    label = 'AX element #' + p.elementIndex + ' (' + (t.role || 'node') + ')';
  } else if (p.selector) {
    rect = await selectorPageRect(tabId, p.selector);
    label = 'element "' + p.selector + '"';
  } else {
    throw new Error('axScreenshot requires elementIndex (from axTree) or selector');
  }
  if (!rect) throw new Error('Could not measure ' + label + ' for a screenshot');

  const pad = Number(p.padding) > 0 ? Number(p.padding) : 0;
  const dpr = rect.dpr > 0 ? rect.dpr : 1;
  const vw = rect.viewportWidth || 0;
  const vh = rect.viewportHeight || 0;
  const region = {
    x: rect.x - pad,
    y: rect.y - pad,
    width: rect.width + pad * 2,
    height: rect.height + pad * 2,
  };
  const clipped = !!(vw && vh) &&
    (region.x < -0.5 || region.y < -0.5 || region.x + region.width > vw + 0.5 || region.y + region.height > vh + 0.5);

  let data = null;
  let imageSize = null;
  let stitched = false;
  let pageTruncated = false;

  if (!clipped) {
    // Fits in the viewport: capture it and crop (exact, one round trip).
    // Let the scroll from scrollIntoView() settle first (rAF is throttled in
    // background tabs, so sleep).
    await sleep(60);
    const vpShot = await cdp(tabId, 'Page.captureScreenshot', { format: 'png' });
    const cropped = await cropPng(vpShot.data, region, dpr);
    data = cropped.data;
    imageSize = { width: cropped.width, height: cropped.height };
  } else {
    // Taller/wider than the viewport: stitch the whole page and crop it in
    // document space (captureScreenshot's own clip is unusable, see above).
    const cap = await captureFullPage(tabId, p);
    const st = await stitchSlices(cap.slices, cap.contentW, cap.contentH, cap.vw);
    const docRegion = {
      x: region.x + (rect.scrollX || 0),
      y: region.y + (rect.scrollY || 0),
      width: region.width,
      height: region.height,
    };
    const cropped = await cropPng(st.data, docRegion, st.scale);
    data = cropped.data;
    imageSize = { width: cropped.width, height: cropped.height };
    stitched = true;
    pageTruncated = !!cap.truncated;
  }

  return {
    data, mimeType: 'image/png', label,
    elementIndex: p.elementIndex == null ? null : p.elementIndex,
    selector: p.selector || null,
    clip: {
      x: Math.round(region.x), y: Math.round(region.y),
      width: Math.round(region.width), height: Math.round(region.height),
    },
    elementSize: { width: Math.round(rect.width), height: Math.round(rect.height) },
    imageSize, dpr, stitched, pageTruncated,
    // stitched captures are complete unless the page itself was capped
    clipped: stitched ? pageTruncated : false,
    viewport: { width: Math.round(vw), height: Math.round(vh) },
  };
}

async function visibleElementsCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  const els = await pageEval(tabId,
    'var sels = \'a,button,input,select,textarea,[role="button"],[role="link"],[onclick],[tabindex]\';' +
    ' var out = []; __qa(sels).forEach(function(el){' +
    '   var r = el.getBoundingClientRect(); if (r.width < 2 || r.height < 2 || r.bottom < 0 || r.right < 0) return;' +
    '   var s = getComputedStyle(el); if (s.visibility === "hidden" || s.display === "none") return;' +
    '   out.push({ tag: el.tagName.toLowerCase(), text: ((el.innerText || el.value || el.getAttribute("aria-label") || "") + "").trim().slice(0, 80),' +
    '     role: el.getAttribute("role") || "", href: el.href || "", x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2),' +
    '     width: Math.round(r.width), height: Math.round(r.height), shadow: __shadowPath(el) || undefined });' +
    ' }); return out.slice(0, 400);');
  return { elements: els || [] };
}

async function linksCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  const links = await pageEval(tabId,
    'return __qa("a[href]").map(function(a){ return { href: a.href, text: (a.innerText || "").trim().slice(0, 120) }; }).slice(0, 500)');
  return { links: links || [] };
}

async function textCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  const t = await pageEval(tabId, 'return __inner();');
  return { text: t || '' };
}

// ---- #9d: reading mode (page -> markdown) ----------------------------------
// Page-side serializer: picks the main content root, drops boilerplate, then
// walks the DOM emitting headings / paragraphs / lists / tables / code / links.
const READ_PAGE_HELPER = `function(opts){
  opts = opts || {};
  var maxChars = Math.min(Math.max(Number(opts.maxChars) || 20000, 500), 60000);
  var SKIP = { script:1, style:1, noscript:1, template:1, svg:1, canvas:1, iframe:1, nav:1, aside:1, footer:1, form:1, button:1, select:1, textarea:1, input:1 };
  var BLOCKISH = { p:1, div:1, section:1, article:1, main:1, header:1, footer:1, aside:1, nav:1, ul:1, ol:1, li:1, table:1, pre:1, blockquote:1, figure:1, figcaption:1, dl:1, dt:1, dd:1, h1:1, h2:1, h3:1, h4:1, h5:1, h6:1, hr:1, form:1 };
  // Collapse runs of spaces/tabs but keep leading/trailing whitespace: trimming
  // here would glue words together across inline tags ("the **first** paragraph").
  function norm(s){ return String(s == null ? "" : s).replace(/\\u00a0/g, " ").replace(/[ \\t]+/g, " ").replace(/[ \\t]+\\n/g, "\\n"); }
  function inlineNode(n){
    if (n.nodeType === 3) return norm(n.nodeValue);
    if (n.nodeType !== 1) return "";
    var tag = n.tagName.toLowerCase();
    if (SKIP[tag]) return "";
    if (tag === "br") return "\\n";
    if (tag === "img") {
      var src = n.getAttribute("src") || "";
      if (!src) return "";
      return "![" + (n.getAttribute("alt") || "") + "](" + src + ")";
    }
    if (tag === "a") {
      var txt = inline(n).replace(/\\s+/g, " ").trim();
      var href = n.getAttribute("href") || "";
      if (!txt) return "";
      if (!href || href.charAt(0) === "#" || href.indexOf("javascript:") === 0) return txt;
      return "[" + txt + "](" + href + ")";
    }
    if (tag === "strong" || tag === "b") { var b = inline(n).trim(); return b ? "**" + b + "**" : ""; }
    if (tag === "em" || tag === "i") { var em = inline(n).trim(); return em ? "*" + em + "*" : ""; }
    if (tag === "code") { var c = (n.textContent || "").trim(); return c ? "\`" + c + "\`" : ""; }
    if (tag === "del" || tag === "s") { var d = inline(n).trim(); return d ? "~~" + d + "~~" : ""; }
    return inline(n);
  }
  function inline(el){
    var out = "";
    for (var i = 0; i < el.childNodes.length; i++) out += inlineNode(el.childNodes[i]);
    return out;
  }
  function liText(li){
    var buf = "";
    for (var i = 0; i < li.childNodes.length; i++) {
      var c = li.childNodes[i];
      if (c.nodeType === 1 && /^(ul|ol)$/i.test(c.tagName)) continue;
      buf += inlineNode(c);
    }
    return buf.replace(/\\s+/g, " ").trim();
  }
  function collectList(el, depth, lines){
    var ordered = el.tagName.toLowerCase() === "ol";
    var idx = 0;
    for (var i = 0; i < el.children.length; i++) {
      var li = el.children[i];
      if (li.tagName.toLowerCase() !== "li") continue;
      idx++;
      var indent = new Array(depth + 1).join("  ");
      var txt = liText(li);
      if (txt) lines.push(indent + (ordered ? idx + ". " : "- ") + txt);
      for (var j = 0; j < li.children.length; j++) {
        var sub = li.children[j];
        var st = sub.tagName.toLowerCase();
        if (st === "ul" || st === "ol") collectList(sub, depth + 1, lines);
      }
    }
  }
  function listMd(el, depth, out){
    var lines = [];
    collectList(el, depth, lines);
    if (lines.length) out.push(lines.join("\\n")); // tight list: no blank lines between items
  }
  function tableMd(tbl){
    var rows = tbl.querySelectorAll("tr");
    var lines = [];
    for (var i = 0; i < rows.length; i++) {
      var cells = rows[i].querySelectorAll("th,td");
      if (!cells.length) continue;
      var arr = [];
      for (var j = 0; j < cells.length; j++) arr.push(inline(cells[j]).replace(/\\s+/g, " ").trim());
      lines.push("| " + arr.join(" | ") + " |");
      if (i === 0) lines.push("|" + arr.map(function(){ return " --- "; }).join("|") + "|");
    }
    return lines.join("\\n");
  }
  var out = [];
  function walk(el, depth){
    for (var i = 0; i < el.children.length; i++) {
      var n = el.children[i];
      var tag = n.tagName.toLowerCase();
      if (SKIP[tag]) continue;
      var m = /^h([1-6])$/.exec(tag);
      if (m) {
        var h = inline(n).replace(/\\s+/g, " ").trim();
        if (h) out.push(new Array(Number(m[1]) + 1).join("#") + " " + h);
        continue;
      }
      if (tag === "p") { var pt = inline(n).trim(); if (pt) out.push(pt); continue; }
      if (tag === "pre") {
        var code = (n.textContent || "").replace(/\\s+$/, "");
        if (code.trim()) out.push("\`\`\`\\n" + code + "\\n\`\`\`");
        continue;
      }
      if (tag === "blockquote") {
        var bt = inline(n).trim();
        if (bt) out.push(bt.split("\\n").map(function(l){ return "> " + l; }).join("\\n"));
        continue;
      }
      if (tag === "ul" || tag === "ol") { listMd(n, 0, out); continue; }
      if (tag === "table") { var t = tableMd(n); if (t) out.push(t); continue; }
      if (tag === "hr") { out.push("---"); continue; }
      if (tag === "figcaption") { var fc = inline(n).trim(); if (fc) out.push("*" + fc + "*"); continue; }
      if (tag === "img") { var im = inlineNode(n); if (im) out.push(im); continue; }
      // Container with only inline content (e.g. <div>some text</div>): emit it,
      // otherwise its text would be silently dropped.
      var hasBlockChild = false;
      for (var k = 0; k < n.children.length; k++) {
        if (BLOCKISH[n.children[k].tagName.toLowerCase()]) { hasBlockChild = true; break; }
      }
      if (!hasBlockChild) {
        var loose = inline(n).replace(/\\s+/g, " ").trim();
        if (loose) out.push(loose);
        continue;
      }
      walk(n, depth + 1);
    }
  }
  // cloneNode() does NOT copy shadow roots, so a plain clone silently throws
  // away every web component's content — which is most of the text on pages
  // built from design systems. Deep-clone instead: light DOM first (slotted
  // nodes are still children of the host), then the shadow root's own template
  // content. In the clone a <slot> has no assigned nodes (assignment is not
  // part of the tree), so slotted text is never emitted twice.
  function deepClone(n, depth) {
    if (n.nodeType === 3 || n.nodeType === 8) return n.cloneNode(true);
    if (n.nodeType !== 1 || depth > 80) return n.cloneNode(true);
    var c;
    try { c = n.cloneNode(false); } catch (e) { return n.cloneNode(true); }
    var i;
    for (i = 0; i < n.childNodes.length; i++) c.appendChild(deepClone(n.childNodes[i], depth + 1));
    if (n.shadowRoot) {
      shadowSeen++;
      for (i = 0; i < n.shadowRoot.childNodes.length; i++) c.appendChild(deepClone(n.shadowRoot.childNodes[i], depth + 1));
    }
    return c;
  }
  var shadowSeen = 0;
  var root = (opts.selector && __q(opts.selector)) ||
    __q("article") || __q("main") ||
    __q("[role=main]") || document.body;
  if (!root) return { title: document.title, url: location.href, markdown: "", chars: 0, blocks: 0, truncated: false, shadowRoots: 0 };
  var clone;
  try { clone = deepClone(root, 0); } catch (e) { try { clone = root.cloneNode(true); } catch (e2) { clone = root; } }
  ["script","style","noscript","template","svg","canvas","iframe","nav","aside","footer","form","button","[aria-hidden=true]","[hidden]"].forEach(function(sel){
    var doomed;
    try { doomed = clone.querySelectorAll(sel); } catch (e) { return; }
    for (var i = doomed.length - 1; i >= 0; i--) { if (doomed[i].parentNode) doomed[i].parentNode.removeChild(doomed[i]); }
  });
  walk(clone, 0);
  var md = out.join("\\n\\n").replace(/\\n{3,}/g, "\\n\\n").trim();
  var truncated = md.length > maxChars;
  if (truncated) md = md.slice(0, maxChars) + "\\n\\n.[truncated at " + maxChars + " chars]";
  return {
    title: document.title || "",
    url: location.href,
    markdown: md,
    chars: md.length,
    blocks: out.length,
    truncated: truncated,
    // How many components we had to inline to get this text — a reader who
    // expected the page's markup to look different now knows why.
    shadowRoots: shadowSeen,
  };
}`;

async function readPageCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  const opts = { selector: p.selector || null, maxChars: Number(p.maxChars) || 20000 };
  // READ_PAGE_HELPER calls __q() from DEEP_QUERY_BODY, so the helper is
  // evaluated inside a scope that has the deep-query primitives defined.
  const res = await cdp(tabId, 'Runtime.evaluate', {
    expression: '(function(){' + DEEP_QUERY_BODY + ' return (' + READ_PAGE_HELPER + ')(' + jstr(opts) + '); })()',
    returnByValue: true,
  });
  if (res && res.exceptionDetails) {
    const d = res.exceptionDetails;
    throw new Error((d.exception && d.exception.description) || d.text || 'Reading mode failed');
  }
  const v = (res && res.result && res.result.value) || {};
  return {
    title: v.title || '', url: v.url || '', markdown: v.markdown || '',
    chars: v.chars || 0, blocks: v.blocks || 0, truncated: !!v.truncated,
    shadowRoots: v.shadowRoots || 0,
  };
}

async function htmlCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  if (!p.selector) {
    const res = await cdp(tabId, 'Runtime.evaluate', { expression: 'document.documentElement.outerHTML', returnByValue: true });
    return { html: (res && res.result && res.result.value) || '' };
  }
  // Deep query, and say which component the fragment came from — the caller
  // otherwise cannot tell "the page has no such element" from "it is inside a
  // web component", which is exactly the confusion #11 was about.
  const v = await pageEval(tabId, 'var el = __q(a0); return el ? { html: el.outerHTML, shadow: __shadowPath(el) } : null;', [p.selector]);
  if (!v) throw new Error('Element not found: ' + p.selector);
  return { html: v.html || '', shadow: v.shadow || undefined };
}

async function pageStructureCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  const res = await pageEval(tabId,
    'return { title: document.title, url: location.href, readyState: document.readyState, ' +
    'headings: __qa("h1,h2,h3").slice(0,40).map(function(h){ return { t: h.tagName, text: (h.innerText || h.textContent || "").trim().slice(0,120) }; }), ' +
    'linkCount: __qa("a[href]").length, formCount: __qa("form").length, ' +
    // Open shadow roots are reported as components: they hide content from a
    // DOM scraper, and knowing one is there is the difference between "the page
    // has no such text" and "go look inside the widget". __qa, not
    // document.querySelectorAll — a component rendered inside another
    // component's root is invisible to the light DOM and is exactly the case a
    // caller needs to be told about.
    'shadowRoots: __roots().length - 1, ' +
    'customElements: (function(){ var out = [], all = __qa("*"); ' +
    'for (var i = 0; i < all.length && out.length < 12; i++) { var t = String(all[i].tagName).toLowerCase(); ' +
    'if (t.indexOf("-") > 0 && all[i].shadowRoot && out.indexOf(t) === -1) out.push(t); } return out; })(), ' +
    'captcha: !!__q("iframe[src*=recaptcha],[id*=captcha i],[class*=captcha i],[name*=g-recaptcha]") };');
  return res || {};
}

async function evalPoint(tabId, selector) {
  const p = await pageEvalEl(tabId, selector,
    'el.scrollIntoView({ block: "center" }); var r = el.getBoundingClientRect(); ' +
    'return { x: Math.round(r.x + r.width / 2), y: Math.round(r.y + r.height / 2), w: Math.round(r.width), h: Math.round(r.height) };',
    true);
  if (!p) throw new Error('Element not found: ' + selector);
  return p;
}

async function viewportCenter(tabId) {
  try {
    const m = await cdp(tabId, 'Page.getLayoutMetrics', {});
    const vp = m.cssViewportSize || m.cssContentSize || { width: 1920, height: 1080 };
    return { x: Math.round(vp.width / 2), y: Math.round(vp.height / 2) };
  } catch { return { x: 960, y: 540 }; }
}

async function clickCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  const button = p.button || 'left';
  const clickCount = Math.max(1, p.clickCount || 1);
  let x, y;
  if (typeof p.x === 'number' && typeof p.y === 'number') { x = p.x; y = p.y; }
  else if (p.selector) { const pt = await evalPoint(tabId, p.selector); x = pt.x; y = pt.y; }
  else { const c = await viewportCenter(tabId); x = c.x; y = c.y; }

  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x, y, button: 'none', pointerType: 'mouse' });
  for (let i = 0; i < clickCount; i++) {
    const cc = i + 1;
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mousePressed', x, y, button, clickCount: cc, pointerType: 'mouse' });
    await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseReleased', x, y, button, clickCount: cc, pointerType: 'mouse' });
    if (i < clickCount - 1) await sleep(80);
  }
  return { clicked: true, x, y, button, clickCount };
}

async function insertText(tabId, text) {
  if (!text) return;
  await cdp(tabId, 'Input.insertText', { text: String(text) });
}

async function sendKeyCombo(tabId, { key, code, modifiers, text, windowsVirtualKeyCode, nativeVirtualKeyCode }) {
  const down = { type: 'keyDown', key: key, code: code, modifiers: modifiers || 0 };
  if (typeof text === 'string' && text !== '') down.text = text;
  if (windowsVirtualKeyCode) { down.windowsVirtualKeyCode = windowsVirtualKeyCode; down.nativeVirtualKeyCode = nativeVirtualKeyCode || windowsVirtualKeyCode; }
  await cdp(tabId, 'Input.dispatchKeyEvent', down);
  const up = { type: 'keyUp', key: key, code: code, modifiers: modifiers || 0 };
  if (windowsVirtualKeyCode) { up.windowsVirtualKeyCode = windowsVirtualKeyCode; up.nativeVirtualKeyCode = nativeVirtualKeyCode || windowsVirtualKeyCode; }
  await cdp(tabId, 'Input.dispatchKeyEvent', up);
}

async function fillCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  if (p.selector) {
    await pageEvalEl(tabId, p.selector,
      'el.scrollIntoView({ block: "center" }); if (el.focus) el.focus(); return true;');
  }
  if (p.clear !== false) {
    // Select existing content (Ctrl/Cmd+A) so the inserted text replaces it.
    await sendKeyCombo(tabId, { key: 'a', code: 'KeyA', modifiers: 2, windowsVirtualKeyCode: 65 });
  }
  await insertText(tabId, p.value == null ? '' : p.value);
  return { filled: true, selector: p.selector || null, value: p.value };
}

async function typeCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  if (p.selector) {
    await pageEvalEl(tabId, p.selector,
      'el.scrollIntoView({ block: "center" }); if (el.focus) el.focus(); return true;');
  }
  await insertText(tabId, p.text == null ? '' : p.text);
  return { typed: true, text: p.text };
}

async function keyCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  const k = resolveKey(p.key);
  // Derive the inserted character: an explicit p.text wins; otherwise a bare
  // printable single-char keypress with no modifiers inserts that character.
  let text = (typeof p.text === 'string' && p.text !== '') ? p.text : null;
  if (text == null) {
    const raw = String(p.key == null ? '' : p.key);
    if (raw.length === 1 && !KEY_MAP[raw] && (p.modifiers || 0) === 0) text = raw;
  }
  await sendKeyCombo(tabId, {
    key: k.key, code: k.code, modifiers: p.modifiers || 0, text,
    windowsVirtualKeyCode: k.vk, nativeVirtualKeyCode: k.vk,
  });
  return { pressed: p.key, modifiers: p.modifiers || 0, inserted: text || undefined };
}

async function hoverCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  let x, y;
  let label;
  if (p.elementIndex != null) {
    // Hover is the one pointer action that is routinely a *precondition* rather
    // than the goal (menus, tooltips, hover-only toolbars), so it needs to reach
    // an AX node like every other AX action does.
    const t = await axTarget(tabId, p.elementIndex);
    const rect = await callFunctionOn(tabId, t, AX_RECT_HELPER, null);
    if (!rect) throw new Error('Could not measure AX element ' + p.elementIndex + ' for a hover');
    x = rect.x + rect.width / 2;
    y = rect.y + rect.height / 2;
    label = 'AX element #' + p.elementIndex + ' (' + (t.role || 'node') + (t.name ? ' "' + truncate(t.name, 40) + '"' : '') + ')';
  } else if (typeof p.x === 'number' && typeof p.y === 'number') { x = p.x; y = p.y; }
  else if (p.selector) { const pt = await evalPoint(tabId, p.selector); x = pt.x; y = pt.y; }
  else { throw new Error('hover needs elementIndex (from axTree), selector, or x,y'); }
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseMoved', x: Math.round(x), y: Math.round(y), button: 'none', pointerType: 'mouse' });
  return { hovered: true, x: Math.round(x), y: Math.round(y), element: label || undefined, elementIndex: p.elementIndex == null ? undefined : p.elementIndex };
}

async function scrollCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  if (p.direction === 'top') { await cdp(tabId, 'Runtime.evaluate', { expression: 'window.scrollTo(0, 0)', returnByValue: false }); return { scrolled: true, to: 'top' }; }
  if (p.direction === 'bottom') { await cdp(tabId, 'Runtime.evaluate', { expression: 'window.scrollTo(0, document.body.scrollHeight)', returnByValue: false }); return { scrolled: true, to: 'bottom' }; }
  let x, y;
  if (typeof p.x === 'number' && typeof p.y === 'number') { x = p.x; y = p.y; }
  else { const c = await viewportCenter(tabId); x = c.x; y = c.y; }
  const amount = p.amount || 300;
  const dirSign = p.direction === 'up' ? -1 : p.direction === 'down' ? 1 : p.direction === 'left' ? -1 : p.direction === 'right' ? 1 : 0;
  const dx = (p.dx != null) ? p.dx : (p.direction === 'left' || p.direction === 'right' ? dirSign * amount : 0);
  const dy = (p.dy != null) ? p.dy : (p.direction === 'up' || p.direction === 'down' ? dirSign * amount : 0);
  await cdp(tabId, 'Input.dispatchMouseEvent', { type: 'mouseWheel', x, y, deltaX: dx, deltaY: dy, pointerType: 'mouse' });
  return { scrolled: true, dx, dy };
}

async function scrollToCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  await ensureAttached(tabId);
  if (!p.selector) throw new Error('scrollTo requires selector');
  const found = await pageEval(tabId, 'var el = __q(a0); if (el) el.scrollIntoView({ block: "center" }); return !!el;', [p.selector]);
  if (!found) throw new Error('Element not found: ' + p.selector);
  return { scrolledTo: p.selector };
}

function pushNetwork(entry) {
  let arr = networkByTab.get(entry.tabId);
  if (!arr) { arr = []; networkByTab.set(entry.tabId, arr); }
  entry.at = Date.now();
  arr.push(entry);
  if (arr.length > 500) arr.splice(0, arr.length - 500);
}

/** Find a recorded request by CDP requestId (newest match wins). */
function findNetwork(tabId, reqId) {
  const arr = networkByTab.get(tabId) || [];
  for (let i = arr.length - 1; i >= 0; i--) if (arr[i].reqId === reqId) return arr[i];
  return null;
}

/**
 * Filter the per-tab request ring buffer. `filter`/`urlIncludes` is a
 * case-insensitive URL substring; `status` keeps only that status code;
 * `xhr` restricts to fetch/XHR/document-ish resource types.
 */
function filterNetwork(arr, p) {
  let out = arr;
  const sub = p.filter != null ? p.filter : p.urlIncludes;
  if (sub != null && String(sub) !== '') {
    const needle = String(sub).toLowerCase();
    out = out.filter((e) => String(e.url || '').toLowerCase().includes(needle));
  }
  if (p.status != null && Number(p.status) > 0) out = out.filter((e) => e.status === Number(p.status));
  if (p.method) out = out.filter((e) => String(e.method || '').toUpperCase() === String(p.method).toUpperCase());
  if (p.xhr) out = out.filter((e) => XHR_TYPES.has(e.type || ''));
  return out;
}
const XHR_TYPES = new Set(['XHR', 'Fetch', 'Script', 'Document', 'WebSocket', 'Other']);

/**
 * Build a HAR 1.2 log from the recorded requests. Not a real HAR: we never see
 * request/response bodies here (that is getResponseBody, one at a time) and
 * timings are coarse, so both are flagged rather than invented. It is still the
 * shape every HAR viewer expects, which is what makes "dump the network log"
 * useful without a 40k-char JSON dump.
 */
function buildHar(tabId, arr) {
  const entries = arr.filter((e) => e.status != null || e.failed).map((e) => {
    const started = new Date(e.startAt || e.at || Date.now()).toISOString();
    const ms = (e.endTs != null && e.startTs != null) ? Math.max(0, Math.round((e.endTs - e.startTs) * 1000)) : 0;
    return {
      startedDateTime: started,
      time: ms,
      request: {
        method: e.method || 'GET', url: e.url, httpVersion: 'HTTP/1.1',
        cookies: [], headers: e.requestHeaders || [],
        queryString: [], headersSize: -1, bodySize: -1,
      },
      response: {
        status: e.status || 0, statusText: e.statusText || '', httpVersion: 'HTTP/1.1',
        cookies: [], headers: e.responseHeaders || [],
        content: { size: e.encodedDataLength == null ? -1 : e.encodedDataLength, mimeType: e.mimeType || 'application/octet-stream' },
        redirectURL: '', headersSize: -1, bodySize: -1,
      },
      cache: {},
      timings: { blocked: -1, dns: -1, connect: -1, ssl: -1, send: 0, wait: ms, receive: -1 },
      _yuki: { requestId: e.reqId, type: e.type || undefined, fromCache: e.fromCache || undefined, failed: e.failed || undefined, errorText: e.errorText || undefined },
    };
  });
  return {
    log: {
      version: '1.2',
      creator: { name: 'Yuki Browser Control', version: CONFIG.version },
      pages: [{ title: '', startedDateTime: entries.length ? entries[0].startedDateTime : new Date().toISOString(), id: 'tab' + tabId }],
      entries,
      // Bodies and precise timings are not observable from the event log alone;
      // say so instead of leaving a viewer to guess.
      comment: 'Captured from CDP network events. Bodies are omitted (use network{bodyOf}); timings beyond `wait` are unavailable.',
    },
  };
}

/**
 * `network` — list captured requests, fetch one response body, or dump a HAR.
 *   {filter, status, method, xhr, limit}   list (newest last, numbered)
 *   {bodyOf:"<requestId>"|N, maxChars}     one recorded response body
 *   {har:true, ...filters}                 HAR 1.2 log
 */
async function networkCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  if (p.clear) networkByTab.delete(tabId);
  // getResponseBody needs the Network domain live on this tab.
  await ensureAttached(tabId);
  const all = networkByTab.get(tabId) || [];
  if (!all.length) {
    return {
      requests: [],
      note: 'No requests recorded for this tab yet. Traffic is only captured while the debugger is attached, so navigate (or reload) after attaching, then use waitFor{condition:"networkIdle"} before listing.',
    };
  }
  const sel = filterNetwork(all, p);

  if (p.har) {
    const har = buildHar(tabId, sel);
    return { har, entries: har.log.entries.length, scanned: all.length };
  }

  if (p.bodyOf != null || p.bodyFor != null) {
    const want = p.bodyOf != null ? p.bodyOf : p.bodyFor;
    let rec = null;
    if (typeof want === 'number' && Number.isFinite(want)) {
      // Numbered convenience: 1-based over the *filtered* list, negative
      // counting from the end (-1 = most recent). The resolved URL is echoed so
      // a list that shifted underneath the caller is visible, not silent.
      const n = want < 0 ? sel.length + want : want - 1;
      if (n < 0 || n >= sel.length) {
        throw new Error('No request #' + want + ' in the ' + sel.length + ' matching request(s) (1-based, or negative from the end). ' +
          'Re-run network with the same filter to refresh the numbering, or pass bodyOf with a requestId.');
      }
      rec = sel[n];
    } else {
      rec = findNetwork(tabId, String(want));
      if (!rec) {
        throw new Error('No recorded request with id "' + want + '". Run network{filter:...} to list the ' + all.length +
          ' captured request(s) and their ids, then pass one as bodyOf.');
      }
    }
    const maxChars = Math.min(Math.max(Number(p.maxChars) || 20000, 200), 60000);
    let res;
    try {
      res = await cdp(tabId, 'Network.getResponseBody', { requestId: rec.reqId });
    } catch (e) {
      const msg = (e && e.message) || String(e);
      throw new Error('Could not read the response body for ' + truncate(rec.url, 120) + ' (' + (rec.status || '?') + '): ' + msg +
        '. Chrome keeps bodies in a bounded cache and drops streamed/blob responses, so re-navigate and read the body immediately ' +
        '(waitFor{condition:"networkIdle"} then network{filter, bodyOf}), or call the endpoint again with eval:{script:"fetch(...)"} which works with the page\u2019s own session.');
    }
    let body = res && res.body != null ? String(res.body) : '';
    const base64 = !!(res && res.base64Encoded);
    let binaryNote = null;
    if (base64) {
      // Decoding binary into a text result would be useless; report what it is.
      const raw = atob(body.slice(0, Math.min(body.length, 120000)));
      binaryNote = 'base64 ' + raw.length + '-byte ' + (rec.mimeType || 'binary') + ' body (not decoded into text)';
      body = '';
    }
    const total = body.length;
    const truncated = total > maxChars;
    if (truncated) body = body.slice(0, maxChars);
    return {
      body,
      requestId: rec.reqId,
      url: rec.url,
      status: rec.status,
      mimeType: rec.mimeType || null,
      bytes: rec.encodedDataLength == null ? null : rec.encodedDataLength,
      encoding: base64 ? 'base64' : 'utf8',
      binaryNote: binaryNote || undefined,
      truncated: truncated || undefined,
      totalChars: total,
      maxChars,
      resolvedFrom: typeof want === 'number' ? ('#' + want + ' of ' + sel.length + ' matching request(s)') : undefined,
    };
  }

  const limit = Math.min(Math.max(Number(p.limit) || 50, 1), 500);
  const shown = sel.slice(-limit);
  // `n` is the handle for network{bodyFor}; numbering restarts per call, which
  // is why the id is printed alongside it and echoed on every body fetch.
  const requests = shown.map((e, i) => ({
    n: sel.length - shown.length + i + 1,
    id: e.reqId,
    url: e.url,
    method: e.method,
    status: e.status == null ? (e.failed ? 'failed' : undefined) : e.status,
    type: e.type,
    mimeType: e.mimeType || undefined,
    size: e.encodedDataLength == null ? undefined : e.encodedDataLength,
    ms: (e.endTs != null && e.startTs != null) ? Math.max(0, Math.round((e.endTs - e.startTs) * 1000)) : undefined,
    fromCache: e.fromCache || undefined,
    errorText: e.errorText || undefined,
    bodyAvailable: e.status != null && !e.failed,
  }));
  return {
    requests,
    matched: sel.length,
    scanned: all.length,
    ...(sel.length !== all.length ? { filter: { filter: p.filter != null ? p.filter : p.urlIncludes, status: p.status, method: p.method, xhr: p.xhr } } : {}),
    note: requests.length ? 'Pass bodyOf:"<id>" (or bodyFor:<n>) to network to read a response body.' : undefined,
  };
}

async function consoleCmd(p) {
  const tabId = await resolveTabId(p.tabId);
  return { messages: (consoleByTab.get(tabId) || []).slice(-(p.limit || 50)) };
}

// ---- dispatch --------------------------------------------------------------
async function dispatch(method, params) {
  const p = params || {};
  switch (method) {
    case 'status': return await statusCmd(p);
    case 'listTabs': return await listTabsCmd(p);
    case 'getActiveTab': return await getActiveTabCmd(p);
    case 'createTab': return await createTabCmd(p);
    case 'focusTab': return await focusTabCmd(p);
    case 'closeTab': return await closeTabCmd(p);
    case 'attach': return await attachCmd(p);
    case 'detach': return await detachCmd(p);
    case 'detachAll': return await detachAllCmd(p);
    case 'navigate': return await navigateCmd(p);
    case 'back': return await backCmd(p);
    case 'forward': return await forwardCmd(p);
    case 'reload': return await reloadCmd(p);
    case 'screenshot': return await screenshotCmd(p);
    case 'axScreenshot': return await axScreenshotCmd(p);
    case 'setViewport': return await setViewportCmd(p);
    case 'dialogList': return await dialogListCmd(p);
    case 'handleDialog': return await handleDialogCmd(p);
    case 'waitFor': return await waitForCmd(p);
    case 'nameSession': return await nameSessionCmd(p);
    case 'readPage': return await readPageCmd(p);
    case 'eval': return await evalCmd(p);
    case 'axTree': return await axTreeCmd(p);
    case 'axClick': return await axClickCmd(p);
    case 'axSetValue': return await axSetValueCmd(p);
    case 'axType': return await axTypeCmd(p);
    case 'axPressKey': return await axPressKeyCmd(p);
    case 'axSelectText': return await axSelectTextCmd(p);
    case 'axSelectOption': return await axSelectOptionCmd(p);
    case 'axAutoFill': return await axAutoFillCmd(p);
    case 'axUploadFiles': return await axUploadFilesCmd(p);
    case 'axFileChooser': return await axFileChooserCmd(p);
    case 'visibleElements': return await visibleElementsCmd(p);
    case 'links': return await linksCmd(p);
    case 'text': return await textCmd(p);
    case 'html': return await htmlCmd(p);
    case 'pageStructure': return await pageStructureCmd(p);
    case 'click': return await clickCmd(p);
    case 'fill': return await fillCmd(p);
    case 'type': return await typeCmd(p);
    case 'key': return await keyCmd(p);
    case 'hover': return await hoverCmd(p);
    case 'scroll': return await scrollCmd(p);
    case 'scrollTo': return await scrollToCmd(p);
    case 'network': return await networkCmd(p);
    case 'console': return await consoleCmd(p);
    default: throw new Error('Unknown method: ' + method);
  }
}

// ---- server message handling ----------------------------------------------
function handleServerMessage(raw) {
  let msg;
  try { msg = JSON.parse(raw); } catch { return; }
  if (!msg || !msg.type) return;

  if (msg.type === 'event') {
    if (msg.method === 'ping') { send({ type: 'event', method: 'pong', payload: { t: msg.payload && msg.payload.t } }); return; }
    if (msg.method === 'config') return; // reserved; the extension owns its own endpoint now
    if (msg.method === 'detachAll') { detachAll(); return; }
    return;
  }

  if (msg.type === 'request') {
    const id = msg.id;
    dispatch(msg.method, msg.params).then((result) => {
      send({ id, type: 'response', ok: true, result });
    }).catch((err) => {
      send({ id, type: 'response', ok: false, error: (err && err.message) || String(err) });
    });
  }
}

// ---- CDP + tab event listeners --------------------------------------------
chrome.debugger.onEvent.addListener((source, method, params) => {
  const tabId = source && source.tabId;
  if (tabId == null) return;
  try {
    if (method === 'Network.requestWillBeSent' && params.request) {
      pushNetwork({
        tabId, reqId: params.requestId,
        url: params.request.url, method: params.request.method, type: params.type,
        status: undefined, finished: false,
        requestHeaders: params.request.headers ? Object.entries(params.request.headers).map(([name, value]) => ({ name, value: String(value) })) : [],
        startTs: params.timestamp, startAt: Date.now(),
      });
    } else if (method === 'Network.responseReceived') {
      const arr = networkByTab.get(tabId);
      if (arr) {
        for (let i = arr.length - 1; i >= 0; i--) {
          if (arr[i].reqId === params.requestId) {
            const r = params.response || {};
            arr[i].status = r.status;
            arr[i].statusText = r.statusText;
            arr[i].mimeType = r.mimeType;
            arr[i].fromCache = !!r.fromDiskCache || !!r.fromServiceWorker || false;
            arr[i].responseHeaders = r.headers ? Object.entries(r.headers).map(([name, value]) => ({ name, value: String(value) })) : [];
            if (params.timestamp != null) arr[i].responseTs = params.timestamp;
            break;
          }
        }
      }
    } else if (method === 'Network.loadingFinished') {
      const arr = networkByTab.get(tabId);
      if (arr) {
        for (let i = arr.length - 1; i >= 0; i--) {
          if (arr[i].reqId === params.requestId) {
            arr[i].finished = true;
            arr[i].endTs = params.timestamp;
            if (params.encodedDataLength != null) arr[i].encodedDataLength = params.encodedDataLength;
            break;
          }
        }
      }
    } else if (method === 'Network.loadingFailed') {
      const arr = networkByTab.get(tabId);
      if (arr) {
        for (let i = arr.length - 1; i >= 0; i--) {
          if (arr[i].reqId === params.requestId) {
            arr[i].finished = true;
            arr[i].failed = true;
            arr[i].endTs = params.timestamp;
            arr[i].errorText = params.errorText;
            break;
          }
        }
      }
    } else if (method === 'Runtime.consoleAPICalled') {
      pushConsole(tabId, { level: params.type || 'log', text: (params.args || []).map(formatArg).join(' ').slice(0, 2000) });
    } else if (method === 'Runtime.exceptionThrown') {
      pushConsole(tabId, { level: 'error', text: ((params.exceptionDetails && (params.exceptionDetails.exception && params.exceptionDetails.exception.description || params.exceptionDetails.text)) || 'Exception').slice(0, 2000) });
    } else if (method === 'Page.fileChooserOpened') {
      // Only arrives when axFileChooser armed interception. The page keeps running
      // (unlike a JS dialog), so we just remember what is waiting.
      const arr = choosersByTab.get(tabId) || [];
      arr.push({
        backendNodeId: params.backendNodeId,
        mode: params.mode || 'selectSingle',
        frameId: params.frameId || null,
        at: Date.now(),
        // Event listeners are synchronous; use the URL recorded when we armed.
        url: chooserUrl.get(tabId) || null,
      });
      // Keep only the newest; a second click supersedes the first.
      if (arr.length > 5) arr.splice(0, arr.length - 5);
      choosersByTab.set(tabId, arr);
    } else if (method === 'Page.javascriptDialogOpening') {
      // The page opened alert/confirm/prompt/beforeunload and is now blocked
      // until we accept or dismiss it.
      dialogsByTab.set(tabId, {
        type: params.type || 'alert',
        message: params.message || '',
        defaultPrompt: params.defaultPrompt || '',
        url: params.url || null,
        at: Date.now(),
      });
    } else if (method === 'Page.javascriptDialogClosed') {
      const d = dialogsByTab.get(tabId);
      if (d) {
        dialogsByTab.delete(tabId);
        // handleDialogCmd logs its own action; only log dialogs closed elsewhere
        // (user pressed Esc, the page dismissed it, navigation, ...).
        if (!d.pending) {
          pushDialogLog(tabId, { type: d.type, message: d.message, action: params.result ? 'accepted' : 'dismissed', at: Date.now() });
        }
      }
    }
  } catch { /* never let event handling throw */ }
});

chrome.debugger.onDetach.addListener((source) => {
  if (source && source.tabId != null) attachedTabs.delete(source.tabId);
});

function pushTabsChanged() {
  if (tabsChangedTimer) return;
  tabsChangedTimer = setTimeout(async () => {
    tabsChangedTimer = null;
    try {
      const tabs = await chrome.tabs.query({});
      send({ type: 'event', method: 'tabsChanged', payload: { tabs: tabs.map((t) => ({ id: t.id, url: t.url, title: t.title, active: t.active })) } });
    } catch { /* ignore */ }
  }, 200);
}
chrome.tabs.onUpdated.addListener((tabId, changeInfo) => {
  pushTabsChanged();
  // Invalidate captured AX indices whenever the page starts navigating or the URL changes.
  if (changeInfo && (changeInfo.status === 'loading' || changeInfo.url)) {
    axByTab.delete(tabId);
    // A chooser opened by the old document is gone. Interception itself
    // survives navigation (verified), so stay armed and just refresh the URL
    // we compare staleness against.
    choosersByTab.delete(tabId);
    if (chooserArmed.has(tabId) && changeInfo.url) chooserUrl.set(tabId, changeInfo.url);
  }
});
chrome.tabs.onCreated.addListener(pushTabsChanged);
chrome.tabs.onRemoved.addListener((tabId) => { axByTab.delete(tabId); dialogsByTab.delete(tabId); dialogLogByTab.delete(tabId); viewportByTab.delete(tabId); choosersByTab.delete(tabId); chooserUrl.delete(tabId); chooserArmed.delete(tabId); pushTabsChanged(); });
chrome.tabs.onActivated.addListener(pushTabsChanged);

// ---- popup / runtime messaging --------------------------------------------
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (!msg || !msg.cmd) return;
  if (msg.cmd === 'status') {
    Promise.resolve(getActiveTabId()).then((activeTabId) => {
      sendResponse({
        connected: isConnected(),
        enabled,
        target,
        browserId: browserId,
        activeTabId: activeTabId,
        attachedTabs: Array.from(attachedTabs),
        wsUrl,
        liveWsUrl: CONFIG.liveWsUrl,
        devWsUrl: CONFIG.devWsUrl,
      });
    });
    return true; // async
  }
  if (msg.cmd === 'setTarget') {
    Promise.resolve(setTarget(msg.target, msg.url)).then(() => sendResponse({ ok: true, target, wsUrl }));
    return true;
  }
  if (msg.cmd === 'setEnabled') {
    Promise.resolve(setEnabled(msg.enabled)).then(() => sendResponse({ ok: true, enabled }));
    return true;
  }
  if (msg.cmd === 'toggle') {
    Promise.resolve(setEnabled(!enabled)).then(() => sendResponse({ ok: true, enabled }));
    return true;
  }
  if (msg.cmd === 'reconnect') {
    // Hard retry without changing the user's connect setting.
    stopHeartbeat();
    if (reconnectTimer) { clearTimeout(reconnectTimer); reconnectTimer = null; }
    connecting = false;
    reconnectAttempt = 0;
    try { if (ws) ws.close(); } catch { /* ignore */ }
    ws = null;
    if (enabled) connect();
    paintIcon();
    sendResponse({ ok: true, enabled });
    return true;
  }
  if (msg.cmd === 'detachAll') {
    detachAll();
    sendResponse({ ok: true });
    return true;
  }
  if (msg.cmd === 'setWsUrl') {
    if (msg.url && typeof msg.url === 'string') { target = 'custom'; wsUrl = msg.url; try { chrome.storage.local.set({ wsTarget: target, wsUrl: msg.url }); } catch { /* ignore */ } }
    sendResponse({ ok: true, wsUrl, target });
    return true;
  }
});

// ---- boot ------------------------------------------------------------------
async function loadSession() {
  try {
    const res = await chrome.storage.local.get(['sessionName', 'enabled', 'wsTarget', 'wsUrl']);
    if (res && typeof res.sessionName === 'string' && res.sessionName) sessionName = res.sessionName;
    if (res && typeof res.enabled === 'boolean') enabled = res.enabled;
    if (res && typeof res.wsTarget === 'string') target = res.wsTarget;
    if (res && typeof res.wsUrl === 'string' && res.wsUrl) wsUrl = res.wsUrl;
  } catch { /* ignore */ }
}

function boot() {
  getBrowserId();
  Promise.resolve(loadSession()).then(() => {
    paintIcon();
    connect();
  });
  try { chrome.alarms.create('keepalive', { periodInMinutes: CONFIG.keepaliveAlarmMinutes }); } catch { /* ignore */ }
}

chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm && alarm.name === 'keepalive') {
    // Wake the worker and make sure we are connected.
    if (enabled && (!ws || ws.readyState > WebSocket.OPEN)) connect();
    paintIcon();
  }
});
chrome.runtime.onInstalled.addListener(() => { paintIcon(); connect(); });
chrome.runtime.onStartup.addListener(() => { paintIcon(); connect(); });

boot();
