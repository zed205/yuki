'use client';

import { useMemo } from 'react';
import { cn } from '@/lib/utils';
import { useSession, isSummaryMessage } from '@/context/session-context';
import { useAudio } from '@/context/audio-context';
import { useWebSocket } from '@/context/websocket-context';
import { MessageBubble, ThinkingPill, ToolCallPill } from './message-bubble';
import { TurnGroup } from './turn-group';
import { Composer } from './composer';
import { useScrollToBottom } from './scroll-manager';
import { Text } from '@/components/ui/box';
import { PlanBar } from './plan-bar';
import type { Message } from '@/lib/types';

/**
 * Group classification for transcript rendering — memoised outside render.
 * `groupKey` is a stable identity for the group across recomputations: the
 * scan is a single deterministic pass, so each group always lands on the same
 * counter value. Never use a message's *current* id as the React key — an
 * in-flight assistant message has no id yet, and one appears mid-turn, which
 * churns keys and throws away the group's expand/collapse state.
 */
type TranscriptionGroup =
  | { type: 'forkNote'; msg: Message; groupKey: string }
  | { type: 'grouped'; processMessages: Message[]; finalMessage: Message; groupKey: string }
  | { type: 'single'; msg: Message; groupKey: string };

interface ChatPanelProps {
  className?: string;
}

// ---------------------------------------------------------------------------
// Empty state
// ---------------------------------------------------------------------------

function EmptyChatState() {
  return (
    <div className="flex h-full flex-col items-center justify-center px-4 text-center">
      <div className="mb-4 flex h-12 w-12 items-center justify-center rounded-full bg-primary/10">
        <svg
          xmlns="http://www.w3.org/2000/svg"
          width="24"
          height="24"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          className="text-primary"
        >
          <path d="M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z" />
        </svg>
      </div>
      <Text size="lg" weight="semibold" className="mb-2 text-foreground">
        Start a conversation
      </Text>
      <Text size="sm" className="max-w-sm text-muted-foreground">
        Send a message to begin. Yuki can help you code, browse the web, manage
        files, and more.
      </Text>
    </div>
  );
}

// ---------------------------------------------------------------------------
// ChatPanel — main component
// ---------------------------------------------------------------------------

