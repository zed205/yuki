import { ContextManagementConfig, Message, Session } from '../shared/types';
import { splitLines } from './utils/line-endings';

/**
 * Context budget accounting.
 *
 * The previous heuristic (chars / 4) undercounted real prompt tokens by ~68% on
 * research-heavy sessions full of punctuation-dense HTML/markdown, code and
 * fetched pages. Conversations therefore sailed past the model window long before
 * compaction was considered.
 *
 * Estimates start deliberately pessimistic (DEFAULT_CHARS_PER_TOKEN) and tighten
 * as soon as the provider reports a real prompt_tokens count: `calibrateFromUsage`
 * folds that ground truth back into `session.charsPerToken`, which the estimators
 * then prefer over the configured default. That feedback loop only works if the
 * usage object survives the stream loop — see the `chunk.usage` capture in
 * agent.ts callLLM, which was once unreachable and left calibration dead for
 * entire sessions.
 *
 * `countReasoning` closes the other gap: reasoning the engine strips at prefill
 * must not be billed, or every estimate is inflated by whatever fraction of the
 * transcript that reasoning makes up.
 */

// Deliberately pessimistic: compacting a little early is free, a 400 is not.
export const DEFAULT_CHARS_PER_TOKEN = 3.0;
const MIN_CHARS_PER_TOKEN = 1.5;
// The ceiling must sit ABOVE the value calibration converges to, or the estimate
// pins there and can never self-correct. Production showed it pinned at 6.00 for
// dozens of turns while the real rate was ~8.8, so every estimate over-counted
// by ~1.47x and compaction fired far too early for ordinary turns.
const MAX_CHARS_PER_TOKEN = 16;
const PER_MESSAGE_OVERHEAD_TOKENS = 8;
const PER_TOOL_CALL_OVERHEAD_TOKENS = 6;
const CALIBRATION_WEIGHT = 0.3;

export type BudgetConfig = Partial<ContextManagementConfig> & {
  imageTokensPerImage?: number;
  /**
   * Whether stored reasoning actually reaches the model. When the active model
   * opts out of `preserve_thinking` the engine strips historical reasoning at
   * prefill, so charging its characters inflates every estimate — measured at
   * 39.8% of counted characters on a real 112-message request, a 1.39x
   * over-count that made compaction fire near 53% of the context window.
   *
   * Only ever set to `false` by the caller when the provider is known to strip;
   * the default (undefined/true) keeps counting, which errs pessimistic.
   */
  countReasoning?: boolean;
};

function clamp(value: number, min: number, max: number): number {
  return Math.min(max, Math.max(min, value));
}

/**
 * Callers pass either the whole app config or its `contextManagement` slice;
 * accept both so a stray root object cannot silently drop the setting and fall
 * back to the default.
 */
function cmOf(cfg?: BudgetConfig | Record<string, any> | null): BudgetConfig | null {
  if (!cfg) return null;
  const inner = (cfg as any).contextManagement;
  return inner && typeof inner === 'object' ? inner : (cfg as BudgetConfig);
}

export function resolveCharsPerToken(session?: Partial<Session> | null, cfg?: BudgetConfig | null): number {
  const configured = session?.charsPerToken ?? cmOf(cfg)?.charsPerToken;
  if (typeof configured === 'number' && configured > 0) {
    return clamp(configured, MIN_CHARS_PER_TOKEN, MAX_CHARS_PER_TOKEN);
  }
  return DEFAULT_CHARS_PER_TOKEN;
}

/**
 * Whether reasoning characters should be charged. Defaults to true: an
 * unknown answer must never under-count, or a turn slips past the window and
 * comes back as a provider 400.
 */
export function resolveCountReasoning(
  cfg?: BudgetConfig | Record<string, any> | null,
  explicit?: boolean,
): boolean {
  if (typeof explicit === 'boolean') return explicit;
  return cmOf(cfg)?.countReasoning !== false;
}

export function textTokens(text: string | undefined | null, cpt: number): number {
  if (!text) return 0;
  return Math.ceil(text.length / cpt);
}

/** Token cost of an OpenAI-style content field (plain string or multimodal array). */
export function contentTokens(content: unknown, cpt: number, imageTokensPerImage: number): number {
  if (typeof content === 'string') {
    // A raw image blob (base64 PNG/JPEG) costs the model one image, NOT its
    // character count. Without this a screenshot replayed into history is
    // charged at chars/cpt (~70k tokens), inflating the context label and
    // desyncing it from the compaction guard.
    return isImageResult(content) ? imageTokensPerImage : textTokens(content, cpt);
  }
  if (Array.isArray(content)) {
    let total = 0;
    for (const part of content as any[]) {
      if (!part || typeof part !== 'object') {
        total += textTokens(String(part), cpt);
      } else if (part.type === 'image_url') {
        total += imageTokensPerImage;
      } else if (typeof part.text === 'string') {
        total += textTokens(part.text, cpt);
      } else {
        total += textTokens(JSON.stringify(part), cpt);
      }
    }
    return total;
  }
  if (content == null) return 0;
  return textTokens(String(content), cpt);
}

