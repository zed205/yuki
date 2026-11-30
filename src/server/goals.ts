/**
 * Goal planning module — high-level goal management that works alongside
 * YukiWeb's existing plan system (plan_create/plan_update).
 *
 * Inspired by pi-goal-x (pi-goal-x) which provides conversational goal
 * planning with persistent progress tracking, task trees with verification
 * contracts, and an independent completion auditor.
 *
 * This module provides a single `goal_planning` tool that the model uses to:
 *  - Create goals with objectives + optional task trees
 *  - Set/modify task hierarchies for active goals
 *  - Update individual task progress (start/complete/skipped/pending)
 *  - Update goal lifecycle status (complete/blocked/paused)
 *  - Remove completed plans and goals
 */

import * as fs from 'fs';
import path from 'path';
import type Database from 'better-sqlite3';
import { getDb } from '../db';
import { plansDir, goalPlansDir } from './paths';
import type { PlanStep } from '../shared/types';

// ── Types ────────────────────────────────────────────────────────────────

type GoalAction =
  | 'create'
  | 'update_task'
  | 'set_tasks'
  | 'complete'
  | 'block'
  | 'pause'
  | 'remove'
  | 'get';

export type TaskStatus = 'pending' | 'in_progress' | 'completed' | 'skipped';

export interface GoalTask {
  id: string;
  title: string;
  status: TaskStatus;
  evidence?: string;
  verification_contract?: string;
}

export interface GoalState {
  sessionId: string;
  objective: string;
  status: 'active' | 'paused' | 'blocked' | 'complete';
  tasks?: GoalTask[];
  updatedAt: number;
  completedAt?: number;
}

// ── File / DB helpers ────────────────────────────────────────────────────

function ensureGoalDir(): void {
  if (!fs.existsSync(goalPlansDir)) {
    fs.mkdirSync(goalPlansDir, { recursive: true });
  }
}

function goalFilePath(sessionId: string): string {
  return path.join(goalPlansDir, `${sessionId}.goal.json`);
}

function readGoalFile(sessionId: string): GoalState | null {
  try {
    const fp = goalFilePath(sessionId);
    if (!fs.existsSync(fp)) return null;
    return JSON.parse(fs.readFileSync(fp, 'utf-8')) as GoalState;
  } catch {
    return null;
  }
}

function writeGoalFile(sessionId: string, state: GoalState): void {
  ensureGoalDir();
  fs.writeFileSync(goalFilePath(sessionId), JSON.stringify(state, null, 2));
}

// ── Sync helpers (goal ↔ plan) ───────────────────────────────────────────

import { planCreate as internalPlanCreate, planUpdate as internalPlanUpdate, planGet as internalPlanGet } from './plan';

function goalToPlanSteps(tasks: GoalTask[]): PlanStep[] {
  return tasks.map((t, i) => ({
    id: String(i),
    description: `[${t.status === 'completed' ? '✓' : t.status === 'in_progress' ? '→' : ''}${t.status === 'skipped' ? '✗' : ''}] ${t.title}`,
    status: t.status as PlanStep['status'],
  }));
}

function syncGoalToPlan(sessionId: string, goalState: GoalState): void {
  const steps = goalState.tasks ? goalToPlanSteps(goalState.tasks) : [];
  internalPlanCreate(sessionId, goalState.objective, steps.map(s => s.description));
  // Update any existing plan entries with correct statuses
  const existing = internalPlanGet(sessionId);
  if (existing && goalState.tasks) {
    for (let i = 0; i < Math.min(existing.steps.length, goalState.tasks.length); i++) {
      const ts = goalState.tasks[i].status;
      internalPlanUpdate(sessionId, i, ts === 'completed' ? 'completed' : (ts as PlanStep['status']) === 'in_progress' || ts === 'pending' ? 'in_progress' : ts === 'skipped' ? 'cancelled' : 'pending');
    }
  }
}

// ── Action handlers ─────────────────────────────────────────────────────

