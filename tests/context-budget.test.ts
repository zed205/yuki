/**
 * Regression tests for context-budget accounting.
 *
 * Run: npx ts-node tests/context-budget.test.ts
 *
 * These cover the two defects that made compaction fire at ~53% of a 128k
 * window: reasoning the provider strips was still being billed, and a
 * chars-per-token that never calibrated because the usage chunk was dropped.
 *
 * The invariant under test throughout is asymmetric on purpose: over-counting
 * is free (an early compaction costs a summarizer call), under-counting is not
 * (a turn that reaches the provider over the window comes back as a 400). So
 * every "unknown" case below must resolve to the pessimistic branch.
 */

import { Message, Session } from '../src/shared/types';
import {
  DEFAULT_CHARS_PER_TOKEN,
  calibrateFromUsage,
  estimateRequestTokens,
  estimateSessionTokens,
  requestChars,
  requestTextChars,
  resolveCharsPerToken,
  resolveCountReasoning,
  sessionMessageTokens,
} from '../src/server/context-budget';

let failures = 0;
let checks = 0;

function check(label: string, actual: unknown, expected: unknown): void {
  checks++;
  const ok = JSON.stringify(actual) === JSON.stringify(expected);
  if (!ok) {
    failures++;
    console.error(`  FAIL  ${label}\n          expected ${JSON.stringify(expected)}\n          actual   ${JSON.stringify(actual)}`);
  } else {
    console.log(`  ok    ${label}`);
  }
}

function checkClose(label: string, actual: number, expected: number, tol = 0.01): void {
  checks++;
  if (Math.abs(actual - expected) > tol) {
    failures++;
    console.error(`  FAIL  ${label}\n          expected ~${expected} (+/-${tol})\n          actual   ${actual}`);
  } else {
    console.log(`  ok    ${label} (${actual.toFixed(3)})`);
  }
}

function section(name: string): void {
  console.log(`\n${name}`);
}

// ---------------------------------------------------------------------------
// charsPerToken resolution
// ---------------------------------------------------------------------------

section('resolveCharsPerToken: reads the contextManagement slice, not the root');

// The latent bug this guards: `charsPerToken` lives under `contextManagement`,
// so a caller passing the whole Config silently fell through to the default and
// calibration on the session was the only thing keeping estimates honest.
const rootConfig = { contextManagement: { charsPerToken: 4.2 } } as any;
const cmSlice = { charsPerToken: 4.2 } as any;

checkClose('root config resolves configured value', resolveCharsPerToken(null, rootConfig), 4.2);
checkClose('cm slice resolves configured value', resolveCharsPerToken(null, cmSlice), 4.2);
check('session value wins over config', resolveCharsPerToken({ charsPerToken: 7.5 } as any, rootConfig), 7.5);
check('null config falls back to default', resolveCharsPerToken(null, null), DEFAULT_CHARS_PER_TOKEN);
check('undefined config falls back to default', resolveCharsPerToken(undefined, undefined), DEFAULT_CHARS_PER_TOKEN);
check('zero config falls back to default', resolveCharsPerToken({ charsPerToken: 0 } as any, rootConfig), DEFAULT_CHARS_PER_TOKEN);
check('negative session value falls back to default', resolveCharsPerToken({ charsPerToken: -1 } as any, null), DEFAULT_CHARS_PER_TOKEN);

// ---------------------------------------------------------------------------
// resolveCountReasoning — the pessimism invariant
// ---------------------------------------------------------------------------

section('resolveCountReasoning: unknown means count');

