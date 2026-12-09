import * as os from 'os';
import * as fs from 'fs';
import * as path from 'path';
import OpenAI from 'openai';
import { WebSocket } from 'ws';
import { getConfig } from './config';
import { tools, toolDefinitions, toolNames, planToolNames, subAgentToolNames, truncateOutput } from './tools';
import { Message, ToolCall, Session, Plan, PlanStep, Attachment, ModelConfig } from '../shared/types';
import { planCreate, planUpdate, planGet, planRemove, getPlanSummary } from './plan';
import {
  createGoal, getGoal, updateGoalTask, setGoalTasks,
  completeGoal, blockGoal, pauseGoal, updateGoalStatus as resumeGoal, removeGoal, formatGoalSummary,
} from './goals';
import { getAgentModel, getActiveModelName, setActiveModelName, getNamedModels, loadVoiceSystemPrompt, getEffectiveThinking, getSubAgentConfig, getModelReasoningEffort } from './config';
import { getProject } from './project';
import { askQuestion, normalizeQuestions, rejectAllQuestions } from './question';
import { AudioPipeline } from './audio';
import { BrowserAutomation } from './browser';
import type { BrowserExtension } from './browser-ext';
import { DesktopAutomation } from './automation';
import { MCPManager } from './mcp';
import { logLLMRequestResponse } from './llm-logger';
import { Observer } from './observer';
import {
  calibrateFromUsage,
  capToolResult,
  estimateRequestTokens,
  estimateSessionTokens,
  imageResultPlaceholder,
  isImageResult,
  requestImageCount,
  requestTextChars,
  resolveCharsPerToken,
  textTokens,
} from './context-budget';
import { normalizeLineEndings, trimLineEndings } from './utils/line-endings';
import { persistMessage, replaceSessionMessages, touchSession } from '../db';
import {
  SubAgentJob,
  cancelAllSubAgents,
  cancelSubAgent,
  cancelSubAgentsForSession,
  createSubAgent,
  describeSubAgent,
  elapsedMs,
  formatSubAgentResults,
  getSubAgent,
  hasUndeliveredResults,
  isTerminal,
  listSubAgents,
  listUndeliveredResults,
  markSubAgentDelivered,
  maxSubAgentSlots,
  queuedSubAgentCount,
  runningSubAgentCount,
  setSubAgentListener,
  subAgentQueuePosition,
  takeUndeliveredResults,
  waitForSubAgent,
} from './subagents';

export const SUMMARY_PREFIX = 'Summary of previous conversation:';

const SUMMARY_TEMPLATE = `Output exactly this Markdown structure and keep the section order unchanged:

---
## Goal

- [single-sentence task summary]

## Constraints & Preferences

- [user constraints, preferences, specs, or "(none)"]

## Accomplished

- [completed work or "(none)"]

### In Progress

- [current work or "(none)"]

### Blocked

- [blockers or "(none)"]

## Key Decisions

- [decision and why, or "(none)"]

## Next Steps

- [ordered next actions or "(none)"]

## Critical Context

- [important technical facts, errors, open questions, or "(none)"]

## Relevant Files

- [file or directory path: why it matters, or "(none)"]

---

Keep every section, even when empty.
Use terse bullets, not prose paragraphs.
Preserve exact file paths, commands, error strings, and identifiers when known.
Do not mention the summary process or that context was compacted.`;

const CREATE_ANCHOR = 'Create a new anchored summary from the conversation history above.';

// --- Reasoning/content split repair (Qwen3-style thinking models) -----------
//
// Thinking models such as Qwen3 mark the end of their reasoning with a literal
// close-think tag. llama.cpp's server-side reasoning parser treats that tag as a
// STRUCTURAL boundary: when the model emits it, the parser closes the thinking
// block there -- even when the model meant the tag as literal text (e.g. it is
// discussing the tag, or the tag appears inside a code span). Two failure modes
// follow:
//   1. BLEED -- reasoning that comes after the (premature) close tag is
//      delivered as visible content, so the model's thinking leaks into the
//      answer.
//   2. STOP  -- the stream ends at the tag, so the turn produces no (or only a
//      truncated) visible answer.
// Yuki only ever sees the already-split stream, so it cannot undo a split when
// the tag is consumed outright. What it *can* do: (a) normalize the case where a
// stray close tag survives into content, and (b) recover from the degenerate
// result (no usable visible answer) by nudging the model to continue instead of
// presenting a broken final answer.

/** The close-think tag Qwen3-style models emit to end reasoning. */
const THINK_CLOSE_TAG = '</' + 'think' + '>';
/** A visible answer shorter than this (right after a stray close tag) counts as
 *  degenerate, not a legitimate discussion of the tag. */
const STALL_TINY_ANSWER_CHARS = 40;
/** Reasoning longer than this with (almost) no visible answer counts as a
 *  degenerate "thought but stopped" turn worth recovering from. */
const STALL_MIN_REASONING_CHARS = 200;
/** Max times per user turn we re-prompt a degenerate response before falling
 *  back to presenting the best-effort output. */
const MAX_STALL_RECOVERIES = 2;

/**
 * True when an LLM error is the provider rejecting the prompt for exceeding the
 * context window (a context-length 400). This is the last-resort signal: the
 * budget prediction said "fits" but the engine disagreed, so we compact and
 * retry once instead of surfacing a raw error and dropping the turn.
 */
function isContextOverflowError(err: any): boolean {
  const status = err?.status ?? err?.statusCode ?? (err as any)?.response?.status;
  // A 413 (payload too large) is an overflow on its own.
  if (status === 413) return true;
  if (status !== 400 && status !== 502) return false;
  const msg = String(err?.message ?? '').toLowerCase();
  // Covers llama.cpp ("exceeded its context size", "n_ctx"), vLLM ("maximum
  // context length is", "larger than the maximum model length", "max_model_len",
  // "requested input tokens"), Ollama ("context size has been exceeded",
  // "reduce your prompt") and OpenAI ("prompt is too long").
  return /context (window|length|size)|maximum context length|max_model_len|n_ctx|reduce your prompt|prompt is too (long|large)|input too (long|large)|too many tokens|prompt (is )?too (long|large)|larger than the maximum (model )?length|requested (input )?tokens.{0,30}(is )?(larger|greater|exceeds)|exceeds? (the )?(context|prompt|model).{0,20}(size|limit|window|length)|context (size|window|length).{0,20}(exceed|exceeded)/.test(msg);
}


/**
 * Repair a response whose visible content contains a stray close-think tag that
 * the server passed through instead of consuming it as the boundary. When there
 * is essentially nothing after that tag, the text before it is leaked reasoning,
 * not an answer, so move it back into reasoningContent. Mutates `response`.
 */
function normalizeThinkingSplit(response: { content?: string; reasoningContent?: string }): void {
  const content = response.content || '';
  const idx = content.lastIndexOf(THINK_CLOSE_TAG);
  if (idx === -1) return;
  const leaked = content.slice(0, idx + THINK_CLOSE_TAG.length);
  const rest = content.slice(idx + THINK_CLOSE_TAG.length);
  if (rest.trim().length > STALL_TINY_ANSWER_CHARS) return; // a real answer follows the tag
  response.reasoningContent = ((response.reasoningContent || '') + ' ' + leaked).trim();
  response.content = rest;
}

/**
 * True when a no-tool response is degenerate: it produced no usable visible
 * answer, either because reasoning leaked into content (a stray close tag) or
 * because the model thought and then stopped. Used to decide whether to recover
 * (re-prompt to continue) rather than present the response as the final answer.
 */
function isDegenerateFinalAnswer(response: { content?: string; reasoningContent?: string }): boolean {
  const content = (response.content || '').trim();
  const reasoning = (response.reasoningContent || '').trim();
  return content.length <= STALL_TINY_ANSWER_CHARS && reasoning.length >= STALL_MIN_REASONING_CHARS;
}

/** Tools whose results are binary payloads — truncating them destroys the data. */
const IMAGE_RESULT_TOOLS = new Set([
  'desktop_screenshot', 'desktop_snapshot_region', 'desktop_viewport',
  'browser_screenshot', 'view_image',
]);

/**
 * A completed tool call whose payload must reach the model as a vision part.
 *
 * Anything whose result is a raw image blob has to go out multimodal, not as a
 * plain-text tool message: base64 runs at ~1.5 chars/token, so one 900px
 * screenshot is ~133k real tokens while the char-based estimate charges it
 * ~40k — a 3x under-count that puts the provider over its window while the
 * guard still reports headroom. `ext_browser` is name-dispatched, so its
 * screenshot actions have to be matched on the action, not the tool name.
 */
function wantsVisionInjection(toolCall: ToolCall): boolean {
  if (toolCall.status !== 'completed') return false;
  if (toolCall.name === 'ext_browser') {
    const action = (toolCall.parameters as any)?.action;
    return action === 'screenshot' || action === 'axScreenshot';
  }
  return IMAGE_RESULT_TOOLS.has(toolCall.name) || isImageResult(toolCall.result);
}

/**
 * The `image_url` payload for a tool result, normalised to a data URL.
 * `view_image` already returns one; screenshot tools return bare base64.
 */
function visionPayload(toolCall: ToolCall): string {
  const full = toolCall.result || '';
  return full.startsWith('data:image/') ? full : `data:image/png;base64,${full}`;
}

/**
 * Tools a sub-agent may not use. Spawning/agent-management is excluded so
 * agents cannot recurse or manage their siblings, plan/attachment tools are
 * excluded because they operate on the parent's session state rather than the
 * sub-agent's own task.
 */
const SUBAGENT_TOOL_EXCLUSIONS = [
  ...subAgentToolNames,
  'plan_create', 'plan_update', 'plan_get', 'plan_remove',
  'attachment_list', 'save_attached_file',
  // Questions are answered by the human at the keyboard; a sub-agent has no
  // session UI of its own, so it must never block on a modal.
  'ask_user',
];

/**
 * Fraction of the main model's context window a sub-agent may use.
 * 1 = full context window. Use perSlotContextTokens in config when you
 * need to carve a smaller slice across many slots.
 */
const SUBAGENT_CONTEXT_SHARE = 1;

/** Process-wide count of running sub-agents is owned by subagents.ts. */

/**
 * Serializes work against a single stateful service (one browser page, one
 * desktop). Without it, concurrent sub-agents interleave navigate/click
 * sequences and end up acting on each other's page state.
 */
class Mutex {
  private tail: Promise<unknown> = Promise.resolve();

  run<T>(fn: () => Promise<T>): Promise<T> {
    const run = this.tail.then(fn, fn);
    this.tail = run.catch(() => undefined);
    return run;
  }
}

function buildAnchor(prevSummary?: string): string {
  if (!prevSummary) return CREATE_ANCHOR;
  return [
    'Update the anchored summary below using the conversation history above.',
    'Preserve still-true details, remove stale details, and merge in the new facts.',
    '<previous-summary>',
    prevSummary,
    '</previous-summary>',
  ].join('\n');
}

/**
 * Hard character ceiling for one message inside a summarization request.
 *
 * Guarantees the worst case is bounded even if a payload slips past image
 * detection: at base64's ~1.5 chars/token, 24k chars can never cost more than
 * ~16k tokens, so a single pathological message cannot put the summarizer over
 * the model window on its own.
 */
const SUMMARY_MAX_ENTRY_CHARS = 24000;
/** runSummaryRequest's completion ceiling; must be reserved from any budget. */
const SUMMARY_MAX_OUTPUT_TOKENS = 4096;
/**
 * Pessimism applied when measuring a summary request just before it is sent.
 *
 * This is deliberately relative to the session's calibrated chars/token, not an
 * absolute ratio: applying an absolute base64 ratio (~1.5) here would inflate
 * every ordinary text request ~2x and force constant content loss. Base64 is
 * kept out of summary chunks upstream instead — summaryResultText folds image
 * payloads to a note and caps every entry — so the detector plus the entry cap
 * is the base64 guard, and this factor only covers tokenizer noise.
 */
const SUMMARY_SAFETY_FACTOR = 1.25;
/**
 * Budget slack every summary request carries beyond its history: per-message
 * overhead across a long chunk (~8 tokens each), plus the anchor line. Sized
 * for a few hundred messages so a full chunk never trips the clamp by a rounding
 * margin — reaching the clamp means content was dropped from the anchor.
 */
const SUMMARY_OVERHEAD_TOKENS = 6000;

/**
 * The limits a summarization request actually applies. Single source of truth:
 * the cost model and the payload builder must both run through this or the
 * chunker and the request drift apart (which is exactly how the chunker "fit"
 * a request the provider rejected).
 */
interface SummaryLimits {
  resultLimit: number;
  entryLimit: number;
}

function summaryLimits(configuredResultLimit: number): SummaryLimits {
  return {
    resultLimit: Math.min(configuredResultLimit, 8000),
    entryLimit: SUMMARY_MAX_ENTRY_CHARS,
  };
}

