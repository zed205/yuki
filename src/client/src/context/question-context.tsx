'use client';

/**
 * QuestionProvider — client half of the `ask_user` tool (opencode-style).
 *
 * Tracks pending question requests pushed by the server (`question:asked`,
 * `question:list`, `question:replied`, `question:rejected`) and renders the
 * AskQuestionModal for the oldest one. Answers are sent back with
 * `question:reply`; dismissing sends `question:reject`.
 *
 * The server pushes every question event to ALL connected clients, so the
 * modal can be answered from any window and all windows stay in sync. A
 * `question:list` snapshot is re-requested on mount/reconnect so a page
 * reload never loses a pending question.
 */

import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react';
import { useWebSocket } from '@/context/websocket-context';
import { useSession } from '@/context/session-context';
import { useToaster } from '@/components/toast/toaster-provider';
import { AskQuestionModal } from '@/components/modals/ask-question-modal';
import type { QuestionListEvent, QuestionRepliedEvent, QuestionRejectedEvent, QuestionAskedEvent, QuestionErrorEvent, QuestionRequest } from '@/lib/types';

interface QuestionContextValue {
  /** Pending questions awaiting an answer, oldest first. */
  pendingQuestions: QuestionRequest[];
  /** Answer a request: one array of selected labels per question, in order. */
  answerQuestion: (requestId: string, answers: string[][]) => void;
  /** Dismiss a request (the agent's tool call gets an error result). */
  dismissQuestion: (requestId: string) => void;
}

const QuestionContext = createContext<QuestionContextValue | null>(null);

export function QuestionProvider({ children }: { children: ReactNode }) {
  const { send, isConnected, messageRouter } = useWebSocket();
  const { sessions, currentSessionId } = useSession();
  const { showInfo } = useToaster();

  const [pending, setPending] = useState<QuestionRequest[]>([]);

  // Keep latest values available inside stable WS handlers without
  // re-subscribing on every render.
  const currentSessionRef = useRef<string | null>(currentSessionId);
  useEffect(() => {
    currentSessionRef.current = currentSessionId;
  }, [currentSessionId]);

  const sessionsRef = useRef(sessions);
  useEffect(() => {
    sessionsRef.current = sessions;
  }, [sessions]);

  const addPending = useCallback((request: QuestionRequest) => {
    setPending((prev) => {
      if (prev.some((q) => q.id === request.id)) return prev;
      return [...prev, request].sort((a, b) => a.createdAt - b.createdAt);
    });
  }, []);

  const removePending = useCallback((requestId: string) => {
    setPending((prev) => prev.filter((q) => q.id !== requestId));
  }, []);

  // ── WS handlers ────────────────────────────────────────────────────────────

  useEffect(() => {
    const offs: Array<() => void> = [];

    offs.push(
      messageRouter.on('question:asked', (data) => {
        const { request } = (data as QuestionAskedEvent['data']) ?? {};
        if (!request?.id) return;
        addPending(request);
        // Nudge the user when the question belongs to a different session
        // than the one they're viewing (the modal still opens everywhere).
        if (request.sessionId !== currentSessionRef.current) {
          const title =
            sessionsRef.current.find((s) => s.id === request.sessionId)?.title ||
            'another session';
          showInfo(`Yuki has a question for "${title}"`);
        }
      }),
    );

    offs.push(
      messageRouter.on('question:list', (data) => {
        const questions = (data as QuestionListEvent['data'])?.questions;
        if (!Array.isArray(questions)) return;
        setPending([...questions].sort((a, b) => a.createdAt - b.createdAt));
      }),
    );

    offs.push(
      messageRouter.on('question:replied', (data) => {
        const requestId = (data as QuestionRepliedEvent['data'])?.requestId;
        if (requestId) removePending(requestId);
      }),
    );

    offs.push(
      messageRouter.on('question:rejected', (data) => {
        const requestId = (data as QuestionRejectedEvent['data'])?.requestId;
        if (requestId) removePending(requestId);
      }),
    );

    offs.push(
      messageRouter.on('question:error', (data) => {
        const payload = (data as QuestionErrorEvent['data'])?.message;
        if (payload) console.warn('[question]', payload);
      }),
    );

    return () => {
      offs.forEach((off) => off());
    };
  }, [messageRouter, addPending, removePending, showInfo]);

  // ── Re-sync on mount & reconnect (covers page reload / dropped socket) ────

  useEffect(() => {
    if (isConnected) send('question:list');
  }, [isConnected, send]);

  // ── Actions ────────────────────────────────────────────────────────────────

  const answerQuestion = useCallback(
    (requestId: string, answers: string[][]) => {
      const ok = send('question:reply', { requestId, answers });
      if (ok) {
        // Optimistic: the broadcast removal is idempotent; if the server
        // rejects the id it simply means another window answered first.
        removePending(requestId);
      }
    },
    [send, removePending],
  );

  const dismissQuestion = useCallback(
    (requestId: string) => {
      const ok = send('question:reject', { requestId });
      if (ok) removePending(requestId);
    },
    [send, removePending],
  );

  // ── Render: modal for the oldest pending question ──────────────────────────

  const current = pending[0] ?? null;
  const sessionLabel = useMemo(() => {
    if (!current || current.sessionId === currentSessionId) return undefined;
    return sessions.find((s) => s.id === current.sessionId)?.title;
  }, [current, currentSessionId, sessions]);

  const value = useMemo<QuestionContextValue>(
    () => ({ pendingQuestions: pending, answerQuestion, dismissQuestion }),
    [pending, answerQuestion, dismissQuestion],
  );

  return (
    <QuestionContext.Provider value={value}>
      {children}
      {current && (
        <AskQuestionModal
          key={current.id}
          request={current}
          sessionLabel={sessionLabel}
          onAnswer={answerQuestion}
          onDismiss={dismissQuestion}
        />
      )}
    </QuestionContext.Provider>
  );
}

export function useQuestion(): QuestionContextValue {
  const ctx = useContext(QuestionContext);
  if (!ctx) {
    throw new Error('useQuestion must be used within a QuestionProvider');
  }
  return ctx;
}