check('explicit false wins', resolveCountReasoning(null, false), false);
check('explicit true wins', resolveCountReasoning(null, true), true);
check('no argument at all counts', resolveCountReasoning(null), true);
check('undefined config counts', resolveCountReasoning(undefined), true);
check('empty config counts', resolveCountReasoning({} as any), true);
check('root config without the flag counts', resolveCountReasoning({ contextManagement: {} } as any), true);
check('cm slice with flag false does not count', resolveCountReasoning({ countReasoning: false } as any), false);
check('cm slice with flag true counts', resolveCountReasoning({ countReasoning: true } as any), true);
// When a real `contextManagement` slice is present it governs, so a stray flag
// sitting on the root object beside it must not leak through.
check('root-level flag is ignored when a cm slice is present', resolveCountReasoning({ countReasoning: false, contextManagement: { charsPerToken: 3 } } as any), true);
check('root config without a cm slice is read directly', resolveCountReasoning({ countReasoning: false } as any), false);
check('explicit true overrides a false cm flag', resolveCountReasoning({ countReasoning: false } as any, true), true);

// ---------------------------------------------------------------------------
// estimateRequestTokens — reasoning stripping
// ---------------------------------------------------------------------------

section('estimateRequestTokens: stripped reasoning is not billed');

const reasoningRequest = [
  { role: 'system', content: 'you are helpful' },
  { role: 'assistant', content: 'answer', reasoning_content: 'r'.repeat(3000) },
];
const noReasoningRequest = [
  { role: 'system', content: 'you are helpful' },
  { role: 'assistant', content: 'answer' },
];

const cpt = { charsPerToken: 3 } as any;
const withReasoning = estimateRequestTokens(reasoningRequest, { charsPerToken: 3 } as any, cpt);
const withoutReasoning = estimateRequestTokens(noReasoningRequest, { charsPerToken: 3 } as any, cpt);
const stripped = estimateRequestTokens(reasoningRequest, { charsPerToken: 3 } as any, cpt, false);

check('counting reasoning is more expensive', withReasoning > withoutReasoning, true);
check('skipping reasoning is cheaper', stripped < withReasoning, true);
// 3000 chars at 3 chars/token is 1000 tokens of phantom context.
checkClose('the skipped amount is exactly the reasoning', withReasoning - stripped, Math.ceil(3000 / 3));
check('stripped estimate matches a request that never had reasoning', stripped, withoutReasoning);
check('default (no flag) still counts — pessimistic', estimateRequestTokens(reasoningRequest, { charsPerToken: 3 } as any, cpt), withReasoning);

// The flag must be read from the cm slice too, not just passed explicitly.
check('cm slice flag suppresses reasoning', estimateRequestTokens(reasoningRequest, { charsPerToken: 3 } as any, { countReasoning: false } as any), stripped);
check('root config wrapping cm slice suppresses reasoning', estimateRequestTokens(reasoningRequest, { charsPerToken: 3 } as any, { contextManagement: { countReasoning: false, charsPerToken: 3 } } as any), stripped);

// Tool calls: name + arguments are billed, and stripping does not touch them.
const toolRequest = [
  { role: 'assistant', content: '', tool_calls: [{ function: { name: 'read', arguments: '{"filePath":"a.ts"}' } }] },
];
check('tool call name and arguments are billed', estimateRequestTokens(toolRequest, { charsPerToken: 3 } as any, cpt) > estimateRequestTokens([{ role: 'assistant', content: '' }], { charsPerToken: 3 } as any, cpt), true);
check('stripping reasoning leaves tool calls intact', estimateRequestTokens(toolRequest, { charsPerToken: 3 } as any, cpt, false), estimateRequestTokens(toolRequest, { charsPerToken: 3 } as any, cpt));

// Images must be unaffected by the reasoning flag.
const imageRequest = [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'data:image/png;base64,AAA' } }] }];
check('image cost is independent of the reasoning flag', estimateRequestTokens(imageRequest, { charsPerToken: 3 } as any, cpt, false), estimateRequestTokens(imageRequest, { charsPerToken: 3 } as any, cpt));

// ---------------------------------------------------------------------------
// requestChars / requestTextChars — calibration numerator
// ---------------------------------------------------------------------------

