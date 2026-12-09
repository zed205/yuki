'use client';

/**
 * AskQuestionModal — presents one pending `ask_user` request (opencode-style).
 *
 * Each question shows its header chip, the question text, clickable option
 * cards (single- or multi-select), and a free-text "custom answer" field.
 * Typing a custom answer clears the option selection for that question (and
 * vice-versa). Submit stays disabled until every question has an answer.
 *
 * Dismissing (Esc / outside click / Dismiss button) rejects the request —
 * the agent's blocked tool call receives an error result, same as opencode's
 * "The user dismissed this question".
 */

import { useMemo, useState } from 'react';
import { Check } from 'lucide-react';
import {
  Dialog,
  DialogContent,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@/components/ui/dialog';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Input } from '@/components/ui/input';
import { ScrollArea } from '@/components/ui/scroll-area';
import { cn } from '@/lib/utils';
import type { QuestionInfo, QuestionRequest } from '@/lib/types';

export interface AskQuestionModalProps {
  request: QuestionRequest;
  /** Human label for the session the question belongs to (optional). */
  sessionLabel?: string;
  /**
   * Called with one array of selected labels per question, in question order.
   * Custom free-text answers are sent as a single-element array.
   */
  onAnswer: (requestId: string, answers: string[][]) => void;
  /** Called when the user dismisses the modal (rejects the request). */
  onDismiss: (requestId: string) => void;
}

/** Per-question local answer state. */
interface QuestionState {
  /** Labels of the selected options. */
  selected: string[];
  /** Free-text custom answer (mutually exclusive with option selection). */
  custom: string;
}

function initialState(questions: QuestionInfo[]): QuestionState[] {
  return questions.map(() => ({ selected: [], custom: '' }));
}

function isAnswered(s: QuestionState): boolean {
  return s.selected.length > 0 || s.custom.trim().length > 0;
}

export function AskQuestionModal({
  request,
  sessionLabel,
  onAnswer,
  onDismiss,
}: AskQuestionModalProps) {
  const questions = request.questions;
  const [states, setStates] = useState<QuestionState[]>(() => initialState(questions));

  // The provider keys this component by request.id, so states always start
  // fresh per request — but guard anyway for safety.
  const questionCount = questions.length;
  const answeredCount = useMemo(
    () => states.filter(isAnswered).length,
    [states],
  );
  const allAnswered = answeredCount === questionCount && questionCount > 0;

  const toggleOption = (qi: number, label: string) => {
    setStates((prev) =>
      prev.map((s, i) => {
        if (i !== qi) return s;
        const multiple = questions[qi].multiple;
        if (multiple) {
          const selected = s.selected.includes(label)
            ? s.selected.filter((l) => l !== label)
            : [...s.selected, label];
          return { ...s, selected };
        }
        // Single select: clicking the active option clears it, otherwise
        // replace. Typing custom text already cleared the selection.
        const selected = s.selected[0] === label ? [] : [label];
        return { ...s, selected };
      }),
    );
  };

  const setCustom = (qi: number, value: string) => {
    setStates((prev) =>
      prev.map((s, i) => (i === qi ? { ...s, custom: value, selected: [] } : s)),
    );
  };

  const submit = () => {
    if (!allAnswered) return;
    const answers: string[][] = states.map((s) =>
      s.custom.trim() ? [s.custom.trim()] : [...s.selected],
    );
    onAnswer(request.id, answers);
  };

  return (
    <Dialog
      open
      // Esc / outside click / X = dismiss → the agent gets an error result.
      onOpenChange={(open) => {
        if (!open) onDismiss(request.id);
      }}
    >
      <DialogContent className="max-w-lg">
        <DialogHeader>
          <DialogTitle className="flex items-center gap-2">
            <span>
              {questionCount > 1
                ? `${questionCount} Questions`
                : 'Question'}
            </span>
            {sessionLabel && (
              <Badge variant="outline" className="font-normal text-muted-foreground">
                {sessionLabel}
              </Badge>
            )}
            {questionCount > 1 && (
              <span className="ml-auto text-xs font-normal text-muted-foreground">
                {answeredCount}/{questionCount} answered
              </span>
            )}
          </DialogTitle>
        </DialogHeader>

        <ScrollArea className="max-h-[55vh] pr-3">
          <div className="flex flex-col gap-5">
            {questions.map((q, qi) => {
              const state = states[qi] ?? { selected: [], custom: '' };
              return (
                <div key={qi} className="flex flex-col gap-2.5">
                  <div className="flex items-start gap-2">
                    {q.header && (
                      <Badge variant="secondary" className="mt-0.5 shrink-0">
                        {q.header}
                      </Badge>
                    )}
                    <p className="text-sm font-medium leading-relaxed">
                      {q.question}
                      {q.multiple && (
                        <span className="ml-2 text-xs font-normal text-muted-foreground">
                          (select all that apply)
                        </span>
                      )}
                    </p>
                  </div>

                  <div className="flex flex-col gap-1.5">
                    {q.options.map((opt) => {
                      const isSelected = state.selected.includes(opt.label);
                      return (
                        <button
                          key={opt.label}
                          type="button"
                          onClick={() => toggleOption(qi, opt.label)}
                          className={cn(
                            'flex w-full items-start gap-2.5 rounded-md border px-3 py-2 text-left transition-colors',
                            'hover:bg-accent hover:accent-foreground',
                            isSelected
                              ? 'border-primary bg-accent/60'
                              : 'border-border bg-transparent',
                          )}
                        >
                          <span
                            className={cn(
                              'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center border',
                              q.multiple ? 'rounded-[4px]' : 'rounded-full',
                              isSelected
                                ? 'border-primary bg-primary text-primary-foreground'
                                : 'border-muted-foreground/40',
                            )}
                          >
                            {isSelected && <Check className="h-3 w-3" strokeWidth={3} />}
                          </span>
                          <span className="flex min-w-0 flex-col">
                            <span className="break-words text-sm">{opt.label}</span>
                            {opt.description && (
                              <span className="break-words text-xs text-muted-foreground">
                                {opt.description}
                              </span>
                            )}
                          </span>
                        </button>
                      );
                    })}
                  </div>

                  <Input
                    value={state.custom}
                    onChange={(e) => setCustom(qi, e.target.value)}
                    placeholder="Or type your own answer…"
                    className="h-9 text-sm"
                  />
                </div>
              );
            })}
          </div>
        </ScrollArea>

        <DialogFooter>
          <Button variant="ghost" onClick={() => onDismiss(request.id)}>
            Dismiss
          </Button>
          <Button disabled={!allAnswered} onClick={submit}>
            Submit
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}