/**
 * Token cost of a stored session message as it will be replayed on the next turn.
 *
 * Stored images are intentionally not counted: history replay only forwards
 * `content` (agent.ts rebuild), so old base64 blobs never re-enter the prompt.
 */
export function sessionMessageTokens(
  msg: Message,
  cpt: number,
  imageTokensPerImage: number,
  countReasoning = true,
): number {
  let total = contentTokens(msg.content, cpt, imageTokensPerImage) + PER_MESSAGE_OVERHEAD_TOKENS;
  if (countReasoning && msg.reasoningContent) total += textTokens(msg.reasoningContent, cpt);
  for (const tc of msg.toolCalls || []) {
    total += textTokens(JSON.stringify(tc.parameters ?? {}), cpt)
      + textTokens(tc.name ?? '', cpt)
      + PER_TOOL_CALL_OVERHEAD_TOKENS;
    if (tc.result) {
      // A raw image tool-result replayed as a plain-text tool message costs the
      // base64 character count if charged as text (~70k tokens for one 900px
      // shot). Charge it as a single image instead so the label can never blow
      // past the real cost and desync from the compaction guard.
      total += isImageResult(tc.result) ? imageTokensPerImage : textTokens(tc.result, cpt);
    }
  }
  return total;
}

/** Projected cost of the next request built from the stored session. */
export function estimateSessionTokens(
  session: Session,
  cfg?: BudgetConfig | null,
  overheadChars = 0,
  countReasoning?: boolean,
): number {
  const cpt = resolveCharsPerToken(session, cfg);
  const imageTokens = cfg?.imageTokensPerImage || 1024;
  const reasoning = resolveCountReasoning(cfg, countReasoning);
  let total = Math.ceil(overheadChars / cpt);
  // Only the messages the next request actually replays are counted. Compacted
  // and pruned turns stay in the log for the user but are never re-sent to the
  // model, so charging them here made the context label (and every estimate
  // built on it) climb well past the real prompt size on long, compacted
  // sessions.
  for (const msg of replayedMessages(session)) {
    total += sessionMessageTokens(msg, cpt, imageTokens, reasoning);
  }
  return total;
}

/**
 * The stored messages that buildRequestMessages will actually replay to the
 * model on the next turn: the base (non-summary) system prompt, the running
 * compaction anchor (if present), and the non-system messages after the anchor
 * that have not been pruned or compacted. Anything older has been folded into
 * the anchor and no longer enters the prompt.
 *
 * Kept in sync with Agent.buildRequestMessages — the two must agree or the
 * context label and the compaction guard will drift apart.
 */
const SUMMARY_PREFIX = 'Summary of previous conversation:';

function isSummaryMessage(msg: Message): boolean {
  return msg.id === `${msg.sessionId}-summary` ||
    (msg.role === 'system' && typeof msg.content === 'string' && msg.content.startsWith(SUMMARY_PREFIX));
}

export function replayedMessages(session: Session): Message[] {
  const messages = session.messages || [];
  const system = messages.filter(m => m.role === 'system' && !m.pruned);
  const anchor = system.find(isSummaryMessage);
  const base = system.find(m => !isSummaryMessage(m));
  const anchorIndex = anchor ? messages.indexOf(anchor) : -1;
  const history = messages.filter(
    (m, idx) => m.role !== 'system' && !m.pruned && !m.compacted && idx > anchorIndex,
  );
  return [base, anchor, ...history].filter((m): m is Message => !!m);
}

/** Projected cost of an in-flight request array (the shape actually sent). */
export function estimateRequestTokens(
  messages: Array<Record<string, any>>,
  session?: Partial<Session> | null,
  cfg?: BudgetConfig | null,
  countReasoning?: boolean,
): number {
  const cpt = resolveCharsPerToken(session, cfg);
  const imageTokens = cfg?.imageTokensPerImage || 1024;
  const reasoning = resolveCountReasoning(cfg, countReasoning);
  let total = 0;
  for (const msg of messages) {
    total += contentTokens(msg.content, cpt, imageTokens) + PER_MESSAGE_OVERHEAD_TOKENS;
    if (reasoning && msg.reasoning_content) total += textTokens(msg.reasoning_content, cpt);
    for (const tc of msg.tool_calls || []) {
      total += textTokens(JSON.stringify(tc.function?.arguments ?? tc.arguments ?? {}), cpt)
        + textTokens(tc.function?.name ?? tc.name ?? '', cpt)
        + PER_TOOL_CALL_OVERHEAD_TOKENS;
    }
  }
  return total;
}

