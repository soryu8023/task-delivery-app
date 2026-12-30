import type {
  Approval,
  Audience,
  BatchStatus,
  Database,
  DeliveryBatch,
  Evidence,
  Task,
  TaskFilters,
  TaskFormInput,
  TaskList,
  TaskSort,
  User,
  WorkloadPreview,
} from '../domain/types';
import { addDays, isValidDate, nowIso } from '../domain/date';
import { ServiceError, validationError } from '../domain/errors';
import { newId } from '../domain/ids';
import { contentHash, normalizeUrl, sha256Hex } from '../domain/hash';
import { buildNextRecurrence } from '../domain/recurrence';
import { validateTaskInput, toTaskFromInput, normalizeTags } from '../domain/validation';
import { canApproveSide, canConfirmDelivery, canEditList, canEditTask, canGenerateReport, canManageList, canManageProject, canUploadEvidence, canViewProject, isAdmin } from '../domain/permissions';
import { assertMove, batchProjectIds, validateMove } from '../domain/movement';
import { batchApprovals, evidenceForSide, hasSideEvidence, setHashOf, effectiveApproval, currentApproval } from '../domain/approval';
import { buildRiskReport } from '../domain/risk';
import { validateCsv } from '../domain/csv';
import { workloadFor } from '../domain/workload';
import {
  changeActor,
  getCurrentActorId,
  getRawDatabase,
  getSession,
  getState,
  commitDatabase,
  resetDemo as resetDemoStore,
  updateDemoFlags,
} from '../store/app-store';
import { cloneDatabase, saveDatabase } from './storage';
import { saveFile } from './file-store';
import { asDatabase, buildVisibleData } from './projection';
import {
  serverAdminUsers,
  serverCommand,
  serverCreateUser,
  serverDemoUsers,
  serverModeEnabled,
  serverPreviewWorkload,
  serverSetFlag,
  type AdminUser,
  type CreateAdminUserInput,
  type CreateAdminUserResult,
} from './server-api';

export type { AdminUser, CreateAdminUserInput, CreateAdminUserResult } from './server-api';

let delayOverride: number | null = null;

