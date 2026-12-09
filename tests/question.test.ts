/**
 * Unit tests for the question service (ask_user tool, opencode-style).
 *
 * Run: npx ts-node tests/question.test.ts
 *
 * Covers the pending-request registry: normalization of model-supplied data,
 * ask → reply / reject lifecycle, broadcast events, session-scoped rejection
 * (stop / session delete) and the global reject-all.
 */

import {
  askQuestion,
  replyQuestion,
  rejectQuestion,
  rejectQuestionsForSession,
  rejectAllQuestions,
  listQuestions,
  pendingQuestionCount,
  normalizeQuestions,
  normalizeAnswers,
  setQuestionBroadcaster,
  QuestionRejectedError,
  type QuestionInfo,
} from '../src/server/question';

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

// ── Broadcast capture ─────────────────────────────────────────────────────────

const events: Array<{ type: string; data: any }> = [];
setQuestionBroadcaster((type, data) => {
  events.push({ type, data });
});

function lastEvent(type: string): any | undefined {
  return [...events].reverse().find((e) => e.type === type)?.data;
}

function reset(): void {
  events.length = 0;
  // Safety net: make sure nothing is left pending between cases.
  rejectAllQuestions('test reset');
  events.length = 0;
}

function oneQuestion(overrides: Partial<QuestionInfo> = {}): QuestionInfo {
  return {
    question: 'Which framework?',
    header: 'Framework',
    options: [
      { label: 'Next.js', description: 'React framework' },
      { label: 'Solid' },
    ],
    multiple: false,
    ...overrides,
  };
}

// ── normalizeQuestions ────────────────────────────────────────────────────────