/** Text shortened to fit the entry cap, with a marker so the loss is visible. */
function capSummaryText(text: string | undefined, maxChars: number): string {
  if (!text) return '';
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n[…truncated for summarization: ${text.length - maxChars} chars dropped]`;
}

/** The tool-result text a summarization request carries for one call. */
function summaryResultText(tc: ToolCall, limits: SummaryLimits): string {
  const full = tc.result || '';
  if (IMAGE_RESULT_TOOLS.has(tc.name) || isImageResult(full)) {
    return imageResultPlaceholder(tc.name, full);
  }
  return capSummaryText(capToolResult(tc.name, tc.parameters, full, limits.resultLimit), limits.entryLimit);
}

/** Cost a stored message will contribute to a summarization request. */
function summaryEntryCost(m: Message, cpt: number, imageTokens: number, limits: SummaryLimits): number {
  const chars = summaryEntryChars(m, limits);
  const images = m.attachments?.filter(a => a.isImage)?.length || 0;
  return Math.ceil(chars / cpt) + images * imageTokens + 8;
}

/**
 * Character volume of the same message as summaryEntries will actually send it.
 *
 * Mirrors summaryEntries field-for-field (content, reasoning_content, the
 * tool_calls JSON, and one tool message per call) so the chunker's char budget
 * and the request payload can never drift apart — the drift that let a 128k
 * "token budget" become a 406,819-token request.
 */
function summaryEntryChars(m: Message, limits: SummaryLimits): number {
  const content = capSummaryText(m.content, limits.entryLimit);
  const reasoning = capSummaryText(m.reasoningContent, limits.entryLimit);
  let total = content.length + reasoning.length;
  if (m.toolCalls?.length) {
    // entry.tool_calls is JSON.stringify of the {id,type,function} array.
    total += JSON.stringify(m.toolCalls.map((tc) => ({
      id: tc.id,
      type: 'function',
      function: { name: tc.name, arguments: JSON.stringify(tc.parameters) },
    }))).length;
  }
  for (const tc of m.toolCalls || []) {
    if (tc.result) total += summaryResultText(tc, limits).length;
  }
  return total;
}

/**
 * Split a summarization target into request-sized chunks, preserving order.
 *
 * The token estimate is trustworthy here because every entry is already capped
 * and image-folded (see summaryResultText): no raw base64 can enter a chunk,
 * and a single pathological message cannot exceed entryLimit chars (~16k tokens
 * even at base64's ratio). Adding a second pessimistic char bound here would
 * only shrink chunks ~3x and multiply the number of summarizer round-trips
 * without reducing risk — the pessimistic ratio belongs in runSummaryRequest's
 * clamp, which is the last line of defence.
 */
function chunkByBudget(
  messages: Message[],
  maxTokens: number,
  cpt: number,
  imageTokens: number,
  limits: SummaryLimits,
): Message[][] {
  const chunks: Message[][] = [];
  let current: Message[] = [];
  let total = 0;
  for (const m of messages) {
    const cost = summaryEntryCost(m, cpt, imageTokens, limits);
    if (current.length > 0 && total + cost > maxTokens) {
      chunks.push(current);
      current = [];
      total = 0;
    }
    current.push(m);
    total += cost;
  }
  if (current.length > 0) chunks.push(current);
  return chunks;
}

function getSystemInfo(projectPath?: string): string {
  const maxChars = getConfig().maxToolOutputChars ?? 20000;
  const now = new Date();
  const months = ['Jan','Feb','Mar','Apr','May','Jun','Jul','Aug','Sep','Oct','Nov','Dec'];
  const dateStr = `${months[now.getMonth()]} ${now.getFullYear()}`;
  const lines = [
    `Date: ${dateStr}`,
    `OS: ${os.version()} (${os.type()} ${os.release()})`,
    `Hostname: ${os.hostname()}`,
    `Username: ${os.userInfo().username}`,
    `Shell: ${process.env.SHELL || process.env.ComSpec || 'unknown'}`,
    `CWD: ${projectPath || process.cwd()}`,
    `${maxChars < 0 ? 'Tool output size control is disabled (maxToolOutputChars=-1).' : maxChars === 0 ? 'Tool outputs are written to disk with no inline preview (maxToolOutputChars=0).' : `Tool outputs for web_fetch and shell are capped at ${maxChars} chars. Overflow is saved to disk; use read(..., offset, limit) where offset and limit are line numbers to page through output.`}`,
    `The read tool always returns content inline (independent of maxToolOutputChars), capped at ${getConfig().maxReadLines ?? 200} lines and ${getConfig().maxReadChars ?? 20000} chars per call, with line numbers on every line. Use offset/limit to page through larger files.`,
  ];
  return lines.join('\n');
}

export class Agent {
  private audioPipeline: AudioPipeline | null = null;
  private browser: BrowserAutomation | null = null;
  private browserExt: BrowserExtension | null = null;
  private desktop: DesktopAutomation | null = null;
  private mcp: MCPManager | null = null;
  private cancelled = false;
  private running = false;
  private pendingSteers: string[] = [];
  private abortController: AbortController | null = null;
  private disabledTools: Set<string> = new Set();
  private observer: Observer | null = null;
  private observerTurnCount = 0;
  currentProjectPath: string = '';
  currentModelName: string = '';
  /** One client per model, so concurrent agents never thrash a shared client. */
  private clients: Map<string, OpenAI> = new Map();
  /** requestChars minus base64 payloads — the honest calibration numerator. */
  private lastTextChars = 0;
  /** Tokens the request's images cost, priced as imageTokensPerImage each. */
  private lastImageTokens = 0;
  private toolDefsChars: number | null = null;
  /** Actual prompt tokens of the most recent completed LLM request in this turn (0 = none yet). */
  private lastActualTokens = 0;
  /** Number of messages in `messages` when that request was sent; base index for delta prediction. */
  private baseMsgCount = 0;
  private currentWs: WebSocket | null = null;
  private currentSessionId: string | null = null;
  /** Live socket per session, so background agents survive reconnects/switches. */
  private wsBySession: Map<string, WebSocket> = new Map();
  /** Optional hook used by index.ts to start a turn when a background agent finishes. */
  private subAgentWakeHandler: ((job: SubAgentJob) => void) | null = null;
  // Shared stateful services: serialize them across concurrent sub-agents.
  private readonly browserMutex = new Mutex();
  private readonly desktopMutex = new Mutex();

  constructor() {
    setSubAgentListener((change, job) => this.handleSubAgentChange(change, job));
  }

  setToolEnabled(name: string, enabled: boolean) {
    if (enabled) {
      this.disabledTools.delete(name);
    } else {
      this.disabledTools.add(name);
    }
  }

  initToolDefaults() {
    const cfg = getConfig();
    this.disabledTools = new Set(cfg.disabledTools || []);
  }

  stop() {
    this.cancelled = true;
    this.abortController?.abort();
    // A blocked ask_user tool call would otherwise hang forever after a stop:
    // reject any pending questions so the turn unwinds cleanly.
    const rejected = rejectAllQuestions('The action was stopped by the user');
    if (rejected > 0) console.log(`[question] rejected ${rejected} pending question(s) on stop`);
    // A user-visible "stop" means stop everything, including delegated work.
    const cancelled = cancelAllSubAgents('cancelled by user');
    if (cancelled > 0) console.log(`[subagent] cancelled ${cancelled} running/queued sub-agent(s)`);
  }
  /** True while a chat turn (including steered continuations) is in flight. */
  get isRunning(): boolean {
    return this.running;
  }

  /**
   * Queue a steering message for the in-flight turn (codex-style). The steer
   * is drained before the next LLM call in the current turn, so the model can
   * interrupt/redirect mid-task. Only call this while isRunning is true;
   * otherwise route to chat() as a normal new turn.
   */
  steer(text: string): void {
    this.pendingSteers.push(text);
    console.log(`[agent] steer queued (${text.length} chars): ${text.slice(0, 80)}`);
  }

  /** Evaluate observer feedback and inject it if significant enough. Returns true if feedback was injected. */
  private async getObserverFeedback(
    messages: Array<Record<string, any>>,
    ws: WebSocket,
    session: Session,
    iterations: number,
  ): Promise<boolean> {
    const obsCfg = getConfig().observer;
    console.log('[observer] getObserverFeedback called, enabled=%s, mode=%s, iter=%d', obsCfg?.enabled, obsCfg?.mode, iterations);
    if (!obsCfg?.enabled) return false;

    // Check if observer should run this turn
    if (obsCfg.mode === 'periodic' && (iterations % obsCfg.interval!) !== 0) {
      console.log('[observer] skipped (periodic, iter %d mod %d != 0)', iterations, obsCfg.interval);
      return false;
    }
    console.log('[observer] proceeding to evaluate');

    // Build tool results map from messages (tool responses are in the messages array)
    const toolResults = new Map<string, string>();
    for (const msg of messages) {
      if (msg.role === 'tool' && msg.tool_call_id) {
        toolResults.set(msg.tool_call_id, msg.content || '');
      }
    }

    try {
      if (!this.observer) {
        this.observer = new Observer();
      }

      // Get feedback from observer
      const feedback = await this.observer.evaluate(
        session.messages,
        toolResults,
        session.id,
      );

      // Skip if confidence is too low
      if (feedback.confidence < (obsCfg.minConfidence ?? 0.5)) {
        return false;
      }

      // Format feedback for injection
      const feedbackText = this.formatFeedbackForObserver(feedback);
      if (!feedbackText || feedbackText.trim() === '') {
        return false;
      }

      // Send feedback to client for visibility
      this.sendToClient(ws, 'observer:feedback', {
        feedback,
        sessionId: session.id,
      });

      // Inject feedback into the messages array as a `user` message (not `system`):
      // the head prompt is the single system message and Qwen's chat template rejects
      // any additional system message placed mid-conversation.
      const feedbackMsg: Record<string, any> = {
        role: 'user',
        content: feedbackText,
      };
      messages.push(feedbackMsg);
      const obsStoredMsg: Message = {
        id: `obs_${session.id}_${iterations}`,
        role: 'system',
        content: feedbackText,
        timestamp: new Date(),
        sessionId: session.id,
        pruned: true, // Mark as pruned so it doesn't accumulate in history
      };
      session.messages.push(obsStoredMsg);
      this.persistSessionMessages(session, [obsStoredMsg]);

      console.log(`[observer] feedback injected: ${feedback.status} (confidence: ${feedback.confidence})`);
      return true;
    } catch (err: any) {
      console.error(`[observer] evaluation failed: ${err.message}`);
      return false;
    }
  }

  /** Format observer feedback for injection into the agent context. */
  private formatFeedbackForObserver(feedback: { status: string; concern?: string | undefined | null; suggestion?: string | undefined | null; confidence: number }): string {
    if (!feedback.concern && !feedback.suggestion) return '';

    let block = '\n\n## Observer Feedback\n';
    block += `**Assessment**: ${feedback.status}\n`;
    if (feedback.concern) {
      block += `**Concern**: ${normalizeLineEndings(feedback.concern)}\n`;
    }
    if (feedback.suggestion) {
      block += `**Suggestion**: ${normalizeLineEndings(feedback.suggestion)}\n`;
    }
    block += `Accept this feedback and adjust your approach accordingly.\n`;
    return block;
  }


  setServices(
    audio: AudioPipeline,
    browser: BrowserAutomation,
    desktop: DesktopAutomation,
    mcp?: MCPManager,
    browserExt?: BrowserExtension,
  ) {
    this.audioPipeline = audio;
    this.browser = browser;
    this.desktop = desktop;
    this.mcp = mcp || null;
    this.browserExt = browserExt || null;
  }

  private currentAttachments: Attachment[] = [];

  async chat(
    userMessage: string,
    session: Session,
    ws: WebSocket,
    images: string[] = [],
    attachments: Attachment[] = [],
  ): Promise<void> {
    this.cancelled = false;
    this.running = true;
    this.pendingSteers = [];
    this.currentAttachments = attachments || [];
    this.currentWs = ws;
    this.currentSessionId = session.id;
    this.bindClient(session.id, ws);
    this.abortController = new AbortController();
    // A new turn: the in-flight token base from the previous turn does not apply.
    // Turn-start prediction anchors on the persisted session.lastPromptTokens instead.
    this.lastActualTokens = 0;
    this.baseMsgCount = 0;
    const config = { ...getConfig() };
    let systemPrompt = session.messages.find(m => m.role === 'system' && !this.isSummaryMessage(m))?.content || '';
    if (session.voiceMode) {
      systemPrompt = loadVoiceSystemPrompt();
    }

    const project = getProject(session.projectId || 'default');
    this.currentProjectPath = project?.path || '';

    // Build the request first so turn-start compaction can predict from the real
    // message array (last actual tokens + the freshly appended user message).
    let messages = this.buildRequestMessages(session, config, userMessage, images, systemPrompt);
    // The previous turn's final request covered everything except this tail user
    // message, so `messages[baseMsgCount:]` is the delta on top of the last
    // confirmed count. Anything injected later (sub-agent reports, steers, tool
    // results) is appended past this boundary and included automatically.
    this.baseMsgCount = Math.max(0, messages.length - 1);

    const cm = config.contextManagement;
    if (cm?.enabled) {
      const compacted = await this.compactIfOverBudget(session, config, ws, messages);
      if (compacted) {
        // The session was rewritten (compactConversation reset the token base);
        // rebuild the request from the shortened history.
        messages = this.buildRequestMessages(session, config, userMessage, images, systemPrompt);
      }
    }

    let iterations = 0;
    let hasToolCalls = true;
    let midTurnCompactions = 0;
    // Count of degenerate-response recoveries performed this user turn. Capped
    // (MAX_STALL_RECOVERIES) so a persistently degenerate model cannot loop.
    let stallRecoveries = 0;
    // Last-resort overflow recoveries: the provider rejected a request as too
    // long (prediction said it fit). Each rejection forces one compaction +
    // rebuild + resend; capped so a session that cannot fit at all cannot loop.
    let overflowRecoveries = 0;
    // The "current" user message for request rebuilds (compaction). Normally
    // the original user message, but a steer replaces it so post-compaction
    // rebuilds replay the steer, not the stale original.
    let turnUserMessage = userMessage;
    let turnImages = images;
    // Background reports consumed during this turn. Held outside the loop so a
    // mid-turn compaction (which rebuilds `messages`) does not drop them.
    let reportBlock = '';
    let reportBlockPending = false;
    const cfgIter = getConfig().maxToolIterations;
    const maxIterations = cfgIter === -1 ? Infinity : (cfgIter || 10);

    while (hasToolCalls && iterations < maxIterations) {
      if (this.cancelled) {
        console.log('[agent] cancelled before iter, returning');
        this.running = false;
        this.pendingSteers = [];
        this.cancelled = false;
        return;
      }

      // Deliver finished background sub-agent reports as context. This is the
      // push half of the background model: the parent never has to poll, and a
      // report is consumed exactly once.
      const finished = takeUndeliveredResults(session.id);
      if (finished.length > 0) {
        console.log(`[subagent] injecting ${finished.length} finished report(s) into session ${session.id}`);
        this.sendToClient(ws, 'subagent:results-delivered', {
          agentIds: finished.map(j => j.id),
          sessionId: session.id,
        });
        const allAgents = listSubAgents(session.id);
        const block = formatSubAgentResults(finished, allAgents.length);
        reportBlock = reportBlock ? `${reportBlock}\n\n${block}` : block;
        reportBlockPending = true;
      }
      if (reportBlock && reportBlockPending) {
        const reportMsg: Message = {
          id: this.generateId(),
          role: 'user',
          content: reportBlock,
          timestamp: new Date(),
          sessionId: session.id,
        };
        messages.push(reportMsg);
        session.messages.push(reportMsg);
        reportBlockPending = false;
      }

      // Drain steering messages queued while the model was working. The steer
      // becomes the new tail user message so the next LLM call redirects the
      // in-flight task (codex-style).
      if (this.pendingSteers.length > 0) {
        const steerText = this.pendingSteers.join('\n\n');
        this.pendingSteers = [];
        const steerPrefix = normalizeLineEndings(`## Current Plan\n${getPlanSummary(session.id)}\n\n`);
        const steerMsg: Message = {
          id: this.generateId(),
          role: 'user',
          content: steerText,
          timestamp: new Date(),
          sessionId: session.id,
          syntheticPrefix: steerPrefix,
        };
        session.messages.push(steerMsg);
        this.persistSessionMessages(session, [steerMsg]);
        messages.push({ role: 'user', content: steerPrefix + steerText });
        turnUserMessage = steerText;
        turnImages = [];
        console.log(`[agent] steer injected into turn (${steerText.length} chars)`);
      }

      // Context is re-checked every iteration, not just once per user turn: a
      // single long tool loop can otherwise grow the prompt past the window.
      // The guard ALWAYS runs — it never short-circuits. The compaction cap now
      // lives inside enforceContextBudget, so once the cap is spent the guard
      // still measures the window and halts the turn gracefully instead of
      // letting an oversized request reach the provider and blow the context.
      const guard = await this.enforceContextBudget(messages, session, config, ws, turnUserMessage, turnImages, systemPrompt, midTurnCompactions);
      if (guard === 'halt') {
        session.updatedAt = new Date();
        this.running = false;
        this.pendingSteers = [];
        return;
      }
      if (guard === 'compacted') {
        midTurnCompactions++;
        messages = this.buildRequestMessages(session, config, turnUserMessage, turnImages, systemPrompt);
        // The rebuild drops the injected report block; re-attach it next pass.
        reportBlockPending = reportBlock.length > 0;
        continue;
      }

      iterations++;
      const streamMsgId = this.generateId();

      // The image-free portion of the request is the calibration numerator.
      // Feeding base64 characters in here is what walked chars/token down to
      // 3.88 on an image-heavy session, after which every estimate under-counted
      // the request that followed.
      this.lastTextChars = requestTextChars(messages, this.preserveThinkingFor()) + this.toolDefsOverheadChars();
      this.lastImageTokens = requestImageCount(messages) * (config.imageTokensPerImage || 1024);

      let response;
      // Track whether the failed call had already streamed anything to the UI.
      // A context-length rejection fires at prefill (before any token), so
      // normally nothing was sent and a compacted resend is safe; if content
      // did stream we must not resend into the same bubble (double render).
      let streamedAny = false;
      try {
        response = await this.callLLM(messages, config, this.abortController?.signal,
          (thinkingChunk) => { streamedAny = true; this.sendToClient(ws, 'thinking:chunk', { chunk: thinkingChunk, messageId: streamMsgId, sessionId: session.id }); },
          (contentChunk) => { streamedAny = true; this.sendToClient(ws, 'chat:chunk', { chunk: contentChunk, messageId: streamMsgId, sessionId: session.id }); },
          undefined, session.id, session.disabledTools,
        );
      } catch (llmErr: any) {
        console.error(`[agent] LLM call failed: ${llmErr?.message}`);

        // Last-resort context overflow: the budget prediction said the request
        // fit, but the provider rejected it as too long. This is precisely the
        // "ran out of context and compaction never kicked in" case. Force one
        // compaction + rebuild + resend instead of surfacing a raw error. Capped
        // (overflowRecoveries) so a session that cannot fit at all cannot loop.
        if (!streamedAny && !this.cancelled && isContextOverflowError(llmErr) && overflowRecoveries < 2) {
          overflowRecoveries++;
          midTurnCompactions++;
          console.log(`[agent] context-length rejection — forcing compaction (recovery ${overflowRecoveries}/2)`);
          // compactConversation emits the "compacting…" indicator itself.
          const reason = await this.compactConversation(session, config, ws);
          if (reason === '') {
            messages = this.buildRequestMessages(session, config, turnUserMessage, turnImages, systemPrompt);
            // Re-attach any pending background report block after the rebuild.
            reportBlockPending = reportBlock.length > 0;
            continue;
          }
          console.warn(`[agent] overflow compaction could not proceed: ${reason}`);
        }

        response = { content: `Error calling LLM: ${llmErr?.message}`, toolCalls: undefined, reasoningContent: '', usage: undefined };
      }

      // Repair a degenerate reasoning/content split (see normalizeThinkingSplit)
      // so leaked reasoning is not shown as the visible answer.
      normalizeThinkingSplit(response);

      console.log(`[agent] iter=${iterations} hasToolCalls=${!!(response.toolCalls && response.toolCalls.length > 0)} contentLen=${response.content?.length || 0} toolCount=${response.toolCalls?.length || 0}`);

      // Record the actual prompt size and message boundary so the next context
      // prediction is "last actual + the messages appended since", never a fresh
      // full-context re-estimate.
      this.baseMsgCount = messages.length;
      if (response.usage?.promptTokens) {
        this.lastActualTokens = response.usage.promptTokens;
      }

      if (response.usage?.promptTokens) {
        const before = session.charsPerToken;
        calibrateFromUsage(session, response.usage.promptTokens, this.lastTextChars, this.lastImageTokens);
        const cpt = resolveCharsPerToken(session, config);
        console.log(
          `[agent] context: actual=${response.usage.promptTokens} ` +
          `est=${Math.round(this.lastTextChars / cpt) + this.lastImageTokens} ` +
          `textchars=${this.lastTextChars} imgtok=${this.lastImageTokens} ` +
          `chars/token=${cpt.toFixed(2)} (was ${before ? before.toFixed(2) : 'n/a'})`,
        );
        this.sendContextUpdate(ws, response.usage.promptTokens, getAgentModel().contextWindow || 64000);
      }

      if (this.cancelled) {
        console.log('[agent] cancelled after callLLM, returning');
        this.running = false;
        this.pendingSteers = [];
        this.cancelled = false;
        return;
      }

      hasToolCalls = !!(response.toolCalls && response.toolCalls.length > 0);

      if (hasToolCalls && response.toolCalls) {
        const toolCalls = response.toolCalls;

        const assistantMsg: Message = {
          id: streamMsgId,
          role: 'assistant',
          content: response.content || '',
          timestamp: new Date(),
          toolCalls,
          reasoningContent: response.reasoningContent || '',
          sessionId: session.id,
        };

        this.sendToClient(ws, 'chat:response', {
          message: assistantMsg.content,
          reasoningContent: response.reasoningContent || '',
          toolCalls,
          messageId: streamMsgId,
          sessionId: session.id,
        });

        // Execute first, record second: a spawn-only batch runs concurrently,
        // but the transcript is still built in the model's original tool order
        // so every tool message keeps a valid tool_call_id pairing.
        const results = await this.runToolBatch(toolCalls, ws, session.id);

        for (let ti = 0; ti < toolCalls.length; ti++) {
          const toolCall = toolCalls[ti];
          toolCall.result = results[ti].result;
          toolCall.status = results[ti].status;

          if (planToolNames.includes(toolCall.name)) {
            const plan = planGet(session.id);
            this.sendToClient(ws, 'plan:updated', {
              plan: plan ? { title: plan.title, steps: plan.steps.map(s => ({ id: s.id, description: s.description, status: s.status })) } : null,
            });
          }

          const assistEntry: Record<string, any> = {
            role: 'assistant',
            content: response.content || '',
            tool_calls: [
              {
                id: toolCall.id,
                type: 'function',
                function: {
                  name: toolCall.name,
                  arguments: JSON.stringify(toolCall.parameters),
                },
              },
            ],
          };
          if (response.reasoningContent) {
            assistEntry.reasoning_content = response.reasoningContent;
          }
          messages.push(assistEntry);

          const isExtBrowserShot = toolCall.name === 'ext_browser' && !!toolCall.parameters && (toolCall.parameters.action === 'screenshot' || toolCall.parameters.action === 'axScreenshot');
          // Anything whose payload IS an image must go out as a vision part, not
          // as a plain-text tool message. Only three tools were injected before,
          // so browser_screenshot, view_image and desktop_viewport base64 went out
          // as text: ~133k real tokens for a 200k-char blob (base64 runs at ~1.5
          // chars/token) while the estimator charged it 200k/4.9 = 40k. That 3.3x
          // under-count is what reached the provider as prompt (332188 tokens).
          if (wantsVisionInjection(toolCall)) {
            const shotCaption = isExtBrowserShot
              ? "Here is the screenshot of the page in the user's browser:"
              : toolCall.name === 'view_image'
                ? 'Here is the image I read from disk:'
                : toolCall.name === 'browser_screenshot'
                  ? 'Here is the browser screenshot I captured:'
                  : 'Here is the desktop screenshot I captured:';
            messages.push({
              role: 'user',
              content: buildMultimodalContent(shotCaption, [visionPayload(toolCall)]),
            });
          } else {
            messages.push({
              role: 'tool',
              tool_call_id: toolCall.id,
              content: this.contextToolResult(toolCall, config),
            });
          }
          this.sendContextUpdate(ws, this.estimateSessionTokens(session, config), getAgentModel().contextWindow || 64000);
        }

        const storedAssistantMsg = this.forStorage(assistantMsg, config);
        session.messages.push(storedAssistantMsg);
        this.persistSessionMessages(session, [storedAssistantMsg]);
        this.sendContextUpdate(ws, this.estimateSessionTokens(session, config), getAgentModel().contextWindow || 64000);

        // Run observer evaluation if enabled
        try {
          await this.getObserverFeedback(messages, ws, session, iterations);
        } catch (obsErr) {
          console.error('[agent] observer error (non-fatal):', obsErr);
        }

        if (this.cancelled) {
          console.log('[agent] cancelled after tool execution, returning');
          this.running = false;
          this.pendingSteers = [];
          this.cancelled = false;
          return;
        }
      } else {
        const content = response.content || '';
        const reasoning = response.reasoningContent || '';
        // If the user steered while we were composing this final answer, flag
        // the response so the client knows the turn is NOT over.
        const steerPending = this.pendingSteers.length > 0;

        // Recover from a degenerate final answer: the reasoning/content split
        // produced no usable visible reply (reasoning leaked into content, or
        // the model thought and then stopped at the close-think tag). Instead of
        // presenting leaked reasoning or a truncated fragment as the answer, tell
        // the client the turn is still going and hand the attempt back with a
        // nudge to finish. Capped (MAX_STALL_RECOVERIES) so a persistently
        // degenerate model cannot loop forever; afterwards we fall through to the
        // normal presentation below as a best-effort fallback.
        if (!steerPending && isDegenerateFinalAnswer(response) && stallRecoveries < MAX_STALL_RECOVERIES) {
          stallRecoveries++;
          console.log(`[agent] degenerate final answer (recovery ${stallRecoveries}/${MAX_STALL_RECOVERIES}): contentLen=${content.length} reasoningLen=${reasoning.length}`);
          this.sendToClient(ws, 'chat:response', {
            message: content,
            reasoningContent: reasoning,
            toolCalls: undefined,
            messageId: streamMsgId,
            sessionId: session.id,
            continuing: true,
          });
          // Extend the ephemeral request so the model continues from its bad
          // attempt. Not persisted -- the degenerate answer is discarded.
          messages.push({ role: 'assistant', content: content || reasoning || '[no visible answer]' });
          messages.push({ role: 'user', content: 'Your previous reply was cut off and did not produce a complete visible answer. Please continue and provide your full final answer now.' });
          iterations = 0;
          midTurnCompactions = 0;
          hasToolCalls = true;
          continue;
        }

        // If model generated only reasoning with no visible content, surface it
        if (!content && !reasoning) {
          // Completely empty response â€” send fallback instead of breaking silently
          this.sendToClient(ws, 'chat:response', {
            message: '[The model returned an empty response. This may indicate the thinking budget exhausted available tokens before generating visible output.]',
            reasoningContent: '',
            toolCalls: undefined,
            messageId: streamMsgId,
            sessionId: session.id,
            continuing: steerPending,
          });
          const emptyResponseMsg: Message = {
            id: streamMsgId,
            role: 'assistant',
            content: '[Empty response â€” likely ran out of token budget during thinking.]',
            timestamp: new Date(),
            sessionId: session.id,
          };
          session.messages.push(emptyResponseMsg);
          this.persistSessionMessages(session, [emptyResponseMsg]);
          this.sendContextUpdate(ws, this.estimateSessionTokens(session, config), getAgentModel().contextWindow || 64000);
        } else if (!content && reasoning) {
          this.sendToClient(ws, 'chat:response', {
            message: reasoning,
            reasoningContent: reasoning,
            toolCalls: undefined,
            messageId: streamMsgId,
            sessionId: session.id,
            continuing: steerPending,
          });
          const reasoningOnlyMsg: Message = {
            id: streamMsgId,
            role: 'assistant',
            content: reasoning,
            reasoningContent: reasoning,
            timestamp: new Date(),
            sessionId: session.id,
          };
          session.messages.push(reasoningOnlyMsg);
          this.persistSessionMessages(session, [reasoningOnlyMsg]);
          this.sendContextUpdate(ws, this.estimateSessionTokens(session, config), getAgentModel().contextWindow || 64000);
        } else {
          const assistantMsg: Message = {
            id: streamMsgId,
            role: 'assistant',
            content,
            timestamp: new Date(),
            reasoningContent: reasoning,
            sessionId: session.id,
          };

          this.sendToClient(ws, 'chat:response', {
            message: content,
            reasoningContent: reasoning,
            toolCalls: undefined,
            messageId: streamMsgId,
            sessionId: session.id,
            continuing: steerPending,
          });

          session.messages.push(assistantMsg);
          this.persistSessionMessages(session, [assistantMsg]);
          this.sendContextUpdate(ws, this.estimateSessionTokens(session, config), getAgentModel().contextWindow || 64000);
        }
        // Steering: if the user sent a message while we were composing this
        // final answer, don't end the turn - hand the answer + steer back to
        // the model so it can redirect (codex-style). The answer payload
        // above already carried continuing:true, so the client kept waiting.
        if (steerPending) {
          const steerText = this.pendingSteers.join('\n\n');
          this.pendingSteers = [];

          messages.push({ role: 'assistant', content: content || reasoning || '[empty response]' });
          const steerPrefix = normalizeLineEndings(`## Current Plan\n${getPlanSummary(session.id)}\n\n`);
          const steerMsg: Message = {
            id: this.generateId(),
            role: 'user',
            content: steerText,
            timestamp: new Date(),
            sessionId: session.id,
            syntheticPrefix: steerPrefix,
          };
          session.messages.push(steerMsg);
          this.persistSessionMessages(session, [steerMsg]);
          messages.push({ role: 'user', content: steerPrefix + steerText });
          turnUserMessage = steerText;
          turnImages = [];

          this.sendContextUpdate(ws, this.estimateSessionTokens(session, config), getAgentModel().contextWindow || 64000);

          iterations = 0;
          midTurnCompactions = 0;
          hasToolCalls = true;
          continue;
        }
        break;
      }
    }

    if (hasToolCalls) {
      console.log(`[agent] hit maxToolIterations (${cfgIter})`);
      this.sendToClient(ws, 'chat:response', {
        message: `I reached the maximum number of tool call iterations (${cfgIter}). If you need me to continue, please let me know.`,
        reasoningContent: '',
        messageId: '',
        sessionId: session.id,
      });
    }

    session.updatedAt = new Date();
    this.running = false;
    this.pendingSteers = [];
  }

  resetClient(): void {
    this.clients.clear();
  }

  private getOpenAI(modelName?: string): OpenAI {
    const target = modelName || getActiveModelName() || this.currentModelName;
    let client = this.clients.get(target);
    if (!client) {
      const agentCfg = getAgentModel(target);
      client = new OpenAI({
        baseURL: agentCfg.endpoint,
        apiKey: agentCfg.apiKey || '',
      });
      this.clients.set(target, client);
    }
    this.currentModelName = target;
    return client;
  }


  private async callLLM(
    messages: Array<Record<string, any>>,
    config: any,
    signal?: AbortSignal,
    onThinkingChunk?: (chunk: string) => void,
    onContentChunk?: (chunk: string) => void,
    modelName?: string,
    sessionId?: string,
    sessionDisabledTools?: string[],
    extraToolExclusions?: string[],
    maxOutputTokens?: number,
  ): Promise<{ content: string; toolCalls?: ToolCall[]; reasoningContent?: string; usage?: { promptTokens: number } }> {
    const startTime = Date.now();
    const requestBody: Record<string, any> = { messages };

    const targetModel = modelName || getActiveModelName() || this.currentModelName;
    const openai = this.getOpenAI(targetModel);

    const agentCfg = getAgentModel(targetModel);
    const logMeta = {
      modelName: getActiveModelName() || this.currentModelName || undefined,
      openaiClientModel: this.currentModelName || undefined,
      sessionId: sessionId || undefined,
    };
    const createParams: Record<string, any> = {
      // Empty Model ID (e.g. single-model llama.cpp servers) -> placeholder;
      // the loaded model is served regardless of this value.
      model: agentCfg.model || 'default',
      messages: messages as any,
      max_tokens: maxOutputTokens ?? (agentCfg.maxTokens === -1 ? undefined : (agentCfg.maxTokens || 8000)),
      ...(agentCfg.temperature !== undefined ? { temperature: agentCfg.temperature } : {}),
      stream: true,
      // Guarantee the engine reports usage on every response (vLLM etc. only
      // send it when asked), since context prediction now anchors on the
      // provider-confirmed prompt token count.
      stream_options: { include_usage: true },
    };

    if (toolDefinitions.length > 0) {
      // Combine agent-level disabled tools (from config) with session-level disabled tools
      const sessionDisabled = new Set(sessionDisabledTools || []);
      const combinedDisabled = new Set([...this.disabledTools, ...sessionDisabled, ...(extraToolExclusions || [])]);
      const subCfg = getSubAgentConfig();
      const subAgentsEnabled = subCfg.enabled === true;
      const maxSubAgents = Math.max(1, Math.floor(subCfg.maxAgentSlots || 1));
      let enabledTools = toolDefinitions.filter(t => {
        const name = t.function.name;
        if (combinedDisabled.has(name)) return false;
        // Sub-agent tooling is only offered while sub-agents are enabled.
        if (subAgentToolNames.includes(name) && !subAgentsEnabled) return false;
        return true;
      }).map(t => {
        if (t.function.name !== 'spawn_agent') return t;
        const mode = getSubAgentConfig().background !== false
          ? `It returns an agent id immediately; up to ${maxSubAgents} run at once and extra spawns are queued. Reports are delivered automatically when they finish — do not poll.`
          : `The call blocks until the report is ready; up to ${maxSubAgents} sub-agent(s) may run at the same time.`;
        return {
          ...t,
          function: {
            ...t.function,
            description: `${t.function.description} ${mode}`,
          },
        };
      });
      const mcpDefs = this.mcp?.getToolDefinitions() || [];
      if (mcpDefs.length > 0) {
        enabledTools = enabledTools.concat(mcpDefs);
      }
      if (enabledTools.length > 0) {
        createParams.tools = enabledTools as any;
        createParams.tool_choice = 'auto';
      }
    }

    const thinkingEnabled = getEffectiveThinking(targetModel);
    if (thinkingEnabled) {
      const reasoningEffort = getModelReasoningEffort(targetModel);
      const kwargs: Record<string, any> = { enable_thinking: true, preserve_thinking: agentCfg.preserveThinking ?? true };
      if (reasoningEffort) {
        kwargs.reasoning_effort = reasoningEffort;
      }
      createParams.chat_template_kwargs = kwargs;
    } else {
      createParams.chat_template_kwargs = { enable_thinking: false };
    }
    Object.assign(requestBody, createParams);
    delete requestBody.stream;

    const controller = new AbortController();
    const totalTimeoutMs = config.llmTimeoutMs ?? 180000;
    const timeoutId = setTimeout(() => controller.abort(), totalTimeoutMs);

    // Stale-stream watchdog: a hung/dead LLM connection (server crash, dropped
    // socket that never receives a FIN/RST) leaves the `for await` loop blocked
    // with no chunks arriving, so the total timeout above is the only thing that
    // would ever fire. Reset this short watchdog on every chunk received; if no
    // chunk arrives within the window we abort immediately instead of hanging.
    const staleTimeoutMs = config.llmStaleTimeoutMs ?? 120000;
    let staleTimeoutId: ReturnType<typeof setTimeout> | null = null;
    let staleFired = false;
    const resetStaleTimeout = () => {
      if (staleTimeoutId) clearTimeout(staleTimeoutId);
      staleTimeoutId = setTimeout(() => {
        staleFired = true;
        console.error(`[agent] LLM stream stale (no chunks for ${staleTimeoutMs}ms), aborting`);
        controller.abort();
      }, staleTimeoutMs);
    };

    let fullContent = '';
    let fullReasoning = '';
    let onAbort: (() => void) | null = null;
    if (signal) {
      onAbort = () => controller.abort();
      signal.addEventListener('abort', onAbort, { once: true });
    }
    let sawToolCall = false;
    const toolCallAccumulators: Map<string, { id: string; name: string; arguments: string }> = new Map();
    let usageResult: { promptTokens: number } | undefined;

    try {
      const stream = await openai.chat.completions.create(createParams as any, {
        signal: controller.signal,
      }) as any;
      resetStaleTimeout();

      for await (const chunk of stream) {
        resetStaleTimeout();

        // Capture usage BEFORE the delta guard below. Providers that honour
        // `stream_options.include_usage` send the usage block in a terminal
        // chunk with `"choices":[]` — i.e. no delta at all. Short-circuiting on
        // `!delta` discarded it, which silently killed calibration
        // (`calibrateFromUsage`), the `lastActualTokens` anchor in
        // `projectedNextTokens`, and the provider-accurate context label,
        // leaving every estimate on the blind chars/cpt heuristic.
        if (chunk.usage) {
          usageResult = { promptTokens: chunk.usage.prompt_tokens ?? 0 };
        }

        const delta = chunk.choices?.[0]?.delta;
        if (!delta) continue;

        if ((delta as any).reasoning_content) {
          const rc = (delta as any).reasoning_content;
          fullReasoning += rc;
          if (onThinkingChunk) onThinkingChunk(rc);
        }

        if (delta.content && !sawToolCall) {
          fullContent += delta.content;
          if (onContentChunk) onContentChunk(delta.content);
        }

        if (delta.tool_calls) {
          sawToolCall = true;
          for (const tc of delta.tool_calls) {
            const key = String(tc.index);
            if (!toolCallAccumulators.has(key)) {
              toolCallAccumulators.set(key, { id: tc.id || `call_${key}`, name: tc.function?.name || '', arguments: '' });
            }
            const acc = toolCallAccumulators.get(key)!;
            if (tc.id) acc.id = tc.id;
            if (tc.function?.name) acc.name = tc.function.name;
            if (tc.function?.arguments) acc.arguments += tc.function.arguments;
          }
        }
      }

    const toolCalls: ToolCall[] = [];
    for (const acc of toolCallAccumulators.values()) {
      toolCalls.push({
        id: acc.id,
        name: acc.name,
        parameters: this.parseFunctionArgs(acc.arguments),
        status: 'pending',
      });
    }

    if (toolCalls.length > 0 && fullContent) {
      fullContent = fullContent.replace(/<function>[\s\S]*?<\/function>/gi, '').replace(/<\/?function>/gi, '');
    }

    // Strip trailing backtick(s) from EOS token of Qwen3.6
    const origContentLen = fullContent.length;
    while (fullContent.endsWith('`')) {
      fullContent = fullContent.slice(0, -1);
    }
    if (fullContent.length < origContentLen) {
      console.log(`[agent] stripped ${origContentLen - fullContent.length} trailing backtick(s) from EOS token`);
    }

    const result = { content: fullContent, reasoningContent: fullReasoning, toolCalls: toolCalls.length > 0 ? toolCalls : undefined, usage: usageResult };
    logLLMRequestResponse(requestBody, result, Date.now() - startTime, undefined, logMeta);
    return result;
    } catch (err: any) {
      clearTimeout(timeoutId);
      if (staleTimeoutId) clearTimeout(staleTimeoutId);
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
      const errMsg = staleFired
        ? `AbortError (stale stream: no chunks for ${staleTimeoutMs}ms)`
        : `${err.name || err.message}${err.name === 'AbortError' ? ` (timeout=${config.llmTimeoutMs}ms)` : ''}`;
      console.error(`callLLM error: ${errMsg}`);
      logLLMRequestResponse(requestBody, { content: '' }, Date.now() - startTime, errMsg, logMeta);
      throw err;
    } finally {
      clearTimeout(timeoutId);
      if (staleTimeoutId) clearTimeout(staleTimeoutId);
      if (signal && onAbort) {
        signal.removeEventListener('abort', onAbort);
      }
    }
  }

  // Tools that bypass truncation (return small/bounded output or need raw content)
  private readonly _whitelistTools = new Set([
    'read', 'write', 'edit', 'patch',
    'browser_navigate', 'browser_click', 'browser_fill', 'browser_screenshot',
    'browser_get_content', 'browser_get_links',
    'desktop_screenshot', 'desktop_viewport',
    'desktop_click', 'desktop_type', 'desktop_move', 'desktop_drag', 'desktop_scroll', 'desktop_keypress',
    'desktop_snapshot_region',
    'memory_save', 'memory_read', 'memory_list', 'memory_delete',
    'skill_list', 'skill_load', 'skill_save', 'skill_delete',
    'plan_create', 'plan_update', 'plan_get', 'plan_remove',
    'attachment_list', 'save_attached_file',
    'web_search', 'view_image',
  ]);

  private _truncateOrReturn(content: string, maxChars: number, label: string): string {
    const toolName = label.split(':')[0].trim();
    if (this._whitelistTools.has(toolName)) return content;
    return truncateOutput(content, maxChars, label);
  }

  /**
   * Execute one assistant turn's tool calls.
   *
   * A batch made up entirely of spawn_agent calls is dispatched concurrently so
   * several sub-agents can work at once (bounded by subAgents.maxAgentSlots).
   * Every other batch stays sequential â€” writeâ†’edit or navigateâ†’click depend on
   * the previous call having finished, and running them at once would change
   * their meaning.
   *
   * Announcements go out up front (so every pending bubble appears at once),
   * and results are returned in the model's original order.
   */
  private async runToolBatch(
    toolCalls: ToolCall[],
    ws: WebSocket,
    sessionId?: string,
  ): Promise<Array<{ result: string; status: 'completed' | 'error' }>> {
    for (const toolCall of toolCalls) {
      toolCall.status = 'running';
      this.sendToClient(ws, 'tool:call', { toolCall });
    }

    const executeOne = async (toolCall: ToolCall) => {
      let result: string;
      let status: 'completed' | 'error';
      try {
        result = await this.executeTool(toolCall, sessionId, this.currentProjectPath, sessionId || 'main');
        status = 'completed';
      } catch (err: any) {
        result = `Error: ${err.message}`;
        status = 'error';
      }
      toolCall.result = result;
      toolCall.status = status;
      // Emit as each call finishes so sequential batches still update
      // progressively instead of all at once at the end.
      this.sendToClient(ws, 'tool:result', {
        toolCallId: toolCall.id,
        result,
        status,
      });
      return { result, status };
    };

    const parallelizable = toolCalls.length > 1
      && toolCalls.every(tc => tc.name === 'spawn_agent');
    if (!parallelizable) {
      const sequential: Array<{ result: string; status: 'completed' | 'error' }> = [];
      for (const toolCall of toolCalls) {
        sequential.push(await executeOne(toolCall));
      }
      return sequential;
    }
    return Promise.all(toolCalls.map(executeOne));
  }

  /**
   * Route calls that drive a single shared service through its mutex so
   * concurrent sub-agents cannot interleave browser/desktop actions.
   */
  private async executeTool(toolCall: ToolCall, sessionId?: string, projectPath?: string, cwdScope?: string): Promise<string> {
    const name = toolCall.name.toLowerCase();
    if (name.startsWith('browser_') || name === 'ext_browser') {
      return this.browserMutex.run(() => this.executeToolInner(toolCall, sessionId, projectPath, cwdScope));
    }
    if (name.startsWith('desktop_')) {
      return this.desktopMutex.run(() => this.executeToolInner(toolCall, sessionId, projectPath, cwdScope));
    }
    return this.executeToolInner(toolCall, sessionId, projectPath, cwdScope);
  }

  private async executeToolInner(toolCall: ToolCall, sessionId?: string, projectPath?: string, cwdScope?: string): Promise<string> {
    const toolName = toolCall.name.toLowerCase();
    const params = toolCall.parameters;

    // Hard guard: no session means this call came from a sub-agent. Child agents
    // must not inspect or cancel their siblings even if they hallucinate a call.
    if (!sessionId && (toolName === 'agent_result' || toolName === 'agent_list' || toolName === 'agent_kill')) {
      return 'Error: sub-agents cannot manage other sub-agents.';
    }

    if (this.mcp && this.mcp.isMCPTool(toolCall.name)) {
      const result = await this.mcp.callTool(toolCall.name, params);
      return result ?? `Unknown tool: ${toolCall.name}`;
    }

    switch (toolName) {
      case 'plan_create':
        if (!sessionId) return 'Error: no active session';
        return JSON.stringify(planCreate(sessionId, params.title, params.steps), null, 2);
      case 'plan_update':
        if (!sessionId) return 'Error: no active session';
        return JSON.stringify(planUpdate(sessionId, params.stepIndex, params.status), null, 2);
      case 'plan_get':
        if (!sessionId) return 'Error: no active session';
        return getPlanSummary(sessionId);
      case 'plan_remove':
        if (!sessionId) return 'Error: no active session';
        return planRemove(sessionId) ? 'Plan removed.' : 'No active plan to remove.';
      case 'read':
        return await tools.read(params.filePath, params.offset, params.limit);
      case 'write':
        return await tools.write(params.filePath, params.content);
      case 'edit':
        return await tools.editFile(params.filePath, params.oldString, params.newString);
      case 'patch':
        return await tools.patchFile(params.filePath, params.patch);
      case 'glob':
        {
          const result = await tools.glob(params.pattern, params.rootDir);
          const maxChars = getConfig().maxToolOutputChars ?? 20000;
          return this._truncateOrReturn(result, maxChars, `glob: ${params.pattern}`);
        }
      case 'grep':
        {
          const result = await tools.grep(params.pattern, params.rootDir, params.include);
          const maxChars = getConfig().maxToolOutputChars ?? 20000;
          return this._truncateOrReturn(result, maxChars, `grep: ${params.pattern}`);
        }
      case 'shell':
        {
          const result = await tools.shell(
            params.command,
            params.cwd,
            cwdScope,
            projectPath || this.currentProjectPath || undefined,
          );
          const maxChars = getConfig().maxToolOutputChars ?? 20000;
          return this._truncateOrReturn(result, maxChars, `shell: ${params.command}`);
        }
      case 'browser_navigate':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.navigate(params.url);
      case 'browser_click':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.click(params.selector);
      case 'browser_fill':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.fill(params.selector, params.value);
      case 'browser_screenshot':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.screenshot();
      case 'browser_get_content':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.getPageContent();
      case 'browser_get_links':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.getLinks();
      case 'browser_evaluate_js':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.evaluateJs(params.script);
      case 'browser_xpath':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.xpath(params.xpath);
      case 'browser_scroll':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.scroll(params.direction, params.amount);
      case 'browser_wait_for':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.waitFor(params.condition, params.timeout);
      case 'browser_select':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.selectOption(params.selector, params.value, params.label, params.index);
      case 'browser_get_visible_elements':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.getVisibleElements();
      case 'browser_get_ax_tree':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.getAccessibilityTree();
      case 'browser_get_react_tree':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.getReactComponentTree();
      case 'browser_hover':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.hover(params.selector);
      case 'browser_click_xpath':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.clickXPath(params.xpath);
      case 'browser_extract_content':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.extractContent(params.selector, params.options);
      case 'browser_get_page_structure':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.getPageStructure();
      case 'browser_scroll_to':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.scrollToElement(params.selector);
      case 'browser_wait_for_selector':
        if (!this.browser) return 'Browser not initialized';
        return await this.browser.waitForSelector(params.selector, params.timeout);
      case 'desktop_screenshot':
        if (!this.desktop) return 'Desktop automation not initialized';
        return await this.desktop.getScreenshotBase64();
      case 'ext_browser':
        if (!this.browserExt) return 'Error: the browser extension service is not available on this server.';
        return await this.browserExt.dispatch(params.action, params.params || {}, params.browserId);

      case 'desktop_click':
        if (!this.desktop) return 'Desktop automation not initialized';
        return await this.desktop.mouseClick(params.x, params.y);
      case 'desktop_type':
        if (!this.desktop) return 'Desktop automation not initialized';
        return await this.desktop.keyboardInput(params.text);
      case 'desktop_move':
        if (!this.desktop) return 'Desktop automation not initialized';
        return await this.desktop.mouseMove(params.x, params.y);
      case 'desktop_drag':
        if (!this.desktop) return 'Desktop automation not initialized';
        return await this.desktop.mouseDrag(params.x, params.y, params.button);
      case 'desktop_scroll':
        if (!this.desktop) return 'Desktop automation not initialized';
        return await this.desktop.scroll(params.clicks);
      case 'desktop_keypress':
        if (!this.desktop) return 'Desktop automation not initialized';
        return await this.desktop.keyPress(params.key);
      case 'desktop_viewport':
        if (!this.desktop) return 'Desktop automation not initialized';
        return JSON.stringify(await this.desktop.getViewport());
      case 'desktop_snapshot_region':
        if (!this.desktop) return 'Desktop automation not initialized';
        return await this.desktop.screenshotRegion(params.left, params.top, params.width, params.height);
      case 'web_search':
        return await tools.webSearch(params.query, params.numResults);
      case 'web_fetch':
        {
          const result = await tools.webFetch(params.url, params.format);
          const maxChars = getConfig().maxToolOutputChars ?? 20000;
          return this._truncateOrReturn(result, maxChars, `web_fetch: ${params.url}`);
        }
      case 'memory_save':
        return await tools.memorySave(params.key, params.value);
      case 'memory_read':
        return await tools.memoryRead(params.key);
      case 'memory_list':
        return await tools.memoryList();
      case 'memory_delete':
        return await tools.memoryDelete(params.key);
      case 'skill_list':
        return await tools.skillList();
      case 'skill_load':
        return await tools.skillLoad(params.name);
      case 'skill_save':
        return await tools.skillSave(params.name, params.description, params.instructions);
      case 'skill_delete':
        return await tools.skillDelete(params.name);
      case 'attachment_list':
        return this.listAttachments();
      case 'save_attached_file':
        return await this.saveAttachedFile(params.index, params.filename);
      case 'view_image':
        return await tools.view_image(params.filePath, projectPath || this.currentProjectPath || undefined);
      case 'goal_create': {
        if (!sessionId) return 'Error: no active session';
        const objective = params.objective as string;
        if (!objective) return 'Error: objective is required for goal creation.';
        const tasks = params.tasks as Array<{id?:string; title:string; verification_contract?:string}> | undefined;
        const goal = createGoal(sessionId, objective, tasks);
        if (!goal) return 'Failed to create goal.';
        return JSON.stringify({ ok: true, ...goal });
      }
      case 'goal_get': {
        if (!sessionId) return 'Error: no active session';
        const goal = getGoal(sessionId);
        if (!goal) return 'No active goal in this session.';
        return formatGoalSummary(goal);
      }
      case 'goal_update_task': {
        if (!sessionId || !params.task_id || !params.task_action) {
          return 'Error: task_id and task_action are required for goal_update_task.';
        }
        const result = updateGoalTask(
          sessionId, params.task_id as string, params.task_action as any,
          params.evidence as string | undefined, params.reason as string | undefined,
        );
        return JSON.stringify(result);
      }
      case 'goal_set_tasks': {
        if (!sessionId) return 'Error: no active session';
        const tasks = params.tasks as Array<{id?:string; title:string; verification_contract?:string}>;
        if (!tasks || !Array.isArray(tasks)) return 'Error: tasks array is required.';
        const goal = setGoalTasks(sessionId, tasks);
        if (!goal) return 'No active goal to update.';
        return formatGoalSummary(goal);
      }
      case 'goal_complete': {
        if (!sessionId) return 'Error: no active session';
        const result = completeGoal(sessionId, params.summary as string | undefined);
        return JSON.stringify(result);
      }
      case 'goal_block': {
        if (!sessionId || !params.reason) return 'Error: reason is required for goal_block.';
        const goal = blockGoal(sessionId, params.reason as string);
        if (!goal) return 'No active goal to block.';
        return formatGoalSummary(goal);
      }
      case 'goal_pause': {
        if (!sessionId || !params.reason) return 'Error: reason is required for goal_pause.';
        const goal = pauseGoal(sessionId, params.reason as string);
        if (!goal) return 'No active goal to pause.';
        return formatGoalSummary(goal);
      }
      case 'goal_resume': {
        if (!sessionId) return 'Error: no active session';
        const goal = resumeGoal(sessionId, 'resume', params.reason as string | undefined);
        if (!goal) return 'No active goal to resume.';
        return formatGoalSummary(goal);
      }
      case 'goal_remove': {
        if (!sessionId) return 'Error: no active session';
        removeGoal(sessionId);
        return 'Completed goal removed.';
      }
      case 'ask_user': {
        // Block the turn until the user answers through the chat UI modal
        // (opencode-style). The question:asked event is broadcast by the
        // question registry; index.ts wires it to every connected client.
        if (!sessionId) {
          return 'Error: ask_user is only available inside a chat session — there is no UI to present the question to.';
        }
        const questions = normalizeQuestions(params.questions);
        if (questions.length === 0) {
          return 'Error: ask_user needs at least one question with at least one option. Shape: { questions: [{ question, header?, options: [{ label, description? }], multiple? }] }.';
        }
        console.log(`[agent] ask_user: blocking on ${questions.length} question(s) for session ${sessionId}`);
        // Throws QuestionRejectedError when the user dismisses or the turn is
        // stopped — runToolBatch turns that into an error result for the model.
        const answers = await askQuestion({ sessionId, questions, toolCallId: toolCall.id });
        const format = (i: number) => {
          const a = answers[i];
          return a && a.length > 0 ? a.join(', ') : 'Unanswered';
        };
        const formatted = questions.map((q, i) => `"${q.question}"="${format(i)}"`).join(', ');
        return `User has answered your questions: ${formatted}. You can now continue with the user's answers in mind.`;
      }
      case 'spawn_agent':
        return await this.spawnSubAgent(params, sessionId);
      case 'agent_result':
        return await this.toolAgentResult(params);
      case 'agent_list':
        return this.toolAgentList(sessionId);
      case 'agent_kill':
        return this.toolAgentKill(params);
      default:
        return `Unknown tool: ${toolCall.name}`;
    }
  }

  private sendAgentEvent(ws: WebSocket | null, type: string, data: any): void {
    if (!ws) return;
    this.sendToClient(ws, type, data);
  }

  /** Push registry lifecycle changes to the session's live socket. */
  private handleSubAgentChange(change: 'queued' | 'started' | 'done', job: SubAgentJob): void {
    const ws = this.wsForSession(job.sessionId);
    const base = {
      agentId: job.id,
      sessionId: job.sessionId,
      description: job.description,
      task: job.task,
      model: job.model,
      slotsInUse: runningSubAgentCount(),
      maxSlots: maxSubAgentSlots(),
      queued: queuedSubAgentCount(),
    };

    if (change === 'queued') {
      this.sendAgentEvent(ws, 'subagent:spawn', {
        ...base,
        status: 'queued',
        queuePosition: subAgentQueuePosition(job.id),
      });
      return;
    }

    if (change === 'started') {
      this.sendAgentEvent(ws, 'subagent:status', {
        agentId: job.id,
        sessionId: job.sessionId,
        description: job.description,
        task: job.task,
        model: job.model,
        status: 'running',
        startedAt: job.startedAt,
        slotsInUse: base.slotsInUse,
        maxSlots: base.maxSlots,
        queued: base.queued,
      });
      return;
    }

    const durationMs = elapsedMs(job);
    this.sendAgentEvent(ws, 'subagent:done', {
      ...base,
      status: job.status,
      durationMs,
      error: job.error,
      report: job.report,
      reportPreview: job.report ? job.report.slice(0, 500) : undefined,
    });

    // A finished report is injected at the parent's next iteration. If the
    // parent is idle, always alert it: wake a turn so it can review the work.
    // A failed child also needs reviewing (did it leave the tree broken?), but
    // a user-initiated cancellation does not.
    const needsReview = job.status === 'completed' || job.status === 'error';
    if (needsReview && !this.running) {
      // Without a handler (e.g. a standalone Agent) the report stays pending and
      // reaches the parent at its next turn; the UI badge covers that state.
      if (this.subAgentWakeHandler) {
        try {
          this.subAgentWakeHandler(job);
        } catch (err: any) {
          console.error('[subagent] wake handler failed:', err?.message || err);
        }
      } else {
        this.sendAgentEvent(ws, 'subagent:results-pending', {
          agentId: job.id,
          sessionId: job.sessionId,
          description: job.description,
          pending: hasUndeliveredResults(job.sessionId),
        });
      }
    } else if (needsReview && this.running) {
      this.sendAgentEvent(ws, 'subagent:results-pending', {
        agentId: job.id,
        sessionId: job.sessionId,
        description: job.description,
        pending: true,
        willInject: true,
      });
    }
  }

  /**
   * Run the `spawn_agent` tool.
   *
   * Background mode (default) registers the job and returns immediately, so the
   * parent keeps its own turn running while the child works. `wait: true`
   * restores the old blocking behaviour and returns the report inline.
   */
  private async spawnSubAgent(params: Record<string, any>, sessionId?: string): Promise<string> {
    const cfg = getSubAgentConfig();
    if (!cfg.enabled) {
      return 'Error: sub-agents are not enabled for this session.';
    }
    if (!sessionId) {
      // The only caller without a session is a sub-agent itself.
      return 'Error: sub-agents are not allowed to spawn other sub-agents.';
    }

    const task = typeof params.task === 'string' ? params.task.trim() : '';
    if (!task) {
      return 'Error: spawn_agent requires a non-empty "task" describing what the sub-agent should do.';
    }
    const description = (typeof params.description === 'string' && params.description.trim())
      ? params.description.trim()
      : task.slice(0, 80).replace(/\s+/g, ' ');

    const modelName = cfg.model?.trim() || getActiveModelName();
    const background = cfg.background !== false;
    const explicitWait = params.wait === true || params.wait === 'true'
      ? true
      : (params.wait === false || params.wait === 'false' ? false : undefined);
    const wait = explicitWait === undefined ? !background : explicitWait;

    let job: SubAgentJob;
    try {
      job = createSubAgent(
        {
          sessionId,
          description,
          task,
          model: modelName,
          // Snapshot the project now: the parent may switch projects while the
          // child is still running.
          projectPath: this.currentProjectPath,
        },
        (created) => this.runSubAgentLoop(created),
      );
    } catch (err: any) {
      return `Error: ${err?.message || String(err)}`;
    }

    if (!wait) {
      const state = job.status === 'queued'
        ? `queued behind ${runningSubAgentCount()} running sub-agent(s)`
        : 'running in the background';
      return [
        `Sub-agent "${description}" is ${state} (id: ${job.id}).`,
        `Do not poll or wait: continue your own work, and its report will be delivered to you automatically when it finishes.`,
        `Use agent_result(agentId="${job.id}") to collect it now, agent_list to see capacity, or agent_kill to cancel it.`,
      ].join(' ');
    }

    const finished = await waitForSubAgent(job.id, 0);
    if (!finished) return `Error: sub-agent ${job.id} disappeared before it finished.`;
    markSubAgentDelivered(job.id);
    const duration = (elapsedMs(finished) / 1000).toFixed(1);

    if (finished.status === 'completed') {
      return `Sub-agent "${description}" completed in ${duration}s.\n\n${finished.report || '[no report]'}`;
    }
    if (finished.status === 'cancelled') {
      return `Sub-agent "${description}" was cancelled${finished.error ? `: ${finished.error}` : '.'}`;
    }
    if (finished.status === 'queued' || finished.status === 'running') {
      return `Sub-agent "${description}" is still ${finished.status} (id: ${job.id}). Its report will arrive automatically.`;
    }
    return `Sub-agent "${description}" failed after ${duration}s: ${finished.error || 'unknown error'}`;
  }

  /** Model-facing `agent_result`: collect (or briefly wait for) a report. */
  private async toolAgentResult(params: Record<string, any>): Promise<string> {
    const id = String(params.agentId ?? '').trim();
    if (!id) return 'Error: agent_result requires "agentId". Call agent_list to see known agent ids.';

    let job = getSubAgent(id);
    if (!job) return `Error: no sub-agent with id "${id}". Call agent_list to see known agents.`;

    const waitMs = Math.max(0, Math.min(Number(params.wait_ms) || 0, 600000));
    if (!isTerminal(job) && waitMs > 0) {
      job = (await waitForSubAgent(id, waitMs)) || job;
    }

    if (!isTerminal(job)) {
      const where = job.status === 'queued'
        ? `queued (position ${subAgentQueuePosition(id)})`
        : 'still running';
      return `Sub-agent "${job.description}" (${id}) is ${where} after ${Math.round(elapsedMs(job) / 1000)}s. ` +
        'Its report will be delivered automatically when it finishes; no need to poll.';
    }

    markSubAgentDelivered(id);
    const secs = (elapsedMs(job) / 1000).toFixed(1);
    if (job.status === 'completed') {
      return `Sub-agent "${job.description}" completed in ${secs}s.\n\n${job.report || '[no report]'}`;
    }
    if (job.status === 'cancelled') {
      return `Sub-agent "${job.description}" was cancelled${job.error ? `: ${job.error}` : '.'}`;
    }
    return `Sub-agent "${job.description}" failed after ${secs}s: ${job.error || 'unknown error'}`;
  }

  /** Model-facing `agent_list`: status + slot capacity for this session. */
  private toolAgentList(sessionId?: string): string {
    const jobs = listSubAgents(sessionId);
    const payload = {
      slots: maxSubAgentSlots(),
      running: runningSubAgentCount(),
      queued: queuedSubAgentCount(),
      freeSlots: Math.max(0, maxSubAgentSlots() - runningSubAgentCount()),
      backgroundMode: getSubAgentConfig().background !== false,
      agents: jobs.map(describeSubAgent),
    };
    return JSON.stringify(payload, null, 2);
  }

  /** Model-facing `agent_kill`: cancel one running or queued sub-agent. */
  private toolAgentKill(params: Record<string, any>): string {
    const id = String(params.agentId ?? '').trim();
    if (!id) return 'Error: agent_kill requires "agentId". Call agent_list to see known agent ids.';
    const job = getSubAgent(id);
    if (!job) return `Error: no sub-agent with id "${id}".`;
    if (isTerminal(job)) {
      return `Sub-agent "${job.description}" (${id}) already finished with status ${job.status}.`;
    }
    cancelSubAgent(id, 'cancelled by the parent agent');
    return `Cancelling sub-agent "${job.description}" (${id}).`;
  }

  /** Register a socket for a session so background events follow switches/reconnects. */
  bindClient(sessionId: string, ws: WebSocket): void {
    this.wsBySession.set(sessionId, ws);
    this.currentSessionId = sessionId;
    this.currentWs = ws;
  }

  /** True when this session has finished reports the parent has not seen yet. */
  hasPendingSubAgentResults(sessionId: string): boolean {
    return hasUndeliveredResults(sessionId);
  }

  /** Finished-but-unconsumed reports for a session (does not mark them delivered). */
  pendingSubAgentResults(sessionId: string): SubAgentJob[] {
    return listUndeliveredResults(sessionId);
  }

  /** UI-initiated cancel from the agent panel. */
  cancelSubAgentById(agentId: string): boolean {
    return cancelSubAgent(agentId, 'cancelled by user');
  }

  /** index.ts hook: auto-start a turn when a background agent finishes while idle. */
  setSubAgentWakeHandler(fn: (job: SubAgentJob) => void): void {
    this.subAgentWakeHandler = fn;
  }

  /** Snapshot used to hydrate the client's agent panel on connect/switch. */
  getSubAgentSnapshot(sessionId?: string): Record<string, any> {
    return {
      slots: maxSubAgentSlots(),
      running: runningSubAgentCount(),
      queued: queuedSubAgentCount(),
      agents: listSubAgents(sessionId).map(describeSubAgent),
    };
  }

  /** Cancel every sub-agent owned by a session (session/project deletion). */
  cancelSessionSubAgents(sessionId: string): number {
    return cancelSubAgentsForSession(sessionId, 'session closed');
  }

  private wsForSession(sessionId?: string): WebSocket | null {
    // Never leak another session's stream into the visible conversation: the
    // panel rehydrates from subagent:list when the user switches back.
    if (sessionId && this.currentSessionId && this.currentSessionId !== sessionId) return null;
    if (sessionId) {
      const ws = this.wsBySession.get(sessionId);
      if (ws && ws.readyState === 1) return ws;
    }
    return this.currentWs;
  }

  /**
   * Token budget available to ONE child request.
   *
   * Each sub-agent is given half of the model's declared context window. Prompt
   * caching keeps the shared prefix (system prompt, tool definitions) warm
   * across concurrent slots, so children can afford a large working window
   * without re-paying for it every turn. subAgents.perSlotContextTokens overrides
   * this, e.g. when the inference server splits a smaller `-c` across slots.
   */
  private subAgentContextBudget(modelName: string): {
    tokens: number;
    declared: number;
    maxSlots: number;
    explicit: boolean;
  } {
    const cfg = getSubAgentConfig();
    const declared = getAgentModel(modelName).contextWindow || 64000;
    const maxSlots = Math.max(1, Math.floor(cfg.maxAgentSlots || 1));
    const explicit = typeof cfg.perSlotContextTokens === 'number' && cfg.perSlotContextTokens > 0;
    const tokens = explicit
      ? Math.floor(cfg.perSlotContextTokens as number)
      : Math.floor(declared * SUBAGENT_CONTEXT_SHARE);
    return { tokens: Math.max(1024, tokens), declared, maxSlots, explicit };
  }

  /**
   * The child agent's own tool loop. It shares the parent's tool executor,
   * browser/desktop services and abort signal, but has an isolated transcript
   * and its own model selection.
   */
  private async runSubAgentLoop(job: SubAgentJob): Promise<string> {
    const { task, description, model: modelName } = job;
    const agentId = job.id;
    // Re-resolve the socket per event so a reconnect mid-run does not lose the
    // child's stream.
    const emit = (type: string, data: any) =>
      this.sendAgentEvent(this.wsForSession(job.sessionId), type, data);
    const config = { ...getConfig() };
    const cwd = job.projectPath || process.cwd();

    // Budget against the context this request can actually use (see
    // subAgentContextBudget), and shrink the per-result cap to match: a single
    // 16k-char grep would otherwise consume most of a small parallel slot.
    const budget = this.subAgentContextBudget(modelName);
    const cm = config.contextManagement;
    const childToolResultChars = Math.max(2000, Math.min(
      this.storedResultLimit(config),
      Math.floor(budget.tokens * (cm?.charsPerToken || 3) * 0.25),
    ));
    // Completion tokens occupy the same slot as the prompt, so a child cannot
    // be allowed to emit an unbounded report into a narrow parallel window.
    const childMaxOutput = Math.max(1024, Math.min(8192, Math.floor(budget.tokens * 0.4)));
    const childConfig: any = {
      ...config,
      contextManagement: { ...(cm || {}), toolResultMaxChars: childToolResultChars },
    };
    console.log(
      `[subagent] ${agentId} budget=${budget.tokens} tokens ` +
      (budget.explicit
        ? '(subAgents.perSlotContextTokens)'
        : `(derived: ${Math.round(SUBAGENT_CONTEXT_SHARE * 100)}% of ${budget.declared})`) +
      ` toolResults=${childToolResultChars} chars maxOutput=${childMaxOutput} tokens`,
    );
    const systemPrompt = [
      'You are a focused sub-agent spawned by Yuki, the primary assistant.',
      'Work autonomously on the task below. You cannot ask the user questions, and you cannot spawn further sub-agents.',
      'Use the available tools to inspect files, run commands, search the web, or operate the browser as needed.',
      `Your working directory is ${cwd}. Prefer relative paths inside it; never touch unrelated files.`,
      'When you are done, reply with a concise report for the parent agent: what you found or changed, exact paths/commands, and anything the parent still needs to do. Do not repeat raw tool output verbatim.',
      '',
      '## Environment Context',
      getSystemInfo(cwd),
    ].join('\n');

    const messages: Array<Record<string, any>> = [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: `## Task\n${description ? description + '\n\n' : ''}${task}` },
    ];

    const configuredIterations = config.maxToolIterations;
    const maxIterations = configuredIterations === -1
      ? Infinity
      : Math.max(1, configuredIterations);
    const ctxWindow = budget.declared;
    const compactionThreshold = cm?.compactionThreshold ?? 0.85;
    const hardStopThreshold = cm?.hardStopThreshold ?? 0.95;
    const safetyMargin = cm?.estimateSafetyMargin ?? 1.15;
    let lastActualPromptTokens = 0;
    // Number of messages in `messages` when the last request was sent; the
    // prediction only estimates what was appended since (same base+delta model
    // as the main agent).
    let subAgentBaseMsgCount = 0;
    let finalContent = '';
    let iterations = 0;

    while (iterations < maxIterations) {
      if (job.abort.signal.aborted) return '[Sub-agent cancelled by user.]';
      iterations++;

      // Predict as "last confirmed prompt tokens + the delta appended since":
      // the base is exact, only the small increment is estimated. Falls back to
      // a fresh full estimate for the first call or after a compaction splice.
      const projected = Math.ceil(
        (lastActualPromptTokens > 0
          ? lastActualPromptTokens + estimateRequestTokens(messages.slice(subAgentBaseMsgCount), undefined, childConfig, this.preserveThinkingFor(modelName))
          : estimateRequestTokens(messages, undefined, childConfig, this.preserveThinkingFor(modelName)))
        * safetyMargin,
      );

      const overThreshold = projected > ctxWindow * compactionThreshold;
      const atWall = projected > ctxWindow * hardStopThreshold;

      if (overThreshold) {
        if (atWall) {
          console.warn(`[subagent] ${agentId}: context wall (${projected}/${ctxWindow}), halting`);
          return '[Sub-agent stopped: context window exhausted.]';
        }
        // Compact the transcript using the same anchored-summary approach as
        // the main agent. This replaces the middle of the transcript with a
        // summary written by the model with tools disabled.
        const compacted = await this.compactSubAgentMessages(messages, {
          tokenBudget: budget.tokens,
          ctxWindow,
          task,
          description,
          modelName,
          sessionId: job.sessionId,
          childConfig,
          signal: job.abort.signal,
        });
        if (!compacted) {
          console.warn(`[subagent] ${agentId}: compaction did not reclaim enough`);
          return '[Sub-agent stopped: could not compact further.]';
        }
        // The transcript was spliced in place; no prior base survives.
        lastActualPromptTokens = 0;
        subAgentBaseMsgCount = 0;
      }

      const response = await this.callLLM(
        messages,
        childConfig,
        job.abort.signal,
        (chunk) => emit('subagent:thinking', { agentId, chunk }),
        (chunk) => emit('subagent:chunk', { agentId, chunk }),
        modelName,
        undefined,
        undefined,
        SUBAGENT_TOOL_EXCLUSIONS,
        childMaxOutput,
      );

      // Record the provider-confirmed count and the message boundary it covered,
      // so the next prediction only estimates the increment added since.
      if (response.usage?.promptTokens) {
        lastActualPromptTokens = response.usage.promptTokens;
      }
      subAgentBaseMsgCount = messages.length;

      if (job.abort.signal.aborted) return '[Sub-agent cancelled by user.]';

      if (!response.toolCalls || response.toolCalls.length === 0) {
        finalContent = response.content || response.reasoningContent || '';
        break;
      }

      const assistantEntry: Record<string, any> = {
        role: 'assistant',
        content: response.content || '',
        tool_calls: response.toolCalls.map(tc => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.parameters) },
        })),
      };
      if (response.reasoningContent) {
        assistantEntry.reasoning_content = response.reasoningContent;
      }
      messages.push(assistantEntry);

      for (const toolCall of response.toolCalls) {
        if (job.abort.signal.aborted) return '[Sub-agent cancelled by user.]';
        toolCall.status = 'running';
        this.sendAgentEvent(this.wsForSession(job.sessionId), 'subagent:tool_call', { agentId, toolCall });

        try {
          const result = await this.executeTool(toolCall, undefined, job.projectPath, job.id);
          toolCall.result = result;
          toolCall.status = 'completed';
        } catch (err: any) {
          toolCall.result = `Error: ${err.message}`;
          toolCall.status = 'error';
        }

        this.sendAgentEvent(this.wsForSession(job.sessionId), 'subagent:tool_result', {
          agentId,
          toolCallId: toolCall.id,
          result: toolCall.result,
          status: toolCall.status,
        });
        // Same rule as the main loop: a payload that IS an image goes out as a
        // vision part, never as a plain-text tool message. contextToolResult now
        // folds base64 to a note, so without this branch sub-agents (e.g. one
        // inspecting a screenshot) would never see the image at all.
        if (wantsVisionInjection(toolCall)) {
          messages.push({
            role: 'user',
            content: buildMultimodalContent('Here is the image captured by this tool call:', [visionPayload(toolCall)]),
          });
        } else {
          messages.push({
            role: 'tool',
            tool_call_id: toolCall.id,
            content: this.contextToolResult(toolCall, childConfig),
          });
        }
      }
    }

    if (!finalContent) {
      finalContent = `[Sub-agent stopped after reaching the tool-iteration limit (${maxIterations}).]`;
    }

    emit('subagent:response', { agentId, message: finalContent });
    return finalContent;
  }

  /**
   * Keep a long-running sub-agent's isolated transcript inside its available
   * token budget (the per-slot window, not the model's advertised window) by
   * replacing the oldest tool payloads with a short marker. Structure is
   * preserved (assistant tool_calls still have matching tool messages), only
   * the bulky content is dropped.
   */
  /**
   * Compact a sub-agent's in-memory transcript using the same anchored-summary
   * approach as the main agent.
   *
   * Keeps the head (system prompt + task) and the newest turns verbatim, then
   * replaces everything between with one summary written by the model with
   * **tools disabled**.  The summary is injected as a `user` message (never
   * `system` — avoids Qwen's template-violation for mid-conversation system
   * messages) and tells the child to treat it as prior work.
   *
   * Token estimation uses `estimateRequestTokens` — the same function as the
   * main agent — so there is no heuristic gap between the estimate and what
   * actually hits the API.
   */
  private async compactSubAgentMessages(
    messages: Array<Record<string, any>>,
    opts: {
      tokenBudget: number;
      ctxWindow: number;
      task: string;
      description: string;
      modelName: string;
      sessionId?: string;
      childConfig: any;
      signal: AbortSignal;
    },
  ): Promise<boolean> {
    if (opts.signal.aborted) return false;

    // Estimate tokens the same way the main agent does.
    const keepReasoning = this.preserveThinkingFor(opts.modelName);
    const liveEstimate = estimateRequestTokens(messages, undefined, opts.childConfig, keepReasoning);
    if (liveEstimate <= opts.ctxWindow * 0.85) return false;

    // Keep head (system + task) and newest turns (~40% of window).
    const headCount = Math.min(2, messages.length);
    const tailLimit = opts.ctxWindow * 0.4;
    let tailStart = messages.length;
    let tailChars = 0;
    while (tailStart > headCount) {
      const size = estimateRequestTokens([messages[tailStart - 1]], undefined, opts.childConfig, keepReasoning);
      if (tailChars + size > tailLimit) break;
      tailChars += size;
      tailStart--;
    }
    // A tool result is only valid directly after its assistant call.
    while (tailStart < messages.length && messages[tailStart].role === 'tool') tailStart++;
    if (tailStart - headCount < 2) return false; // nothing worth summarizing

    const middle = messages.slice(headCount, tailStart);
    const rendered = this.renderSubAgentTranscript(middle);
    // Bound the summarizer's own prompt: keep the most recent middle steps.
    const maxInput = Math.floor(opts.ctxWindow * 0.5);
    const input = rendered.length > maxInput
      ? `[...earlier steps omitted...]\n${rendered.slice(rendered.length - maxInput)}`
      : rendered;

    const maxSummaryTokens = Math.max(512, Math.min(2048, Math.floor(opts.tokenBudget * 0.04)));
    let summary = '';
    try {
      const response = await this.callLLM(
        [
          {
            role: 'system',
            content: [
              'You compress the working transcript of an autonomous sub-agent so it can keep working in a smaller context window.',
              'Preserve, compressed but concrete: the goal, what was tried, what was learned, file paths and identifiers that matter, commands that worked or failed, and unfinished steps.',
              'Drop raw file contents, repeated output and narration. Keep it factual, under 400 words, and never invent results.',
            ].join(' '),
          },
          {
            role: 'user',
            content: [
              `## Original task\n${opts.task}`,
              opts.description ? `## Short label\n${opts.description}` : '',
              `## Transcript to compress\n${input}`,
              '## Output\nWrite only the compressed progress notes the sub-agent should carry forward.',
            ].filter(Boolean).join('\n\n'),
          },
        ],
        { ...opts.childConfig, maxToolIterations: 1 },
        opts.signal,
        () => {},
        () => {},
        opts.modelName,
        opts.sessionId,
        // No tools: this is a pure summarization call, never another tool loop.
        toolNames,
        undefined,
        maxSummaryTokens,
      );
      summary = (response.content || '').trim();
    } catch (err: any) {
      if (!opts.signal.aborted) {
        console.warn(`[subagent] compaction failed: ${err?.message || err}`);
      }
      return false;
    }
    if (!summary) return false;

    messages.splice(headCount, middle.length, {
      role: 'user',
      content: [
        '## Compacted progress',
        'Earlier steps of this task were summarized to stay inside your context window.',
        'Treat these notes as your own prior work and continue from them; re-read a file or re-run a command if you need exact details.',
        '',
        summary,
      ].join('\n'),
    });

    console.log(
      `[subagent] compacted ${opts.description || opts.task.slice(0, 40)}: ` +
      `${middle.length} message(s) -> summary (estimate ~${liveEstimate}, window ${opts.ctxWindow})`,
    );
    return true;
  }

  private renderSubAgentTranscript(messages: Array<Record<string, any>>): string {
    const clip = (text: string, max: number): string =>
      text.length > max ? `${text.slice(0, max)}…` : text;
    const lines: string[] = [];

    for (const m of messages) {
      if (m.role === 'assistant') {
        const text = typeof m.content === 'string' ? m.content.trim() : '';
        if (text) lines.push(`assistant: ${clip(text, 1200)}`);
        for (const tc of m.tool_calls || []) {
          let args = '';
          try {
            args = clip(JSON.stringify(tc.function?.arguments ?? ''), 300);
          } catch {
            args = '';
          }
          lines.push(`assistant called ${tc.function?.name || 'tool'}(${args})`);
        }
      } else if (m.role === 'tool') {
        lines.push(`tool result: ${clip(String(m.content ?? ''), 1200)}`);
      } else {
        lines.push(`${m.role}: ${clip(String(m.content ?? ''), 1200)}`);
      }
    }
    return lines.join('\n');
  }

  private listAttachments(): string {
    if (this.currentAttachments.length === 0) {
      return 'No file attachments on the current user message.';
    }
    return this.currentAttachments
      .map((a, i) => `[${i}] ${a.name} (${a.type}, ${a.size} bytes${a.isImage ? ', image' : ''})`)
      .join('\n');
  }

  private async saveAttachedFile(index: number, filename?: string): Promise<string> {
    const att = this.currentAttachments[index];
    if (!att) {
      return `No attachment at index ${index}. Use attachment_list to see available attachments.`;
    }

    const targetName = filename && filename.trim() ? path.basename(filename.trim()) : att.name;
    const targetDir = this.currentProjectPath || process.cwd();
    const targetPath = path.join(targetDir, targetName);

    try {
      if (fs.existsSync(att.path)) {
        fs.copyFileSync(att.path, targetPath);
      } else if (att.dataUrl) {
        const m = att.dataUrl.match(/^data:([^;]+);base64,(.*)$/s);
        if (m) {
          fs.writeFileSync(targetPath, Buffer.from(m[2], 'base64'));
        } else {
          fs.writeFileSync(targetPath, att.dataUrl, 'utf-8');
        }
      } else {
        return `Attachment data not available for: ${att.name}`;
      }
      return `Saved ${att.name} to ${targetPath}`;
    } catch (err: any) {
      return `Failed to save attachment: ${err.message}`;
    }
  }

  private parseFunctionArgs(argStr: string): Record<string, any> {
    try {
      if (typeof argStr === 'string') {
        return JSON.parse(argStr);
      }
      return argStr;
    } catch {
      return {};
    }
  }

  private sendContextUpdate(ws: WebSocket, promptTokens: number, maxTokens: number): void {
    this.sendToClient(ws, 'context:update', { promptTokens, maxTokens });
  }

  /**
   * Assemble the request array from stored history. Factored out so a mid-turn
   * compaction can rebuild it against the shortened session.
   */
  private buildRequestMessages(
    session: Session,
    config: any,
    userMessage: string,
    images: string[],
    systemPrompt: string,
  ): Array<Record<string, any>> {
    const messages: Array<Record<string, any>> = [];

    if (systemPrompt) {
      const envBlock = `\n\n## Environment Context\n${getSystemInfo(this.currentProjectPath)}`;
      // NOTE: the live plan STATE (getPlanSummary) intentionally does NOT live
      // here. This head message must stay byte-identical across turns so the
      // shared prompt prefix stays cacheable (prefix caching reuses from the
      // head; changing the head invalidates the whole cached prefix). The live
      // plan state is instead folded into the current user message at the tail
      // (the recency zone) â€” where a changing element only invalidates a short
      // suffix, and where it avoids Qwen's "system message must be at the
      // beginning" template constraint.
      const planBlock = `\n\n## Planning\nFor tasks requiring 3 or more sequential steps of moderate or higher complexity, you MUST create a plan before proceeding. Use plan_create to define steps, plan_update to mark steps complete, and plan_remove when all work is finished. When all steps are marked as completed or cancelled, you MUST call plan_remove to clear the plan. Do not leave stale plans behind.`;
      const subCfg = getSubAgentConfig();
      const maxSubAgents = Math.max(1, Math.floor(subCfg.maxAgentSlots || 1));
      const background = subCfg.background !== false;
      const subAgentBlock = subCfg.enabled
        ? `\n\n## Sub-Agents\nspawn_agent is ENABLED and is present in your tool list for this session. Call it to delegate a self-contained task to a focused sub-agent with its own isolated context and tool loop. ${background
            ? `It runs in the BACKGROUND by default: the call returns an agent id immediately and you keep working. Up to ${maxSubAgents} sub-agent(s) run at once; extra spawns queue and start automatically when a slot frees. Reports arrive automatically as context when they finish — do NOT poll or wait for them. Use agent_result to collect one explicitly, agent_list to see capacity, and agent_kill to cancel.`
            : `The call blocks until the report is ready. Up to ${maxSubAgents} sub-agent(s) may run concurrently.`} Use sub-agents for deep, narrow work that would otherwise flood this conversation with detail (codebase research, bug investigation, drafting a long document), or for genuinely independent subtasks. The sub-agent cannot ask the user questions and cannot spawn further sub-agents, so include every path, constraint, and expected deliverable in its task. A finished sub-agent ALWAYS notifies you: treat its report as a claim to be checked, not as fact. Independently validate what matters — open the files it touched, re-run the command or test, inspect the diff — before you accept the work, and say plainly what you verified and what you did not.`
        : '';
      const reasoningNote = '\n\n## Reasoning\nYour previous reasoning is included in the context window inside <think> blocks as part of your assistant messages. You can reference it to maintain continuity. The thinking tag formatting is for your context only â€” the user sees your reasoning through a separate UI toggle, not as raw text.';
      const toolOutputNote = '\n\n## Tool Output Limits\nWhen a tool response says "Output truncated at N lines. Full output saved to: path", you MUST use read(filePath, offset=0, limit=N) to page through results. Never request more output than fits in the limit. This is a hard requirement â€” the content literally isn\'t in the response.';
      messages.push({ role: 'system', content: systemPrompt + envBlock + planBlock + subAgentBlock + reasoningNote + toolOutputNote });
    }

    // The anchored summary is a system-role message, so the history filter below
    // would drop it. Without this it is written and never actually sent back.
    const anchored = session.messages.find(m => this.isSummaryMessage(m) && !m.pruned);
    if (anchored) {
      // Send the recap as a `user` message, NOT `system`: the prompt above is the
      // single system message and Qwen's chat template raises "System message must
      // be at the beginning" for any additional system message placed after it.
      // A user-role recap is valid anywhere (same as the sub-agent compaction summary).
      messages.push({ role: 'user', content: anchored.content });
    }

    // Only go back to the start, or to the last compaction summary. Anything
    // older than the anchor has been folded into it and is no longer replayed.
    const anchorIndex = anchored ? session.messages.indexOf(anchored) : -1;
    const eligibleMessages = session.messages
      .filter((m, idx) => m.role !== 'system' && !m.pruned && !m.compacted && idx > anchorIndex);
    const historyMessages = eligibleMessages.slice(0, -1); // last message is the current user msg (re-added below with images)

    for (const msg of historyMessages) {
      const entry: Record<string, any> = {
        role: msg.role,
        // Replay the exact bytes that were sent originally. The plan snapshot is
        // prepended at request-build time; if it were dropped here the message
        // would differ from the cached prompt at this position, invalidating the
        // cache from here to the end of the context.
        content: msg.syntheticPrefix ? msg.syntheticPrefix + msg.content : msg.content,
      };
      if (msg.reasoningContent) {
        entry.reasoning_content = msg.reasoningContent;
      }
      if (msg.toolCalls) {
        entry.tool_calls = msg.toolCalls.map(tc => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.parameters) },
        }));
        messages.push(entry);
        for (const tc of msg.toolCalls) {
          if (tc.result) {
            // Safety-net for sessions saved before image payloads were
            // replaced with a note: a raw base64 tool result replayed as
            // plain text costs ~70k tokens per screenshot. Swap it for the
            // same compact note on the way out (stored copy unchanged here,
            // so no re-persist churn).
            const replayResult = (IMAGE_RESULT_TOOLS.has(tc.name) || isImageResult(tc.result))
              ? imageResultPlaceholder(tc.name, tc.result)
              : tc.result;
            messages.push({ role: 'tool', tool_call_id: tc.id, content: replayResult });
          }
        }
      } else {
        messages.push(entry);
      }
    }

    // Live, mutable planning state rides along on the CURRENT user message â€”
    // kept at the tail (the recency zone) so the prompt head and all prior
    // history stay byte-identical and cacheable; when the plan changes only this
    // final message (which changes every turn anyway) differs.
    // NOTE: this MUST NOT be a `system`-role message. Qwen's chat template
    // raises "System message must be at the beginning" for any system message
    // placed mid-conversation, so the volatile plan state is folded into the
    // user turn (user role is valid anywhere) instead.
    const currentUserContent = buildUserContent(userMessage, images, this.currentAttachments);
    // Keep a short delegation reminder in the recency zone as well as in the
    // system prompt: long sessions can otherwise anchor on earlier turns where
    // the tool did not exist yet and wrongly claim it is unavailable.
    const subCfgForNote = getSubAgentConfig();
    const subAgentsForNote = Math.max(1, Math.floor(subCfgForNote.maxAgentSlots || 1));
    const backgroundForNote = subCfgForNote.background !== false;
    const delegationNote = subCfgForNote.enabled
      ? `## Delegation\nspawn_agent is enabled and listed in your tools this session (max ${subAgentsForNote} concurrent sub-agent(s)${backgroundForNote ? ', background mode' : ''}). Do not claim it is unavailable; if delegation would help, call it. ${backgroundForNote
          ? 'It returns an agent id immediately and its report is delivered automatically when it finishes — continue working instead of polling. Use agent_result to collect one explicitly or agent_list to check capacity. Every finished agent alerts you, so review and validate its work (check the files, rerun the command/test) before relying on or reporting it.'
          : `To run sub-agents in parallel, emit their spawn_agent calls together in one response (at most ${subAgentsForNote}).`}\n\n`
      : '';
    // Persist the exact prefix on the message it rides on. On the initial build
    // this is the user message that started the turn; on a mid-turn rebuild
    // (compaction) it is that same message further back in history. Reusing a
    // stored prefix keeps rebuilds byte-identical to the original request.
    const tailUserMsg = [...eligibleMessages].reverse().find(m => m.role === 'user' && m.content === userMessage);
    const planNote = tailUserMsg?.syntheticPrefix
      ?? normalizeLineEndings(`## Current Plan\n${getPlanSummary(session.id)}\n\n${delegationNote}`);
    if (tailUserMsg && !tailUserMsg.syntheticPrefix) {
      tailUserMsg.syntheticPrefix = planNote;
      // Persist the prefix immediately so a replay after a mid-turn restart
      // still reproduces the exact bytes that were sent for this message.
      this.persistSessionMessages(session, [tailUserMsg]);
    }
    if (typeof currentUserContent === 'string') {
      messages.push({ role: 'user', content: planNote + currentUserContent });
    } else {
      // Multimodal: buildUserContent guarantees a text part first; prepend the plan to it.
      const parts = Array.isArray(currentUserContent) ? [...currentUserContent] : [{ type: 'text', text: String(currentUserContent) }];
      const first = parts[0];
      if (first && typeof first.text === 'string') {
        first.text = planNote + first.text;
      } else {
        parts.unshift({ type: 'text', text: planNote.trim() });
      }
      messages.push({ role: 'user', content: parts });
    }

    return messages;
  }

  /** Tool schemas ride along with every request and are pure overhead. */
  private toolDefsOverheadChars(): number {
    if (this.toolDefsChars === null) {
      try {
        this.toolDefsChars = JSON.stringify(toolDefinitions).length;
      } catch {
        this.toolDefsChars = 0;
      }
    }
    return this.toolDefsChars;
  }

  private storedResultLimit(config: any): number {
    const limit = config?.contextManagement?.toolResultMaxChars;
    return typeof limit === 'number' && limit > 0 ? limit : 16000;
  }

  private isSummaryMessage(msg: Message): boolean {
    return msg.id === `${msg.sessionId}-summary` || (msg.role === 'system' && (msg.content || '').startsWith(SUMMARY_PREFIX));
  }

  /** The copy of a tool result that enters the context (and therefore history). */
  private contextToolResult(toolCall: ToolCall, config: any): string {
    const full = toolCall.result || '';
    // Never let a raw base64 payload travel as plain text: at base64's ~1.5
    // chars/token one 900px screenshot is ~133k real tokens, and the char-based
    // estimate charges it ~40k — a 3x under-count that puts the provider over
    // its window with the guard still reporting headroom. Images reach the model
    // through the multimodal injection in the tool loops instead; this is the
    // text slot, so it gets the note.
    if (IMAGE_RESULT_TOOLS.has(toolCall.name) || isImageResult(full)) {
      return imageResultPlaceholder(toolCall.name, full);
    }
    return capToolResult(toolCall.name, toolCall.parameters, full, this.storedResultLimit(config));
  }

  /**
   * What gets written to the session file. Tool results are capped here so the
   * UI still renders the full output for this turn while every later turn â€” and
   * every restart â€” replays a bounded copy.
   */
  private forStorage(msg: Message, config: any): Message {
    if (!msg.toolCalls?.length) return msg;
    const limit = this.storedResultLimit(config);
    let capped = false;
    const toolCalls = msg.toolCalls.map(tc => {
      const full = tc.result || '';
      // A screenshot has already been shown to the model (multimodal, live) and
      // to the user. Keeping its base64 in the stored copy means every LATER
      // turn replays it as a plain-text tool message (~70k tokens for one 900px
      // shot) — inflating the estimate and desyncing it from the compaction
      // guard. Replace the payload with a short note; the tool_call id is kept
      // so pairing stays valid.
      if (IMAGE_RESULT_TOOLS.has(tc.name) || isImageResult(full)) {
        capped = true;
        return { ...tc, result: imageResultPlaceholder(tc.name, full) };
      }
      if (!full || full.length <= limit) return tc;
      capped = true;
      return { ...tc, result: capToolResult(tc.name, tc.parameters, full, limit) };
    });
    return capped ? { ...msg, toolCalls } : msg;
  }

  /**
   * Incrementally persist newly-created session messages so an interrupted turn
   * (stop button, server restart, crash) never loses the work done so far. The
   * full-session save in index.ts only runs after the whole turn completes.
   * A failed write is logged but never allowed to kill the agent loop.
   */
  private persistSessionMessages(session: Session, msgs: Message[]): void {
    if (!msgs.length) return;
    try {
      for (const m of msgs) persistMessage(m);
      session.updatedAt = new Date();
      touchSession(session.id);
    } catch (err) {
      console.error('[agent] failed to persist session message:', err);
    }
  }

  /**
   * Persist an in-place rewrite of session.messages (mid-turn compaction that
   * marks turns compacted, drops the old anchor and inserts a new summary).
   * The whole array is replaced so rows removed in memory cannot linger in DB.
   */
  private persistSessionRewrite(session: Session): void {
    try {
      replaceSessionMessages(session.id, session.messages);
      session.updatedAt = new Date();
      touchSession(session.id);
    } catch (err) {
      console.error('[agent] failed to persist session rewrite:', err);
    }
  }

  private estimateSessionTokens(session: Session, config: any): number {
    return estimateSessionTokens(session, config, this.toolDefsOverheadChars(), this.preserveThinkingFor());
  }

  /**
   * Whether historical reasoning reaches the model, mirroring the
   * `chat_template_kwargs` that callLLM sends. When the active model has
   * thinking on but `preserve_thinking` off, the engine strips reasoning_content
   * from every replayed turn, so counting those characters bills the conversation
   * for tokens the provider never sees.
   *
   * Anything not positively known to strip keeps counting: thinking disabled,
   * unknown model, or `preserveThinking` unset (the engine default is true). An
   * under-count lets a turn reach the provider over the window and come back a
   * 400, which is strictly worse than compacting a little early.
   */
  private preserveThinkingFor(targetModel?: string): boolean {
    if (!getEffectiveThinking(targetModel)) return true;
    return getAgentModel(targetModel).preserveThinking ?? true;
  }

  /**
   * Projected prompt size for a session, for the UI context label.
   *
   * Shares the replay filter, calibration and preserve_thinking handling with
   * the compaction guard, but is NOT the same number as `projectedNextTokens`:
   * that one anchors on the provider's confirmed prompt count plus a margin and
   * adds tool-schema overhead, so it reads higher. The label deliberately
   * applies no safety margin — it should describe the context, not the budget.
   */
  getProjectedContextTokens(session: Session, config: any = getConfig()): number {
    return this.estimateSessionTokens(session, config);
  }

  /**
   * Predict the next request's prompt size as "last actual tokens + the small
   * delta appended since", instead of re-estimating the whole context from chars.
   *
   * The base is the most recent provider-confirmed prompt count — this turn's
   * (`lastActualTokens`, mid-turn) or the previous turn's (`session.lastPromptTokens`,
   * turn start) — and the delta is `messages[baseMsgCount:]`, i.e. only the
   * messages appended since that request (tool results, steers, the new user
   * message). The base already reflects whatever the template actually rendered
   * (including preserve_thinking stripping), so it can never drift. Only the
   * small, fully-rendered increment is estimated.
   *
   * When no confirmed base exists (first request of a session, or right after a
   * compaction rewrote the context), fall back to a fresh char-based estimate of
   * the whole array plus tool-definition overhead.
   */
  private projectedNextTokens(
    messages: Array<Record<string, any>>,
    session: Session,
    config: any,
  ): number {
    const cm = config.contextManagement || {};
    const margin = cm.estimateSafetyMargin ?? 1.15;
    const base = this.lastActualTokens > 0 ? this.lastActualTokens : (session.lastPromptTokens ?? 0);
    // Count only the reasoning the provider will actually keep, matching what
    // callLLM sends. Same flag on both branches — a delta branch that bills
    // stripped reasoning would reintroduce the over-count on every tool call.
    const keepReasoning = this.preserveThinkingFor();
    let predicted: number;
    if (base > 0) {
      predicted = base + estimateRequestTokens(messages.slice(this.baseMsgCount), session, config, keepReasoning);
    } else {
      const cpt = resolveCharsPerToken(session, cm);
      predicted = estimateRequestTokens(messages, session, config, keepReasoning)
        + Math.ceil(this.toolDefsOverheadChars() / cpt);
    }
    return Math.ceil(predicted * margin);
  }

  /**
   * Turn-start compaction: cheap, runs once before the tool loop.
   * Returns true when the session was actually rewritten (caller must rebuild
   * its message array), false when nothing changed.
   */
  private async compactIfOverBudget(
    session: Session,
    config: any,
    ws: WebSocket,
    messages: Array<Record<string, any>>,
  ): Promise<boolean> {
    const cm = config.contextManagement;
    if (!cm?.enabled) return false;
    const ctxWindow = getAgentModel().contextWindow || 64000;
    const projected = this.projectedNextTokens(messages, session, config);
    if (projected > ctxWindow * (cm.compactionThreshold ?? 0.85)) {
      const reason = await this.compactConversation(session, config, ws);
      return reason === '';
    }
    return false;
  }

  /**
   * Per-iteration budget guard. Returns:
   *   'ok'        â€” safe to call the model
   *   'compacted' â€” session was compacted; caller must rebuild its message array
   *   'halt'      â€” at the wall with nothing left to compact; turn is over
   */
  private async enforceContextBudget(
    messages: Array<Record<string, any>>,
    session: Session,
    config: any,
    ws: WebSocket,
    userMessage: string,
    images: string[],
    systemPrompt: string,
    midTurnCompactions = 0,
  ): Promise<'ok' | 'compacted' | 'halt'> {
    const cm = config.contextManagement;
    if (!cm?.enabled) return 'ok';

    const ctxWindow = getAgentModel().contextWindow || 64000;
    const projected = this.projectedNextTokens(messages, session, config);

    if (projected <= ctxWindow * (cm.compactionThreshold ?? 0.85)) return 'ok';

    const atWall = projected > ctxWindow * (cm.hardStopThreshold ?? 0.95);
    const cap = cm.maxMidTurnCompactions ?? 3;
    console.log(
      `[agent] budget guard: projected=${projected}/${ctxWindow} ` +
      `(base=${this.lastActualTokens || session.lastPromptTokens || 0}, cpt=${resolveCharsPerToken(session, cm).toFixed(2)}, ` +
      `compactions=${midTurnCompactions}/${cap}${atWall ? ' AT-WALL' : ''})`,
    );

    // The cap only limits how many times a single user turn may compact — it
    // never disables the measurement. Once the cap is spent the guard keeps
    // watching the window and, at the hard stop, halts the turn cleanly instead
    // of letting a request the provider will reject (a context-length 400) go
    // out. This is what previously let a long tool loop run the context dry.
    if (midTurnCompactions >= cap) {
      if (atWall) {
        console.warn('[agent] halting turn: mid-turn compaction cap spent and context at the wall');
        this.sendToClient(ws, 'chat:response', {
          message:
            'I stopped because this session ran out of context window and there was nothing left to compact. ' +
            'Start a new session, or ask me to work in smaller pieces — the earlier findings are summarized in the anchored summary.',
          reasoningContent: '',
          messageId: '',
          sessionId: session.id,
        });
        return 'halt';
      }
      return 'ok';
    }

    // The "compacting…" start signal is emitted by compactConversation itself
    // (single funnel for every compaction path, and it only fires when a
    // round-trip is actually going to the model — not on a "nothing to compact"
    // bail-out). So the guard just calls it.
    const compacted = await this.compactConversation(session, config, ws);
    // Success returns '' (the session was rewritten) — tell the caller to rebuild.
    if (compacted === '') return 'compacted';

    // Nothing could be reclaimed — either the turn is tiny or compaction failed.
    if (atWall) {
      console.warn('[agent] halting turn: context window exhausted and nothing left to compact');
      this.sendToClient(ws, 'chat:response', {
        message:
          'I stopped because this session ran out of context window and there was nothing left to compact. ' +
          'Start a new session, or ask me to work in smaller pieces — the earlier findings are summarized in the anchored summary.',
        reasoningContent: '',
        messageId: '',
        sessionId: session.id,
      });
      return 'halt';
    }
    return 'ok';
  }

  /**
   * Public method to trigger manual context compaction from the client.
   */
  async triggerCompaction(session: Session, config: any, ws: WebSocket): Promise<void> {
    console.log(`[agent] triggerCompaction called, session has ${session.messages.length} messages`);
    const reason = await this.compactConversation(session, config, ws);
    if (reason) {
      console.log(`[agent] compactConversation failed: ${reason}`);
      this.sendToClient(ws, 'context:compact-failed', {
        sessionId: session.id,
        reason,
      });
      return;
    }
    console.log('[agent] compactConversation returned true');
  }

  /**
   * Fold the conversation up to (but not including) the current message into a
   * single anchored summary. The folded turns are kept in the session log (for
   * reference) but flagged `compacted` so the agent's request history only ever
   * reaches back to the last compaction summary.
   * Returns an empty string when the session was rewritten, or a reason string
   * describing why compaction could not proceed.
   */
  private async compactConversation(session: Session, config: any, ws: WebSocket): Promise<string> {
    const cm = config.contextManagement || {};
    const cpt = resolveCharsPerToken(session, cm);
    const imageTokens = config.imageTokensPerImage || 1024;
    const ctxWindow = getAgentModel().contextWindow || 64000;

    // The anchored summary is itself a system message. It must be pulled out
    // explicitly, otherwise the second compaction silently drops the whole chain.
    const summaryMsg = session.messages.find(m => this.isSummaryMessage(m));
    const systemMsg = session.messages.find(m => m.role === 'system' && m !== summaryMsg);

    // Already-compacted turns are kept in the log but are NOT re-fed to the
    // summarizer: their substance is already inside the previous anchor
    // (passed via prevSummary). Including them would make every compaction
    // re-read the entire transcript, so the summarizer prompt grows toward the
    // staged budget and each compaction pays a full prefill on the model.
    const rest = session.messages.filter(m => m !== systemMsg && m !== summaryMsg && !m.compacted);
    if (rest.length < 1) return 'There is no conversation to compact.';

    // Never summarize away the message currently being answered.
    const pinned = rest.slice(-1);
    const toSummarize = rest.slice(0, -1);
    if (toSummarize.length < 1) return 'There is nothing to compact yet.';

    const prevSummary = summaryMsg && (summaryMsg.content || '').startsWith(SUMMARY_PREFIX)
      ? trimLineEndings(normalizeLineEndings(summaryMsg.content || '')).slice(SUMMARY_PREFIX.length + 1)
      : undefined;

    const beforeTokens = this.estimateSessionTokens(session, config);
    // Single source of truth for both the chunk cost model and the payload that
    // actually gets sent; they must use the same limits or they drift apart.
    const limits = summaryLimits(this.storedResultLimit(config));

    // Single place that emits the start signal: every compaction path (turn-
    // start guard, per-iteration guard, manual client trigger) funnels through
    // here, and this sits past the early bail-outs so the indicator only covers
    // a round-trip that is actually going to the model.
    this.sendToClient(ws, 'context:compact-start', {
      sessionId: session.id,
      beforeTokens,
      ctxWindow,
    });

    try {
      const summary = await this.summarizeForAnchor(toSummarize, prevSummary, cm, ctxWindow, limits, cpt, imageTokens, ws, session.id);
      if (!summary) {
        return 'The summarizer produced no output.';
      }

      // Keep the folded turns in the log for the user's reference, but mark them
      // so they are no longer replayed to the model.
      for (const m of toSummarize) {
        m.compacted = true;
      }

      // Drop any prior summary and insert the refreshed running anchor at the
      // compaction boundary â€” right before the message currently being answered
      // (the pinned message). This way the transcript reads naturally:
      //   [compacted turns (dimmed)] -> [Summary] -> [recent conversation]
      // instead of the summary being yanked to the very top.
      const summaryMessage: Message = {
        id: `${session.id}-summary`,
        role: 'system',
        content: `${SUMMARY_PREFIX}\n${summary}`,
        timestamp: new Date(),
        sessionId: session.id,
      };
      session.messages = session.messages.filter(m => m !== summaryMsg);
      const pinnedMsg = pinned[0];
      const insertAt = pinnedMsg ? session.messages.indexOf(pinnedMsg) : session.messages.length;
      if (insertAt < 0) {
        session.messages.push(summaryMessage);
      } else {
        session.messages.splice(insertAt, 0, summaryMessage);
      }
      session.updatedAt = new Date();

      // Persist the rewritten transcript atomically so a mid-turn interrupt or
      // reload shows the compacted state instead of the stale pre-compaction one.
      this.persistSessionRewrite(session);

      const afterTokens = this.estimateSessionTokens(session, config);
      this.sendToClient(ws, 'context:compacted', {
        savedTokens: Math.max(0, beforeTokens - afterTokens),
        messagesCompacted: toSummarize.length,
        sessionId: session.id,
      });

      // A successful compaction rewrites the context, so every previous token
      // baseline (persisted and in-flight) is invalid until the next request.
      session.lastPromptTokens = 0;
      this.lastActualTokens = 0;
      this.baseMsgCount = 0;
      return '';
    } catch (err) {
      return `Compaction failed with an error: ${err instanceof Error ? err.message : String(err)}`;
    }
  }

  /**
   * Summarize into the anchor, staging the work when the history alone would
   * not fit in one request — otherwise the summarizer 400s and nothing compacts.
   *
   * The whole point of staging is that the summarizer request itself must fit
   * the model window. Production showed a single stage reaching the provider as
   * prompt (406819 tokens) against a 128k-token chunk budget, which killed
   * compaction outright and left the session stuck. Every request built here is
   * therefore measured at a pessimistic ratio and, if it would not fit, the
   * history is split further and the partials folded back in bounded rounds.
   */
  private async summarizeForAnchor(
    messages: Message[],
    prevSummary: string | undefined,
    cm: any,
    ctxWindow: number,
    limits: SummaryLimits,
    cpt: number,
    imageTokens: number,
    ws: WebSocket,
    sessionId: string,
  ): Promise<string> {
    // Bounded fan-in means compaction is now several model round-trips, so
    // the client's watchdog (which only sees compact-start/compacted) would
    // expire mid-compaction and the "Compacting context" bubble would vanish
    // while work is still in flight. Each round-trip re-arms it.
    let stage = 0;
    let stageTotal = 0;
    const progress = () => {
      stage++;
      this.sendToClient(ws, 'context:compact-progress', {
        sessionId,
        stage,
        stageTotal,
        elapsed: true,
      });
    };
    // Response room is not free: llama.cpp counts prompt + max_tokens against
    // the window, so a summarizer budget that ignores its own completion is
    // rejected before it can answer.
    const allowance = this.summaryAllowance(ctxWindow, cm);
    // One rate for both the chunker and the last-minute clamp in runSummaryRequest.
    // Pricing at a pessimistic chars/token (calibrated rate / factor) is what
    // makes the clamp a genuine safety net rather than a routine content-loss
    // path: if the two measured at different rates, a full chunk would trip the
    // clamp and have its middle silently dropped on nearly every compaction.
    const budgetCpt = cpt / SUMMARY_SAFETY_FACTOR;
    const overhead = textTokens(SUMMARY_TEMPLATE, budgetCpt) + (prevSummary ? textTokens(prevSummary, budgetCpt) : 0) + 300;
    const chunkBudget = Math.max(4000, allowance - SUMMARY_MAX_OUTPUT_TOKENS - SUMMARY_OVERHEAD_TOKENS - overhead);

    let chunks = chunkByBudget(messages, chunkBudget, budgetCpt, imageTokens, limits);
    stageTotal = chunks.length;

    if (chunks.length <= 1) {
      progress();
      return this.runSummaryRequest(this.summaryEntries(messages, limits), buildAnchor(prevSummary), allowance, budgetCpt);
    }

    console.log(`[agent] staging compaction across ${chunks.length} chunks (allowance=${allowance}/${ctxWindow})`);
    const partials: string[] = [];
    for (const chunk of chunks) {
      progress();
      const partial = await this.runSummaryRequest(this.summaryEntries(chunk, limits), CREATE_ANCHOR, allowance, budgetCpt);
      if (partial) partials.push(partial);
    }
    if (partials.length === 0) return '';

    // Fold the partials in bounded rounds instead of one big merge: n partials
    // of up to 4096 tokens each can itself outrun the allowance, so the fan-in
    // is chosen from the allowance and only the final call updates the anchor.
    const fanIn = Math.max(2, Math.floor((allowance - 1200) / SUMMARY_MAX_OUTPUT_TOKENS));
    let round = partials;
    let guard = 0;
    while (round.length > 1 && guard++ < 6) {
      const next: string[] = [];
      for (let i = 0; i < round.length; i += fanIn) {
        const group = round.slice(i, i + fanIn);
        if (group.length === 1) {
          next.push(group[0]);
          continue;
        }
        const merged = group
          .map((p, k) => `<partial-summary index="${k + 1}">\n${p}\n</partial-summary>`)
          .join('\n\n');
        progress();
        const folded = await this.runSummaryRequest([{ role: 'user', content: merged }], CREATE_ANCHOR, allowance, budgetCpt);
        // A failed fold must not silently discard the partials it was fed.
        next.push(folded || merged);
      }
      // Safety: if folds keep failing the merged text only grows; stop rather
      // than loop on a request the provider will not accept.
      if (next.length >= round.length) break;
      round = next;
    }

    const asEntries = round.map((p, i) => ({
      role: 'user',
      content: `<partial-summary index="${i + 1}">\n${p}\n</partial-summary>`,
    }));
    // runSummaryRequest measures and clamps the payload itself, so a survivor
    // that outgrew the allowance is trimmed there rather than here.
    progress();
    const anchor = await this.runSummaryRequest(asEntries, buildAnchor(prevSummary), allowance, budgetCpt);
    return anchor || round[0];
  }

  /**
   * Prompt room available to a summarization request, with its own completion
   * and template already subtracted. Never a fixed fraction of the window
   * taken at face value: at 256k with a 4096-token completion the old 0.5 budget
   * plus template overhead could still be handed to the provider as an
   * oversized request once image payloads were mis-measured.
   */
  private summaryAllowance(ctxWindow: number, cm: any): number {
    const share = typeof cm?.stagedSummaryBudget === 'number' ? cm.stagedSummaryBudget : 0.5;
    const bounded = Math.max(0.05, Math.min(0.5, share));
    const shareBudget = Math.floor(ctxWindow * bounded);
    // The completion is charged against the window too, and so is the template.
    const reserve = SUMMARY_MAX_OUTPUT_TOKENS + SUMMARY_OVERHEAD_TOKENS + 1000;
    return Math.max(8000, Math.min(shareBudget, ctxWindow - reserve));
  }


  /** Tool results are included: they are usually the substance being compacted. */
  private summaryEntries(messages: Message[], limits: SummaryLimits): Array<Record<string, any>> {
    const entries: Array<Record<string, any>> = [];
    for (const m of messages) {
      // The same per-entry ceiling the cost model priced, so the payload can
      // never exceed the measurement that put it in this chunk.
      const entry: Record<string, any> = { role: m.role, content: capSummaryText(m.content, limits.entryLimit) };
      if (m.reasoningContent) entry.reasoning_content = capSummaryText(m.reasoningContent, limits.entryLimit);
      if (m.toolCalls?.length) {
        entry.tool_calls = m.toolCalls.map(tc => ({
          id: tc.id,
          type: 'function',
          function: { name: tc.name, arguments: JSON.stringify(tc.parameters) },
        }));
      }
      entries.push(entry);
      for (const tc of m.toolCalls || []) {
        if (tc.result) {
          // Identical text to what summaryEntryCost priced, and capToolResult
          // never lets a raw image payload through as base64 any more.
          const summarized = summaryResultText(tc, limits);
          entries.push({
            role: 'tool',
            tool_call_id: tc.id,
            content: summarized,
          });
        }
      }
    }
    return entries;
  }

  /**
   * One summarization round-trip, with the request sanitised, measured and
   * clamped to the model allowance immediately before it is sent. This is the
   * last line of defence: a chunker that mis-measures an image payload can no
   * longer hand the provider a request it will reject — a summarizer 400 was
   * killing compaction outright, leaving the session stuck with no way to shrink.
   */
  private async runSummaryRequest(
    history: Array<Record<string, any>>,
    anchor: string,
    allowance: number,
    budgetCpt: number,
  ): Promise<string> {
    // Defensive re-sanitise: no base64 may survive into a summary request.
    // Only the image substitution happens here — per-entry size is NOT re-capped,
    // because summaryEntries already capped transcript history while fold entries
    // legitimately carry many partials. Total request size is bounded by the
    // clamp below, which is the real guard. tool_calls / reasoning_content /
    // tool_call_id are preserved exactly (spreads), so assistant entries never
    // orphan the tool messages that follow them.
    const clean: Array<Record<string, any>> = history.map((m) => {
      const flat = this.joinContent(m);
      if (isImageResult(flat)) {
        return { ...m, content: `[image payload (${flat.length} chars of base64) omitted from summarization]` };
      }
      // Flatten multimodal arrays to their text so the measurement below counts
      // characters, not array length (which would under-measure the request).
      return typeof m.content === 'string' ? m : { ...m, content: flat };
    });
    // Include every field that becomes prompt text, not just content — the
    // tool_calls JSON and reasoning replay are part of what the provider counts.
    const chars = clean.reduce((n, m) => n
      + m.content.length
      + (m.reasoning_content?.length || 0)
      + (m.tool_calls ? JSON.stringify(m.tool_calls).length : 0), 0);
    const worstCaseTokens = Math.ceil(chars / budgetCpt);
    const clampAllowance = allowance - SUMMARY_OVERHEAD_TOKENS;
    if (worstCaseTokens + SUMMARY_MAX_OUTPUT_TOKENS > clampAllowance) {
      const keepChars = Math.max(2000, Math.floor((clampAllowance - SUMMARY_MAX_OUTPUT_TOKENS) * budgetCpt));
      const head = Math.floor(keepChars * 0.7);
      const tail = keepChars - head;
      const joined = clean.map((m) => m.content).join('\n\n');
      console.log(`[agent] summarizer request clamped: ~${worstCaseTokens} tokens -> ${keepChars} chars kept`);
      // Keep the beginning and the end of the whole transcript — the middle is
      // what goes stale first, while the ends carry the task framing and the
      // most recent facts the anchor needs.
      clean.splice(0, clean.length, {
        role: 'user',
        content: `Clamped context (${chars} chars total, showing first ${head} and last ${tail}):\n` +
          `${joined.slice(0, head)}\n…[${Math.max(0, chars - keepChars)} chars omitted]…\n${joined.slice(-tail)}`,
      });
    }

    const openai = this.getOpenAI();
    const agentCfg = getAgentModel();
    const response = await withModelLoadRetry(
      () => openai.chat.completions.create({
        model: agentCfg.model,
        messages: [
          { role: 'system', content: 'You are an anchored context summarization assistant for coding sessions.' },
          ...(clean as any[]),
          { role: 'user', content: [anchor, SUMMARY_TEMPLATE].join('\n\n') },
        ],
        max_tokens: SUMMARY_MAX_OUTPUT_TOKENS,
        stream: false,
      }),
      2, 3000, 'context compaction',
    );
    return response.choices?.[0]?.message?.content || '';
  }

  /** Flattens a multimodal content array into the text it carries. */
  private joinContent(m: Record<string, any>): string {
    if (typeof m.content === 'string') return m.content;
    if (Array.isArray(m.content)) {
      return (m.content as any[])
        .map((p: any) => (typeof p?.text === 'string' ? p.text : JSON.stringify(p ?? '')))
        .join('\n');
    }
    return m.content == null ? '' : String(m.content);
  }

  private sendToClient(ws: WebSocket, type: string, data: any): void {
    try {
      if (ws.readyState === 1) {
        ws.send(JSON.stringify({ type, data }));
      }
    } catch {
      // Connection may be closing
    }
  }

  private generateId(): string {
    return `${Date.now()}-${Math.random().toString(36).substr(2, 9)}`;
  }
  /**
   * Ask the model for a short label AND a 1-2 sentence topic summary based on
   * the first exchange. Returns { label, summary } - empty strings on failure.
   */
  async suggestSessionSummary(
    firstUserText: string,
    assistantReply?: string,
  ): Promise<{ label: string; summary: string }> {
    try {
      const openai = this.getOpenAI();
      const agentCfg = getAgentModel();
      const userText = firstUserText ? String(firstUserText).slice(0, 2000) : '';
      if (!userText.trim()) return { label: '', summary: '' };
      const reply = assistantReply ? String(assistantReply).slice(0, 1500) : '';

      const context = reply
        ? `User: ${userText}\n\nAssistant: ${reply}`
        : userText;

      const response = await withModelLoadRetry(
        () => openai.chat.completions.create({
          model: agentCfg.model,
          messages: [
            {
              role: 'system',
              content: `You produce two short outputs about a conversation topic:
1. A label: 2-5 words, no punctuation, no quotes.
2. A summary: one concise sentence (max 30 words) describing what the session is about.

Reply in this exact JSON format only:
{"label": "the short label", "summary": "the one-sentence summary"}

Do not include any other text.`,
            },
            { role: 'user', content: context },
          ],
          max_tokens: 100,
          stream: false,
        }),
        2, 3000, 'session summary',
      );

      const raw = response.choices?.[0]?.message?.content || '';
      
      // Try to parse JSON
      let label = '';
      let summary = '';
      try {
        // Strip possible markdown code fences
        const jsonStr = raw.replace(/^```(?:json)?\s*\n?/i, '').replace(/\n?\s*```$/g, '').trim();
        const parsed = JSON.parse(jsonStr);
        label = String(parsed.label || '').trim().replace(/^["'`]+|["'`]+$/g, '').replace(/[.,;:!?]+$/g, '').trim();
        summary = String(parsed.summary || '').trim().replace(/^["'`]+|["'`]+$/g, '').trim();
      } catch {
        // Fallback: treat the whole response as a summary
        const cleaned = raw
          .trim()
          .replace(/^["'`]+|["'`]+$/g, '')
          .replace(/[.,;:!?]+$/g, '')
          .trim();
        if (cleaned) {
          const words = cleaned.split(/\s+/).filter(Boolean).slice(0, 5);
          label = words.join(' ');
          summary = cleaned;
        }
      }

      if (!label) return { label: '', summary: '' };
      return { label, summary };
    } catch (err) {
      console.error('[agent] session summary suggestion failed:', err);
      return { label: '', summary: '' };
    }
  }
}

function buildMultimodalContent(text: string, images: string[]): Array<Record<string, any>> {
  const content: Array<Record<string, any>> = [{ type: 'text', text }];
  for (const img of images) {
    content.push({ type: 'image_url', image_url: { url: img } });
  }
  return content;
}

const TEXT_MIME_HINTS = /^(text\/|application\/(json|xml|javascript|x-javascript|yaml|yml|toml|sql|sh|shell|python|csv|rtf))|\.(txt|md|json|xml|js|ts|py|rb|go|rs|java|c|cpp|h|cs|html|css|scss|sh|yaml|yml|toml|ini|conf|cfg|log|csv|sql|env|gitignore|dockerfile)$/i;

function buildUserContent(text: string, images: string[], attachments: Attachment[]): string | Array<Record<string, any>> {
  const content: Array<Record<string, any>> = [];
  const textChunks: string[] = [];
  const visionUrls = new Set<string>();

  if (text) textChunks.push(text);

  // Pasted images â€” always sent as vision parts
  for (const img of images) {
    visionUrls.add(img);
    content.push({ type: 'image_url', image_url: { url: img } });
  }

  for (let i = 0; i < attachments.length; i++) {
    const att = attachments[i];

    if (att.isImage) {
      if (att.dataUrl && !visionUrls.has(att.dataUrl)) {
        visionUrls.add(att.dataUrl);
        content.push({ type: 'image_url', image_url: { url: att.dataUrl } });
      }
      textChunks.push(`\n\n[Attached image ${i}: ${att.name} (${att.type}, ${att.size} bytes). The user pasted/shared this image. Describe what you see in it. If you need to save it to disk, call save_attached_file with index=${i}.]`);
      continue;
    }

    let textFile = '';
    if (TEXT_MIME_HINTS.test(`${att.name}`)) {
      try {
        // Normalise line endings so CRLF text attachments don't leak \r
        // into the model context.
        textFile = normalizeLineEndings(fs.readFileSync(att.path, 'utf-8')).slice(0, 40000);
      } catch { /* ignore */ }
    }

    if (textFile) {
      textChunks.push(`\n\n[Attachment ${i}: ${att.name} (${att.type}, ${att.size} bytes)]\n\`\`\`\n${textFile}\n\`\`\``);
    } else {
      textChunks.push(`\n\n[Attachment ${i}: ${att.name} (${att.type}, ${att.size} bytes). The full file is available on disk â€” use attachment_list and save_attached_file to read or save it.]`);
    }
  }

  if (content.length === 0) return textChunks.join('');

  content.unshift({ type: 'text', text: textChunks.join('') });
  return content;
}

// llama.cpp returns 503 "Loading model" transiently while it loads/rebinds a
// model. Retry with linear backoff rather than failing the request.
async function withModelLoadRetry<T>(
  fn: () => Promise<T>,
  retries: number,
  baseDelayMs: number,
  label: string,
): Promise<T> {
  for (let attempt = 0;; attempt++) {
    try {
      return await fn();
    } catch (err: any) {
      const status = err?.status ?? err?.statusCode ?? 0;
      const isModelLoading = status === 503 || /loading model/i.test(`${err?.message || ''}`);
      if (!isModelLoading || attempt >= retries) throw err;
      const wait = baseDelayMs * (attempt + 1);
      console.log(`[agent] ${label}: model loading (503), retrying in ${wait}ms (${attempt + 1}/${retries})`);
      await new Promise((r) => setTimeout(r, wait));
    }
  }
}