export function ChatPanel(props: ChatPanelProps) {
  const { className } = props;
  const { send } = useWebSocket();
  const {
    messages,
    sendMessage,
    stopResponse,
    isStreaming,
    isWaiting,
    plan,
    subagents,
    currentSessionId,
    forkedParentId,
    messageForks,
    switchSession,
    compactContext,
    compacting,
    forkSession,
    revertMessage,
  } = useSession();
  const { voiceMode, speak } = useAudio();
  const busy = isWaiting || isStreaming;
  const { containerRef, scrollToBottom } = useScrollToBottom({
    content: messages,
    resetKey: currentSessionId,
  });

  // ── Memoised group classification — O(n) scan only when messages change ────
  // Previously computed inside the render closure (ran on EVERY re-render).
  // Now memoised so long conversations with many messages save work each frame.
  const groups = useMemo<TranscriptionGroup[]>(() => {
    const hasText = (m: Message) =>
      m.role === 'assistant' && typeof m.content === 'string' && m.content.trim().length > 0;

    const result: TranscriptionGroup[] = [];
    let seq = 0;
    // Session-scoped prefix: switching sessions must yield fresh components,
    // never reuse a previous session's expand/collapse state at slot g0.
    const keyPrefix = `${currentSessionId ?? ''}:`;
    const nextKey = () => `${keyPrefix}g${seq++}`;
    let i = 0;
    while (i < messages.length) {
      const msg = messages[i];

      // Fork note — always rendered individually
      if (msg.forkNote && forkedParentId) {
        result.push({ type: 'forkNote', msg, groupKey: nextKey() });
        i++; continue;
      }

      // Sub-agent messages — always rendered individually
      if (msg.role === 'assistant' && msg.agentId) {
        result.push({ type: 'single', msg, groupKey: nextKey() });
        i++; continue;
      }

      // Non-assistant → render individually
      if (msg.role !== 'assistant') {
        result.push({ type: 'single', msg, groupKey: nextKey() });
        i++; continue;
      }

      // ── Normal assistant turn: collect consecutive messages ────────
      const processMessages: Message[] = [];
      let hasFinal = false;
      let j = i;

      while (j < messages.length && messages[j].role === 'assistant') {
        const m = messages[j];
        if (m.agentId) break;
        if (hasText(m)) {
          if (processMessages.length > 0) {
            result.push({ type: 'grouped', processMessages, finalMessage: m, groupKey: nextKey() });
          } else {
            result.push({ type: 'single', msg: m, groupKey: nextKey() });
          }
          hasFinal = true; j++; break;
        } else {
          processMessages.push(m); j++;
        }
      }

      if (!hasFinal) {
        if (processMessages.length > 0) {
          // A run of thinking/tool messages with no final text — still an
          // accordion, so a one-message turn (the common case while a turn is
          // in flight) shows its live trace instead of an empty bubble.
          result.push({
            type: 'grouped',
            processMessages,
            finalMessage: processMessages[processMessages.length - 1],
            groupKey: nextKey(),
          });
        }
        i = j; continue;
      }

      i = j;
    }
    return result;
  }, [messages, forkedParentId, currentSessionId]);

  // ── Stable fork-note handler (switchSession is stable in context) ──────────
  const handleViewForkSource = useMemo(() => {
    if (!forkedParentId) return undefined;
    const sid = forkedParentId;
    return () => switchSession(sid);
  }, [forkedParentId, switchSession]);

  // ── Stable handler for "fork this message" ────────────────────────────────
  const handleForkMessage = useMemo(() => {
    if (!currentSessionId) return () => {};
    const sid = currentSessionId;
    return (msg: Message) => {
      if (msg.serverIndex != null) forkSession(sid, msg.serverIndex);
    };
  }, [currentSessionId, forkSession]);

  // ── Stable handlers for message actions ───────────────────────────────────
  const handleRevertMessage = useMemo(() => {
    return (role: string, id: string | undefined) => {
      if (role === 'user' && id) revertMessage(id);
    };
  }, [revertMessage]);

  const handleCompactContext = useMemo(() => () => compactContext(), [compactContext]);

  // ── Send message handler (stable identity) ────────────────────────────────
  const handleSend: (text: string) => void = useMemo(
    () => sendMessage,
    [sendMessage]
  );

  return (
    <main className={cn('flex h-full flex-col bg-background', className)}>
      {/* Messages area (legacy parity — max-w-5xl centered column, space-y-4) */}
      <div ref={containerRef} className="flex-1 overflow-y-auto">
        {messages.length === 0 && !busy ? (
          <EmptyChatState />
        ) : (
          <div className="mx-auto w-full max-w-5xl space-y-4 px-4 py-4">
            {groups.map((group, idx) => {
              if (group.type === 'forkNote') {
                const msg = group.msg;
                return (
                  <div key={group.groupKey} className="my-2 flex justify-center">
                    <button
                      type="button"
                      className="inline-flex cursor-pointer select-none items-center gap-2 rounded-lg border border-[#30363d] bg-[#161b22]/30 px-3 py-1.5 text-xs text-[#58a6ff]/80 transition-colors hover:text-[#58a6ff]"
                      title="Click to view original session"
                      onClick={handleViewForkSource}
                    >
                      ⟿ Forked from session
                    </button>
                  </div>
                );
              }

              if (group.type === 'grouped') {
                const { processMessages, finalMessage } = group;
                return (
                  <TurnGroup
                    key={group.groupKey}
                    processMessages={processMessages}
                    finalMessage={finalMessage}
                    isTurnLive={busy && idx === groups.length - 1}
                  />
                );
              }

              // Single message
              const msg = group.msg;
              if (msg.role === 'assistant' && msg.agentId) {
                const sub = subagents.find((a) => a.agentId === msg.agentId);
                return (
                  <div key={group.groupKey} className="mb-2 flex justify-start">
                    <div className="min-w-0 max-w-[90%]">
                      <MessageBubble
                        role={msg.role}
                        content={msg.content}
                        isStreaming={msg.isStreaming}
                        compacted={msg.compacted}
                        timestamp={msg.timestamp}
                        agentId={msg.agentId}
                        subAgent={sub}
                        observerFeedback={msg.observerFeedback}
                        stoppedNotice={msg.stoppedNotice}
                        forks={messageForks[msg.id]}
                        onForkNavigate={() => switchSession(msg.id)}
                        onFork={() => handleForkMessage(msg)}
                      />
                    </div>
                  </div>
                );
              }

              return (
                <MessageBubble
                  key={msg.id}
                  role={msg.role}
                  content={msg.content}
                  isStreaming={msg.isStreaming}
                  compacted={msg.compacted}
                  timestamp={msg.timestamp}
                  forks={messageForks[msg.id]}
                  onRevert={() => handleRevertMessage(msg.role, msg.id)}
                  onCompact={handleCompactContext}
                />
              );
            })}
            {/* Typing indicator (legacy "Yuki is processing...") while a turn is in flight */}
            {busy && !compacting && (
              <div className="flex justify-start">
                <div className="rounded-2xl rounded-bl-md border border-[#30363d] bg-[#161b22] px-4 py-2 text-xs text-[#8b949e]">
                  Yuki is processing
                  <span className="animate-pulse">...</span>
                </div>
              </div>
            )}
            {/* Compaction indicator — a compaction is a real round-trip to the
                summarizer and can take several seconds. Shown instead of the
                generic processing bubble so the user knows WHY the turn is
                paused (and that nothing has hung). */}
            {compacting && (
              <div className="flex justify-start">
                <div className="rounded-2xl rounded-bl-md border border-[#30363d] bg-[#161b22] px-4 py-2 text-xs text-[#8b949e]">
                  <svg
                    xmlns="http://www.w3.org/2000/svg"
                    width="14"
                    height="14"
                    viewBox="0 0 24 24"
                    fill="none"
                    stroke="currentColor"
                    strokeWidth="2"
                    strokeLinecap="round"
                    strokeLinejoin="round"
                    className="mr-2 shrink-0 text-[#58a6ff]"
                  >
                    <path d="M21 12V7H7a5 5 0 0 1 0-10h1" />
                    <path d="M3 12a9 9 0 0 0 15 6.7L22 16" />
                    <path d="M21 17v4h-4" />
                  </svg>
                  <span className="text-[#c9d1d9]">Compacting context</span>
                  <span className="ml-1 inline-block h-3 w-1.5 animate-pulse bg-[#58a6ff] align-middle" />
                </div>
              </div>
            )}
          </div>
        )}
      </div>

      {/* Plan bar (legacy parity — between messages and composer, at the bottom) */}
      <PlanBar plan={plan} />

      {/* Composer area */}
      <Composer
        onSubmit={handleSend}
        onStop={stopResponse}
        placeholder={
          voiceMode ? 'Voice mode is on — speak or tap the mic' : 'Type a message...'
        }
      />
    </main>
  );
}
