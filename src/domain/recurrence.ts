import type { Recurrence, Task } from './types';
import { addDays, diffDays } from './date';

export function recurrenceStep(recurrence: Recurrence): number {
  if (recurrence === 'daily') return 1;
  if (recurrence === 'weekly') return 7;
  return 0;
}

/** 以当前截止日为基准步进，直到严格晚于今天。 */
export function computeNextDue(dueDate: string, recurrence: Recurrence, today: string): string | null {
  const step = recurrenceStep(recurrence);
  if (step === 0) return null;
  let next = addDays(dueDate, step);
  let guard = 0;
  while (next <= today && guard < 10_000) {
    next = addDays(next, step);
    guard += 1;
  }
  return next;
}

/**
 * 生成重复任务下一期；不继承依赖与交付批次（调用方只复制任务字段）。
 * recurrenceGenerated 为 true 时返回 null，保证幂等。
 */
export function buildNextRecurrence(
  task: Task,
  today: string,
  now: string,
  id: string,
): Task | null {
  if (task.recurrence === 'none' || !task.dueDate) return null;
  if (task.recurrenceGenerated) return null;
  const nextDue = computeNextDue(task.dueDate, task.recurrence, today);
  if (!nextDue) return null;
  const commitmentOffset = task.commitmentDate ? diffDays(task.dueDate, task.commitmentDate) : null;
  const next: Task = {
    id,
    title: task.title,
    description: task.description,
    listId: task.listId,
    projectId: task.projectId,
    milestoneId: task.milestoneId,
    assigneeId: task.assigneeId,
    creatorId: task.creatorId,
    dueDate: nextDue,
    commitmentDate: commitmentOffset === null ? undefined : addDays(nextDue, commitmentOffset),
    priority: task.priority,
    tags: [...task.tags],
    estimateHours: task.estimateHours,
    status: 'todo',
    recurrence: task.recurrence,
    seriesId: task.seriesId ?? task.id,
    recurrenceGenerated: false,
    createdAt: now,
    updatedAt: now,
  };
  return next;
}
