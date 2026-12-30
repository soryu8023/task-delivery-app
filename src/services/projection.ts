import type { Database, DependencyView, Task, User, VisibleData } from '../domain/types';
import { daysOverdue } from '../domain/date';
import { redactRiskReport } from '../domain/risk';
import {
  batchCapabilities,
  canViewBatch,
  canViewProject,
  canViewTask,
  isAdmin,
  projectCapabilities,
  visibleUserDirectory,
} from '../domain/permissions';

function dependencyViews(db: Database, visibleTasks: Task[], today: string): DependencyView[] {
  const visibleIds = new Set(visibleTasks.map((t) => t.id));
  const views: DependencyView[] = [];
  for (const d of db.dependencies) {
    const pred = db.tasks.find((t) => t.id === d.predecessorId);
    const succ = db.tasks.find((t) => t.id === d.successorId);
    if (!pred || !succ || !visibleIds.has(succ.id)) continue;
    const crossProject = !!pred.projectId && pred.projectId !== succ.projectId;
    if (visibleIds.has(pred.id)) {
      views.push({
        id: d.id,
        predecessorId: pred.id,
        successorId: succ.id,
        crossProject,
        hidden: false,
        delayed: pred.status === 'todo' && !!pred.dueDate && pred.dueDate < today,
        delayDays: daysOverdue(pred.dueDate, today),
      });
    } else {
      views.push({
        id: d.id,
        successorId: succ.id,
        crossProject,
        hidden: true,
        delayed: pred.status === 'todo' && !!pred.dueDate && pred.dueDate < today,
        delayDays: daysOverdue(pred.dueDate, today),
      });
    }
  }
  return views;
}

export function buildVisibleData(db: Database, actorId: string, today: string): VisibleData {
  const actor = db.users.find((u) => u.id === actorId) ?? db.users[0];
  const projects = db.projects.filter((p) => canViewProject(db, actor, p));
  const projectIds = new Set(projects.map((p) => p.id));
  const lists = db.lists.filter((l) => {
    if (l.scope === 'personal') return l.ownerId === actor.id || isAdmin(actor) && l.ownerId === actor.id;
    return !!l.projectId && projectIds.has(l.projectId);
  });
  const listIds = new Set(lists.map((l) => l.id));
  const tasks = db.tasks.filter((t) => listIds.has(t.listId) && canViewTask(db, actor, t));
  // “隐藏”只指原始库中仍存在、但当前身份无权查看的任务；真实删除的任务不在其中。
  // 报告过期判定必须区分两者：隐藏不参与投影比较，删除必须判为数据变化。
  const visibleTaskIds = new Set(tasks.map((t) => t.id));
  const hiddenTaskIds = db.tasks.filter((t) => !visibleTaskIds.has(t.id)).map((t) => t.id);
  const milestones = db.milestones.filter((m) => projectIds.has(m.projectId));
  const batches = db.batches.filter((b) => canViewBatch(db, actor, b));
  const batchIds = new Set(batches.map((b) => b.id));
  const candidates = db.candidates.filter((c) => batchIds.has(c.batchId));
  const evidence = db.evidence.filter((e) => batchIds.has(e.batchId));
  const approvals = db.approvals.filter((a) => batchIds.has(a.batchId));
  const reports = db.reports
    .filter((r) => batchIds.has(r.batchId))
    .map((r) => redactRiskReport(db, r, actor));
  const savedViews = db.savedViews.filter((v) => v.userId === actor.id);
  const users = visibleUserDirectory(db, actor);
  const projectCaps = Object.fromEntries(
    projects.map((p) => [p.id, projectCapabilities(db, actor, p)]),
  );
  const batchCaps = Object.fromEntries(batches.map((b) => [b.id, batchCapabilities(db, actor, b)]));
  const visible: VisibleData = {
    actor,
    users,
    projects,
    lists,
    tasks,
    hiddenTaskIds,
    dependencies: [...dependencyViews(db, tasks, today), ...(db.hiddenDependencies ?? [])],
    milestones,
    batches,
    candidates,
    evidence,
    approvals,
    reports,
    savedViews,
    projectCaps,
    batchCaps,
  };
  // 隐藏任务 ID 只用于本地 reportStatus 区分“隐藏/删除”，不进入查看者数据的 JSON 序列化，
  // 避免把无权查看的任务 ID 泄露给客户端或截图/下载导出。
  Object.defineProperty(visible, 'hiddenTaskIds', {
    value: hiddenTaskIds,
    enumerable: false,
    writable: false,
  });
  return visible;
}

export function visibleProjectIdSet(visible: VisibleData): Set<string> {
  return new Set(visible.projects.map((p) => p.id));
}

export function canSeeUser(visible: VisibleData, user: User): boolean {
  return visible.users.some((u) => u.id === user.id);
}

/** 将当前身份可见数据包装为领域函数可用的作用域数据库（不含无权数据）。 */
export function asDatabase(visible: VisibleData): Database {
  const db: Database = {
    meta: { schemaVersion: 1, seedVersion: 1, revision: 0, createdAt: '', updatedAt: '' },
    users: visible.users,
    projects: visible.projects,
    lists: visible.lists,
    tasks: visible.tasks,
    dependencies: visible.dependencies
      .filter((d) => d.predecessorId)
      .map((d) => ({
        id: d.id,
        predecessorId: d.predecessorId as string,
        successorId: d.successorId,
        createdBy: visible.actor.id,
        createdAt: '',
      })),
    milestones: visible.milestones,
    batches: visible.batches,
    candidates: visible.candidates,
    evidence: visible.evidence,
    approvals: visible.approvals,
    reports: visible.reports,
    savedViews: visible.savedViews,
    idempotency: [],
    hiddenTaskIds: visible.hiddenTaskIds,
  };
  Object.defineProperty(db, 'hiddenTaskIds', {
    value: visible.hiddenTaskIds,
    enumerable: false,
    writable: false,
  });
  return db;
}
