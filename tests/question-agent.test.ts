/**
 * Integration tests for the ask_user tool dispatch in agent.ts.
 *
 * Run: npx ts-node tests/question-agent.test.ts
 *
 * Exercises the real executeToolInner path (no LLM needed — ask_user only
 * touches the question registry): blocking behavior, the opencode answer
 * format, the no-session guard, invalid-input errors, and stop() unwinding
 * a blocked question.
 */

import { Agent } from '../src/server/agent';
import {
  listQuestions,
  replyQuestion,
  setQuestionBroadcaster,
  QuestionRejectedError,
  type QuestionInfo,
} from '../src/server/question';
import type { ToolCall } from '../src/shared/types';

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

function section(name: string): void {
  console.log(`\n${name}`);
}

const events: Array<{ type: string; data: any }> = [];
setQuestionBroadcaster((type, data) => {
  events.push({ type, data });
});

const questions: QuestionInfo[] = [
  {
    question: 'Which framework should I use?',
    header: 'Framework',
    options: [{ label: 'Next.js (Recommended)', description: 'React full-stack' }, { label: 'Solid' }],
    multiple: false,
  },
  {
    question: 'Which databases do you want support for?',
    options: [{ label: 'SQLite' }, { label: 'Postgres' }, { label: 'MySQL' }],
    multiple: true,
  },
];

function askUserCall(params: unknown): ToolCall {
  return { id: 'tc_test_1', name: 'ask_user', parameters: params as Record<string, unknown>, status: 'pending' };
}

async function main(): Promise<void> {
  const agent = new Agent();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const exec = (agent as any).executeToolInner.bind(agent) as (
    toolCall: ToolCall,
    sessionId?: string,
  ) => Promise<string>;

  section('happy path: blocks, then returns the opencode answer format');

  const blocked = exec(askUserCall({ questions }), 'sess-e2e');
  // The call must still be pending while nobody answers.
  await new Promise((r) => setTimeout(r, 50));
  check('question is pending while blocked', listQuestions('sess-e2e').length, 1);
  check('question:asked broadcast', events.some((e) => e.type === 'question:asked'), true);

  const pendingId = listQuestions('sess-e2e')[0].id;
  replyQuestion(pendingId, [['Next.js (Recommended)'], ['SQLite', 'MySQL']]);

  const result = await blocked;
  check(
    'result matches opencode format',
    result,
    'User has answered your questions: "Which framework should I use?"="Next.js (Recommended)", ' +
      '"Which databases do you want support for?"="SQLite, MySQL". ' +
      "You can now continue with the user's answers in mind.",
  );
  check('pending cleared after reply', listQuestions('sess-e2e').length, 0);
  check('question:replied broadcast', events.some((e) => e.type === 'question:replied'), true);

  section('dismiss: the blocked call rejects with QuestionRejectedError');

  const blocked2 = exec(askUserCall({ questions }), 'sess-e2e');
  await new Promise((r) => setTimeout(r, 50));
  const { rejectQuestion } = await import('../src/server/question');
  rejectQuestion(listQuestions('sess-e2e')[0].id);
  let caught: unknown = null;
  await blocked2.catch((e) => { caught = e; });
  check('rejects with QuestionRejectedError', caught instanceof QuestionRejectedError, true);
  check('question:rejected broadcast', events.some((e) => e.type === 'question:rejected'), true);

  section('guards');

  const noSession = await exec(askUserCall({ questions }), undefined);
  check('no sessionId → informative error', noSession.includes('only available inside a chat session'), true);
  check('no pending question created', listQuestions().length, 0);

  const badShape = await exec(askUserCall({ questions: 'not-an-array' }), 'sess-e2e');
  check('invalid questions → shape error', badShape.includes('at least one question'), true);

  const emptyOptions = await exec(askUserCall({ questions: [{ question: 'q?', options: [] }] }), 'sess-e2e');
  check('question without options → shape error', emptyOptions.includes('at least one question'), true);

  section('stop() unwinds a blocked question ("stop means stop everything")');

  const blocked3 = exec(askUserCall({ questions }), 'sess-e2e');
  await new Promise((r) => setTimeout(r, 50));
  check('pending before stop', listQuestions('sess-e2e').length, 1);
  agent.stop();
  let caught3: unknown = null;
  await blocked3.catch((e) => { caught3 = e; });
  check('blocked call rejected on stop', caught3 instanceof QuestionRejectedError, true);
  check('stop reason propagated', (caught3 as Error).message, 'The action was stopped by the user');
  check('nothing pending after stop', listQuestions().length, 0);

  // ── Done ───────────────────────────────────────────────────────────────────

  setQuestionBroadcaster(null);

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures > 0) {
    console.error(`${failures} FAILED`);
    process.exit(1);
  }
  console.log('all question-agent checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});