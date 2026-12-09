/**
 * WS smoke test for the ask_user plumbing in server/index.ts.
 *
 * Run with the dev server up on port 3211:  node tests/question-ws-smoke.mjs
 *
 * Verifies (without needing an LLM):
 *   1. Server boots and accepts the chat WS connection (session:connected).
 *   2. `question:list` request gets a `question:list` response.
 *   3. `question:reply` for an unknown id gets a targeted `question:error`.
 *   4. `question:reject` for an unknown id gets a targeted `question:error`.
 */

const URL = process.env.WS_URL || 'ws://127.0.0.1:3211/ws';
const ws = new WebSocket(URL);

let checks = 0;
let failures = 0;
const seen = [];

function check(label, ok, detail) {
  checks++;
  if (ok) {
    console.log(`  ok    ${label}`);
  } else {
    failures++;
    console.error(`  FAIL  ${label}${detail ? ` — ${detail}` : ''}`);
  }
}

function done() {
  console.log(`\n${checks - failures}/${checks} checks passed`);
  ws.close();
  process.exit(failures > 0 ? 1 : 0);
}

const timeout = setTimeout(() => {
  check('completed within timeout', false, `seen: ${seen.join(', ')}`);
  done();
}, 8000);

let askedForList = false;
let triedReply = false;
let triedReject = false;

ws.onopen = () => {
  check('WS connected', true);
  ws.send(JSON.stringify({ type: 'question:list' }));
  askedForList = true;
};

ws.onmessage = (ev) => {
  const msg = JSON.parse(ev.data);
  seen.push(msg.type);

  if (msg.type === 'session:connected') {
    check('session:connected received', !!msg.data?.sessionId);
    if (askedForList) return; // wait for the question:list response
  }

  if (msg.type === 'question:list') {
    check('question:list response received', Array.isArray(msg.data?.questions), JSON.stringify(msg.data));
    // Now probe the error paths.
    ws.send(JSON.stringify({ type: 'question:reply', data: { requestId: 'q_bogus_smoke', answers: [['x']] } }));
    triedReply = true;
    return;
  }

  if (msg.type === 'question:error' && triedReply && !triedReject) {
    check('question:error for unknown reply id', msg.data?.requestId === 'q_bogus_smoke', JSON.stringify(msg.data));
    ws.send(JSON.stringify({ type: 'question:reject', data: { requestId: 'q_bogus_smoke' } }));
    triedReject = true;
    return;
  }

  if (msg.type === 'question:error' && triedReject) {
    check('question:error for unknown reject id', msg.data?.requestId === 'q_bogus_smoke', JSON.stringify(msg.data));
    clearTimeout(timeout);
    done();
  }
};

ws.onerror = (err) => {
  check('WS error', false, String(err?.message || err));
  done();
};