/** Create a new goal with optional task list */
export function createGoal(
  sessionId: string,
  objective: string,
  tasks?: { id?: string; title: string; verification_contract?: string }[],
): GoalState | null {
  const now = Date.now();
  const goalsState: GoalState = {
    sessionId,
    objective,
    status: 'active',
    updatedAt: now,
    tasks: tasks?.map((t, i) => ({
      id: t.id || `task_${i}`,
      title: t.title,
      status: 'pending' as TaskStatus,
      evidence: undefined,
      verification_contract: t.verification_contract,
    })),
  };
  writeGoalFile(sessionId, goalsState);
  syncGoalToPlan(sessionId, goalsState);
  return goalsState;
}

/** Get the current goal for a session */
export function getGoal(sessionId: string): GoalState | null {
  const goal = readGoalFile(sessionId);
  if (!goal) return null;

  // Also include plan info if goal exists but has no tasks (legacy case)
  const plan = internalPlanGet(sessionId);
  if (!goal.tasks && plan) {
    goal.tasks = plan.steps.map((s, i) => ({
      id: s.id || `task_${i}`,
      title: s.description.replace(/^\[.?\]\s*/, ''), // strip checkbox prefix
      status: (s.status === 'completed' ? 'completed' : s.status === 'in_progress' ? 'in_progress' : 'pending') as TaskStatus,
    }));
  }

  return goal;
}

/** Update individual task progress within a goal */
export function updateGoalTask(
  sessionId: string,
  taskId: string,
  action: 'start' | 'complete' | 'skip' | 'reopen',
  evidence?: string,
  reason?: string,
): { ok: boolean; message: string } {
  const goal = readGoalFile(sessionId);
  if (!goal) return { ok: false, message: 'No active goal. Call goal_planning(action="create") first.' };

  const task = goal.tasks?.find(t => t.id === taskId);
  if (!task) return { ok: false, message: `Task "${taskId}" not found in current goal.` };

  // Validate transitions
  switch (action) {
    case 'start':
      if (task.status !== 'pending') return { ok: false, message: `Task "${taskId}" is ${task.status}, not pending.` };
      break;
    case 'complete':
      if (task.status === 'completed') return { ok: false, message: `Task "${taskId}" is already complete.` };
      if (task.status === 'skipped' && !reason) return { ok: false, message: `Skip a reopened task first, or provide reason to skip from current status.` };
      break;
    case 'skip':
      if (!reason) return { ok: false, message: 'action="skip" requires reason.' };
      break;
    case 'reopen':
      if (task.status !== 'skipped') return { ok: false, message: `Only skipped tasks can be reopened.` };
      break;
  }

  // Apply update
  switch (action) {
    case 'start': task.status = 'in_progress'; break;
    case 'complete':
      task.status = 'completed';
      task.evidence = evidence || undefined;
      break;
    case 'skip': task.status = 'skipped'; break;
    case 'reopen': task.status = 'pending'; break;
  }

  goal.updatedAt = Date.now();
  writeGoalFile(sessionId, goal);
  syncGoalToPlan(sessionId, goal);
  return { ok: true, message: `Task "${taskId}" updated to ${task.status}.` };
}

/** Set/restructure entire task tree for an active goal */
export function setGoalTasks(
  sessionId: string,
  tasks: { id?: string; title: string; verification_contract?: string }[],
): GoalState | null {
  const goal = readGoalFile(sessionId);
  if (!goal) return null;

  goal.tasks = tasks.map((t, i) => ({
    id: t.id || `task_${i}`,
    title: t.title,
    status: 'pending' as TaskStatus,
    evidence: undefined,
    verification_contract: t.verification_contract,
  }));
  goal.updatedAt = Date.now();
  writeGoalFile(sessionId, goal);
  syncGoalToPlan(sessionId, goal);
  return goal;
}

/** Complete the current goal (mark all remaining tasks complete) */
export function completeGoal(
  sessionId: string,
  completionSummary?: string,
): { ok: boolean; message: string } {
  const goal = readGoalFile(sessionId);
  if (!goal) return { ok: false, message: 'No active goal.' };

  if (completionSummary) {
    // Append summary to objective as verification evidence
    goal.objective = `${goal.objective}\n\n[Completion summary: ${completionSummary}]`;
  }

  // Complete all remaining tasks
  const now = Date.now();
  goal.tasks?.forEach(t => {
    if (t.status !== 'completed') t.status = 'completed';
  });
  goal.status = 'complete' as any;
  goal.completedAt = now;
  goal.updatedAt = now;

  writeGoalFile(sessionId, goal);
  syncGoalToPlan(sessionId, goal);
  return { ok: true, message: `Goal "${goal.objective.slice(0, 80)}..." completed.` };
}

