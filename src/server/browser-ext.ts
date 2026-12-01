/**
 * BrowserExtension — server-side bridge to one or more "Yuki Browser Control"
 * browser extensions.
 *
 * Each extension is a WebSocket client on `/ws/browser-ext`. This class keeps a
 * socket registry, correlates request/response frames by id, and exposes
 * `dispatch(action, params, browserId?)` which returns a **string** — the exact
 * tool result the LLM sees (matching how the Playwright `BrowserAutomation`
 * tools behave in tools.ts / agent.ts).
 *
 * Protocol: see extension/PROTOCOL.md.
 */
import { WebSocket } from 'ws';
import { port as serverPort } from './paths';

interface Conn {
  ws: WebSocket;
  browserId: string | null;
  connectedAt: number;
  userAgent?: string;
}

interface Pending {
  resolve: (v: any) => void;
  reject: (e: Error) => void;
  timer: NodeJS.Timeout;
}

export interface ExtStatus {
  connected: boolean;
  count: number;
  connections: Array<{ browserId: string | null; connectedAt: number; userAgent?: string }>;
}

const DEFAULT_TIMEOUT_MS = 30000;
const SCREENSHOT_TIMEOUT_MS = 60000;
/** Hard cap on non-image tool results so a runaway page read cannot flood context. */
const MAX_RESULT_CHARS = 40000;

let idSeq = 0;
function nextId(): string {
  idSeq = (idSeq + 1) & 0xffffff;
  return 'ext' + idSeq.toString(36) + Math.random().toString(36).slice(2, 8);
}

function jstr(v: any): string {
  try {
    if (typeof v === 'string') return v;
    return JSON.stringify(v, null, 2);
  } catch {
    return String(v);
  }
}

/** Mirror of isImageResult in context-budget.ts (raw PNG base64 is protected). */
function isImagePayload(s: string): boolean {
  const head = s.slice(0, 32);
  return head.startsWith('data:image/') || head.startsWith('iVBORw0KGgo') || head.startsWith('/9j/');
}

export class BrowserExtension {
  private conns = new Map<WebSocket, Conn>();
  private pending = new Map<string, Pending>();
  private onConnectionChange: ((status: ExtStatus) => void) | null = null;

  setConnectionChangeHandler(cb: (status: ExtStatus) => void): void {
    this.onConnectionChange = cb;
  }

  private emitChange(): void {
    if (this.onConnectionChange) {
      try { this.onConnectionChange(this.status()); } catch { /* ignore */ }
    }
  }

  status(): ExtStatus {
    const connections = Array.from(this.conns.values())
      .filter((c) => c.ws.readyState === 1 /* OPEN */)
      .map((c) => ({ browserId: c.browserId, connectedAt: c.connectedAt, userAgent: c.userAgent }));
    return { connected: connections.length > 0, count: connections.length, connections };
  }

  isConnected(): boolean {
    return this.status().connected;
  }

  /** Register a freshly-upgraded socket. It is "connected" until it closes. */
  handleSocket(ws: WebSocket): void {
    const conn: Conn = { ws, browserId: null, connectedAt: Date.now() };
    this.conns.set(ws, conn);
    ws.on('message', (data: any) => this.handleMessage(conn, data));
    ws.on('close', () => this.handleClose(conn));
    ws.on('error', (e: any) => console.warn('[browser-ext] socket error:', e?.message || e));
    console.log('[browser-ext] socket connected (awaiting hello)...');
    this.emitChange();
  }

  private handleMessage(conn: Conn, data: any): void {
    let msg: any;
    try { msg = JSON.parse(data.toString()); } catch { return; }
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'response') {
      const p = this.pending.get(msg.id);
      if (p) {
        this.pending.delete(msg.id);
        clearTimeout(p.timer);
        if (msg.ok === false) p.reject(new Error(typeof msg.error === 'string' && msg.error ? msg.error : 'Browser extension command failed'));
        else p.resolve(msg.result);
      }
      return;
    }

