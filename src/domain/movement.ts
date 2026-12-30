import type { Database, Task, TaskList, User } from './types';
import { canEditList, canEditTask, isAdmin, isProjectMember } from './permissions';
import { ServiceError } from './errors';

export interface MoveViolation {
  taskId: string;
  taskTitle: string;
  reason: string;
}

export interface MoveValidation {
  ok: boolean;
  violations: MoveViolation[];
  targetProjectId?: string;
  clearsMilestone: boolean;
}

export function batchProjectIds(db: Database, taskId: string): string[] {
  return db.batches.filter((b) => b.taskIds.includes(taskId)).map((b) => b.projectId);
}

export function validateMove(
  db: Database,
  actor: User,
  taskIds: string[],
  targetListId: string,
): MoveValidation {
  const target = db.lists.find((l) => l.id === targetListId);
  const violations: MoveViolation[] = [];
  const tasks = taskIds
    .map((id) => db.tasks.find((t) => t.id === id))
    .filter((t): t is Task => !!t);
  if (!target) {
    return { ok: false, violations: [{ taskId: '', taskTitle: '', reason: '目标清单不存在' }], clearsMilestone: false };
  }
  if (!canEditList(db, actor, target)) {
    return { ok: false, violations: [{ taskId: '', taskTitle: '', reason: '没有目标清单的编辑权限' }], clearsMilestone: false };
  }
  const targetProject = target.projectId;
  const targetProjectObj = targetProject ? db.projects.find((p) => p.id === targetProject) : undefined;
  let clearsMilestone = false;

  for (const task of tasks) {
    if (!canEditTask(db, actor, task)) {
      violations.push({ taskId: task.id, taskTitle: task.title, reason: '没有编辑该任务的权限' });
      continue;
    }
    const batchProjects = batchProjectIds(db, task.id);
    if (batchProjects.length > 0) {
      if (target.scope === 'personal') {
        violations.push({ taskId: task.id, taskTitle: task.title, reason: '已关联交付批次，不能移到个人清单' });
        continue;
      }
      if (targetProject && batchProjects.some((p) => p !== targetProject)) {
        violations.push({ taskId: task.id, taskTitle: task.title, reason: '已关联其他项目交付批次' });
        continue;
      }
      if (!targetProject) {
        violations.push({ taskId: task.id, taskTitle: task.title, reason: '已关联交付批次，目标必须是同项目清单' });
        continue;
      }
    }
    if (target.scope === 'project' && targetProjectObj) {
      if (task.assigneeId) {
        const assignee = db.users.find((u) => u.id === task.assigneeId);
        if (!assignee || !isProjectMember(assignee, targetProjectObj)) {
          violations.push({ taskId: task.id, taskTitle: task.title, reason: '负责人不是目标项目成员' });
          continue;
        }
      }
      if (task.milestoneId) {
        const milestone = db.milestones.find((m) => m.id === task.milestoneId);
        if (!milestone || milestone.projectId !== targetProject) clearsMilestone = true;
      }
    }
  }
  return { ok: violations.length === 0, violations, targetProjectId: targetProject, clearsMilestone };
}

export function assertMove(
  db: Database,
  actor: User,
  taskIds: string[],
  targetListId: string,
): { targetProjectId?: string; clearsMilestone: boolean } {
  const result = validateMove(db, actor, taskIds, targetListId);
  if (!result.ok) {
    throw new ServiceError('BATCH_TASK_LOCKED', '所选任务中有不符合移动规则的任务，整批未移动', {
      details: result.violations,
      retryable: false,
    });
  }
  return { targetProjectId: result.targetProjectId, clearsMilestone: result.clearsMilestone };
}

export function editableLists(db: Database, actor: User): TaskList[] {
  return db.lists.filter((l) => canEditList(db, actor, l));
}

export function listName(db: Database, listId: string | undefined): string {
  if (!listId) return '—';
  return db.lists.find((l) => l.id === listId)?.name ?? '—';
}

export function isAdminUser(user: User): boolean {
  return isAdmin(user);
}
