'use client';

import { useState, useRef, useEffect, memo } from 'react';
import { ChevronDown, ChevronRight } from 'lucide-react';
import { ThinkingPill, ToolCallList } from './message-bubble';
import { MessageBubble } from './message-bubble';
import type { Message } from '@/lib/types';

// ---------------------------------------------------------------------------
// Utility: format seconds into "Xm Ys"
// ---------------------------------------------------------------------------

function formatDuration(seconds: number): string {
  if (seconds < 60) return `${seconds}s`;
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  return s > 0 ? `${m}m ${s}s` : `${m}m`;
}

// ---------------------------------------------------------------------------
// TurnGroup: Codex Desktop-style accordion for a single assistant turn
// ---------------------------------------------------------------------------

export interface TurnGroupProps {
  /** Messages containing thinking/tool calls (no text content). */
  processMessages?: Message[];
  /** Message with the final text content. */
  finalMessage?: Message;
  /** Backwards compatibility: single message (used when no group is provided). */
  message?: Message;
  /** True while this group is the turn still receiving work. Provided by the
   * parent from session-level busyness — per-message `isStreaming` flickers
   * false between model round-trips, which would close the accordion mid-turn. */
  isTurnLive?: boolean;
}

/**
 * Renders an assistant turn as a Codex Desktop-style accordion:
 *
 * - While the turn is live: the trace stays open (thinking, tools, text) so
 *   you can watch the model work. It stays open as each new thought or tool
 *   call lands — it does not flicker shut between round-trips.
 * - Once the turn settles: it collapses to a single-line header
 *   "thought 3 · 5 tools", with the final reply always visible below.
 * - Clicking the header toggles it, and that choice sticks — later work
 *   arriving in the turn never overrides a manual expand or collapse.
 *
 * Accepts either:
 *  - `processMessages` + `finalMessage` for grouped turns (multiple messages)
 *  - `message` (legacy) for single-message turns
 */

/** Memo comparator: return true when nothing visible changed, so React can
 * skip the re-render. `processMessages` arrays are rebuilt on every parent
 * render, so reference equality is useless here — compare a content signature
 * instead. The signature covers the fields the accordion actually draws:
 * message ids, reasoning text, tool-call state, final text, and streaming
 * flags (which drive the "active" hint and the duration label). */
function turnGroupsAreEqual(prev: TurnGroupProps, next: TurnGroupProps) {
  // Legacy single-message prop
  if ((prev.message?.id ?? null) !== (next.message?.id ?? null)) return false;
  if (prev.message && next.message && prev.message !== next.message) {
    if (!messagesAreEqual(prev.message, next.message)) return false;
  }

  if (prev.isTurnLive !== next.isTurnLive) return false;

  const prevProc = prev.processMessages || [];
  const nextProc = next.processMessages || [];
  if (prevProc.length !== nextProc.length) return false;
  for (let i = 0; i < prevProc.length; i++) {
    if (!messagesAreEqual(prevProc[i], nextProc[i])) return false;
  }

  return messagesAreEqual(prev.finalMessage, next.finalMessage);
}

/** Field-level equality for a single message (undefined-safe). */
function messagesAreEqual(a?: Message, b?: Message): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  if (a.id !== b.id) return false;
  if (a.content !== b.content) return false;
  if (a.reasoningContent !== b.reasoningContent) return false;
  if (a.isStreaming !== b.isStreaming) return false;
  if (a.compacted !== b.compacted) return false;
  if (a.streamingEndedAt !== b.streamingEndedAt) return false;

  const at = a.toolCalls || [];
  const bt = b.toolCalls || [];
  if (at.length !== bt.length) return false;
  for (let i = 0; i < at.length; i++) {
    const x = at[i];
    const y = bt[i];
    if (
      x.id !== y.id ||
      x.name !== y.name ||
      x.status !== y.status ||
      x.result !== y.result
    ) {
      return false;
    }
  }
  return true;
}

