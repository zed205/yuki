/**
 * Question service — the server half of the `ask_user` tool (opencode-style).
 *
 * The agent calls `askQuestion()` and awaits the returned promise; the call
 * blocks the model's turn until the user answers through the chat UI (modal)
 * or dismisses it. Pending requests live in an in-memory registry; every
 * state change is pushed to connected clients through the registered
 * broadcaster (wired to `wss.clients` in index.ts) so any open window can
 * answer, and all windows stay in sync.
 *
 * Events (server → clients):
 *   - question:asked    { request }                a new question needs an answer
 *   - question:replied  { requestId, answers }     answers were recorded
 *   - question:rejected { requestId, reason }      the request was dismissed/cancelled
 *   - question:list     { questions }              snapshot of pending requests (on connect)
 *
 * Messages (clients → server, handled in index.ts):
 *   - question:reply  { requestId, answers }  answers: string[][] (labels per question)
 *   - question:reject { requestId }
 */

export interface QuestionOption {
  /** Display text of the choice (kept short by the tool contract). */
  label: string;
  /** Optional explanation shown under the label. */
  description?: string;
}

export interface QuestionInfo {
  /** The complete question text. */
  question: string;
  /** Very short label for the question (max ~30 chars), shown as a chip. */
  header?: string;
  /** Available choices. */
  options: QuestionOption[];
  /** Allow selecting more than one option (default false). */
  multiple?: boolean;
}

export interface QuestionRequest {
  id: string;
  sessionId: string;
  /** Tool call id that is blocked on this question (for transcript pairing). */
  toolCallId?: string;
  questions: QuestionInfo[];
  createdAt: number;
}

/** One answer per question: the selected option labels (plus any custom text). */
export type QuestionAnswer = string[];

export class QuestionRejectedError extends Error {
  constructor(reason = 'The user dismissed this question') {
    super(reason);
    this.name = 'QuestionRejectedError';
  }
}

type PendingEntry = {
  info: QuestionRequest;
  resolve: (answers: QuestionAnswer[]) => void;
  reject: (err: Error) => void;
};

const pending = new Map<string, PendingEntry>();

let idCounter = 0;

function nextId(): string {
  idCounter += 1;
  return `q_${Date.now().toString(36)}_${idCounter.toString(36)}_${Math.random().toString(36).slice(2, 8)}`;
}

// ── Broadcaster (injected by index.ts; keeps this module WS-agnostic) ──────

type Broadcaster = (type: string, data: unknown) => void;
let broadcaster: Broadcaster | null = null;

export function setQuestionBroadcaster(fn: Broadcaster | null): void {
  broadcaster = fn;
}

function emit(type: string, data: unknown): void {
  try {
    broadcaster?.(type, data);
  } catch {
    // A dead socket must never break the registry.
  }
}

// ── Validation / normalization ──────────────────────────────────────────────

const MAX_QUESTIONS = 4;
const MAX_OPTIONS_PER_QUESTION = 12;
const MAX_TEXT_CHARS = 2000;

/**
 * Coerce raw model-supplied questions into a valid shape, dropping junk.
 * Returns [] when nothing usable survives (the caller reports an error).
 */
export function normalizeQuestions(raw: unknown): QuestionInfo[] {
  if (!Array.isArray(raw)) return [];
  const out: QuestionInfo[] = [];
  for (const item of raw) {
    if (out.length >= MAX_QUESTIONS) break;
    if (!item || typeof item !== 'object') continue;
    const question = typeof item.question === 'string' ? item.question.trim().slice(0, MAX_TEXT_CHARS) : '';
    if (!question) continue;
    const options: QuestionOption[] = [];
    if (Array.isArray(item.options)) {
      for (const opt of item.options) {
        if (options.length >= MAX_OPTIONS_PER_QUESTION) break;
        if (!opt || typeof opt !== 'object') continue;
        const label = typeof opt.label === 'string' ? opt.label.trim().slice(0, 200) : '';
        if (!label) continue;
        const description = typeof opt.description === 'string' ? opt.description.trim().slice(0, MAX_TEXT_CHARS) : undefined;
        options.push(description ? { label, description } : { label });
      }
    }
    if (options.length === 0) continue;
    const header = typeof item.header === 'string' ? item.header.trim().slice(0, 40) : undefined;
    out.push({
      question,
      header: header || undefined,
      options,
      multiple: item.multiple === true,
    });
  }
  return out;
}