section('calibration numerator respects the same flag');

// If the numerator keeps counting reasoning the provider stripped, the derived
// charsPerToken inflates and every later estimate under-counts. That is the
// 400-shaped failure, so it is worth pinning.
const charsKept = requestChars(reasoningRequest);
const charsStripped = requestChars(reasoningRequest, false);
check('requestChars drops reasoning when told to', charsStripped < charsKept, true);
checkClose('requestChars drops exactly the reasoning chars', charsKept - charsStripped, 3000);
check('requestChars defaults to counting', requestChars(reasoningRequest), charsKept);

check('requestTextChars defaults to counting', requestTextChars(reasoningRequest), charsKept);
check('requestTextChars honours the flag', requestTextChars(reasoningRequest, false), charsStripped);

// A stripped reasoning request must calibrate to the same rate as one that
// never had reasoning — otherwise the ratio is measuring the wrong thing.
const sessKept: any = {};
const sessStripped: any = {};
const sessNone: any = {};
calibrateFromUsage(sessKept, 2000, requestChars(reasoningRequest));
calibrateFromUsage(sessStripped, 1000, requestChars(reasoningRequest, false));
calibrateFromUsage(sessNone, 1000, requestChars(noReasoningRequest));
checkClose('stripped request calibrates to the rate of one that had no reasoning', sessStripped.charsPerToken, sessNone.charsPerToken);
check('counting stripped reasoning corrupts the ratio', Math.abs(sessKept.charsPerToken - sessNone.charsPerToken) > 0.01, true);

// ---------------------------------------------------------------------------
// sessionMessageTokens / estimateSessionTokens — parity + stripping
// ---------------------------------------------------------------------------

section('estimateSessionTokens: replay parity and reasoning stripping');

function msg(partial: Partial<Message>): Message {
  return {
    id: partial.id ?? 'm',
    role: partial.role ?? 'assistant',
    content: partial.content ?? '',
    timestamp: new Date(0),
    sessionId: 's',
    ...partial,
  } as Message;
}

const session: Session = {
  id: 's',
  messages: [
    msg({ id: 'sys', role: 'system', content: 'you are helpful' }),
    msg({ id: 'a1', role: 'assistant', content: 'answer', reasoningContent: 'r'.repeat(3000) }),
    msg({ id: 'a2', role: 'assistant', content: 'calls a tool', toolCalls: [
      { id: 'tc1', name: 'read', parameters: { filePath: 'a.ts' }, result: 'file body', status: 'completed' },
    ] }),
  ],
  createdAt: new Date(0),
  updatedAt: new Date(0),
} as Session;

const sessionCfg = { charsPerToken: 3 } as any;
const sessionKept = estimateSessionTokens(session, sessionCfg);
const sessionStripped = estimateSessionTokens(session, sessionCfg, 0, false);

check('session estimate drops with the flag', sessionStripped < sessionKept, true);
checkClose('session drops exactly the reasoning', sessionKept - sessionStripped, Math.ceil(3000 / 3));

// Tool-call NAMES were missing from sessionMessageTokens while
// estimateRequestTokens billed them — a parity gap that made the context label
// read low against the compaction guard. Both estimators must now agree.
const toolMsg = msg({ id: 't', role: 'assistant', content: '', toolCalls: [
  { id: 'tc', name: 'browser_screenshot', parameters: {}, status: 'completed' },
] });
const withName = sessionMessageTokens(toolMsg, 3, 1024);
const noName = sessionMessageTokens(msg({ id: 't', role: 'assistant', content: '', toolCalls: [
  { id: 'tc', name: '', parameters: {}, status: 'completed' },
] }), 3, 1024);
check('tool-call name is billed in the session estimator', withName > noName, true);
checkClose('name is billed at chars/cpt', withName - noName, Math.ceil('browser_screenshot'.length / 3));