export const TurnGroup = memo(function TurnGroup({
  message,
  processMessages: incomingProcessMessages,
  finalMessage: incomingFinalMessage,
  isTurnLive,
}: TurnGroupProps) {
  // Support backwards compatibility with single message prop
  const processMessages = incomingProcessMessages ?? (message ? [message] : []);
  const finalMessage = incomingFinalMessage ?? message;

  // ── Ordered process trace ────────────────────────────────────────────────
  // The accordion used to flatten the whole turn: every reasoning string was
  // joined into ONE ThinkingPill, and every tool call into one list below it.
  // That merged later thoughts into the first bubble and re-ordered tools ahead
  // of later thoughts. Instead, walk the turn in order and render one row per
  // message. The final message joins the trace only when it carries no text
  // (the parent passes the last process message again in that case, so the id
  // guard keeps it from being drawn twice).
  const trace: Message[] = [...processMessages];
  const hasTextContent = (m?: Message) =>
    !!m && typeof m.content === 'string' && m.content.trim().length > 0;
  if (finalMessage && !hasTextContent(finalMessage) && finalMessage.id !== trace[trace.length - 1]?.id) {
    trace.push(finalMessage);
  }
  const hasReasoning = (m: Message) =>
    typeof m.reasoningContent === 'string' && m.reasoningContent.trim().length > 0;
  const processTrace = trace.filter(
    m => hasReasoning(m) || (m.toolCalls?.length ?? 0) > 0,
  );
  const thinkingBlockCount = processTrace.filter(hasReasoning).length;
  const hasThinking = thinkingBlockCount > 0;
  const allToolCalls = processTrace.flatMap(m => m.toolCalls || []);
  const toolCount = allToolCalls.length;
  const hasProcess = processTrace.length > 0;

  // ── Streaming state ─────────────────────────────────────────────────────
  // Per-message `isStreaming` is used only for content hints. It flickers
  // false between model round-trips (chat:response → next message), so it
  // must NOT drive the accordion: that is what made the group collapse the
  // instant a new thought or tool call arrived. `isTurnLive` comes from the
  // parent's session-level busy flag and stays true for the whole turn.
  const isAnyStreaming =
    processMessages.some(m => m.isStreaming) || !!finalMessage?.isStreaming;
  const turnLive = isTurnLive ?? isAnyStreaming;

  // ── Expand / collapse state ──────────────────────────────────────────────
  // Two signals, so automatic behaviour and the user's clicks never fight:
  //  - manual=false → the accordion follows the turn: open while it is live,
  //    folded once it settles.
  //  - manual=true  → the user's explicit choice; it sticks for the lifetime
  //    of the group, so new thoughts/tool calls arriving later never override
  //    it (and neither does the brief un-streaming gap between round-trips).
  // The component instance is keyed by the parent's stable group key, so a
  // "lifetime" here is exactly one turn-group — a session switch or transcript
  // restructure produces a fresh instance with fresh auto state.
  const [ui, setUi] = useState<{ open: boolean; manual: boolean }>({
    open: turnLive,
    manual: false,
  });
  const expanded = ui.open;

  useEffect(() => {
    setUi((prev) => {
      if (prev.manual) return prev;
      return prev.open === turnLive ? prev : { ...prev, open: turnLive };
    });
  }, [turnLive]);

  const expandGroup = () =>
    setUi((prev) => ({ ...prev, manual: true, open: true }));
  const collapseGroup = () =>
    setUi((prev) => ({ ...prev, manual: true, open: false }));

  // ── Text content check ───────────────────────────────────────────────────
  const hasText =
    finalMessage &&
    typeof finalMessage.content === 'string' &&
    finalMessage.content.trim().length > 0;

  // ── Duration maths ───────────────────────────────────────────────────────
  const allMessages = [
    ...processMessages,
    ...(finalMessage ? [finalMessage] : []),
  ];
  const stamps = allMessages.map(m => new Date(m.timestamp).getTime());
  const latestTimestamp =
    allMessages.length > 0 ? Math.max(...stamps) : Date.now();
  const earliestTimestamp =
    allMessages.length > 0 ? Math.min(...stamps) : Date.now();

  // Latest persisted end-of-streaming time in the group. chat:response and
  // chat:stopped set `streamingEndedAt`; history groups carry it, and live
  // groups get it when the turn ends.
  const persistedEnd = Math.max(
    0,
    ...allMessages
      .map(m => m.streamingEndedAt)
      .filter((t): t is number => t != null),
  );

  // Duration is measured from the group's FIRST message to the moment the
  // turn stopped working — not from the latest message. An intermediate
  // assistant message is rebuilt with a fresh `new Date()` on every model
  // round-trip, so anchoring on the newest message makes a two-minute
  // multi-tool turn read as "1s" (its streamingEndedAt lands microseconds
  // later).
  //
  // endedRef is stamped once, at the first render frame where live work has
  // stopped, and is not re-stamped while the group stays settled — so the
  // collapsed label doesn't creep upward. It clears again if the turn goes
  // live, which also covers the legacy isStreaming fallback flickering
  // between round-trips. This is computed during render rather than in an
  // effect because it feeds the label in the same frame; stamping in an
  // effect would never re-render to show the value.
  const endedRef = useRef<number | null>(null);
  if (turnLive) {
    endedRef.current = null; // still working: no end time yet
  } else if (endedRef.current === null) {
    endedRef.current = persistedEnd || Date.now();
  }

  const endTime = endedRef.current || persistedEnd || latestTimestamp;
  const durationSec = Math.max(
    0,
    Math.floor((endTime - earliestTimestamp) / 1000),
  );
  const durationLabel = formatDuration(durationSec);

  // ── Build the accordion label ────────────────────────────────────────────
  // Format: "thought N · M tools" (settled) or "thinking · M tools" (live).
  const labelParts: string[] = [];
  if (hasThinking) {
    labelParts.push(turnLive ? 'thinking' : `thought ${thinkingBlockCount}`);
  }
  if (toolCount > 0) {
    labelParts.push(`${toolCount} tool${toolCount > 1 ? 's' : ''}`);
  }
  const label = labelParts.join(' · ');

  // No process content and no text → render nothing
  if (!hasProcess && !hasText) return null;

  // Only text content (no process) → render as a regular message bubble
  if (!hasProcess && hasText && finalMessage) {
    return (
      <div className="flex justify-start">
        <div className="min-w-0 max-w-[90%]">
          <MessageBubble
            role={finalMessage.role}
            content={finalMessage.content}
            isStreaming={finalMessage.isStreaming}
            compacted={finalMessage.compacted}
            timestamp={finalMessage.timestamp}
          />
        </div>
      </div>
    );
  }

  // ── Main render: accordion + optional text below ─────────────────────────
  return (
    <div className="mb-2 flex flex-col gap-2">
      {/* Accordion wrapper for process content (thinking + tools) */}
      {hasProcess && (
        <div className="flex justify-start">
          <div className="min-w-0 max-w-[90%]">
            {/* Collapsed header — always visible */}
            {!expanded && label && (
              <button
                type="button"
                className="flex w-full cursor-pointer select-none items-center gap-2 px-3 py-2 text-xs text-muted-foreground transition-colors hover:text-foreground hover:bg-muted/50"
                onClick={expandGroup}
                title="Expand turn details"
              >
                <span className="flex-1 truncate font-medium">{label}</span>
                <span className="shrink-0 text-[#8b949e]">
                  {turnLive ? '' : durationLabel}
                </span>
                <ChevronRight
                  size={12}
                  className="shrink-0 text-[#8b949e]"
                />
              </button>
            )}

            {/* Expanded content */}
            {expanded && (
              <div className="mt-1.5 flex flex-col gap-2">
                {/* Expanded header (retractable) */}
                <button
                  type="button"
                  className="flex w-full cursor-pointer select-none items-center gap-2 px-3 py-1.5 text-xs text-muted-foreground transition-colors hover:text-foreground"
                  onClick={collapseGroup}
                  title="Collapse turn details"
                >
                  <span className="flex-1 truncate font-medium">
                    {label}
                  </span>
                  <span className="shrink-0 text-[#8b949e]">
                    {turnLive ? '· active' : durationLabel}
                  </span>
                  <ChevronDown
                    size={12}
                    className="shrink-0 text-[#8b949e]"
                  />
                </button>

                {/* Process trace — one row per thing the model did, in order.
                    Each message contributes its own thought pill (if it has
                    reasoning) followed by its own tool calls. `streaming` is
                    per-message, so only the message currently being written
                    reads as "Thinking…"; finished thoughts stay labelled "Thought". */}
                {processTrace.map((m, i) => {
                  const tools = m.toolCalls || [];
                  return (
                    <div key={m.id || `m${i}`} className="flex flex-col gap-2">
                      {hasReasoning(m) && (
                        <ThinkingPill
                          content={m.reasoningContent ?? ''}
                          streaming={m.isStreaming}
                          compacted={m.compacted}
                        />
                      )}
                      {tools.length > 0 && <ToolCallList toolCalls={tools} />}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Final reply — always visible below the accordion */}
      {hasText && finalMessage && (
        <div className="flex justify-start">
          <div className="min-w-0 max-w-[90%]">
            <MessageBubble
              role={finalMessage.role}
              content={finalMessage.content}
              isStreaming={finalMessage.isStreaming}
              compacted={finalMessage.compacted}
              timestamp={finalMessage.timestamp}
            />
          </div>
        </div>
      )}
    </div>
  );
}, turnGroupsAreEqual);
