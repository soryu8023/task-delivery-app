import type { Database, Task, User, WorkloadPreview } from './types';

export function activeTasksForWorkload(tasks: Task[], projectIds?: Set<string>): Task[] {
  return tasks.filter((t) => {
    if (t.status !== 'todo') return false;
    if (!t.dueDate || t.estimateHours == null) return false;
    if (projectIds && t.projectId && !projectIds.has(t.projectId)) return false;
    return true;
  });
}

export function personalHours(
  db: Database,
  userId: string,
  date: string,
  projectIds?: Set<string>,
  excludeTaskId?: string,
): number {
  return db.tasks
    .filter(
      (t) =>
        t.id !== excludeTaskId &&
        t.assigneeId === userId &&
        t.status === 'todo' &&
        t.dueDate === date &&
        t.estimateHours != null &&
        (!projectIds || !t.projectId || projectIds.has(t.projectId)),
    )
    .reduce((sum, t) => sum + (t.estimateHours ?? 0), 0);
}

export function projectHours(
  db: Database,
  projectId: string,
  userId: string,
  date: string,
  excludeTaskId?: string,
): number {
  return db.tasks
    .filter(
      (t) =>
        t.id !== excludeTaskId &&
        t.assigneeId === userId &&
        t.status === 'todo' &&
        t.dueDate === date &&
        t.estimateHours != null &&
        t.projectId === projectId,
    )
    .reduce((sum, t) => sum + (t.estimateHours ?? 0), 0);
}

export interface WorkloadStatus {
  userId: string;
  date: string;
  personalHours: number;
  personalCapacity: number;
  personalOver: boolean;
  projectId?: string;
  projectName?: string;
  projectHours: number;
  projectCapacity: number;
  projectOver: boolean;
}

export function workloadFor(
  db: Database,
  userId: string,
  date: string,
  projectId?: string,
  visibleProjectIds?: Set<string>,
  excludeTaskId?: string,
): WorkloadStatus | null {
  const user = db.users.find((u) => u.id === userId);
  if (!user) return null;
  const project = projectId ? db.projects.find((p) => p.id === projectId) : undefined;
  const p = personalHours(db, userId, date, visibleProjectIds, excludeTaskId);
  const ph = projectId ? projectHours(db, projectId, userId, date, excludeTaskId) : 0;
  return {
    userId,
    date,
    personalHours: round1(p),
    personalCapacity: user.dailyCapacityHours,
    personalOver: p > user.dailyCapacityHours,
    projectId,
    projectName: project?.name,
    projectHours: round1(ph),
    projectCapacity: project?.dailyHoursPerMember ?? 0,
    projectOver: !!project && ph > project.dailyHoursPerMember,
  };
}

export function previewWorkload(
  db: Database,
  actor: User,
  assigneeId: string,
  date: string,
  projectId: string | undefined,
  visibleProjectIds: Set<string>,
  excludeTaskId?: string,
): WorkloadPreview | { visible: false } {
  const user = db.users.find((u) => u.id === assigneeId);
  if (!user) return { visible: false };
  const canSee = actor.id === assigneeId || actor.roles.includes('admin') || (projectId ? visibleProjectIds.has(projectId) : false);
  if (!canSee) return { visible: false };
  const status = workloadFor(db, assigneeId, date, projectId, visibleProjectIds, excludeTaskId);
  if (!status) return { visible: false };
  return { visible: true, ...status };
}

export function round1(n: number): number {
  return Math.round(n * 10) / 10;
}

export function formatHours(n: number): string {
  return `${round1(n).toFixed(1)}h`;
}

export function visibleProjectIdSet(db: Database, projectIds: string[]): Set<string> {
  return new Set(projectIds.filter((id) => db.projects.some((p) => p.id === id)));
}