    if (msg.type === 'event') {
      if (msg.method === 'hello') {
        const payload = msg.payload || {};
        conn.browserId = payload.browserId || 'anon-' + Math.random().toString(36).slice(2, 10);
        conn.userAgent = typeof payload.browser === 'string' ? payload.browser : undefined;
        console.log('[browser-ext] browser connected: ' + conn.browserId + ' (total ' + this.status().count + ')');
        this.emitChange();
      } else if (msg.method === 'pong') {
        // heartbeat reply — nothing to do
      }
      // (tabsChanged and other events are ignored for now; a future UI may use them.)
    }
  }

  private handleClose(conn: Conn): void {
    if (this.conns.get(conn.ws) === conn) {
      this.conns.delete(conn.ws);
      console.log('[browser-ext] browser disconnected: ' + (conn.browserId || 'pending') + ' (total ' + this.status().count + ')');
      this.emitChange();
    }
  }

  private resolveWs(browserId?: string): WebSocket {
    const open = Array.from(this.conns.values()).filter((c) => c.ws.readyState === 1);
    if (!open.length) {
      throw new Error('No browser extension is connected. Load the "Yuki Browser Control" extension in a Chromium browser (Chrome/Edge/Brave) and make sure the Yuki server is running on port ' + serverPort + '.');
    }
    if (browserId) {
      const conn = open.find((c) => c.browserId === browserId);
      if (conn) return conn.ws;
      const ids = open.map((c) => c.browserId).filter(Boolean).join(', ');
      throw new Error('No connected browser with id "' + browserId + '". Connected browsers: ' + (ids || 'none identified yet'));
    }
    if (open.length === 1) return open[0].ws;
    const ids = open.map((c) => c.browserId).filter(Boolean).join(', ');
    throw new Error('Multiple browsers are connected (' + (ids || 'unknown') + '). Re-run the action with the browserId parameter to pick one.');
  }

  /** Send a request to the extension and resolve with the structured result. */
  rawCommand(method: string, params: any, browserId?: string, timeoutMs?: number): Promise<any> {
    const ws = this.resolveWs(browserId);
    const id = nextId();
    const timeout = timeoutMs || DEFAULT_TIMEOUT_MS;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error('Timed out after ' + Math.round(timeout / 1000) + 's waiting for the browser extension (' + method + ').'));
      }, timeout);
      this.pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, type: 'request', method, params: params || {} }));
      } catch (e: any) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(new Error('Failed to send command to the browser extension: ' + (e?.message || e)));
      }
    });
  }

  /**
   * Dispatch an `ext_browser` action and return the string the LLM sees.
   * `action` maps 1:1 to a protocol method; `params` is the action's parameter object.
   */
  async dispatch(action: string, params: any, browserId?: string): Promise<string> {
    if (!action) return 'Error: ext_browser requires an "action". See the tool description for the list of actions.';
    const method = action;
    // Screenshots are big; waitFor can legitimately block for a while.
    const wanted = Number(params?.timeoutMs);
    const timeoutMs = action === 'screenshot' || action === 'axScreenshot'
      ? SCREENSHOT_TIMEOUT_MS
      : action === 'waitFor'
        ? (Number.isFinite(wanted) && wanted > 0 ? Math.min(wanted, 60000) : 30000) + 10000
        : undefined;
    const result = await this.rawCommand(method, params || {}, browserId, timeoutMs);
    return this.formatResult(action, result);
  }

  private formatResult(action: string, result: any): string {
    if (result === null || result === undefined) return '(no result)';

    // Screenshot → raw base64 (no data: prefix) so agent.ts wraps it as an image.
    if (action === 'screenshot' || action === 'axScreenshot') {
      const b64 = typeof result === 'string' ? result : (result && typeof result.data === 'string' ? result.data : null);
      if (b64) return b64;
      return 'Screenshot failed: ' + jstr(result);
    }

    let text: string;
    switch (action) {
      case 'status':
        text = jstr(result);
        break;
      case 'detachAll':
        text = result && result.detached && Array.isArray(result.tabIds) && result.tabIds.length
          ? `Released the debugger from ${result.tabIds.length} tab(s): #${result.tabIds.join(', #')} — the "controlled by automated test software" banner is gone`
          : '(nothing was attached)';
        break;
      case 'listTabs':
        text = Array.isArray(result?.tabs) && result.tabs.length
          ? result.tabs.map((t: any) => `#${t.id} ${t.active ? '[active] ' : ''}"${t.title || ''}" — ${t.url}${t.group ? ` (group: ${t.group})` : ''}`).join('\n')
          : '(no tabs)';
        break;
      case 'getActiveTab':
        text = result && result.id != null ? `active tab #${result.id}: "${result.title || ''}" — ${result.url || ''}` : jstr(result);
        break;
      case 'eval':
        if (result && result.exception) text = 'JavaScript exception: ' + (result.text || 'unknown');
        else if (result && result.value !== undefined) text = typeof result.value === 'string' ? result.value : jstr(result.value);
        else text = jstr(result);
        break;
      case 'links':
        text = Array.isArray(result?.links) && result.links.length
          ? result.links.map((l: any) => `${l.text || '(no text)'} → ${l.href}`).join('\n')
          : '(no links)';
        break;
      case 'text':
        text = typeof result?.text === 'string' ? (result.text || '(no text)') : jstr(result);
        break;
      case 'html':
        // The extension names the web component a deep-query fragment came from;
        // without that, "found nothing" and "found it inside a widget" read the same.
        text = typeof result?.html === 'string'
          ? ((result.shadow ? `From inside ${result.shadow}:\n` : '') + (result.html || '(no html)'))
          : jstr(result);
        break;
      case 'axTree': {
        if (typeof result?.tree !== 'string') { text = jstr(result); break; }
        const m = result.meta;
        const head: string[] = [];
        if (typeof result.indexed === 'number') {
          // With a filter the tree only *shows* some of what is indexed, and
          // pretending otherwise invites the model to guess an index that was
          // never printed. Say exactly how many are visible.
          const shown = m && typeof m.indexed === 'number' ? m.indexed : result.indexed;
          head.push(`[${shown} actionable element(s) indexed in this view — use axClick/axSetValue/axType with an element_index]`);
        }
        if (m) {
          const filterBits: string[] = [];
          if (m.filter?.role) filterBits.push(`role=${m.filter.role}`);
          if (m.filter?.name) filterBits.push(`name~"${m.filter.name}"`);
          if (m.interestingOnly) filterBits.push('interestingOnly');
          if (m.maxDepth != null) filterBits.push(`maxDepth=${m.maxDepth}`);
          if (filterBits.length) head.push(`[filtered: ${filterBits.join(', ')} — ${m.total} AX node(s) scanned, ${m.shown} line(s) shown]`);
          if (m.truncated) head.push(`[CUT at ${m.limit} lines — indices past the cut do not exist; narrow with role/name or raise limit]`);
        }
        text = (head.length ? head.join('\n') + '\n\n' : '') + result.tree;
        break;
      }
      case 'axClick':
        text = result?.clicked
          ? `Clicked AX element #${result.elementIndex} (${result.role || 'node'}) at (${result.x},${result.y})` +
            (result.forced ? ' — forced, hit-test ignored' : result.hitTested ? ' (hit-tested)' : '') +
            (result.pointerEventsNone ? ' — target has pointer-events:none, the click landed underneath it' : '') +
            (result.obscured ? ' — partially obscured (some corners covered)' : '')
          : jstr(result);
        break;
      case 'axSetValue': {
        if (!result?.set) { text = jstr(result); break; }
        const o = result.option || null;
        text = `Set AX element #${result.elementIndex} (${result.role || 'node'}) to: ${Array.isArray(result.value) ? result.value.join(', ') : result.value}`;
        if (o && o.multiple && Array.isArray(o.selected)) {
          // Multi-select: list every option that is now selected so the model
          // can see a partial pick instead of assuming success.
          text += ` — ${o.selectedCount} selected: ` +
            o.selected.map((s: any) => `#${s.index} "${s.label}" (value=${s.value})`).join(', ');
        } else if (o && o.label != null) {
          text += ` — option #${o.index} "${o.label}" (value=${o.value})`;
        }
        break;
      }
      case 'axSelectOption': {
        if (!result?.selected) { text = jstr(result); break; }
        if (result.aria) {
          text = `Clicked ARIA ${result.role || 'option'} at (${result.at?.x},${result.at?.y}) — ARIA widgets only respond to real clicks` +
            (result.note ? `.\n${result.note}` : '');
          break;
        }
        const so = result.option || {};
        text = `Selected option #${so.index} "${so.label}" (value=${so.value}) on AX element #${result.elementIndex}` +
          (so.multiple ? ` — multi-select, ${so.selectedCount} now selected` : (so.selectValue != null ? ` (control value: ${so.selectValue})` : ''));
        break;
      }
      case 'axAutoFill': {
        if (!Array.isArray(result?.fields)) { text = jstr(result); break; }
        const rows = (result.fields as any[]).map((f) => {
          if (f.ok) {
            const rb = f.readback && f.readback.value != null ? ` → now "${f.readback.value}"` : '';
            return `  ok   ${f.field} [${f.tag}] = ${JSON.stringify(f.value)}${rb}`;
          }
          return `  FAILED ${f.field}${f.tag ? ` [${f.tag}]` : ''}: ${f.error}`;
        });
        text = `Autofill: ${result.filled} of ${result.total} field(s) set\n` + rows.join('\n') +
          (result.skipped?.length ? `\nSkipped (optional, not found): ${result.skipped.join(', ')}` : '');
        if (result.filled < result.total) {
          text += '\nRetry the failures individually with axSetValue / axSelectOption / axUploadFiles, or axTree to find the right element.';
        }
        break;
      }
      case 'axUploadFiles': {
        if (!result?.uploaded) { text = jstr(result); break; }
        if (result.cleared) {
          text = `Cleared the file selection on ${result.label}` + (result.alreadyEmpty ? ' (it was already empty)' : '');
          break;
        }
        text = `Set ${result.set} file(s) on ${result.label}: ${(result.files || []).join(', ')}` +
          (result.clamped ? ` — clamped: that input is not "multiple", so only the first of ${result.requested} was kept` : '') +
          (result.sizes && result.sizes.length ? ` (${result.sizes.join(', ')} bytes)` : '') +
          (result.accept ? `\ninput accepts: ${result.accept}` : '') +
          (result.warning ? `\nwarning: ${result.warning}` : '');
        break;
      }
      case 'axFileChooser': {
        // The extension tags the payload with the sub-action it served, so
        // arm/list/answer/clear can't be confused (a list result also carries
        // armed:true).
        switch (result?.action) {
          case 'arm': text = `File chooser armed on tab #${result.tabId} — click the page's upload button, then action:"list" to capture it.`; break;
          case 'clear': text = `File chooser interception cleared on tab #${result.tabId} (a pending chooser, if any, was released).`; break;
          case 'answer':
            text = `Answered the open file chooser (${result.mode}) with ${(result.files || []).join(', ')}` +
              (result.files && result.files[0] === '' ? ' (selection cancelled)' : '');
            break;
          case 'list': {
            const fcOpen = Array.isArray(result.open) ? result.open : [];
            if (!fcOpen.length) { text = `(no file chooser open)${result.note ? '\n' + result.note : ''}`; break; }
            text = `OPEN file chooser(s) — answer with axFileChooser:{action:"answer", files:["/abs/path"]}:\n` +
              fcOpen.map((c: any) => `  ${c.mode === 'selectMultiple' ? 'multiple' : 'single'} selection, backendNodeId ${c.backendNodeId}, open ${Math.round((c.openMs || 0) / 1000)}s${c.stale ? ' (STALE: page navigated)' : ''}`).join('\n');
            break;
          }
          default: text = jstr(result);
        }
        break;
      }
      case 'axType':
        text = result?.typed ? `Typed into AX element ${result.elementIndex != null ? '#' + result.elementIndex : '(focused)'}: ${result.text}` : jstr(result);
        break;
      case 'axPressKey':
        text = result?.pressed ? `Pressed key "${result.pressed}"${result.elementIndex != null ? ' on AX element #' + result.elementIndex : ''}${result.inserted ? ' (inserted: ' + result.inserted + ')' : ''}` : jstr(result);
        break;
      case 'axSelectText':
        text = result?.selected ? `Selected text in AX element #${result.elementIndex}: "${result.text}"` : jstr(result);
        break;
      case 'visibleElements':
        text = Array.isArray(result?.elements) && result.elements.length
          ? result.elements.map((e: any) => `<${e.tag}> "${e.text || ''}" @ (${e.x},${e.y}) ${e.width}x${e.height}${e.href ? ' ' + e.href : ''}${e.shadow ? ` [in ${e.shadow}]` : ''}`).join('\n')
          : '(no interactive elements)';
        break;
      case 'pageStructure':
        if (result && (result.title || Array.isArray(result.headings))) {
          const lines = [
            `Title: ${result.title || '(none)'}`,
            `URL: ${result.url || ''}`,
            `Ready: ${result.readyState || '?'} · links: ${result.linkCount ?? '?'} · forms: ${result.formCount ?? '?'}` +
            // Web components hide most of their content from a DOM scrape, so
            // say up front how much of the page lives behind a shadow root.
            (result.shadowRoots ? ` · shadow roots: ${result.shadowRoots}` : '') +
            (Array.isArray(result.customElements) && result.customElements.length ? ` · custom elements: ${result.customElements.join(', ')}` : '') +
            ` · captcha: ${result.captcha ? 'yes' : 'no'}`,
            Array.isArray(result.headings) && result.headings.length
              ? 'Headings:\n' + result.headings.map((h: any) => `  ${h.t}: ${h.text}`).join('\n')
              : '',
          ].filter(Boolean);
          text = lines.join('\n');
        } else {
          text = jstr(result);
        }
        break;
      case 'network': {
        // Response body of one request — the whole point of the action, so it
        // gets the most compact presentation possible.
        if (result && typeof result.body === 'string') {
          const bits = [
            `Response body of ${result.status != null ? result.status + ' ' : ''}${result.url}`,
            `  id=${result.requestId}${result.mimeType ? ` · ${result.mimeType}` : ''}` +
            (result.bytes != null ? ` · ${result.bytes} bytes on the wire` : '') +
            (result.encoding === 'base64' ? ' · base64' : ''),
          ];
          if (result.binaryNote) text = bits[0] + '\n' + bits[1] + `\n(${result.binaryNote})`;
          else {
            text = bits.join('\n') +
              (result.truncated ? `\n(first ${result.maxChars} of ${result.totalChars} chars — re-run with a larger maxChars)` : '') +
              '\n\n' + (result.body || '(empty body)');
          }
          break;
        }
        if (result?.har) {
          const n = result.entries ?? result.har?.log?.entries?.length ?? 0;
          text = `HAR 1.2 log for this tab — ${n} entr${n === 1 ? 'y' : 'ies'} (bodies omitted; use network{bodyOf} per request):\n` + jstr(result.har);
          break;
        }
        if (result?.note && (!Array.isArray(result.requests) || !result.requests.length) && !result?.requests?.length) {
          text = `(no captured requests yet) ${result.note}`;
          break;
        }
        if (!Array.isArray(result?.requests) || !result.requests.length) { text = '(no captured requests match)'; break; }
        text = result.requests.map((r: any) =>
          `#${r.n} ${r.method || ''} ${r.status != null ? r.status : '—'} ${r.url}` +
          `${r.ms != null ? ` (${r.ms}ms` : ''}${r.size != null ? `, ${r.size}b` : ''}${r.ms != null || r.size != null ? ')' : ''}` +
          `${r.type ? ` [${r.type}]` : ''}${r.fromCache ? ' cache' : ''}${r.errorText ? ` ✗ ${r.errorText}` : ''}\n    id=${r.id}${r.bodyAvailable ? '' : ' (no body available)'}`
        ).join('\n');
        if (result.matched != null && result.scanned != null && result.matched !== result.scanned) {
          text += `\n${result.matched} of ${result.scanned} captured request(s) match the filter`;
        }
        if (result.note) text += '\n' + result.note;
        break;
      }
      case 'console':
        text = Array.isArray(result?.messages) && result.messages.length
          ? result.messages.map((m: any) => `[${m.level || 'log'}] ${m.text}`).join('\n')
          : '(no console messages yet)';
        break;
      case 'dialogList': {
        const open = Array.isArray(result?.open) ? result.open : [];
        const recent = Array.isArray(result?.recent) ? result.recent : [];
        if (!open.length && !recent.length) { text = '(no dialogs — none open, none handled recently)'; break; }
        const lines: string[] = [];
        if (open.length) {
          lines.push('OPEN dialogs (the page is blocked until you handle them):');
          for (const d of open) {
            lines.push(`  tab #${d.tabId} ${String(d.type).toUpperCase()}: "${d.message}"${d.type === 'prompt' ? ` (default: "${d.defaultPrompt}")` : ''} — open ${Math.round((d.openMs || 0) / 1000)}s`);
          }
          lines.push('Handle with handleDialog:{action:"accept"|"dismiss", promptText?}.');
        } else {
          lines.push('(no dialog currently open)');
        }
        if (recent.length) {
          lines.push('Recently handled:');
          for (const d of recent.slice(-5)) lines.push(`  tab #${d.tabId} ${d.type} "${(d.message || '').slice(0, 100)}" → ${d.action}`);
        }
        text = lines.join('\n');
        break;
      }
      case 'handleDialog':
        text = result?.handled
          ? `${result.action === 'accept' ? 'Accepted' : 'Dismissed'} ${String(result.type).toUpperCase()} dialog: "${result.message}"${result.promptText != null ? ` (entered: "${result.promptText}")` : ''}`
          : jstr(result);
        break;
      case 'waitFor':
        text = result?.ok
          ? `Waited ${result.waitedMs}ms — ${result.condition} ready${result.detail ? ` (${result.detail})` : ''}`
          : jstr(result);
        break;
      case 'nameSession':
        text = result?.session
          ? `Session "${result.session}" active${result.groupId != null ? ` (tab group #${result.groupId})` : ''} — new tabs join it automatically${result.note ? `\n${result.note}` : ''}`
          : (result?.note || 'Session cleared — new tabs are no longer grouped.');
        break;
      case 'setViewport':
        text = result?.reset
          ? `Viewport reset to the real window size${result.restored ? ` (${result.restored.width}x${result.restored.height})` : ''}.`
          : result?.viewport
            ? `Viewport set to ${result.viewport.width}x${result.viewport.height} @${result.viewport.deviceScaleFactor}x${result.viewport.mobile ? ' (mobile)' : ''}` +
              (result.achieved && result.matched === false ? ` — page reports ${result.achieved.width}x${result.achieved.height}` : '') +
              (result.note ? `\n${result.note}` : '')
            : jstr(result);
        break;
      case 'readPage': {
        if (typeof result?.markdown !== 'string') { text = jstr(result); break; }
        const head = [
          `# ${result.title || '(untitled)'}`,
          result.url || '',
          `(${result.chars} chars, ${result.blocks} blocks${result.truncated ? ', truncated' : ''})`,
        ].filter(Boolean).join('\n');
        text = head + '\n\n' + (result.markdown || '(no readable content)');
        break;
      }
      default:
        text = jstr(result);
    }

    // Never cap image payloads (screenshots are already handled above; be safe anyway).
    if (isImagePayload(text)) return text;
    if (text.length > MAX_RESULT_CHARS) {
      return text.slice(0, MAX_RESULT_CHARS) + `\n…[truncated ${text.length - MAX_RESULT_CHARS} of ${text.length} chars — narrow the query (e.g. use a selector or smaller limit)]`;
    }
    return text;
  }

  /** Tear down all extension connections (server shutdown). */
  close(): void {
    for (const conn of this.conns.values()) {
      try { conn.ws.close(); } catch { /* ignore */ }
    }
    this.conns.clear();
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(new Error('Server shutting down'));
    }
    this.pending.clear();
  }
}
