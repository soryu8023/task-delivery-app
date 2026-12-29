import type { Database, Priority, Recurrence, Task, TaskFormInput, User } from './types';
import { isValidDate } from './date';
import { canEditList } from './permissions';

export const EMPTY_TASK_FORM: TaskFormInput = {
  title: '',
  description: '',
  listId: '',
  priority: 'medium',
  tags: [],
  recurrence: 'none',
};

export function validateTaskInput(
  db: Database,
  actor: User,
  input: TaskFormInput,
  existing?: Task,
): Record<string, string> {
  const errors: Record<string, string> = {};
  const title = input.title.trim();
  if (!title) errors.title = '标题必填';
  else if (title.length > 120) errors.title = '标题不能超过 120 个字符';
  if (input.description.length > 2000) errors.description = '描述不能超过 2000 个字符';

  const list = db.lists.find((l) => l.id === input.listId);
  if (!list) errors.listId = '请选择清单';
  else if (!canEditList(db, actor, list)) errors.listId = '没有该清单的编辑权限';

  const tags = normalizeTags(input.tags);
  if (tags.length > 10) errors.tags = '标签最多 10 个';
  else if (tags.some((t) => t.length === 0 || t.length > 20)) errors.tags = '每个标签需为 1–20 个字符';

  if (input.estimateHours != null) {
    const n = input.estimateHours;
    if (!Number.isFinite(n) || n < 0.5 || n > 24) errors.estimateHours = '估算需在 0.5–24 小时之间';
    else if (Math.round(n * 2) !== n * 2) errors.estimateHours = '估算步长需为 0.5 小时';
  }
  if (input.dueDate && !isValidDate(input.dueDate)) errors.dueDate = '截止日期格式应为 YYYY-MM-DD';
  if (input.commitmentDate && !isValidDate(input.commitmentDate)) errors.commitmentDate = '承诺日期格式应为 YYYY-MM-DD';
  if (input.recurrence !== 'none' && !input.dueDate) errors.dueDate = '重复任务必须设置截止日期';
  if (!['none', 'daily', 'weekly'].includes(input.recurrence)) errors.recurrence = '重复规则不合法';
  if (!['high', 'medium', 'low'].includes(input.priority)) errors.priority = '优先级不合法';

  if (list?.scope === 'project' && list.projectId) {
    const project = db.projects.find((p) => p.id === list.projectId);
    if (input.assigneeId) {
      const assignee = db.users.find((u) => u.id === input.assigneeId);
      if (!assignee) errors.assigneeId = '负责人不存在';
      else if (project && !project.memberIds.includes(assignee.id) && project.ownerId !== assignee.id) {
        errors.assigneeId = '项目任务的负责人必须是项目成员';
      }
    }
    if (input.milestoneId) {
      const ms = db.milestones.find((m) => m.id === input.milestoneId);
      if (!ms || ms.projectId !== list.projectId) errors.milestoneId = '里程碑必须属于任务所在项目';
    }
  } else if (input.assigneeId) {
    if (!db.users.some((u) => u.id === input.assigneeId)) errors.assigneeId = '负责人必须是有效账号';
  }
  if (existing && existing.status === 'archived') errors.title = '归档任务只读，请先恢复';
  return errors;
}

export function normalizeTags(tags: string[]): string[] {
  return [...new Set(tags.map((t) => t.trim()).filter(Boolean))];
}

export function toTaskFromInput(
  db: Database,
  actor: User,
  input: TaskFormInput,
  id: string,
  now: string,
  existing?: Task,
): Task {
  const list = db.lists.find((l) => l.id === input.listId);
  const projectId = list?.projectId;
  const milestone = input.milestoneId ? db.milestones.find((m) => m.id === input.milestoneId) : undefined;
  const tags = normalizeTags(input.tags);
  return {
    id,
    title: input.title.trim(),
    description: input.description.trim(),
    listId: input.listId,
    projectId,
    milestoneId: milestone && milestone.projectId === projectId ? milestone.id : undefined,
    assigneeId: input.assigneeId || undefined,
    creatorId: existing?.creatorId ?? actor.id,
    dueDate: input.dueDate || undefined,
    commitmentDate: input.commitmentDate || undefined,
    priority: input.priority as Priority,
    version: existing?.version,
    tags,
    estimateHours: input.estimateHours ?? undefined,
    status: existing?.status ?? 'todo',
    completedAt: existing?.completedAt,
    archivedAt: existing?.archivedAt,
    preArchiveStatus: existing?.preArchiveStatus,
    recurrence: input.recurrence as Recurrence,
    seriesId: existing?.seriesId ?? (input.recurrence !== 'none' ? id : undefined),
    recurrenceGenerated: existing?.recurrenceGenerated ?? false,
    createdAt: existing?.createdAt ?? now,
    updatedAt: now,
  };
}