export function __setCommandDelayForTest(ms: number | null): void {
  delayOverride = ms;
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value);
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`;
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForNetwork(): Promise<void> {
  const flags = getSession().demoFlags;
  const ms = delayOverride ?? (flags.slowNetwork ? 1500 : 150 + Math.floor(Math.random() * 250));
  if (ms > 0) await delay(ms);
}

function failInjected(): boolean {
  const flags = getSession().demoFlags;
  if (flags.failAlways) return true;
  if (flags.failNext) {
    updateDemoFlags({ failNext: false });
    return true;
  }
  return false;
}

function offline(): boolean {
  return typeof navigator !== 'undefined' && navigator.onLine === false;
}

interface CommandResult<T> {
  value: T;
  revision: number;
}

async function command<T>(
  operation: string,
  idempotencyKey: string,
  payload: unknown,
  action: (draft: Database, actor: User) => Promise<T> | T,
  serverPayload?: unknown,
): Promise<T> {
  if (!idempotencyKey) throw new ServiceError('VALIDATION', '缺少幂等键，请重试');
  if (serverModeEnabled()) {
    // 服务端权威写入：成功后才刷新可见快照；失败直接抛出统一错误，绝不静默回退 mock。
    return (await serverCommand(operation, serverPayload ?? payload, idempotencyKey)) as T;
  }
  const current = getRawDatabase();
  const actorId = getCurrentActorId();
  const actor = current.users.find((u) => u.id === actorId);
  if (!actor) throw new ServiceError('FORBIDDEN', '当前身份无效');
  const payloadHash = sha256Hex(stableStringify(payload));
  const existing = current.idempotency.find((r) => r.key === idempotencyKey);
  if (existing) {
    if (existing.operation !== operation || existing.actorId !== actor.id || existing.payloadHash !== payloadHash) {
      throw new ServiceError('IDEMPOTENCY_CONFLICT', '该提交键已被其他操作使用，请刷新后重试');
    }
    return existing.result as T;
  }
  if (offline()) {
    throw new ServiceError('OFFLINE', '网络不可用，保存将失败。请恢复网络后重试', { retryable: true });
  }
  await waitForNetwork();
  if (failInjected()) {
    throw new ServiceError('NETWORK', '网络连接中断，保存失败（演示故障注入）。可手动重试', { retryable: true });
  }
  const draft = cloneDatabase(current);
  const value = await action(draft, actor);
  draft.meta.revision = current.meta.revision + 1;
  draft.meta.updatedAt = nowIso();
  const record = {
    key: idempotencyKey,
    operation,
    actorId: actor.id,
    payloadHash,
    result: value,
    createdAt: nowIso(),
  };
  draft.idempotency = [...draft.idempotency, record].slice(-100);
  try {
    commitDatabase(draft);
  } catch (error) {
    throw new ServiceError('STORAGE', `保存失败：${error instanceof Error ? error.message : '本地存储不可用'}`, {
      retryable: true,
    });
  }
  if (getSession().demoFlags.responseLostNext) {
    updateDemoFlags({ responseLostNext: false });
    throw new ServiceError('NETWORK', '保存结果未确认（演示：已写入但响应丢失）。请使用重试确认结果', {
      retryable: true,
      mayHaveSucceeded: true,
    });
  }
  return value;
}

function requireTask(db: Database, taskId: string): Task {
  const task = db.tasks.find((t) => t.id === taskId);
  if (!task) throw new ServiceError('NOT_FOUND', '任务不存在');
  return task;
}

function requireList(db: Database, listId: string): TaskList {
  const list = db.lists.find((l) => l.id === listId);
  if (!list) throw new ServiceError('NOT_FOUND', '清单不存在');
  return list;
}

function permissionForTask(db: Database, actor: User, task: Task): void {
  if (!canEditTask(db, actor, task)) throw new ServiceError('FORBIDDEN', '没有编辑该任务的权限');
}

function assertTaskListMove(db: Database, task: Task, targetListId: string): void {
  const target = requireList(db, targetListId);
  const batchProjects = batchProjectIds(db, task.id);
  if (batchProjects.length === 0) return;
  if (target.scope === 'personal') {
    throw new ServiceError('BATCH_TASK_LOCKED', '该任务已关联交付批次，不能移到个人清单');
  }
  if (!target.projectId || batchProjects.some((p) => p !== target.projectId)) {
    throw new ServiceError('BATCH_TASK_LOCKED', '该任务已关联其他项目交付批次，不能跨项目移动');
  }
}

function syncMilestone(draft: Database, task: Task, previousMilestoneId?: string): void {
  if (previousMilestoneId && previousMilestoneId !== task.milestoneId) {
    const old = draft.milestones.find((m) => m.id === previousMilestoneId);
    if (old) old.taskIds = old.taskIds.filter((id) => id !== task.id);
  }
  if (task.milestoneId) {
    const next = draft.milestones.find((m) => m.id === task.milestoneId);
    if (next && !next.taskIds.includes(task.id)) next.taskIds = [...next.taskIds, task.id];
  }
}

function taskCreate(draft: Database, actor: User, input: TaskFormInput, now: string): Task {
  const errors = validateTaskInput(draft, actor, input);
  if (Object.keys(errors).length) throw validationError(errors);
  const id = newId('t');
  const task = toTaskFromInput(draft, actor, input, id, now);
  draft.tasks.push(task);
  syncMilestone(draft, task);
  return task;
}

// ----------------------------- 任务 -----------------------------

export const createTask = (input: TaskFormInput, idempotencyKey: string) =>
  command('createTask', idempotencyKey, input, (draft, actor) => {
    const task = taskCreate(draft, actor, input, nowIso());
    return { taskId: task.id };
  });

export const updateTask = (taskId: string, input: TaskFormInput, idempotencyKey: string) =>
  command('updateTask', idempotencyKey, { taskId, input }, (draft, actor) => {
    const task = requireTask(draft, taskId);
    permissionForTask(draft, actor, task);
    if (task.status === 'archived') throw new ServiceError('INVALID_STATE', '归档任务只读，请先恢复');
    const targetList = requireList(draft, input.listId);
    if (!canEditList(draft, actor, targetList)) throw new ServiceError('FORBIDDEN', '没有目标清单的编辑权限');
    assertTaskListMove(draft, task, input.listId);
    const errors = validateTaskInput(draft, actor, input, task);
    if (Object.keys(errors).length) throw validationError(errors);
    const previousMilestone = task.milestoneId;
    const updated = toTaskFromInput(draft, actor, input, task.id, nowIso(), task);
    Object.assign(task, updated, {
      completedAt: task.completedAt,
      archivedAt: task.archivedAt,
      preArchiveStatus: task.preArchiveStatus,
      status: task.status,
      version: (task.version ?? 1) + 1,
    });
    syncMilestone(draft, task, previousMilestone);
    return { taskId: task.id };
  });

export const completeTask = (taskId: string, idempotencyKey: string) =>
  command('completeTask', idempotencyKey, { taskId }, (draft, actor) => {
    const task = requireTask(draft, taskId);
    permissionForTask(draft, actor, task);
    if (task.status === 'done') return { taskId, generatedTaskId: null, alreadyDone: true };
    if (task.status === 'archived') throw new ServiceError('INVALID_STATE', '归档任务不能直接完成');
    const now = nowIso();
    let generatedTaskId: string | null = null;
    if (task.recurrence !== 'none' && task.dueDate && !task.recurrenceGenerated) {
      const next = buildNextRecurrence(task, getState().today, now, newId('t'));
      if (next) {
        draft.tasks.push(next);
        syncMilestone(draft, next);
        generatedTaskId = next.id;
        task.recurrenceGenerated = true;
      }
    }
    task.status = 'done';
    task.completedAt = now;
    task.updatedAt = now;
    return { taskId, generatedTaskId, alreadyDone: false };
  });

export const reopenTask = (taskId: string, idempotencyKey: string) =>
  command('reopenTask', idempotencyKey, { taskId }, (draft, actor) => {
    const task = requireTask(draft, taskId);
    permissionForTask(draft, actor, task);
    if (task.status !== 'done') throw new ServiceError('INVALID_STATE', '只有已完成任务可以恢复');
    task.status = 'todo';
    task.completedAt = undefined;
    task.updatedAt = nowIso();
    return { taskId };
  });

export const postponeTask = (taskId: string, idempotencyKey: string) =>
  command('postponeTask', idempotencyKey, { taskId }, (draft, actor) => {
    const task = requireTask(draft, taskId);
    permissionForTask(draft, actor, task);
    if (task.status !== 'todo') throw new ServiceError('INVALID_STATE', '只有进行中任务可以延后');
    task.dueDate = addDays(getState().today, 1);
    task.updatedAt = nowIso();
    return { taskId, dueDate: task.dueDate };
  });

export const archiveTask = (taskId: string, idempotencyKey: string) =>
  command('archiveTask', idempotencyKey, { taskId }, (draft, actor) => {
    const task = requireTask(draft, taskId);
    permissionForTask(draft, actor, task);
    if (task.status === 'archived') return { taskId, alreadyArchived: true };
    task.preArchiveStatus = task.status === 'done' ? 'done' : 'todo';
    task.status = 'archived';
    task.archivedAt = nowIso();
    task.updatedAt = nowIso();
    return { taskId, alreadyArchived: false };
  });

export const restoreTask = (taskId: string, idempotencyKey: string) =>
  command('restoreTask', idempotencyKey, { taskId }, (draft, actor) => {
    const task = requireTask(draft, taskId);
    permissionForTask(draft, actor, task);
    if (task.status !== 'archived') throw new ServiceError('INVALID_STATE', '任务未归档');
    task.status = task.preArchiveStatus === 'done' ? 'done' : 'todo';
    task.archivedAt = undefined;
    task.preArchiveStatus = undefined;
    task.updatedAt = nowIso();
    return { taskId };
  });

export const deleteTask = (taskId: string, idempotencyKey: string) =>
  command('deleteTask', idempotencyKey, { taskId }, (draft, actor) => {
    const task = requireTask(draft, taskId);
    permissionForTask(draft, actor, task);
    if (draft.batches.some((b) => b.taskIds.includes(taskId))) {
      throw new ServiceError('BATCH_TASK_LOCKED', '该任务已关联交付批次，不能删除');
    }
    draft.tasks = draft.tasks.filter((t) => t.id !== taskId);
    draft.dependencies = draft.dependencies.filter((d) => d.predecessorId !== taskId && d.successorId !== taskId);
    for (const ms of draft.milestones) ms.taskIds = ms.taskIds.filter((id) => id !== taskId);
    for (const batch of draft.batches) batch.taskIds = batch.taskIds.filter((id) => id !== taskId);
    return { taskId };
  });

export const moveTasks = (taskIds: string[], targetListId: string, idempotencyKey: string) =>
  command('moveTasks', idempotencyKey, { taskIds, targetListId }, (draft, actor) => {
    if (taskIds.length === 0) throw new ServiceError('VALIDATION', '请先选择任务');
    const result = assertMove(draft, actor, taskIds, targetListId);
    const target = requireList(draft, targetListId);
    const now = nowIso();
    for (const id of taskIds) {
      const task = requireTask(draft, id);
      task.listId = target.id;
      task.projectId = target.projectId;
      if (target.scope === 'personal') task.projectId = undefined;
      if (task.milestoneId) {
        const ms = draft.milestones.find((m) => m.id === task.milestoneId);
        if (!ms || ms.projectId !== task.projectId) {
          task.milestoneId = undefined;
        }
      }
      task.updatedAt = now;
    }
    return { moved: taskIds.length, targetProjectId: result.targetProjectId };
  });

export interface ImportResult {
  imported: number;
  skipped: number;
  firstListId?: string;
}

export const importTasks = (csvText: string, idempotencyKey: string) =>
  command<ImportResult>('importTasks', idempotencyKey, { csvText }, (draft, actor) => {
    const preview = validateCsv(csvText, draft, actor);
    if (preview.fatalError) throw new ServiceError('VALIDATION', preview.fatalError);
    const validRows = preview.rows.filter((r) => r.valid);
    if (validRows.length === 0) throw new ServiceError('VALIDATION', '没有可导入的有效行');
    const now = nowIso();
    for (const row of validRows) {
      const input: TaskFormInput = {
        title: row.title,
        description: row.description,
        listId: row.listId as string,
        assigneeId: row.assigneeId,
        dueDate: row.dueDate,
        priority: row.priority,
        tags: normalizeTags(row.tags),
        estimateHours: row.estimateHours,
        recurrence: 'none',
      };
      const errors = validateTaskInput(draft, actor, input);
      if (Object.keys(errors).length) {
        throw new ServiceError('VALIDATION', `第 ${row.line} 行校验失败：${Object.values(errors)[0]}`);
      }
      taskCreate(draft, actor, input, now);
    }
    return {
      imported: validRows.length,
      skipped: preview.rows.length - validRows.length,
      firstListId: validRows[0]?.listId,
    };
  });

// ----------------------------- 清单 -----------------------------

function validateListName(name: string): string {
  const trimmed = name.trim();
  if (!trimmed) throw validationError({ name: '清单名称必填' });
  if (trimmed.length > 40) throw validationError({ name: '清单名称不能超过 40 个字符' });
  return trimmed;
}

export const createList = (name: string, scope: 'personal' | 'project', projectId: string | undefined, idempotencyKey: string) =>
  command('createList', idempotencyKey, { name, scope, projectId }, (draft, actor) => {
    const clean = validateListName(name);
    let ownerId = actor.id;
    if (scope === 'project') {
      const project = draft.projects.find((p) => p.id === projectId);
      if (!project) throw new ServiceError('NOT_FOUND', '项目不存在');
      if (!canManageProject(actor, project)) throw new ServiceError('FORBIDDEN', '只有项目负责人可以创建项目清单');
      ownerId = project.ownerId;
      if (draft.lists.some((l) => l.scope === 'project' && l.projectId === projectId && l.name === clean)) {
        throw validationError({ name: '同一项目内清单名称不能重复' });
      }
    } else if (draft.lists.some((l) => l.scope === 'personal' && l.ownerId === actor.id && l.name === clean)) {
      throw validationError({ name: '个人清单名称不能重复' });
    }
    const list: TaskList = {
      id: newId('l'),
      name: clean,
      scope,
      ownerId,
      projectId: scope === 'project' ? projectId : undefined,
      createdAt: nowIso(),
    };
    draft.lists.push(list);
    return { listId: list.id };
  });

export const renameList = (listId: string, name: string, idempotencyKey: string) =>
  command('renameList', idempotencyKey, { listId, name }, (draft, actor) => {
    const list = requireList(draft, listId);
    if (list.scope === 'personal' && list.ownerId === actor.id && list.name === '收件箱') {
      throw new ServiceError('INVALID_STATE', '收件箱不可重命名');
    }
    if (!canManageList(draft, actor, list)) throw new ServiceError('FORBIDDEN', '只有清单所有者/项目负责人可以重命名清单');
    const clean = validateListName(name);
    const duplicate = draft.lists.some(
      (l) =>
        l.id !== listId &&
        l.scope === list.scope &&
        l.projectId === list.projectId &&
        (l.scope === 'project' || l.ownerId === list.ownerId) &&
        l.name === clean,
    );
    if (duplicate) throw validationError({ name: '同一范围内清单名称不能重复' });
    list.name = clean;
    return { listId };
  });

export const deleteList = (listId: string, targetListId: string | undefined, idempotencyKey: string) =>
  command('deleteList', idempotencyKey, { listId, targetListId }, (draft, actor) => {
    const list = requireList(draft, listId);
    if (list.scope === 'personal' && list.ownerId === actor.id && list.name === '收件箱') {
      throw new ServiceError('INVALID_STATE', '收件箱不可删除');
    }
    if (!canManageList(draft, actor, list)) throw new ServiceError('FORBIDDEN', '只有清单所有者/项目负责人可以删除清单');
    const taskIds = draft.tasks.filter((t) => t.listId === listId).map((t) => t.id);
    if (taskIds.length > 0) {
      if (!targetListId) throw validationError({ targetListId: '非空清单删除前必须选择迁移目标' });
      if (targetListId === listId) throw validationError({ targetListId: '迁移目标不能是自身' });
      const result = validateMove(draft, actor, taskIds, targetListId);
      if (!result.ok) {
        throw new ServiceError('BATCH_TASK_LOCKED', '清单内任务无法迁移，清单未删除', {
          details: result.violations,
          retryable: false,
        });
      }
      const target = requireList(draft, targetListId);
      for (const id of taskIds) {
        const task = requireTask(draft, id);
        task.listId = target.id;
        task.projectId = target.scope === 'project' ? target.projectId : undefined;
        if (task.milestoneId) {
          const ms = draft.milestones.find((m) => m.id === task.milestoneId);
          if (!ms || ms.projectId !== task.projectId) task.milestoneId = undefined;
        }
        task.updatedAt = nowIso();
      }
    }
    draft.lists = draft.lists.filter((l) => l.id !== listId);
    return { deleted: true, moved: taskIds.length };
  });

// ----------------------------- 保存视图 -----------------------------

export const saveView = (name: string, filters: TaskFilters, sort: TaskSort, idempotencyKey: string) =>
  command('saveView', idempotencyKey, { name, filters, sort }, (draft, actor) => {
    const clean = name.trim();
    if (!clean) throw validationError({ name: '视图名称必填' });
    if (clean.length > 30) throw validationError({ name: '视图名称不能超过 30 个字符' });
    if (draft.savedViews.some((v) => v.userId === actor.id && v.name === clean)) {
      throw validationError({ name: '视图名称不能重复' });
    }
    const view = { id: newId('sv'), userId: actor.id, name: clean, filters, sort, createdAt: nowIso(), updatedAt: nowIso() };
    draft.savedViews.push(view);
    return { viewId: view.id };
  });

export const renameView = (viewId: string, name: string, idempotencyKey: string) =>
  command('renameView', idempotencyKey, { viewId, name }, (draft, actor) => {
    const view = draft.savedViews.find((v) => v.id === viewId && v.userId === actor.id);
    if (!view) throw new ServiceError('NOT_FOUND', '视图不存在');
    const clean = name.trim();
    if (!clean || clean.length > 30) throw validationError({ name: '视图名称需为 1–30 个字符' });
    if (draft.savedViews.some((v) => v.id !== viewId && v.userId === actor.id && v.name === clean)) {
      throw validationError({ name: '视图名称不能重复' });
    }
    view.name = clean;
    view.updatedAt = nowIso();
    return { viewId };
  });

export const deleteView = (viewId: string, idempotencyKey: string) =>
  command('deleteView', idempotencyKey, { viewId }, (draft, actor) => {
    const exists = draft.savedViews.some((v) => v.id === viewId && v.userId === actor.id);
    if (!exists) throw new ServiceError('NOT_FOUND', '视图不存在');
    draft.savedViews = draft.savedViews.filter((v) => v.id !== viewId);
    return { viewId };
  });

// ----------------------------- 项目与成员 -----------------------------

export interface ProjectInput {
  name: string;
  description: string;
  startDate?: string;
  endDate?: string;
  dailyHoursPerMember: number;
}

function validateProjectInput(input: ProjectInput): void {
  const name = input.name.trim();
  if (!name) throw validationError({ name: '项目名称必填' });
  if (name.length > 60) throw validationError({ name: '项目名称不能超过 60 个字符' });
  if (input.description.length > 1000) throw validationError({ description: '描述不能超过 1000 个字符' });
  if (input.startDate && !isValidDate(input.startDate)) throw validationError({ startDate: '开始日期格式不合法' });
  if (input.endDate && !isValidDate(input.endDate)) throw validationError({ endDate: '结束日期格式不合法' });
  if (input.startDate && input.endDate && input.endDate < input.startDate) {
    throw validationError({ endDate: '结束日期不得早于开始日期' });
  }
  const hours = input.dailyHoursPerMember;
  if (!Number.isFinite(hours) || hours < 0.5 || hours > 24 || Math.round(hours * 2) !== hours * 2) {
    throw validationError({ dailyHoursPerMember: '单成员日上限需为 0.5–24，步长 0.5' });
  }
}

export const createProject = (input: ProjectInput, idempotencyKey: string) =>
  command('createProject', idempotencyKey, input, (draft, actor) => {
    if (!isAdmin(actor) && !actor.roles.includes('owner')) {
      throw new ServiceError('FORBIDDEN', '只有管理员或项目负责人可以创建项目');
    }
    validateProjectInput(input);
    const now = nowIso();
    const projectId = newId('p');
    draft.projects.push({
      id: projectId,
      name: input.name.trim(),
      description: input.description.trim(),
      ownerId: actor.id,
      memberIds: [actor.id],
      startDate: input.startDate || undefined,
      endDate: input.endDate || undefined,
      dailyHoursPerMember: input.dailyHoursPerMember,
      createdAt: now,
      updatedAt: now,
    });
    draft.lists.push({
      id: newId('l'),
      name: `${input.name.trim()}任务`,
      scope: 'project',
      ownerId: actor.id,
      projectId,
      createdAt: now,
    });
    return { projectId };
  });

export const updateProject = (projectId: string, input: ProjectInput, idempotencyKey: string) =>
  command('updateProject', idempotencyKey, { projectId, input }, (draft, actor) => {
    const project = draft.projects.find((p) => p.id === projectId);
    if (!project) throw new ServiceError('NOT_FOUND', '项目不存在');
    if (!canManageProject(actor, project)) throw new ServiceError('FORBIDDEN', '只有项目负责人可以编辑项目');
    validateProjectInput(input);
    project.name = input.name.trim();
    project.description = input.description.trim();
    project.startDate = input.startDate || undefined;
    project.endDate = input.endDate || undefined;
    project.dailyHoursPerMember = input.dailyHoursPerMember;
    project.updatedAt = nowIso();
    return { projectId };
  });

export const addMember = (projectId: string, userId: string, idempotencyKey: string) =>
  command('addMember', idempotencyKey, { projectId, userId }, (draft, actor) => {
    const project = draft.projects.find((p) => p.id === projectId);
    if (!project) throw new ServiceError('NOT_FOUND', '项目不存在');
    if (!canManageProject(actor, project)) throw new ServiceError('FORBIDDEN', '只有项目负责人可以管理成员');
    if (!draft.users.some((u) => u.id === userId)) throw new ServiceError('NOT_FOUND', '账号不存在');
    if (project.memberIds.includes(userId)) throw new ServiceError('CONFLICT', '该账号已经是项目成员');
    project.memberIds.push(userId);
    project.updatedAt = nowIso();
    return { projectId, userId };
  });

function pendingApprovalForUser(draft: Database, projectId: string, userId: string): DeliveryBatch | undefined {
  return draft.batches.find((batch) => {
    if (batch.projectId !== projectId || batch.status !== 'pending') return false;
    const sides: Array<'product' | 'test'> = [];
    if (batch.productApproverId === userId) sides.push('product');
    if (batch.testApproverId === userId) sides.push('test');
    return sides.some((side) => {
      const status = effectiveApproval(draft, batch, side).status;
      return status !== 'approved' && status !== 'rejected';
    });
  });
}

export const removeMember = (projectId: string, userId: string, idempotencyKey: string) =>
  command('removeMember', idempotencyKey, { projectId, userId }, (draft, actor) => {
    const project = draft.projects.find((p) => p.id === projectId);
    if (!project) throw new ServiceError('NOT_FOUND', '项目不存在');
    if (!canManageProject(actor, project)) throw new ServiceError('FORBIDDEN', '只有项目负责人可以管理成员');
    if (project.ownerId === userId) throw new ServiceError('INVALID_STATE', '负责人不能被直接移除，请先转移负责人');
    const pending = pendingApprovalForUser(draft, projectId, userId);
    if (pending) {
      throw new ServiceError('INVALID_STATE', `该成员在批次「${pending.name}」仍有待处理审批，请先完成审批`);
    }
    project.memberIds = project.memberIds.filter((id) => id !== userId);
    for (const task of draft.tasks) {
      // 只有未完成任务改为未分配；done/archived 保留历史负责人，归档任务保持只读。
      if (task.projectId === projectId && task.status === 'todo' && task.assigneeId === userId) {
        task.assigneeId = undefined;
        task.updatedAt = nowIso();
      }
    }
    project.updatedAt = nowIso();
    return { projectId, userId, unassigned: true };
  });

export const transferOwner = (projectId: string, userId: string, idempotencyKey: string) =>
  command('transferOwner', idempotencyKey, { projectId, userId }, (draft, actor) => {
    const project = draft.projects.find((p) => p.id === projectId);
    if (!project) throw new ServiceError('NOT_FOUND', '项目不存在');
    if (!canManageProject(actor, project)) throw new ServiceError('FORBIDDEN', '只有项目负责人可以转移负责人');
    if (!project.memberIds.includes(userId)) throw new ServiceError('VALIDATION', '负责人只能从项目成员中选择');
    if (project.ownerId === userId) return { projectId, userId };
    project.ownerId = userId;
    project.updatedAt = nowIso();
    return { projectId, userId };
  });

// ----------------------------- 里程碑与依赖 -----------------------------

export interface MilestoneInput {
  name: string;
  date: string;
  description: string;
  taskIds: string[];
}

function validateMilestoneInput(draft: Database, projectId: string, input: MilestoneInput): void {
  if (!input.name.trim()) throw validationError({ name: '里程碑名称必填' });
  if (input.name.trim().length > 60) throw validationError({ name: '里程碑名称不能超过 60 个字符' });
  if (!isValidDate(input.date)) throw validationError({ date: '里程碑日期不合法' });
  for (const id of input.taskIds) {
    const task = draft.tasks.find((t) => t.id === id);
    if (!task || task.projectId !== projectId) throw validationError({ taskIds: '关联任务必须属于同项目' });
  }
}

function applyMilestoneTasks(draft: Database, milestoneId: string, projectId: string, taskIds: string[]): void {
  const unique = [...new Set(taskIds)];
  for (const task of draft.tasks) {
    if (task.projectId !== projectId) continue;
    if (task.milestoneId === milestoneId && !unique.includes(task.id)) {
      task.milestoneId = undefined;
    }
  }
  for (const id of unique) {
    const task = draft.tasks.find((t) => t.id === id);
    if (!task) continue;
    if (task.milestoneId && task.milestoneId !== milestoneId) {
      const old = draft.milestones.find((m) => m.id === task.milestoneId);
      if (old) old.taskIds = old.taskIds.filter((tid) => tid !== id);
    }
    task.milestoneId = milestoneId;
    task.updatedAt = nowIso();
  }
}

export const createMilestone = (projectId: string, input: MilestoneInput, idempotencyKey: string) =>
  command('createMilestone', idempotencyKey, { projectId, input }, (draft, actor) => {
    const project = draft.projects.find((p) => p.id === projectId);
    if (!project) throw new ServiceError('NOT_FOUND', '项目不存在');
    if (!canManageProject(actor, project)) throw new ServiceError('FORBIDDEN', '只有项目负责人可以管理里程碑');
    validateMilestoneInput(draft, projectId, input);
    const now = nowIso();
    const milestone = {
      id: newId('m'),
      projectId,
      name: input.name.trim(),
      date: input.date,
      description: input.description.trim() || undefined,
      taskIds: [] as string[],
      createdAt: now,
      updatedAt: now,
    };
    draft.milestones.push(milestone);
    applyMilestoneTasks(draft, milestone.id, projectId, input.taskIds);
    milestone.taskIds = [...new Set(input.taskIds)];
    return { milestoneId: milestone.id };
  });

export const updateMilestone = (milestoneId: string, input: MilestoneInput, idempotencyKey: string) =>
  command('updateMilestone', idempotencyKey, { milestoneId, input }, (draft, actor) => {
    const milestone = draft.milestones.find((m) => m.id === milestoneId);
    if (!milestone) throw new ServiceError('NOT_FOUND', '里程碑不存在');
    const project = draft.projects.find((p) => p.id === milestone.projectId);
    if (!project || !canManageProject(actor, project)) throw new ServiceError('FORBIDDEN', '只有项目负责人可以管理里程碑');
    validateMilestoneInput(draft, milestone.projectId, input);
    milestone.name = input.name.trim();
    milestone.date = input.date;
    milestone.description = input.description.trim() || undefined;
    milestone.taskIds = [...new Set(input.taskIds)];
    milestone.updatedAt = nowIso();
    applyMilestoneTasks(draft, milestone.id, milestone.projectId, input.taskIds);
    return { milestoneId };
  });

export const deleteMilestone = (milestoneId: string, idempotencyKey: string) =>
  command('deleteMilestone', idempotencyKey, { milestoneId }, (draft, actor) => {
    const milestone = draft.milestones.find((m) => m.id === milestoneId);
    if (!milestone) throw new ServiceError('NOT_FOUND', '里程碑不存在');
    const project = draft.projects.find((p) => p.id === milestone.projectId);
    if (!project || !canManageProject(actor, project)) throw new ServiceError('FORBIDDEN', '只有项目负责人可以管理里程碑');
    for (const task of draft.tasks) {
      if (task.milestoneId === milestoneId) task.milestoneId = undefined;
    }
    draft.milestones = draft.milestones.filter((m) => m.id !== milestoneId);
    return { milestoneId };
  });

export const addDependency = (predecessorId: string, successorId: string, idempotencyKey: string) =>
  command('addDependency', idempotencyKey, { predecessorId, successorId }, (draft, actor) => {
    const pred = draft.tasks.find((t) => t.id === predecessorId);
    const succ = draft.tasks.find((t) => t.id === successorId);
    if (!pred || !succ) throw new ServiceError('NOT_FOUND', '任务不存在');
    if (pred.status === 'archived' || succ.status === 'archived') {
      throw new ServiceError('INVALID_STATE', '归档任务只读，不能新增依赖；请先恢复任务');
    }
    if (!canEditTask(draft, actor, succ)) throw new ServiceError('FORBIDDEN', '没有编辑后继任务的权限');
    if (pred.projectId && succ.projectId && pred.projectId !== succ.projectId) {
      const predProject = draft.projects.find((p) => p.id === pred.projectId);
      const succProject = draft.projects.find((p) => p.id === succ.projectId);
      if (!predProject || !succProject || !canViewProject(draft, actor, predProject) || !canViewProject(draft, actor, succProject)) {
        throw new ServiceError('FORBIDDEN', '跨项目依赖需要同时可见两个项目');
      }
    }
    if (pred.id === succ.id) throw new ServiceError('CYCLE', '任务不能依赖自己');
    if (draft.dependencies.some((d) => d.predecessorId === pred.id && d.successorId === succ.id)) {
      throw new ServiceError('CONFLICT', '该依赖已存在');
    }
    // 环检测在克隆库上执行。
    const probe = { ...draft, dependencies: [...draft.dependencies, { id: 'probe', predecessorId: pred.id, successorId: succ.id, createdBy: actor.id, createdAt: nowIso() }] };
    const stack = [succ.id];
    const seen = new Set<string>();
    while (stack.length) {
      const cur = stack.pop() as string;
      if (cur === pred.id) throw new ServiceError('CYCLE', '依赖会形成环，已阻止保存');
      if (seen.has(cur)) continue;
      seen.add(cur);
      for (const d of probe.dependencies.filter((x) => x.predecessorId === cur)) stack.push(d.successorId);
    }
    draft.dependencies.push({
      id: newId('dep'),
      predecessorId: pred.id,
      successorId: succ.id,
      createdBy: actor.id,
      createdAt: nowIso(),
    });
    return { predecessorId: pred.id, successorId: succ.id };
  });

export const removeDependency = (dependencyId: string, idempotencyKey: string) =>
  command('removeDependency', idempotencyKey, { dependencyId }, (draft, actor) => {
    const dep = draft.dependencies.find((d) => d.id === dependencyId);
    if (!dep) throw new ServiceError('NOT_FOUND', '依赖不存在');
    const succ = draft.tasks.find((t) => t.id === dep.successorId);
    const pred = draft.tasks.find((t) => t.id === dep.predecessorId);
    if (pred?.status === 'archived' || succ?.status === 'archived') {
      throw new ServiceError('INVALID_STATE', '归档任务只读，不能解除依赖；请先恢复任务');
    }
    if (succ && !canEditTask(draft, actor, succ)) throw new ServiceError('FORBIDDEN', '没有编辑该任务的权限');
    draft.dependencies = draft.dependencies.filter((d) => d.id !== dependencyId);
    return { dependencyId };
  });

// ----------------------------- 交付批次 -----------------------------

export interface BatchInput {
  name: string;
  projectId: string;
  taskIds: string[];
  /** 兼容旧调用保留；批次承诺只读展示项目承诺，不再作为可写字段校验或落库。 */
  promiseDate?: string;
  productApproverId?: string;
  testApproverId?: string;
}

function validateBatchInput(draft: Database, input: BatchInput): void {
  if (!input.name.trim()) throw validationError({ name: '批次名称必填' });
  if (input.name.trim().length > 60) throw validationError({ name: '批次名称不能超过 60 个字符' });
  if (input.taskIds.length === 0) throw validationError({ taskIds: '至少关联 1 个任务' });
  for (const id of input.taskIds) {
    const task = draft.tasks.find((t) => t.id === id);
    if (!task || task.projectId !== input.projectId) throw validationError({ taskIds: '关联任务必须属于同项目' });
  }
  for (const [field, userId, role] of [
    ['productApproverId', input.productApproverId, 'productApprover'],
    ['testApproverId', input.testApproverId, 'testApprover'],
  ] as const) {
    if (!userId) continue;
    const user = draft.users.find((u) => u.id === userId);
    if (!user) throw validationError({ [field]: '审批人不存在' });
    if (!isAdmin(user) && !user.roles.includes(role)) throw validationError({ [field]: '该账号不具备对应审批角色' });
  }
  if (input.productApproverId && input.productApproverId === input.testApproverId) {
    throw validationError({ testApproverId: '产品与测试审批人不能是同一账号' });
  }
}

export const createBatch = (input: BatchInput, idempotencyKey: string) =>
  command('createBatch', idempotencyKey, input, (draft, actor) => {
    const project = draft.projects.find((p) => p.id === input.projectId);
    if (!project) throw new ServiceError('NOT_FOUND', '项目不存在');
    if (!canManageProject(actor, project)) throw new ServiceError('FORBIDDEN', '只有项目负责人可以创建交付批次');
    validateBatchInput(draft, input);
    const now = nowIso();
    const batchId = newId('b');
    const candidateId = newId('c');
    draft.batches.push({
      id: batchId,
      projectId: input.projectId,
      name: input.name.trim(),
      taskIds: [...new Set(input.taskIds)],
      currentCandidateId: candidateId,
      approvalEpoch: 1,
      promiseDate: input.promiseDate ?? '',
      status: 'draft',
      productApproverId: input.productApproverId,
      testApproverId: input.testApproverId,
      createdBy: actor.id,
      createdAt: now,
      updatedAt: now,
    });
    draft.candidates.push({
      id: candidateId,
      batchId,
      versionNo: 1,
      label: 'v1',
      notes: '初始候选版本',
      createdBy: actor.id,
      createdAt: now,
    });
    return { batchId };
  });

export interface BatchUpdateInput {
  name: string;
  taskIds: string[];
  /** 兼容旧调用保留；批次承诺只读展示项目承诺，不再作为可写字段。 */
  promiseDate?: string;
  productApproverId?: string;
  testApproverId?: string;
}

export const updateBatch = (batchId: string, input: BatchUpdateInput, idempotencyKey: string) =>
  command('updateBatch', idempotencyKey, { batchId, input }, (draft, actor) => {
    const batch = draft.batches.find((b) => b.id === batchId);
    if (!batch) throw new ServiceError('NOT_FOUND', '批次不存在');
    const project = draft.projects.find((p) => p.id === batch.projectId);
    if (!project || !canManageProject(actor, project)) throw new ServiceError('FORBIDDEN', '只有项目负责人可以编辑批次');
    if (batch.status === 'delivered') throw new ServiceError('DELIVERED_LOCKED', '已交付批次只读');
    validateBatchInput(draft, { ...input, projectId: batch.projectId });
    if (batch.status === 'pending') {
      // 已提交审批的批次必须保留两侧审批人，否则会进入“pending 但无人可审批”的死状态。
      // 若确需撤下审批人，应先撤回为草稿（本期不提供撤回入口）。
      const missing: Record<string, string> = {};
      if (!input.productApproverId) missing.productApproverId = '待审批批次必须保留产品审批人';
      if (!input.testApproverId) missing.testApproverId = '待审批批次必须保留测试审批人';
      if (Object.keys(missing).length > 0) throw validationError(missing);
    }
    const changedAt = nowIso();
    const reassignments = (['product', 'test'] as const).flatMap((side) => {
      const previousApproverId = side === 'product' ? batch.productApproverId : batch.testApproverId;
      const newApproverId = side === 'product' ? input.productApproverId : input.testApproverId;
      if (previousApproverId === newApproverId) return [];
      // 旧签字留档用于追溯，但不再参与有效性判断（轮次递增后自动失效）。
      const previous = currentApproval(draft, batch.currentCandidateId, side);
      return [{
        side,
        previousApproverId,
        newApproverId,
        changedBy: actor.id,
        changedAt,
        invalidatedApproval: previous
          ? {
              id: previous.id,
              status: previous.status,
              actedBy: previous.actedBy,
              actedAt: previous.actedAt,
              approvalEpoch: previous.approvalEpoch,
            }
          : undefined,
      }];
    });
    if (reassignments.length > 0) {
      // 改派只影响被改派的一侧：由 approverHistory 的本侧记录判定失效。
      // 批次级 approvalEpoch 只用于候选切换等“双侧都要重审”的场景。
      batch.approverHistory = [...(batch.approverHistory ?? []), ...reassignments];
    }
    batch.name = input.name.trim();
    batch.taskIds = [...new Set(input.taskIds)];
    if (input.promiseDate !== undefined) batch.promiseDate = input.promiseDate;
    batch.productApproverId = input.productApproverId;
    batch.testApproverId = input.testApproverId;
    batch.updatedAt = changedAt;
    return { batchId };
  });

export const withdrawBatch = (batchId: string, idempotencyKey: string) =>
  command('withdrawBatch', idempotencyKey, { batchId }, (draft, actor) => {
    const batch = draft.batches.find((b) => b.id === batchId);
    if (!batch) throw new ServiceError('NOT_FOUND', '批次不存在');
    const project = draft.projects.find((p) => p.id === batch.projectId);
    if (!project || !canManageProject(actor, project)) throw new ServiceError('FORBIDDEN', '只有项目负责人可以撤回批次');
    if (batch.status === 'delivered') throw new ServiceError('DELIVERED_LOCKED', '已交付批次只读');
    if (batch.status !== 'pending') throw new ServiceError('INVALID_STATE', '只有待审批批次可以撤回为草稿');
    // 撤回不删除审批历史，只把批次退回可编辑状态；之后可撤下或改派审批人。
    batch.status = 'draft';
    batch.updatedAt = nowIso();
    return { batchId, status: 'draft' as BatchStatus };
  });

export const cancelBatch = (batchId: string, idempotencyKey: string): Promise<{ batchId: string; status: 'cancelled' }> =>
  command('cancelBatch', idempotencyKey, { batchId }, () => {
    // 取消批次由服务端状态机实现；演示模式没有 cancelled 状态，避免前端伪造终态。
    throw new ServiceError('INVALID_STATE', '演示模式不支持取消批次；请使用服务端模式，或关闭页面保留批次');
  });

export const submitBatch = (batchId: string, idempotencyKey: string) =>
  command('submitBatch', idempotencyKey, { batchId }, (draft, actor) => {
    const batch = draft.batches.find((b) => b.id === batchId);
    if (!batch) throw new ServiceError('NOT_FOUND', '批次不存在');
    const project = draft.projects.find((p) => p.id === batch.projectId);
    if (!project || !canManageProject(actor, project)) throw new ServiceError('FORBIDDEN', '只有项目负责人可以提交审批');
    if (batch.status === 'delivered') throw new ServiceError('DELIVERED_LOCKED', '已交付批次只读');
    if (batch.status === 'pending') return { batchId, status: 'pending' };
    const evidence = evidenceForSide(draft, batch, 'product').length + evidenceForSide(draft, batch, 'test').length;
    if (evidence === 0) throw new ServiceError('VALIDATION', '提交审批前至少需要 1 份验收材料');
    if (!batch.productApproverId || !batch.testApproverId) {
      throw validationError({ productApproverId: '提交审批前必须指派产品与测试审批人，否则批次会卡在无人可审批的状态' });
    }
    for (const [userId, role] of [
      [batch.productApproverId, 'productApprover'],
      [batch.testApproverId, 'testApprover'],
    ] as const) {
      const user = draft.users.find((u) => u.id === userId);
      if (!user || (!isAdmin(user) && !user.roles.includes(role))) {
        throw validationError({ productApproverId: '当前审批人不具备对应审批角色，请重新指派' });
      }
    }
    batch.status = 'pending';
    batch.updatedAt = nowIso();
    return { batchId, status: 'pending' };
  });

export const createCandidate = (batchId: string, label: string, notes: string, idempotencyKey: string) =>
  command('createCandidate', idempotencyKey, { batchId, label, notes }, (draft, actor) => {
    const batch = draft.batches.find((b) => b.id === batchId);
    if (!batch) throw new ServiceError('NOT_FOUND', '批次不存在');
    const project = draft.projects.find((p) => p.id === batch.projectId);
    if (!project || !canManageProject(actor, project)) throw new ServiceError('FORBIDDEN', '只有项目负责人可以新建候选');
    if (batch.status === 'delivered') throw new ServiceError('DELIVERED_LOCKED', '已交付批次只读');
    const versionNo = Math.max(...draft.candidates.filter((c) => c.batchId === batchId).map((c) => c.versionNo), 0) + 1;
    const candidate = {
      id: newId('c'),
      batchId,
      versionNo,
      label: label.trim() || `v${versionNo}`,
      notes: notes.trim(),
      createdBy: actor.id,
      createdAt: nowIso(),
    };
    draft.candidates.push(candidate);
    batch.currentCandidateId = candidate.id;
    batch.approvalEpoch += 1;
    batch.updatedAt = nowIso();
    return { batchId, candidateId: candidate.id, versionNo };
  });

export const switchCandidate = (batchId: string, candidateId: string, idempotencyKey: string) =>
  command('switchCandidate', idempotencyKey, { batchId, candidateId }, (draft, actor) => {
    const batch = draft.batches.find((b) => b.id === batchId);
    if (!batch) throw new ServiceError('NOT_FOUND', '批次不存在');
    const project = draft.projects.find((p) => p.id === batch.projectId);
    if (!project || !canManageProject(actor, project)) throw new ServiceError('FORBIDDEN', '只有项目负责人可以切换候选');
    if (batch.status === 'delivered') throw new ServiceError('DELIVERED_LOCKED', '已交付批次只读');
    const candidate = draft.candidates.find((c) => c.id === candidateId && c.batchId === batchId);
    if (!candidate) throw new ServiceError('NOT_FOUND', '候选版本不存在');
    if (batch.currentCandidateId === candidateId) return { batchId, candidateId, epoch: batch.approvalEpoch };
    batch.currentCandidateId = candidateId;
    batch.approvalEpoch += 1;
    batch.updatedAt = nowIso();
    return { batchId, candidateId, epoch: batch.approvalEpoch };
  });

const ALLOWED_EXTENSIONS = ['pdf', 'doc', 'docx', 'xls', 'xlsx', 'ppt', 'pptx', 'png', 'jpg', 'jpeg', 'webp', 'txt', 'md', 'zip'];

export interface EvidenceInput {
  purpose: string;
  audience: Audience;
  kind: 'file' | 'link' | 'note';
  title: string;
  fileName?: string;
  size?: number;
  url?: string;
  text?: string;
  fileBytes?: Uint8Array;
  fileType?: string;
}

export const addEvidence = (batchId: string, input: EvidenceInput, idempotencyKey: string) =>
  command('addEvidence', idempotencyKey, { batchId, ...input, fileBytes: input.fileBytes ? sha256Hex(input.fileBytes) : undefined }, async (draft, actor) => {
    const batch = draft.batches.find((b) => b.id === batchId);
    if (!batch) throw new ServiceError('NOT_FOUND', '批次不存在');
    const project = draft.projects.find((p) => p.id === batch.projectId);
    if (!project || !canUploadEvidence(draft, actor, batch, project)) {
      throw new ServiceError('FORBIDDEN', '没有上传该批次材料的权限（审批人不能修改材料）');
    }
    if (batch.status === 'delivered') throw new ServiceError('DELIVERED_LOCKED', '已交付批次只读');
    const purpose = input.purpose.trim();
    if (!purpose) throw validationError({ purpose: '材料用途必填' });
    if (purpose.length > 80) throw validationError({ purpose: '材料用途不能超过 80 个字符' });
    if (!input.title.trim()) throw validationError({ title: '材料标题必填' });
    if (input.title.trim().length > 120) throw validationError({ title: '材料标题不能超过 120 个字符' });
    const existingForPurpose = draft.evidence.filter(
      (e) => e.batchId === batchId && e.candidateId === batch.currentCandidateId && e.purpose === purpose,
    );
    if (existingForPurpose.length && existingForPurpose[0].audience !== input.audience) {
      throw validationError({ audience: '同一用途的分组在上传后不可更改' });
    }
    let hash = '';
    let normalizedUrl: string | undefined;
    let fileName: string | undefined;
    let size: number | undefined;
    let fileType: string | undefined;
    let text: string | undefined;
    if (input.kind === 'file') {
      fileName = (input.fileName ?? '').trim();
      if (!fileName) throw validationError({ fileName: '请选择文件' });
      const ext = fileName.split('.').pop()?.toLowerCase() ?? '';
      if (!ALLOWED_EXTENSIONS.includes(ext)) throw validationError({ fileName: `不支持的文件类型：.${ext}` });
      if (!input.fileBytes || input.fileBytes.byteLength === 0) throw validationError({ fileName: '文件内容为空' });
      if (input.fileBytes.byteLength > 10 * 1024 * 1024) throw validationError({ fileName: '文件不能超过 10MB' });
      hash = await contentHash(input.fileBytes);
      size = input.fileBytes.byteLength;
      fileType = input.fileType;
    } else if (input.kind === 'link') {
      const normalized = normalizeUrl(input.url ?? '');
      if (!normalized) throw validationError({ url: '链接必须是 http(s) 地址' });
      normalizedUrl = normalized;
      hash = await contentHash(normalized);
    } else {
      text = (input.text ?? '').trim();
      if (!text) throw validationError({ text: '文本说明不能为空' });
      if (text.length > 5000) throw validationError({ text: '文本不能超过 5000 个字符' });
      hash = await contentHash(text);
    }
    const latest = existingForPurpose.sort((a, b) => b.versionNo - a.versionNo)[0];
    const id = newId('ev');
    if (input.kind === 'file' && input.fileBytes) {
      try {
        await saveFile({
          id,
          blob: new Blob([input.fileBytes as BlobPart], { type: fileType ?? 'application/octet-stream' }),
          fileName: fileName ?? 'file',
          type: fileType ?? 'application/octet-stream',
        });
      } catch (error) {
        throw new ServiceError('FILE_STORAGE', `文件保存失败：${error instanceof Error ? error.message : '未知错误'}`, {
          retryable: true,
        });
      }
    }
    const now = nowIso();
    const evidence: Evidence = {
      id,
      batchId,
      candidateId: batch.currentCandidateId,
      purpose,
      audience: input.audience,
      kind: input.kind,
      title: input.title.trim(),
      fileName,
      size,
      url: normalizedUrl,
      text,
      contentHash: hash,
      versionNo: (latest?.versionNo ?? 0) + 1,
      previousVersionId: latest?.id,
      identicalReupload: !!latest && latest.contentHash === hash,
      createdBy: actor.id,
      createdAt: now,
      updatedAt: now,
    };
    draft.evidence.push(evidence);
    batch.updatedAt = now;
    return { evidenceId: id, versionNo: evidence.versionNo, identicalReupload: evidence.identicalReupload };
  }, { ...input, batchId });

function ensureCanActOnApproval(draft: Database, actor: User, batch: DeliveryBatch, side: 'product' | 'test'): void {
  if (!canApproveSide(draft, actor, batch, side)) {
    throw new ServiceError('FORBIDDEN', '只有被指派的对应审批人可以在待审批状态操作');
  }
  if (!hasSideEvidence(draft, batch, side)) {
    throw new ServiceError('VALIDATION', '该侧缺少验收材料，无法审批');
  }
  const current = effectiveApproval(draft, batch, side);
  if (current.status === 'approved' && current.effective) {
    throw new ServiceError('CONFLICT', '该侧当前审批已通过且仍然有效');
  }
}

export const approveSide = (batchId: string, side: 'product' | 'test', comment: string, idempotencyKey: string) =>
  command('approveSide', idempotencyKey, { batchId, side, comment }, (draft, actor) => {
    const batch = draft.batches.find((b) => b.id === batchId);
    if (!batch) throw new ServiceError('NOT_FOUND', '批次不存在');
    if (batch.status !== 'pending') throw new ServiceError('INVALID_STATE', '只有待审批批次可以审批');
    ensureCanActOnApproval(draft, actor, batch, side);
    if (comment.length > 500) throw validationError({ comment: '审批意见不能超过 500 个字符' });
    const evidence = evidenceForSide(draft, batch, side);
    const now = nowIso();
    const approval: Approval = {
      id: newId('ap'),
      batchId,
      candidateId: batch.currentCandidateId,
      side,
      status: 'approved',
      setHash: setHashOf(evidence),
      approvalEpoch: batch.approvalEpoch,
      actedBy: actor.id,
      actedAt: now,
      comment: comment.trim() || undefined,
      createdAt: now,
    };
    draft.approvals.push(approval);
    batch.updatedAt = now;
    return { approvalId: approval.id };
  });

export const rejectSide = (batchId: string, side: 'product' | 'test', comment: string, idempotencyKey: string) =>
  command('rejectSide', idempotencyKey, { batchId, side, comment }, (draft, actor) => {
    const batch = draft.batches.find((b) => b.id === batchId);
    if (!batch) throw new ServiceError('NOT_FOUND', '批次不存在');
    if (batch.status !== 'pending') throw new ServiceError('INVALID_STATE', '只有待审批批次可以审批');
    ensureCanActOnApproval(draft, actor, batch, side);
    if (!comment.trim() || comment.trim().length > 500) {
      throw validationError({ comment: '拒绝原因必填，且不超过 500 个字符' });
    }
    const now = nowIso();
    const approval: Approval = {
      id: newId('ap'),
      batchId,
      candidateId: batch.currentCandidateId,
      side,
      status: 'rejected',
      setHash: setHashOf(evidenceForSide(draft, batch, side)),
      approvalEpoch: batch.approvalEpoch,
      actedBy: actor.id,
      actedAt: now,
      comment: comment.trim(),
      createdAt: now,
    };
    draft.approvals.push(approval);
    batch.updatedAt = now;
    return { approvalId: approval.id };
  });

export const confirmDelivery = (batchId: string, idempotencyKey: string) =>
  command('confirmDelivery', idempotencyKey, { batchId }, (draft, actor) => {
    const batch = draft.batches.find((b) => b.id === batchId);
    if (!batch) throw new ServiceError('NOT_FOUND', '批次不存在');
    if (batch.status === 'delivered') throw new ServiceError('INVALID_STATE', '批次已交付');
    if (!canConfirmDelivery(draft, actor, batch)) {
      throw new ServiceError('FORBIDDEN', '只有项目负责人/管理员可以确认交付（审批人不可）');
    }
    const approvals = batchApprovals(draft, batch);
    if (!approvals.bothValid) {
      throw new ServiceError('INVALID_STATE', `双审批未全部有效：${approvals.confirmBlockReason ?? '请先完成两侧审批'}`);
    }
    batch.status = 'delivered';
    batch.deliveredAt = nowIso();
    batch.deliveredBy = actor.id;
    batch.updatedAt = nowIso();
    return { batchId, status: 'delivered' as BatchStatus };
  });

export const generateRiskReport = (batchId: string, idempotencyKey: string) =>
  command('generateRiskReport', idempotencyKey, { batchId }, (draft, actor) => {
    const batch = draft.batches.find((b) => b.id === batchId);
    if (!batch) throw new ServiceError('NOT_FOUND', '批次不存在');
    // GAP-08 / FR-RSK-13：已交付只读但允许生成报告；有效报告存在时也允许主动再次生成。
    if (!canGenerateReport(draft, actor, batch)) {
      throw new ServiceError('FORBIDDEN', '没有生成该批次风险报告的权限（被指派审批人只读）');
    }
    const today = getState().today;
    const generatedAt = nowIso();
    const reportId = newId('r');
    const visible = new Set(
      draft.projects.filter((p) => canViewProject(draft, actor, p)).map((p) => p.id),
    );
    const report = buildRiskReport(
      draft,
      batch,
      actor,
      visible,
      today,
      reportId,
      generatedAt,
    );
    // 新键 = 新报告；旧报告保持生成时的状态与正文，不覆盖、不删除。
    draft.reports.push(report);
    batch.updatedAt = nowIso();
    return { reportId: report.id };
  });

// ----------------------------- 读取 / 预览 -----------------------------

export async function previewWorkload(input: {
  assigneeId: string;
  date: string;
  estimateHours?: number;
  projectId?: string;
  excludeTaskId?: string;
}): Promise<WorkloadPreview | { visible: false }> {
  if (serverModeEnabled()) return serverPreviewWorkload(input);
  await delay(delayOverride ?? 120);
  const db = getRawDatabase();
  const actor = db.users.find((u) => u.id === getCurrentActorId());
  if (!actor) return { visible: false };
  const project = input.projectId ? db.projects.find((p) => p.id === input.projectId) : undefined;
  // 普通成员只能看自己的工时明细；管理员/项目负责人可看项目成员。
  const canSee =
    isAdmin(actor) ||
    actor.id === input.assigneeId ||
    (!!project && project.ownerId === actor.id);
  if (!canSee) return { visible: false };
  // 工时与页面使用同一份查看者投影：不能把目标成员个人清单中查看者不可见的任务
  // 计入项目工时页/任务列表看到的个人总工时，否则同一数字在服务层与 UI 会不一致。
  const scoped = asDatabase(buildVisibleData(db, actor.id, getState().today));
  const status = workloadFor(
    scoped,
    input.assigneeId,
    input.date,
    input.projectId,
    new Set(scoped.projects.map((p) => p.id)),
    input.excludeTaskId,
  );
  if (!status) return { visible: false };
  const visibleProject = input.projectId ? scoped.projects.find((p) => p.id === input.projectId) : undefined;
  if (input.projectId && !visibleProject) return { visible: false };
  const extra = input.estimateHours ?? 0;
  const personal = Math.round((status.personalHours + extra) * 10) / 10;
  const projectHours = Math.round((status.projectHours + (visibleProject ? extra : 0)) * 10) / 10;
  return {
    visible: true,
    userId: input.assigneeId,
    date: input.date,
    personalHours: personal,
    personalCapacity: status.personalCapacity,
    personalOver: personal > status.personalCapacity,
    projectId: input.projectId,
    projectName: visibleProject?.name,
    projectHours,
    projectCapacity: visibleProject?.dailyHoursPerMember ?? 0,
    projectOver: !!visibleProject && projectHours > visibleProject.dailyHoursPerMember,
  };
}

// ----------------------------- 演示控制 -----------------------------

/** 演示身份切换：服务端模式下等待 POST 与快照刷新成功后才返回。 */
export function switchActor(actorId: string): void | Promise<void> {
  if (serverModeEnabled()) return changeActor(actorId);
  // mock 分支同步完成，保持既有开发/测试调用方式。
  void changeActor(actorId);
}

/** 全部演示账号目录，仅用于演示身份切换；业务数据仍按当前身份裁剪。 */
export function listDemoUsers(): User[] {
  return [...getRawDatabase().users];
}

export async function listServerDemoUsers(): Promise<User[]> {
  if (!serverModeEnabled()) return listDemoUsers();
  const items = await serverDemoUsers();
  return items.map((u) => ({
    id: u.id,
    name: u.displayName,
    email: `${u.username}@workplan.local`,
    roles: u.systemRole === 'admin' ? ['admin'] : [],
    dailyCapacityHours: 8,
  }));
}

export function setDemoFlag(
  flag: keyof ReturnType<typeof getSession>['demoFlags'],
  value: boolean,
): void | Promise<void> {
  if (serverModeEnabled()) {
    return serverSetFlag(flag, value).then((flags) => updateDemoFlags(flags));
  }
  // mock 分支同步更新，保持既有开发/测试调用方式。
  updateDemoFlags({ [flag]: value });
}

export async function resetDemo(): Promise<void> {
  // 服务端重置由 store 统一编排：成功后进入登录态，不再刷新旧快照。
  await resetDemoStore();
}

/** 管理员账号列表（仅 server 模式；页面守卫负责可见性，服务端负责授权）。 */
export async function listAdminUsers(): Promise<AdminUser[]> {
  if (!serverModeEnabled()) throw new ServiceError('FORBIDDEN', '本地模式不提供账号管理');
  return serverAdminUsers();
}

/** 创建普通成员账号；请求体只包含用户名/显示名/初始密码，不提交 systemRole。 */
export async function createAdminUser(
  input: CreateAdminUserInput,
  idempotencyKey: string,
): Promise<CreateAdminUserResult> {
  if (!serverModeEnabled()) throw new ServiceError('FORBIDDEN', '本地模式不提供账号管理');
  return serverCreateUser(input, idempotencyKey);
}

export function currentVisibleProjectIds(): string[] {
  const db = getRawDatabase();
  const actor = db.users.find((u) => u.id === getCurrentActorId());
  if (!actor) return [];
  return db.projects.filter((p) => canViewProject(db, actor, p)).map((p) => p.id);
}

export function readTask(taskId: string): Task | undefined {
  return getRawDatabase().tasks.find((t) => t.id === taskId);
}

export function readBatch(batchId: string): DeliveryBatch | undefined {
  return getRawDatabase().batches.find((b) => b.id === batchId);
}

export function readReport(reportId: string): { report: ReturnType<typeof buildRiskReport>; } | undefined {
  const report = getRawDatabase().reports.find((r) => r.id === reportId);
  return report ? { report } : undefined;
}

export function saveDatabaseForTest(): void {
  saveDatabase(getRawDatabase());
}

export type { CommandResult };

export function entityExists(kind: 'project' | 'batch' | 'report' | 'list' | 'task' | 'user', id: string): boolean {
  const db = getRawDatabase();
  switch (kind) {
    case 'project': return db.projects.some((p) => p.id === id);
    case 'batch': return db.batches.some((b) => b.id === id);
    case 'report': return db.reports.some((r) => r.id === id);
    case 'list': return db.lists.some((l) => l.id === id);
    case 'task': return db.tasks.some((t) => t.id === id);
    case 'user': return db.users.some((u) => u.id === id);
  }
}