// The two estimators do NOT bill tool arguments identically, and that is left
// as-is on purpose. `sessionMessageTokens` serialises a `parameters` OBJECT
// (single encoding); `estimateRequestTokens` re-serialises an `arguments` field
// that is ALREADY a JSON string on the wire, so every quote gets escaped a
// second time (`{"a":"b"}` -> `"{\"a\":\"b\"}"`). That inflates the request-side
// estimate by the escape overhead — an over-count, i.e. the safe direction.
// Fixing it would require measuring how the server's chat template actually
// renders arguments before the tokenizer sees them, and guessing here risks
// under-counting into a provider 400. Pinned so a future change is deliberate.
const requestSide = estimateRequestTokens([
  { role: 'assistant', content: '', tool_calls: [{ function: { name: 'browser_screenshot', arguments: '{}' } }] },
], { charsPerToken: 3 } as any, sessionCfg);
const sessionSide = sessionMessageTokens(msg({ id: 't', role: 'assistant', content: '', toolCalls: [
  { id: 'tc', name: 'browser_screenshot', parameters: {}, status: 'completed' },
] }), 3, 1024);
check('request side over-counts tool args (known asymmetry)', requestSide >= sessionSide, true);
check('asymmetry is bounded to the escape overhead', requestSide - sessionSide, 1);

// Compacted / pruned turns never reach the model, so they must not be billed.
// Junk is interleaved with the SAME live messages, so the two estimates are
// directly comparable and any drift is the filter's fault.
const live = [session.messages[0], session.messages[1], session.messages[2]];
const withJunk: Session = {
  ...session,
  messages: [
    live[0],
    msg({ id: 'gone', role: 'assistant', content: 'x'.repeat(3000), compacted: true }),
    msg({ id: 'pruned', role: 'assistant', content: 'y'.repeat(3000), pruned: true }),
    live[1],
    live[2],
  ],
} as Session;
const compactedEstimate = estimateSessionTokens(withJunk, sessionCfg);
check('compacted and pruned turns are not billed', compactedEstimate, sessionKept);

// Overhead (tool schemas) is charged at the resolved rate.
check('overhead chars are billed at the resolved rate', estimateSessionTokens(session, sessionCfg, 3000) - sessionKept, 1000);

// ---------------------------------------------------------------------------
// Calibration feedback loop
// ---------------------------------------------------------------------------

section('calibration');

const calSess: any = {};
calibrateFromUsage(calSess, 5000, 20000, 0);
// 20000 / 5000 = 4.0 observed, blended 30% into a blank session.
checkClose('first calibration seeds the session value', calSess.charsPerToken, 4.0);
check('first calibration records prompt tokens', calSess.lastPromptTokens, 5000);

// Image tokens must be removed from the denominator before the ratio is taken.
const imgSess: any = {};
calibrateFromUsage(imgSess, 5000 + 2048, 20000, 2048);
checkClose('image tokens are excluded from the ratio', imgSess.charsPerToken, 4.0);

// Degenerate inputs must be ignored rather than poison the session value.
const untouched: any = {};
calibrateFromUsage(untouched, 0, 20000, 0);
calibrateFromUsage(untouched, 5000, 0, 0);
check('zero prompt tokens is ignored', untouched.charsPerToken, undefined);
check('zero measured chars is ignored', untouched.charsPerToken, undefined);

// A calibrated session must beat the blind default — this is the whole point
// of Fix 1 (the usage chunk was being discarded, so this never ran).
const liveSess: any = { charsPerToken: 3.2 };
calibrateFromUsage(liveSess, 5000, 20000, 0);
checkClose('second calibration blends toward observed', liveSess.charsPerToken, 3.2 * 0.7 + 4.0 * 0.3);

// ---------------------------------------------------------------------------

console.log(`\n${checks - failures}/${checks} checks passed`);
if (failures > 0) {
  console.error(`${failures} FAILED`);
  process.exit(1);
}
console.log('all context-budget checks passed');