/** Coerce raw client answers into string[][] (one array of labels per question). */
export function normalizeAnswers(raw: unknown): QuestionAnswer[] {
  if (!Array.isArray(raw)) return [];
  return raw.map((entry) => {
    if (typeof entry === 'string') return [entry.slice(0, MAX_TEXT_CHARS)];
    if (!Array.isArray(entry)) return [];
    return entry
      .filter((s): s is string => typeof s === 'string')
      .map((s) => s.slice(0, MAX_TEXT_CHARS))
      .filter((s) => s.length > 0);
  });
}

// ── Registry API ────────────────────────────────────────────────────────────

/**
 * Register a question and return a promise that resolves with the user's
 * answers (or rejects with QuestionRejectedError on dismiss/cancel).
 * Broadcasts `question:asked` before returning, so the UI can render the
 * modal while the caller awaits.
 */
export function askQuestion(input: {
  sessionId: string;
  questions: QuestionInfo[];
  toolCallId?: string;
}): Promise<QuestionAnswer[]> {
  const id = nextId();
  const info: QuestionRequest = {
    id,
    sessionId: input.sessionId,
    toolCallId: input.toolCallId,
    questions: input.questions,
    createdAt: Date.now(),
  };

  return new Promise<QuestionAnswer[]>((resolve, reject) => {
    pending.set(id, { info, resolve, reject });
    console.log(`[question] asked (${info.questions.length} question(s)) id=${id} session=${input.sessionId}`);
    emit('question:asked', { request: info });
  });
}

/** Record the user's answers for a pending request. Returns false if unknown. */
export function replyQuestion(requestId: string, answers: QuestionAnswer[]): boolean {
  const existing = pending.get(requestId);
  if (!existing) {
    console.log(`[question] reply for unknown request ${requestId}`);
    return false;
  }
  pending.delete(requestId);
  console.log(`[question] replied id=${requestId}`);
  emit('question:replied', { requestId, sessionId: existing.info.sessionId, answers });
  existing.resolve(answers);
  return true;
}

/** Reject (dismiss/cancel) a pending request. Returns false if unknown. */
export function rejectQuestion(requestId: string, reason = 'The user dismissed this question'): boolean {
  const existing = pending.get(requestId);
  if (!existing) {
    console.log(`[question] reject for unknown request ${requestId}`);
    return false;
  }
  pending.delete(requestId);
  console.log(`[question] rejected id=${requestId} (${reason})`);
  emit('question:rejected', { requestId, sessionId: existing.info.sessionId, reason });
  existing.reject(new QuestionRejectedError(reason));
  return true;
}

/** Reject every pending question for a session (stop / session deletion). */
export function rejectQuestionsForSession(sessionId: string, reason: string): number {
  const ids = [...pending.values()]
    .filter((entry) => entry.info.sessionId === sessionId)
    .map((entry) => entry.info.id);
  for (const id of ids) rejectQuestion(id, reason);
  return ids.length;
}

/** Reject all pending questions (global stop — "stop means stop everything"). */
export function rejectAllQuestions(reason: string): number {
  const ids = [...pending.keys()];
  for (const id of ids) rejectQuestion(id, reason);
  return ids.length;
}

/** Snapshot of pending questions (optionally filtered by session). */
export function listQuestions(sessionId?: string): QuestionRequest[] {
  return [...pending.values()]
    .map((entry) => entry.info)
    .filter((info) => !sessionId || info.sessionId === sessionId);
}

/** Number of pending questions (diagnostics/tests). */
export function pendingQuestionCount(): number {
  return pending.size;
}