/** Block the current goal */
export function blockGoal(sessionId: string, reason: string): GoalState | null {
  const goal = readGoalFile(sessionId);
  if (!goal) return null;
  goal.status = 'blocked';
  goal.objective = `${goal.objective}\n\n[Blocked: ${reason}]`;
  goal.updatedAt = Date.now();
  writeGoalFile(sessionId, goal);
  syncGoalToPlan(sessionId, goal);
  return goal;
}

/** Pause the current goal */
export function pauseGoal(sessionId: string, reason: string): GoalState | null {
  const goal = readGoalFile(sessionId);
  if (!goal) return null;
  goal.status = 'paused';
  goal.objective = `${goal.objective}\n\n[Paused: ${reason}]`;
  goal.updatedAt = Date.now();
  writeGoalFile(sessionId, goal);
  syncGoalToPlan(sessionId, goal);
  return goal;
}

/** Remove a completed goal */
export function removeGoal(sessionId: string): boolean {
  const fp = goalFilePath(sessionId);
  if (fs.existsSync(fp)) fs.unlinkSync(fp);
  // Also reset the plan
  try {
    const db: Database.Database = getDb();
    db.prepare('DELETE FROM plans WHERE session_id = ?').run(sessionId);
  } catch { /* ignore */ }
  return true;
}

/** Update goal status (unpause/resume) */
export function updateGoalStatus(
  sessionId: string,
  action: 'resume' | 'block' | 'pause',
  reason?: string,
): GoalState | null {
  const goal = readGoalFile(sessionId);
  if (!goal) return null;

  switch (action) {
    case 'resume':
      goal.status = 'active';
      break;
    case 'block':
      if (!reason) return null as any;
      return blockGoal(sessionId, reason);
    case 'pause':
      if (!reason) return null as any;
      return pauseGoal(sessionId, reason);
  }
  goal.updatedAt = Date.now();
  writeGoalFile(sessionId, goal);
  syncGoalToPlan(sessionId, goal);
  return goal;
}

/** Format goal state for tool result display */
export function formatGoalSummary(goal: GoalState): string {
  if (!goal) return 'No active goal in this session.';

  const statusIcon = goal.status === 'active' ? '●' : goal.status === 'paused' ? '◐' : goal.status === 'blocked' ? '■' : '✓';
  const lines: string[] = [
    `Goal ${statusIcon} ${goal.objective.replace(/\n.*$/, '').slice(0, 120)}...`,
    '',
    `Status: ${goal.status}`,
  ];

  if (goal.tasks?.length) {
    const completed = goal.tasks.filter(t => t.status === 'completed').length;
    const inProgress = goal.tasks.filter(t => t.status === 'in_progress').length;
    lines.push(`Tasks: ${goal.tasks.length} total, ${completed} done${inProgress > 0 ? `, ${inProgress} in progress` : ''}`);

    // Show current in-progress task
    const currentTask = goal.tasks.find(t => t.status === 'in_progress');
    if (currentTask) {
      lines.push(`Current: ${currentTask.title}${currentTask.evidence ? ` — evidence: ${currentTask.evidence.slice(0, 80)}...` : ''}`);
    }

    // Show pending tasks summary
    const pending = goal.tasks.filter(t => t.status === 'pending');
    if (pending.length > 0) {
      lines.push(`Remaining:`);
      for (const t of pending.slice(0, 5)) {
        lines.push(`  - ${t.title}${t.verification_contract ? ` [needs evidence]` : ''}`);
      }
      if (pending.length > 5) {
        lines.push(`  ... and ${pending.length - 5} more`);
      }
    }

    // Show skipped tasks
    const skipped = goal.tasks.filter(t => t.status === 'skipped');
    if (skipped.length > 0) {
      for (const t of skipped.slice(0, 3)) {
        lines.push(`  ✗ ${t.title}`);
      }
    }
  } else if (!goal.tasks && goal.completedAt) {
    lines.push('Completed.');
  }

  return lines.join('\n');
}