async function main(): Promise<void> {
  section('normalizeQuestions: drops junk, enforces caps');

  check('non-array → []', normalizeQuestions('nope'), []);
  check('null → []', normalizeQuestions(null), []);
  check('empty question text dropped', normalizeQuestions([{ question: '   ', options: [{ label: 'a' }] }]), []);
  check('question without options dropped', normalizeQuestions([{ question: 'q?', options: [] }]), []);
  check('non-object entries skipped', normalizeQuestions([null, 42, { question: 'real?', options: [{ label: 'yes' }] }]).length, 1);

  const normalized = normalizeQuestions([
    { question: '  Pick one?  ', header: '  Choose  ', options: [{ label: '  A  ', description: '  first  ' }, { label: '' }, null], multiple: 'yes' },
  ]);
  check('question text trimmed', normalized[0].question, 'Pick one?');
  check('header trimmed', normalized[0].header, 'Choose');
  check('option label trimmed', normalized[0].options[0].label, 'A');
  check('empty option label dropped', normalized[0].options.length, 1);
  check('multiple coerced to boolean (non-true → false)', normalized[0].multiple, false);
  check('multiple true kept', normalizeQuestions([{ question: 'q?', options: [{ label: 'a' }], multiple: true }])[0].multiple, true);

  // Cap: max 4 questions, 12 options each.
  const manyQuestions = Array.from({ length: 10 }, (_, i) => ({ question: `q${i}?`, options: [{ label: 'a' }] }));
  check('question count capped at 4', normalizeQuestions(manyQuestions).length, 4);
  const manyOptions = [{ question: 'q?', options: Array.from({ length: 30 }, (_, i) => ({ label: `opt${i}` })) }];
  check('option count capped at 12', normalizeQuestions(manyOptions)[0].options.length, 12);

  // Length caps.
  const longQ = normalizeQuestions([{ question: 'x'.repeat(5000), options: [{ label: 'y'.repeat(500) }] }]);
  check('question text capped at 2000 chars', longQ[0].question.length, 2000);
  check('option label capped at 200 chars', longQ[0].options[0].label.length, 200);
  const longHeader = normalizeQuestions([{ question: 'q?', header: 'h'.repeat(100), options: [{ label: 'a' }] }]);
  check('header capped at 40 chars', longHeader[0].header!.length, 40);

  section('normalizeAnswers: coerces string or string[]');

  check('string → [string]', normalizeAnswers(['yes']), [['yes']]);
  check('string[] passes through', normalizeAnswers([['a', 'b']]), [['a', 'b']]);
  check('mixed shapes', normalizeAnswers(['single', ['multi', 42, '', 'ok']]), [['single'], ['multi', 'ok']]);
  check('non-array → []', normalizeAnswers(undefined), []);
  check('non-string entry → []', normalizeAnswers([42]), [[]]);

  // ── Registry lifecycle ─────────────────────────────────────────────────────

  section('ask → reply: promise resolves with answers, events broadcast');

  reset();
  const answersPromise = askQuestion({ sessionId: 'sess-1', questions: [oneQuestion()], toolCallId: 'tc-1' });
  check('pending count is 1', pendingQuestionCount(), 1);
  check('question:asked broadcast', lastEvent('question:asked')?.request.questions.length, 1);
  check('listQuestions includes pending request', listQuestions().length, 1);
  check('listQuestions filters by session', listQuestions('other').length, 0);

  const ok = replyQuestion(listQuestions()[0].id, [['Next.js']]);
  check('replyQuestion returns true for known id', ok, true);
  const resolved = await answersPromise;
  check('promise resolves with answers', resolved, [['Next.js']]);
  check('question:replied broadcast carries session', lastEvent('question:replied')?.sessionId, 'sess-1');
  check('pending count back to 0', pendingQuestionCount(), 0);
  check('reply for unknown id returns false', replyQuestion('q_does_not_exist', [['a']]), false);

  section('ask → reject: promise rejects with QuestionRejectedError');

  reset();
  const rejectPromise = askQuestion({ sessionId: 'sess-2', questions: [oneQuestion()] });
  const rejectedId = listQuestions()[0].id;
  check('rejectQuestion returns true', rejectQuestion(rejectedId, 'The user dismissed this question'), true);
  let caught: unknown = null;
  await rejectPromise.catch((err) => { caught = err; });
  check('rejection is QuestionRejectedError', caught instanceof QuestionRejectedError, true);
  check('rejection carries reason', (caught as Error).message, 'The user dismissed this question');
  check('question:rejected broadcast', lastEvent('question:rejected')?.requestId, rejectedId);
  check('reject for unknown id returns false', rejectQuestion('q_nope'), false);

  section('rejectQuestionsForSession: stop/session-delete unwinds that session only');

  reset();
  const p1 = askQuestion({ sessionId: 'sess-A', questions: [oneQuestion()] });
  const p2 = askQuestion({ sessionId: 'sess-B', questions: [oneQuestion()] });
  const [idA, idB] = listQuestions().map((q) => q.id);
  check('two sessions pending', pendingQuestionCount(), 2);

  const rejectedCount = rejectQuestionsForSession('sess-A', 'The action was stopped by the user');
  check('one rejected', rejectedCount, 1);
  check('other session untouched', pendingQuestionCount(), 1);
  check('remaining is sess-B', listQuestions()[0].id, idB);

  let caughtA: unknown = null;
  await p1.catch((err) => { caughtA = err; });
  check('sess-A promise rejected', caughtA instanceof QuestionRejectedError, true);
  rejectQuestionsForSession('sess-B', 'cleanup');
  await p2.catch(() => undefined);

  section('rejectAllQuestions: global stop rejects everything');

  reset();
  const pa = askQuestion({ sessionId: 's1', questions: [oneQuestion()] });
  const pb = askQuestion({ sessionId: 's2', questions: [oneQuestion()] });
  const pc = askQuestion({ sessionId: 's3', questions: [oneQuestion()] });
  check('three pending', pendingQuestionCount(), 3);
  check('all rejected', rejectAllQuestions('stopped'), 3);
  check('none pending', pendingQuestionCount(), 0);
  for (const p of [pa, pb, pc]) {
    const err = await p.catch((e) => e);
    check('promise rejected with reason', (err as Error).message, 'stopped');
  }

  // ── Done ───────────────────────────────────────────────────────────────────

  setQuestionBroadcaster(null);

  console.log(`\n${checks - failures}/${checks} checks passed`);
  if (failures > 0) {
    console.error(`${failures} FAILED`);
    process.exit(1);
  }
  console.log('all question checks passed');
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});