/** Raw character weight of a request array — the numerator used for calibration. */
export function requestChars(
  messages: Array<Record<string, any>>,
  countReasoning = true,
): number {
  let total = 0;
  for (const msg of messages) {
    if (typeof msg.content === 'string') {
      total += msg.content.length;
    } else if (Array.isArray(msg.content)) {
      for (const part of msg.content as any[]) {
        if (part && typeof part.text === 'string') total += part.text.length;
        else if (part && part.type !== 'image_url') total += JSON.stringify(part).length;
      }
    } else if (msg.content != null) {
      total += String(msg.content).length;
    }
    if (countReasoning && msg.reasoning_content) total += msg.reasoning_content.length;
    for (const tc of msg.tool_calls || []) {
      total += JSON.stringify(tc.function?.arguments ?? tc.arguments ?? {}).length;
      total += (tc.function?.name ?? tc.name ?? '').length;
    }
  }
  return total;
}

/**
 * Fold the provider's reported prompt token count back into the session so the
 * next estimate starts from reality rather than a character heuristic.
 *
 * `measuredTextChars` must exclude raw image payloads and `imageTokenCost`
 * must carry the tokens those images did cost: base64 runs at ~1.5
 * chars/token, so mixing it into the ratio drags charsPerToken toward the
 * floor and every later estimate under-counts by ~3x — which is how a
 * summarizer chunk budgeted at 128k tokens reached the provider as 406,819.
 */
export function calibrateFromUsage(
  session: Session,
  actualPromptTokens: number,
  measuredTextChars: number,
  imageTokenCost = 0,
): void {
  const textTokensOnly = actualPromptTokens - imageTokenCost;
  if (!textTokensOnly || textTokensOnly <= 0 || !measuredTextChars || measuredTextChars <= 0) return;
  const observed = clamp(measuredTextChars / textTokensOnly, MIN_CHARS_PER_TOKEN, MAX_CHARS_PER_TOKEN);
  const prev = session.charsPerToken;
  session.charsPerToken = prev
    ? prev * (1 - CALIBRATION_WEIGHT) + observed * CALIBRATION_WEIGHT
    : observed;
  session.lastPromptTokens = actualPromptTokens;
}

const READ_SHOWING_RE = /\[Showing lines (\d+)-(\d+) of (\d+)\]\s*$/;
// Base64 payloads come in several shapes, so the magic prefixes are only half
// the story. The length+alphabet fallback catches a large payload that is
// plain base64 (e.g. a tool returning raw bytes with no data: prefix). It has
// to be strict, or ordinary long text is mistaken for an image and its tokens
// vanish from the accounting: valid base64 is always a multiple of 4 characters
// with no whitespace, and base64 of binary data always mixes upper case, lower
// case and digits. Uniform runs ('A'×N) and digit-only text fail that test.
const BASE64_ALPHABET_RE = /^[A-Za-z0-9+/]+={0,2}$/;
const IMAGE_BASE64_MIN_LEN = 8192;

/** Inline image payloads must never be truncated — they are vision input. */
export function isImageResult(result: string | undefined): boolean {
  if (!result) return false;
  const head = result.slice(0, 256);
  if (head.startsWith('data:image/')) return true;
  if (head.startsWith('iVBORw0KGgo') || head.startsWith('/9j/') || head.startsWith('UklGR')) return true;
  if (
    result.length >= IMAGE_BASE64_MIN_LEN
    && result.length % 4 === 0
    && BASE64_ALPHABET_RE.test(result)
    // Base64 of binary data spans all 64 symbols, so all three letter/digit
    // classes appear within the first few hundred characters. Real prose and
    // code contain whitespace (already rejected by the alphabet test);
    // digit-only or single-character runs fail here.
    && /[0-9]/.test(head) && /[a-z]/.test(head) && /[A-Z]/.test(head)
  ) return true;
  return false;
}

/**
 * Character volume of base64 payloads travelling inside string message content.
 *
 * Multimodal `image_url` parts are NOT counted (requestChars already ignores
 * them); this catches the case where a whole tool message's content IS the blob,
 * which is the leak that made a 200k-char screenshot look like 40k tokens.
 * Those bytes run at ~1.5 chars/token, so they cannot be mixed into a ratio
 * meant to describe prose+code (~4.9) — doing so dragged charsPerToken from
 * 6.00 down to 3.88 across a chain of image turns.
 */
