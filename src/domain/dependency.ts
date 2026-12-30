import type { Database, Milestone, Task, User } from './types';
import { daysOverdue } from './date';
import { canEditTasks, canViewProject } from './permissions';

export function wouldCreateCycle(db: Database, predecessorId: string, successorId: string): boolean {
  if (predecessorId === successorId) return true;
  const adjacency = new Map<string, string[]>();
  for (const d of db.dependencies) {
    const list = adjacency.get(d.predecessorId) ?? [];
    list.push(d.successorId);
    adjacency.set(d.predecessorId, list);
  }
  // 新增 pred -> succ；若从 succ 能走回 pred 则成环。
  const stack = [successorId];
  const seen = new Set<string>();
  while (stack.length) {
    const cur = stack.pop() as string;
    if (cur === predecessorId) return true;
    if (seen.has(cur)) continue;
    seen.add(cur);
    for (const next of adjacency.get(cur) ?? []) stack.push(next);
  }
  return false;
}

export function dependencyError(
  db: Database,
  actor: User,
  predecessorId: string,
  successorId: string,
): string | null {
  if (predecessorId === successorId) return '任务不能依赖自己';
  const pred = db.tasks.find((t) => t.id === predecessorId);
  const succ = db.tasks.find((t) => t.id === successorId);
  if (!pred || !succ) return '任务不存在';
  if (db.dependencies.some((d) => d.predecessorId === predecessorId && d.successorId === successorId)) {
    return '该依赖已存在';
  }
  if (!canEditTasks(db, actor, db.projects.find((p) => p.id === succ.projectId))) {
    return '没有编辑后继任务的权限';
  }
  if (pred.projectId && pred.projectId !== succ.projectId) {
    const predProject = db.projects.find((p) => p.id === pred.projectId);
    const succProject = db.projects.find((p) => p.id === succ.projectId);
    if (!predProject || !succProject || !canViewProject(db, actor, predProject) || !canViewProject(db, actor, succProject)) {
      return '跨项目依赖需要同时可见两个项目';
    }
  }
  if (wouldCreateCycle(db, predecessorId, successorId)) return '依赖会形成环';
  return null;
}

export interface ImpactInfo {
  delayDays: number;
  sources: string[];
}

/**
 * 从逾期未完成任务出发，沿后继边传播；遇到已完成/归档任务停止。
 * 返回受影响任务（不含逾期源任务本身）→ 最大延期天数与来源。
 */
export function computeDependencyImpact(db: Database, today: string): Map<string, ImpactInfo> {
  const byId = new Map(db.tasks.map((t) => [t.id, t]));
  const successors = new Map<string, string[]>();
  for (const d of db.dependencies) {
    const list = successors.get(d.predecessorId) ?? [];
    list.push(d.successorId);
    successors.set(d.predecessorId, list);
  }
  const delayed = db.tasks.filter(
    (t) => t.status === 'todo' && !!t.dueDate && t.dueDate < today,
  );
  const affected = new Map<string, ImpactInfo>();
  for (const source of delayed) {
    const sourceDays = daysOverdue(source.dueDate, today);
    const queue: Array<{ id: string; days: number; from: string }> = [];
    for (const succId of successors.get(source.id) ?? []) {
      queue.push({ id: succId, days: sourceDays, from: source.id });
    }
    const visited = new Set<string>();
    while (queue.length) {
      const cur = queue.shift() as { id: string; days: number; from: string };
      const task = byId.get(cur.id);
      if (!task) continue;
      if (task.status !== 'todo') continue; // 已完成/归档阻断该分支
      const key = `${cur.from}:${cur.id}:${cur.days}`;
      if (visited.has(key)) continue;
      visited.add(key);
      const prev = affected.get(task.id);
      if (!prev || cur.days > prev.delayDays) {
        affected.set(task.id, { delayDays: cur.days, sources: prev ? [...new Set([...prev.sources, cur.from])] : [cur.from] });
      } else if (!prev.sources.includes(cur.from)) {
        affected.set(task.id, { ...prev, sources: [...prev.sources, cur.from] });
      }
      for (const nextId of successors.get(task.id) ?? []) {
        queue.push({ id: nextId, days: cur.days, from: cur.from });
      }
    }
  }
  return affected;
}

export function impactSources(impact: ImpactInfo, tasks: Task[]): Task[] {
  return impact.sources
    .map((id) => tasks.find((t) => t.id === id))
    .filter((t): t is Task => !!t);
}

export function milestoneStatus(db: Database, milestone: Milestone, today: string): 'done' | 'risk' | 'planned' {
  const tasks = milestone.taskIds
    .map((id) => db.tasks.find((t) => t.id === id))
    .filter((t): t is Task => !!t);
  if (tasks.length === 0) return 'planned';
  if (tasks.every((t) => t.status === 'done')) return 'done';
  if (tasks.some((t) => t.status === 'todo' && !!t.dueDate && t.dueDate < today)) return 'risk';
  return 'planned';
}

export function milestoneStatusLabel(status: 'done' | 'risk' | 'planned'): string {
  return status === 'done' ? '已完成' : status === 'risk' ? '有风险' : '计划中';
}

export function affectedMilestoneIds(db: Database, today: string): Set<string> {
  const impact = computeDependencyImpact(db, today);
  const ids = new Set<string>();
  for (const taskId of impact.keys()) {
    const task = db.tasks.find((t) => t.id === taskId);
    if (task?.milestoneId) ids.add(task.milestoneId);
  }
  return ids;
}