export function requestBase64Chars(messages: Array<Record<string, any>>): number {
  let total = 0;
  for (const msg of messages) {
    if (typeof msg.content === 'string' && isImageResult(msg.content)) {
      total += msg.content.length;
    }
  }
  return total;
}

/** Count of images a request carries (multimodal parts + raw base64 content). */
export function requestImageCount(messages: Array<Record<string, any>>): number {
  let total = 0;
  for (const msg of messages) {
    if (Array.isArray(msg.content)) {
      for (const part of msg.content as any[]) {
        if (part && part.type === 'image_url') total++;
      }
    } else if (typeof msg.content === 'string' && isImageResult(msg.content)) {
      total++;
    }
  }
  return total;
}

/**
 * Calibration numerator with base64 payloads removed.
 *
 * requestChars counts a string-content blob as characters; this subtracts
 * exactly those back out (multimodal parts were never counted, so there is no
 * double-subtraction). Pair it with the image token estimate in
 * calibrateFromUsage and charsPerToken measures the real text rate (~4.9 for
 * code+prose) instead of a value dragged toward the floor by base64.
 */
export function requestTextChars(
  messages: Array<Record<string, any>>,
  countReasoning?: boolean,
): number {
  return Math.max(0, requestChars(messages, countReasoning) - requestBase64Chars(messages));
}

/**
 * Stand-in stored in history in place of a screenshot's raw base64 payload.
 *
 * Shared by storage (`forStorage`), replay (`buildRequestMessages`) and the
 * estimator (`sessionMessageTokens`) so all three agree on what a turn costs.
 * The image has already been shown to the model (live, multimodal) and to the
 * user, so replaying its base64 on every later turn is pure waste — and as
 * plain text it costs ~70k tokens for one screenshot. The tool_call pairing (id)
 * is preserved so the transcript stays valid; only the payload becomes this note.
 */
export function imageResultPlaceholder(name: string, full: string): string {
  return `[${name} captured an image (${full.length} chars of base64). The image was shown when it was taken and is not re-sent to the model.]`;
}

/**
 * Cap what a tool result costs the conversation forever.
 *
 * Results stay complete on disk and in the request that produced them (the UI
 * still shows the full text); only the copy retained in history — and therefore
 * replayed on every later turn — is capped.
 */
export function capToolResult(
  name: string,
  params: Record<string, any> | undefined,
  result: string | undefined,
  maxChars: number,
): string {
  if (!result || maxChars <= 0 || result.length <= maxChars) return result || '';
  if (isImageResult(result)) return result;
  return name === 'read'
    ? capReadResult(params, result, maxChars)
    : capGenericResult(name, result, maxChars);
}

function capGenericResult(name: string, result: string, maxChars: number): string {
  const dropped = result.length - maxChars;
  const marker =
    `\n\n[Context budget: this ${name} result was truncated to ${maxChars} of ${result.length} characters ` +
    `(~${dropped} dropped). Re-run the tool, or read the saved output file it names, if you need the rest.]`;
  const room = Math.max(0, maxChars - marker.length);
  return result.slice(0, room) + marker;
}

/**
 * `read` results are line-numbered and end with a "[Showing lines a-b of n]"
 * marker, so the cap can hand back an exact resume offset instead of a vague
 * "output truncated" note.
 */
function capReadResult(
  params: Record<string, any> | undefined,
  result: string,
  maxChars: number,
): string {
  const showing = READ_SHOWING_RE.exec(result);
  const total = showing ? Number(showing[3]) : null;
  const lines = splitLines(result);
  const kept: string[] = [];
  let length = 0;
  let numberedKept = 0;

  for (const line of lines) {
    if (kept.length > 0 && length + line.length + 1 > maxChars) break;
    kept.push(line);
    length += line.length + 1;
    if (/^\d+: /.test(line)) numberedKept++;
  }

  const startOffset = Number.isFinite(params?.offset) ? Number(params?.offset) : 0;
  const nextOffset = startOffset + numberedKept;
  const filePath = typeof params?.filePath === 'string' ? params.filePath : 'the file';
  const of = total ? ` of ${total}` : '';
  const marker =
    `\n\n[Context budget: showing ${numberedKept} line(s)${of}. ` +
    `Continue with read(filePath="${filePath}", offset=${nextOffset}, limit=...)]`;

  return kept.join('\n') + marker;
}
