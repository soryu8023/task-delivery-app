import type { Db, Executor } from '../db/client.js';
import type { Actor, ProjectAccess } from '../domain/permissions.js';
import { canEditTaskRow, canManage, loadProjectForActor, requireTaskVisible, taskListScope } from '../domain/permissions.js';
import { addDays, diffDays, isDate } from '../domain/clock.js';
import { newId } from '../domain/ids.js';
import { ApiError, conflict, forbidden, invalidState, notFound, validation } from '../http/errors.js';
import { audit } from '../audit.js';
import { markScheduleChanged } from './report-lifecycle.js';

export interface TaskQuery {
  q?: string;
  view?: string;
  status?: string;
  listId?: string;
  projectId?: string;
  assigneeId?: string;
  priority?: string;
  tags?: string[];
  dueFrom?: string;
  dueTo?: string;
  hasBatch?: boolean;
  sort?: string;
  cursor?: string;
  limit?: number;
  withTotal?: boolean;
}

const PRIORITIES = ['high', 'medium', 'low'] as const;
const RECURRENCES = ['none', 'daily', 'weekly'] as const;

export function mapPriority(p: string, required = false): 'high' | 'medium' | 'low' {
  if (!p) {
    if (required) throw validation({ priority: '优先级必填' });
    return 'medium';
  }
  if ((PRIORITIES as readonly string[]).includes(p)) return p as 'high' | 'medium' | 'low';
  // 旧前端 P0–P3 不映射，明确拒绝，避免静默改变严重程度
  throw validation({ priority: '优先级必须为 high/medium/low（高/中/低）' });
}

export function normalizeTags(tags: unknown): string[] {
  if (tags == null) return [];
  if (!Array.isArray(tags)) throw validation({ tags: '标签必须为数组' });
  const out: string[] = [];
  for (const raw of tags) {
    if (typeof raw !== 'string') throw validation({ tags: '标签必须为字符串' });
    const v = raw.trim();
    if (!v || v.length > 20) throw validation({ tags: '每个标签长度必须为 1–20 个字符' });
    if (!out.includes(v)) out.push(v);
  }
  if (out.length > 10) throw validation({ tags: '每个任务最多 10 个标签' });
  return out;
}

interface TaskInput {
  title?: string;
  description?: string;
  listId?: string;
  assigneeId?: string | null;
  dueDate?: string | null;
  commitmentDate?: string | null;
  priority?: string;
  tags?: unknown;
  estimateHours?: number | null;
  recurrence?: string;
  milestoneIds?: string[];
}

export async function serializeTask(
  db: Db,
  exec: Executor,
  row: Record<string, any>,
  actor: Actor,
  today: string,
): Promise<Record<string, any>> {
  const list = await db.one<Record<string, any>>(exec, 'SELECT * FROM lists WHERE id = ?', [row.list_id]);
  const project = row.project_id
    ? await db.one<Record<string, any>>(exec, 'SELECT id, name FROM projects WHERE id = ?', [row.project_id])
    : undefined;
  const assignee = row.assignee_id
    ? await db.one<Record<string, any>>(exec, 'SELECT id, display_name FROM users WHERE id = ?', [row.assignee_id])
    : undefined;
  const creator = await db.one<Record<string, any>>(exec, 'SELECT id, display_name FROM users WHERE id = ?', [row.creator_id]);
  const completedBy = row.completed_by
    ? await db.one<Record<string, any>>(exec, 'SELECT id, display_name FROM users WHERE id = ?', [row.completed_by])
    : undefined;
  const tagRows = await db.all<{ name: string }>(
    exec,
    'SELECT tg.name FROM task_tags tt JOIN tags tg ON tg.id = tt.tag_id WHERE tt.task_id = ? ORDER BY tg.name',
    [row.id],
  );
  const milestoneRows = await db.all<{ milestone_id: string }>(
    exec,
    'SELECT milestone_id FROM milestone_tasks WHERE task_id = ?',
    [row.id],
  );
  const activeBatch = await db.one<Record<string, any>>(
    exec,
    `SELECT b.id, b.name, b.status FROM task_batch_links l JOIN delivery_batches b ON b.id = l.batch_id
      WHERE l.task_id = ? AND l.active = 1`,
    [row.id],
  );
  const edit = await canEditTaskRow(db, exec, actor, row as any);
  const overdueDays = row.status === 'todo' && row.due_date && row.due_date < today ? diffDays(row.due_date, today) : 0;
  return {
    id: row.id,
    title: row.title,
    description: row.description,
    listId: row.list_id,
    listName: row.list_name_snapshot ?? list?.name ?? null,
    listDeleted: !!list?.deleted_at,
    projectId: row.project_id,
    projectName: project?.name ?? null,
    assigneeId: row.assignee_id,
    assigneeName: assignee?.display_name ?? null,
    creatorId: row.creator_id,
    creatorName: creator?.display_name ?? null,
    dueDate: row.due_date,
    commitmentDate: row.commitment_date ?? null,
    remindAfter: row.remind_after,
    priority: row.priority,
    tags: tagRows.map((t) => t.name),
    estimateHours: row.estimate_hours,
    status: row.status,
    completedAt: row.completed_at,
    completedByName: completedBy?.display_name ?? null,
    recurrence: row.recurrence,
    seriesId: row.series_id,
    periodDueDate: row.period_due_date,
    milestoneIds: milestoneRows.map((m) => m.milestone_id),
    activeBatch: activeBatch ? { id: activeBatch.id, name: activeBatch.name, status: activeBatch.status } : null,
    overdueDays,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    version: row.version,
    capabilities: {
      view: true,
      edit: edit.allowed,
      complete: edit.allowed && row.status === 'todo',
      archive: edit.allowed && row.status === 'done',
      delete: edit.allowed,
      move: edit.allowed,
    },
  };
}

async function upsertTags(tx: Executor, taskId: string, tags: string[], actorId: string, now: string): Promise<void> {
  for (const name of tags) {
    const tag = await tx.execute({ sql: 'SELECT id FROM tags WHERE name = ? COLLATE NOCASE', args: [name] });
    let tagId = tag.rows[0]?.id as string | undefined;
    if (!tagId) {
      tagId = newId('tag');
      await tx.execute({ sql: 'INSERT INTO tags (id, name, created_by, created_at) VALUES (?, ?, ?, ?)', args: [tagId, name, actorId, now] });
    }
    await tx.execute({ sql: 'INSERT OR IGNORE INTO task_tags (task_id, tag_id) VALUES (?, ?)', args: [taskId, tagId] });
  }
}

async function syncMilestones(tx: Executor, taskId: string, milestoneIds: string[]): Promise<void> {
  await tx.execute({ sql: 'DELETE FROM milestone_tasks WHERE task_id = ?', args: [taskId] });
  for (const mid of milestoneIds) {
    await tx.execute({ sql: 'INSERT OR IGNORE INTO milestone_tasks (milestone_id, task_id) VALUES (?, ?)', args: [mid, taskId] });
  }
}

async function writableList(
  db: Db,
  exec: Executor,
  actor: Actor,
  listId: string,
): Promise<{ list: Record<string, any>; access?: ProjectAccess }> {
  const list = await db.one<Record<string, any>>(exec, 'SELECT * FROM lists WHERE id = ? AND deleted_at IS NULL', [listId]);
  if (!list) throw validation({ listId: '清单不存在或已删除' });
  if (list.scope === 'personal') {
    if (list.owner_id !== actor.id) throw notFound();
    return { list };
  }
  const access = await loadProjectForActor(db, exec, list.project_id as string, actor);
  if (!(access.roles.includes('owner') || access.roles.includes('member'))) {
    throw forbidden('仅项目负责人或成员可在项目清单中创建/编辑任务');
  }
  return { list, access };
}

async function inboxOf(db: Db, exec: Executor, actorId: string): Promise<Record<string, any>> {
  const inbox = await db.one<Record<string, any>>(
    exec,
    "SELECT * FROM lists WHERE owner_id = ? AND scope = 'personal' AND is_inbox = 1 AND deleted_at IS NULL",
    [actorId],
  );
  if (!inbox) throw new Error('收件箱缺失');
  return inbox;
}

export async function createTask(
  db: Db,
  tx: Executor,
  actor: Actor,
  input: TaskInput,
  requestId: string,
  ip: string,
  now: string,
  options: { skipScheduleInvalidation?: boolean } = {},
): Promise<Record<string, any>> {
  const title = typeof input.title === 'string' ? input.title.trim() : '';
  const fieldErrors: Record<string, string> = {};
  if (!title || title.length > 120) fieldErrors.title = '标题必填，且不超过 120 个字符';
  if (input.description != null && String(input.description).length > 2000) fieldErrors.description = '描述不超过 2000 个字符';
  const priority = mapPriority(input.priority ?? 'medium');
  const recurrence = (input.recurrence ?? 'none') as string;
  if (!(RECURRENCES as readonly string[]).includes(recurrence)) fieldErrors.recurrence = '重复规则必须为 none/daily/weekly';
  if (input.dueDate != null && input.dueDate !== '' && !isDate(input.dueDate)) fieldErrors.dueDate = '截止日期格式必须为 YYYY-MM-DD';
  if (input.commitmentDate != null && input.commitmentDate !== '' && !isDate(input.commitmentDate)) fieldErrors.commitmentDate = '承诺日期格式必须为 YYYY-MM-DD';
  if (recurrence !== 'none' && !input.dueDate) fieldErrors.dueDate = '重复任务必须填写截止日期';
  if (input.estimateHours != null) {
    const h = Number(input.estimateHours);
    if (!Number.isFinite(h) || h <= 0) fieldErrors.estimateHours = '预估工时必须大于 0';
    else if (Math.round(h * 2) !== h * 2) fieldErrors.estimateHours = '预估工时必须以 0.5 小时为步进';
  }
  if (Object.keys(fieldErrors).length) throw validation(fieldErrors);
  const tags = normalizeTags(input.tags);
  const listId = input.listId || (await inboxOf(db, tx, actor.id)).id;
  const { list, access } = await writableList(db, tx, actor, listId);
  const assigneeId = input.assigneeId ?? null;
  if (list.scope === 'project' && access) {
    if (assigneeId) {
      const member = await db.one(tx, 'SELECT 1 AS x FROM project_members WHERE project_id = ? AND user_id = ?', [
        list.project_id,
        assigneeId,
      ]);
      if (!member) throw validation({ assigneeId: '项目任务负责人必须是项目成员' });
    }
    if (!canManage(access) && assigneeId && assigneeId !== actor.id) {
      throw forbidden('普通成员只能把任务指派给自己');
    }
  } else if (assigneeId) {
    const user = await db.one(tx, 'SELECT status FROM users WHERE id = ?', [assigneeId]);
    if (!user || user.status !== 'active') throw validation({ assigneeId: '负责人必须是有效账号' });
  }
  const milestoneIds = input.milestoneIds ?? [];
  if (milestoneIds.length && list.scope !== 'project') throw validation({ milestoneIds: '个人任务不能设置里程碑' });
  for (const mid of milestoneIds) {
    const m = await db.one(tx, 'SELECT project_id FROM milestones WHERE id = ?', [mid]);
    if (!m || m.project_id !== list.project_id) throw validation({ milestoneIds: '里程碑必须属于任务所在项目' });
  }
  const id = newId('tsk');
  const seriesId = recurrence === 'none' ? null : id;
  const periodDue = recurrence === 'none' ? null : input.dueDate;
  const commitmentDate = input.commitmentDate ? input.commitmentDate : null;
  await tx.execute({
    sql: `INSERT INTO tasks (id, title, description, list_id, project_id, assignee_id, creator_id, due_date, commitment_date, priority,
      estimate_hours, status, series_id, period_due_date, recurrence, version, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'todo', ?, ?, ?, 1, ?, ?)`,
    args: [
      id,
      title,
      input.description ?? '',
      listId,
      list.project_id ?? null,
      assigneeId,
      actor.id,
      input.dueDate || null,
      commitmentDate,
      priority,
      input.estimateHours ?? null,
      seriesId,
      periodDue,
      recurrence,
      now,
      now,
    ],
  });
  await upsertTags(tx, id, tags, actor.id, now);
  await syncMilestones(tx, id, milestoneIds);
  await audit(tx, {
    actorId: actor.id,
    action: 'task.create',
    objectType: 'task',
    objectId: id,
    after: { title, listId, assigneeId, commitmentDate },
    requestId,
    ip,
    at: now,
  });
  if (!options.skipScheduleInvalidation) {
    await markScheduleChanged(db, tx, {
      projectIds: [list.project_id ?? null],
      assigneeIds: [assigneeId],
      reason: 'TASK_SCHEDULE_CHANGED',
      now,
      actorId: actor.id,
      requestId,
      ip,
      triggerObjectId: id,
      comparison: { taskId: id, action: 'create' },
    });
  }
  const row = await db.one<Record<string, any>>(tx, 'SELECT * FROM tasks WHERE id = ?', [id]);
  return serializeTask(db, tx, row!, actor, now.slice(0, 10));
}

export async function updateTask(
  db: Db,
  tx: Executor,
  actor: Actor,
  taskId: string,
  input: TaskInput & { version?: number },
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const { task } = await requireTaskVisible(db, tx, actor, taskId);
  const edit = await canEditTaskRow(db, tx, actor, task as any);
  if (!edit.allowed) throw forbidden('没有编辑该任务的权限');
  if (task.status === 'archived') throw invalidState('归档任务只读，请先取消归档');
  const rawVersion = (input as any).version;
  if (rawVersion == null || typeof rawVersion !== 'number' || !Number.isInteger(rawVersion)) {
    throw validation({ version: 'version 必填且必须为整数' });
  }
  if (rawVersion !== task.version) {
    throw conflict('任务已被其他操作更新，请刷新后重试', { reason: 'VERSION_CONFLICT', currentVersion: task.version });
  }
  const fieldErrors: Record<string, string> = {};
  const title = input.title != null ? String(input.title).trim() : (task.title as string);
  if (!title || title.length > 120) fieldErrors.title = '标题必填，且不超过 120 个字符';
  if (input.description != null && String(input.description).length > 2000) fieldErrors.description = '描述不超过 2000 个字符';
  if (input.dueDate != null && input.dueDate !== '' && !isDate(input.dueDate)) fieldErrors.dueDate = '截止日期格式必须为 YYYY-MM-DD';
  if (input.commitmentDate != null && input.commitmentDate !== '' && !isDate(input.commitmentDate)) fieldErrors.commitmentDate = '承诺日期格式必须为 YYYY-MM-DD';
  const recurrence = (input.recurrence ?? task.recurrence) as string;
  if (recurrence !== 'none' && !(input.dueDate ?? task.due_date)) fieldErrors.dueDate = '重复任务必须填写截止日期';
  if (input.estimateHours != null) {
    const h = Number(input.estimateHours);
    if (!Number.isFinite(h) || h <= 0) fieldErrors.estimateHours = '预估工时必须大于 0';
    else if (Math.round(h * 2) !== h * 2) fieldErrors.estimateHours = '预估工时必须以 0.5 小时为步进';
  }
  if (Object.keys(fieldErrors).length) throw validation(fieldErrors);
  const tags = input.tags !== undefined ? normalizeTags(input.tags) : undefined;
  const targetListId = input.listId ?? (task.list_id as string);
  if (targetListId !== task.list_id) {
    // 编辑中改变清单按移动规则处理；排程失效在本次更新末尾统一触发一次。
    await moveTasks(db, tx, actor, { taskIds: [taskId], targetListId }, requestId, ip, now, { skipScheduleInvalidation: true });
  }
  const assigneeId = input.assigneeId !== undefined ? input.assigneeId : (task.assignee_id as string | null);
  const list = await taskListScope(db, tx, targetListId);
  if (list.scope === 'project' && assigneeId) {
    const member = await db.one(tx, 'SELECT 1 AS x FROM project_members WHERE project_id = ? AND user_id = ?', [
      list.projectId,
      assigneeId,
    ]);
    if (!member) throw validation({ assigneeId: '项目任务负责人必须是项目成员' });
    const access = await loadProjectForActor(db, tx, list.projectId!, actor);
    if (!canManage(access) && assigneeId !== actor.id) throw forbidden('普通成员只能把任务指派给自己');
  }
  const priority = input.priority != null ? mapPriority(input.priority) : (task.priority as string);
  const dueDate = input.dueDate !== undefined ? input.dueDate || null : (task.due_date as string | null);
  const commitmentDate = input.commitmentDate !== undefined ? input.commitmentDate || null : ((task.commitment_date as string | null) ?? null);
  // BE-TSK-06 / BAC-09：本期截止日被编辑后，下一期必须按编辑后的本期截止日计算。
  // 重复任务的 series_id 创建后不变；period_due_date 跟随本期 due_date 同步维护。
  const recurrenceChanged = recurrence !== (task.recurrence as string);
  const dueDateChanged = input.dueDate !== undefined && dueDate !== ((task.due_date as string | null) ?? null);
  let seriesId = (task.series_id as string | null) ?? null;
  let periodDueDate = (task.period_due_date as string | null) ?? null;
  if (recurrence === 'none') {
    seriesId = null;
    periodDueDate = null;
  } else {
    if (!seriesId) seriesId = task.id as string;
    if (recurrenceChanged || dueDateChanged || !periodDueDate) periodDueDate = dueDate;
  }
  if (seriesId && periodDueDate) {
    const clash = await db.one(
      tx,
      'SELECT id FROM tasks WHERE series_id=? AND period_due_date=? AND id<>?',
      [seriesId, periodDueDate, taskId],
    );
    if (clash) throw conflict('重复任务本期日期与已有期次冲突', { reason: 'RECURRENCE_PERIOD_CONFLICT' });
  }
  await tx.execute({
    sql: `UPDATE tasks SET title=?, description=?, assignee_id=?, due_date=?, commitment_date=?, priority=?, estimate_hours=?,
      recurrence=?, series_id=?, period_due_date=?, updated_at=?, version=version+1 WHERE id=?`,
    args: [
      title,
      input.description ?? task.description,
      assigneeId,
      dueDate,
      commitmentDate,
      priority,
      input.estimateHours !== undefined ? input.estimateHours : task.estimate_hours,
      recurrence,
      seriesId,
      periodDueDate,
      now,
      taskId,
    ],
  });
  if (tags) {
    await tx.execute({ sql: 'DELETE FROM task_tags WHERE task_id = ?', args: [taskId] });
    await upsertTags(tx, taskId, tags, actor.id, now);
  }
  if (input.milestoneIds) {
    for (const mid of input.milestoneIds) {
      const m = await db.one(tx, 'SELECT project_id FROM milestones WHERE id = ?', [mid]);
      if (!m || m.project_id !== list.projectId) throw validation({ milestoneIds: '里程碑必须属于任务所在项目' });
    }
    await syncMilestones(tx, taskId, input.milestoneIds);
  }
  await markScheduleChanged(db, tx, {
    projectIds: [task.project_id ?? null, list.projectId ?? null],
    assigneeIds: [task.assignee_id ?? null, assigneeId ?? null],
    predecessorTaskIds: [taskId],
    reason: 'TASK_SCHEDULE_CHANGED',
    now,
    actorId: actor.id,
    requestId,
    ip,
    triggerObjectId: taskId,
    comparison: { taskId, action: 'update' },
  });
  await audit(tx, {
    actorId: actor.id,
    action: 'task.update',
    objectType: 'task',
    objectId: taskId,
    before: { title: task.title, dueDate: task.due_date, commitmentDate: task.commitment_date ?? null, status: task.status },
    after: { title, dueDate, commitmentDate, assigneeId, priority },
    requestId,
    ip,
    at: now,
  });
  const row = await db.one<Record<string, any>>(tx, 'SELECT * FROM tasks WHERE id = ?', [taskId]);
  return serializeTask(db, tx, row!, actor, now.slice(0, 10));
}

export async function completeTask(
  db: Db,
  tx: Executor,
  actor: Actor,
  taskId: string,
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const { task } = await requireTaskVisible(db, tx, actor, taskId);
  const edit = await canEditTaskRow(db, tx, actor, task as any);
  if (!edit.allowed) throw forbidden('没有完成该任务的权限');
  if (task.status === 'archived') throw invalidState('归档任务不能直接完成，请先取消归档');
  if (task.status === 'done') {
    const next = await db.one<{ id: string }>(
      tx,
      'SELECT id FROM tasks WHERE series_id = ? AND period_due_date > ? ORDER BY period_due_date LIMIT 1',
      [task.series_id ?? task.id, task.period_due_date ?? task.due_date],
    );
    const serialized = await serializeTask(db, tx, task, actor, now.slice(0, 10));
    return { task: serialized, generatedTaskId: next?.id ?? null, generatedPeriodDueDate: null, alreadyDone: true };
  }
  let generatedTaskId: string | null = null;
  let generatedPeriodDueDate: string | null = null;
  const recurring = !!task.recurrence && task.recurrence !== 'none';
  const recurringBase = recurring ? ((task.period_due_date as string) || (task.due_date as string)) : null;
  const recurringSeriesId = recurring ? ((task.series_id as string) || taskId) : null;
  if (recurring && (!task.period_due_date || !task.series_id)) {
    // 历史数据兜底：缺 period_due_date/series_id 时按本期 due_date 回填，再参与下一期计算。
    await tx.execute('UPDATE tasks SET period_due_date=COALESCE(period_due_date, ?), series_id=COALESCE(series_id, ?) WHERE id=?', [
      recurringBase,
      recurringSeriesId,
      taskId,
    ]);
  }
  await tx.execute(
    "UPDATE tasks SET status='done', completed_at=?, completed_by=?, updated_at=?, version=version+1 WHERE id=?",
    [now, actor.id, now, taskId],
  );
  if (recurring && recurringBase) {
    const nextDue = addDays(recurringBase, task.recurrence === 'daily' ? 1 : 7);
    const seriesId = recurringSeriesId!;
    const existing = await db.one<{ id: string }>(tx, 'SELECT id FROM tasks WHERE series_id = ? AND period_due_date = ?', [
      seriesId,
      nextDue,
    ]);
    if (existing) {
      generatedTaskId = existing.id;
    } else {
      generatedTaskId = newId('tsk');
      await tx.execute({
        sql: `INSERT INTO tasks (id, title, description, list_id, project_id, assignee_id, creator_id, due_date, commitment_date, priority,
          estimate_hours, status, series_id, period_due_date, recurrence, version, created_at, updated_at)
          VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'todo', ?, ?, ?, 1, ?, ?)`,
        args: [
          generatedTaskId,
          task.title,
          task.description,
          task.list_id,
          task.project_id,
          task.assignee_id,
          task.creator_id,
          nextDue,
          task.commitment_date ?? null,
          task.priority,
          task.estimate_hours,
          seriesId,
          nextDue,
          task.recurrence,
          now,
          now,
        ],
      });
      const tags = await db.all<{ tag_id: string }>(tx, 'SELECT tag_id FROM task_tags WHERE task_id = ?', [taskId]);
      for (const t of tags) {
        await tx.execute({ sql: 'INSERT OR IGNORE INTO task_tags (task_id, tag_id) VALUES (?, ?)', args: [generatedTaskId, t.tag_id] });
      }
      const milestones = await db.all<{ milestone_id: string }>(tx, 'SELECT milestone_id FROM milestone_tasks WHERE task_id = ?', [taskId]);
      for (const m of milestones) {
        await tx.execute({ sql: 'INSERT OR IGNORE INTO milestone_tasks (milestone_id, task_id) VALUES (?, ?)', args: [m.milestone_id, generatedTaskId] });
      }
      await audit(tx, {
        actorId: actor.id,
        action: 'task.create',
        objectType: 'task',
        objectId: generatedTaskId,
        after: { generatedFrom: taskId, periodDueDate: nextDue },
        requestId,
        ip,
        at: now,
      });
    }
    generatedPeriodDueDate = nextDue;
  }
  await markScheduleChanged(db, tx, {
    projectIds: [task.project_id ?? null],
    assigneeIds: [task.assignee_id ?? null],
    predecessorTaskIds: [taskId],
    reason: 'TASK_SCHEDULE_CHANGED',
    now,
    actorId: actor.id,
    requestId,
    ip,
    triggerObjectId: taskId,
    comparison: { taskId, action: 'complete', generatedTaskId },
  });
  await audit(tx, {
    actorId: actor.id,
    action: 'task.complete',
    objectType: 'task',
    objectId: taskId,
    before: { status: task.status },
    after: { status: 'done', generatedTaskId },
    requestId,
    ip,
    at: now,
  });
  const row = await db.one<Record<string, any>>(tx, 'SELECT * FROM tasks WHERE id = ?', [taskId]);
  return {
    task: await serializeTask(db, tx, row!, actor, now.slice(0, 10)),
    generatedTaskId,
    generatedPeriodDueDate,
    alreadyDone: false,
  };
}

export async function reopenTask(
  db: Db,
  tx: Executor,
  actor: Actor,
  taskId: string,
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const { task } = await requireTaskVisible(db, tx, actor, taskId);
  const edit = await canEditTaskRow(db, tx, actor, task as any);
  if (!edit.allowed) throw forbidden('没有恢复该任务的权限');
  if (task.status === 'archived') throw invalidState('归档任务不能直接恢复，请先取消归档');
  if (task.status !== 'done') throw invalidState('只有已完成任务可以恢复');
  await tx.execute(
    "UPDATE tasks SET status='todo', completed_at=NULL, completed_by=NULL, updated_at=?, version=version+1 WHERE id=?",
    [now, taskId],
  );
  await markScheduleChanged(db, tx, {
    projectIds: [task.project_id ?? null],
    assigneeIds: [task.assignee_id ?? null],
    predecessorTaskIds: [taskId],
    reason: 'TASK_SCHEDULE_CHANGED',
    now,
    actorId: actor.id,
    requestId,
    ip,
    triggerObjectId: taskId,
    comparison: { taskId, action: 'reopen' },
  });
  await audit(tx, {
    actorId: actor.id,
    action: 'task.reopen',
    objectType: 'task',
    objectId: taskId,
    before: { status: 'done' },
    after: { status: 'todo' },
    requestId,
    ip,
    at: now,
  });
  const row = await db.one<Record<string, any>>(tx, 'SELECT * FROM tasks WHERE id = ?', [taskId]);
  return serializeTask(db, tx, row!, actor, now.slice(0, 10));
}

export async function postponeTask(
  db: Db,
  tx: Executor,
  actor: Actor,
  taskId: string,
  today: string,
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const { task } = await requireTaskVisible(db, tx, actor, taskId);
  const edit = await canEditTaskRow(db, tx, actor, task as any);
  if (!edit.allowed) throw forbidden('没有延后该任务的权限');
  if (task.status !== 'todo') throw invalidState('只有未完成任务可以延后提醒');
  const remindAfter = addDays(today, 1);
  await tx.execute('UPDATE tasks SET remind_after=?, updated_at=?, version=version+1 WHERE id=?', [
    remindAfter,
    now,
    taskId,
  ]);
  await audit(tx, {
    actorId: actor.id,
    action: 'task.postpone',
    objectType: 'task',
    objectId: taskId,
    before: { remindAfter: task.remind_after },
    after: { remindAfter },
    requestId,
    ip,
    at: now,
  });
  const row = await db.one<Record<string, any>>(tx, 'SELECT * FROM tasks WHERE id = ?', [taskId]);
  return serializeTask(db, tx, row!, actor, today);
}

async function archiveOne(
  db: Db,
  tx: Executor,
  actor: Actor,
  task: Record<string, any>,
  requestId: string,
  ip: string,
  now: string,
): Promise<void> {
  const list = await db.one<{ name: string }>(tx, 'SELECT name FROM lists WHERE id = ?', [task.list_id]);
  await tx.execute(
    "UPDATE tasks SET status='archived', archived_at=?, list_name_snapshot=?, updated_at=?, version=version+1 WHERE id=?",
    [now, list?.name ?? null, now, task.id],
  );
  await audit(tx, {
    actorId: actor.id,
    action: 'task.archive',
    objectType: 'task',
    objectId: task.id,
    before: { status: task.status },
    after: { status: 'archived' },
    requestId,
    ip,
    at: now,
  });
}

export async function archiveTask(
  db: Db,
  tx: Executor,
  actor: Actor,
  taskId: string,
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const { task } = await requireTaskVisible(db, tx, actor, taskId);
  const edit = await canEditTaskRow(db, tx, actor, task as any);
  if (!edit.allowed) throw forbidden('没有归档该任务的权限');
  if (task.status === 'archived') throw invalidState('任务已归档');
  if (task.status !== 'done') throw invalidState('只有已完成任务可以归档');
  await archiveOne(db, tx, actor, task, requestId, ip, now);
  await markScheduleChanged(db, tx, {
    projectIds: [task.project_id ?? null],
    assigneeIds: [task.assignee_id ?? null],
    predecessorTaskIds: [taskId],
    reason: 'TASK_SCHEDULE_CHANGED',
    now,
    actorId: actor.id,
    requestId,
    ip,
    triggerObjectId: taskId,
    comparison: { taskId, action: 'archive' },
  });
  const row = await db.one<Record<string, any>>(tx, 'SELECT * FROM tasks WHERE id = ?', [taskId]);
  return serializeTask(db, tx, row!, actor, now.slice(0, 10));
}

export async function unarchiveTask(
  db: Db,
  tx: Executor,
  actor: Actor,
  taskId: string,
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const { task } = await requireTaskVisible(db, tx, actor, taskId);
  const edit = await canEditTaskRow(db, tx, actor, task as any);
  if (!edit.allowed) throw forbidden('没有取消归档的权限');
  if (task.status !== 'archived') throw invalidState('任务未归档');
  await tx.execute("UPDATE tasks SET status='done', archived_at=NULL, updated_at=?, version=version+1 WHERE id=?", [
    now,
    taskId,
  ]);
  await markScheduleChanged(db, tx, {
    projectIds: [task.project_id ?? null],
    assigneeIds: [task.assignee_id ?? null],
    predecessorTaskIds: [taskId],
    reason: 'TASK_SCHEDULE_CHANGED',
    now,
    actorId: actor.id,
    requestId,
    ip,
    triggerObjectId: taskId,
    comparison: { taskId, action: 'unarchive' },
  });
  await audit(tx, {
    actorId: actor.id,
    action: 'task.unarchive',
    objectType: 'task',
    objectId: taskId,
    before: { status: 'archived' },
    after: { status: 'done' },
    requestId,
    ip,
    at: now,
  });
  const row = await db.one<Record<string, any>>(tx, 'SELECT * FROM tasks WHERE id = ?', [taskId]);
  return serializeTask(db, tx, row!, actor, now.slice(0, 10));
}

export async function deleteTask(
  db: Db,
  tx: Executor,
  actor: Actor,
  taskId: string,
  requestId: string,
  ip: string,
  now: string,
): Promise<{ deleted: true }> {
  const { task } = await requireTaskVisible(db, tx, actor, taskId);
  const edit = await canEditTaskRow(db, tx, actor, task as any);
  if (!edit.allowed) throw forbidden('没有删除该任务的权限');
  const locked = await db.one(
    tx,
    `SELECT 1 AS x FROM task_batch_links l JOIN delivery_batches b ON b.id = l.batch_id
      WHERE l.task_id = ? AND b.status <> 'cancelled' LIMIT 1`,
    [taskId],
  );
  if (locked) {
    throw new ApiError('BATCH_TASK_LOCKED', '任务关联未取消的交付批次，不能删除', {
      details: { reason: 'TASK_HAS_ACTIVE_BATCH' },
    });
  }
  await tx.execute('UPDATE tasks SET deleted_at=?, updated_at=?, version=version+1 WHERE id=?', [now, now, taskId]);
  await markScheduleChanged(db, tx, {
    projectIds: [task.project_id ?? null],
    assigneeIds: [task.assignee_id ?? null],
    predecessorTaskIds: [taskId],
    reason: 'TASK_SCHEDULE_CHANGED',
    now,
    actorId: actor.id,
    requestId,
    ip,
    triggerObjectId: taskId,
    comparison: { taskId, action: 'delete' },
  });
  await audit(tx, {
    actorId: actor.id,
    action: 'task.delete',
    objectType: 'task',
    objectId: taskId,
    before: { title: task.title, status: task.status },
    requestId,
    ip,
    at: now,
  });
  return { deleted: true };
}

/** 批量归档：先在事务内逐条预检，任一失败整批不写。 */
export async function batchArchive(
  db: Db,
  tx: Executor,
  actor: Actor,
  taskIds: string[],
  requestId: string,
  ip: string,
  now: string,
): Promise<{ archived: string[]; count: number }> {
  const ids = [...new Set(taskIds)];
  if (!ids.length || ids.length > 100) throw validation({ taskIds: '任务数量必须为 1–100' });
  const failures: Array<{ taskId: string; code: string; message: string }> = [];
  const tasks: Record<string, any>[] = [];
  for (const id of ids) {
    const task = await db.one<Record<string, any>>(tx, 'SELECT * FROM tasks WHERE id = ? AND deleted_at IS NULL', [id]);
    if (!task) {
      failures.push({ taskId: id, code: 'NOT_FOUND', message: '任务不存在或已删除' });
      continue;
    }
    const edit = await canEditTaskRow(db, tx, actor, task as any);
    if (!edit.allowed) {
      failures.push({ taskId: id, code: 'FORBIDDEN', message: '没有归档该任务的权限' });
      continue;
    }
    if (task.status !== 'done') {
      failures.push({ taskId: id, code: 'INVALID_STATE', message: '只有已完成任务可以归档' });
      continue;
    }
    tasks.push(task);
  }
  if (failures.length) {
    throw new ApiError('BATCH_OPERATION_REJECTED', `有 ${failures.length} 条任务不满足归档规则，整批未执行`, {
      details: { items: failures },
    });
  }
  for (const task of tasks) await archiveOne(db, tx, actor, task, requestId, ip, now);
  await markScheduleChanged(db, tx, {
    projectIds: tasks.map((t) => t.project_id ?? null),
    assigneeIds: tasks.map((t) => t.assignee_id ?? null),
    predecessorTaskIds: tasks.map((t) => t.id as string),
    reason: 'TASK_SCHEDULE_CHANGED',
    now,
    actorId: actor.id,
    requestId,
    ip,
    comparison: { action: 'batch_archive', taskIds: tasks.map((t) => t.id) },
  });
  return { archived: tasks.map((t) => t.id as string), count: tasks.length };
}

export async function moveTasks(
  db: Db,
  tx: Executor,
  actor: Actor,
  input: { taskIds: string[]; targetListId: string },
  requestId: string,
  ip: string,
  now: string,
  options: { skipScheduleInvalidation?: boolean } = {},
): Promise<{ moved: string[]; clearedMilestoneIds: string[] }> {
  const ids = [...new Set(input.taskIds ?? [])];
  if (!ids.length || ids.length > 100) throw validation({ taskIds: '任务数量必须为 1–100' });
  if (!input.targetListId) throw validation({ targetListId: '目标清单必填' });
  const target = await db.one<Record<string, any>>(tx, 'SELECT * FROM lists WHERE id = ? AND deleted_at IS NULL', [
    input.targetListId,
  ]);
  if (!target) throw validation({ targetListId: '目标清单不存在或已删除' });
  let targetAccess: ProjectAccess | undefined;
  if (target.scope === 'personal') {
    if (target.owner_id !== actor.id) throw notFound();
  } else {
    targetAccess = await loadProjectForActor(db, tx, target.project_id as string, actor);
    if (!(targetAccess.roles.includes('owner') || targetAccess.roles.includes('member'))) {
      throw forbidden('没有目标项目清单的编辑权限');
    }
  }
  const failures: Array<{ taskId: string; code: string; message: string }> = [];
  const tasks: Record<string, any>[] = [];
  for (const id of ids) {
    const task = await db.one<Record<string, any>>(tx, 'SELECT * FROM tasks WHERE id = ? AND deleted_at IS NULL', [id]);
    if (!task) {
      failures.push({ taskId: id, code: 'NOT_FOUND', message: '任务不存在或已删除' });
      continue;
    }
    const edit = await canEditTaskRow(db, tx, actor, task as any);
    if (!edit.allowed) {
      failures.push({ taskId: id, code: 'FORBIDDEN', message: '没有移动该任务的权限' });
      continue;
    }
    if (task.status === 'archived') {
      failures.push({ taskId: id, code: 'INVALID_STATE', message: '归档任务只读，不能移动' });
      continue;
    }
    const batches = await db.all<{ project_id: string; status: string }>(
      tx,
      `SELECT b.project_id, b.status FROM task_batch_links l JOIN delivery_batches b ON b.id = l.batch_id
        WHERE l.task_id = ? AND b.status <> 'cancelled'`,
      [id],
    );
    if (batches.length) {
      if (target.scope === 'personal') {
        failures.push({ taskId: id, code: 'BATCH_TASK_LOCKED', message: '任务关联未取消的交付批次，不能移到个人清单' });
        continue;
      }
      if (!batches.every((b) => b.project_id === target.project_id)) {
        failures.push({ taskId: id, code: 'BATCH_TASK_LOCKED', message: '任务关联其他项目的交付批次，不能跨项目移动' });
        continue;
      }
    }
    const targetProjectId = target.scope === 'project' ? (target.project_id as string) : null;
    if (target.scope === 'personal' && task.project_id) {
      const milestone = await db.one(tx, 'SELECT 1 AS x FROM milestone_tasks WHERE task_id = ? LIMIT 1', [id]);
      const dep = await db.one(tx, 'SELECT 1 AS x FROM task_dependencies WHERE predecessor_id = ? OR successor_id = ? LIMIT 1', [
        id,
        id,
      ]);
      if (milestone || dep) {
        failures.push({
          taskId: id,
          code: 'BATCH_TASK_LOCKED',
          message: '项目任务存在里程碑或依赖关联，不能移入个人清单',
        });
        continue;
      }
    }
    if (targetProjectId && task.assignee_id) {
      const member = await db.one(tx, 'SELECT 1 AS x FROM project_members WHERE project_id = ? AND user_id = ?', [
        targetProjectId,
        task.assignee_id,
      ]);
      if (!member) {
        failures.push({ taskId: id, code: 'BATCH_TASK_LOCKED', message: '任务负责人不是目标项目成员' });
        continue;
      }
    }
    tasks.push(task);
  }
  if (failures.length) {
    throw new ApiError('BATCH_TASK_LOCKED', `有 ${failures.length} 条任务不满足目标清单规则，整批未移动`, {
      details: { items: failures },
    });
  }
  const targetProjectId = target.scope === 'project' ? (target.project_id as string) : null;
  for (const task of tasks) {
    await tx.execute(
      'UPDATE tasks SET list_id=?, project_id=?, assignee_id=?, updated_at=?, version=version+1 WHERE id=?',
      [
        input.targetListId,
        targetProjectId,
        target.scope === 'personal' ? null : task.assignee_id,
        now,
        task.id,
      ],
    );
    await audit(tx, {
      actorId: actor.id,
      action: 'task.move',
      objectType: 'task',
      objectId: task.id,
      before: { listId: task.list_id, projectId: task.project_id },
      after: { listId: input.targetListId, projectId: targetProjectId },
      requestId,
      ip,
      at: now,
    });
  }
  if (!options.skipScheduleInvalidation) {
    await markScheduleChanged(db, tx, {
      projectIds: [...tasks.map((t) => t.project_id ?? null), targetProjectId],
      assigneeIds: tasks.map((t) => t.assignee_id ?? null),
      predecessorTaskIds: tasks.map((t) => t.id as string),
      reason: 'TASK_SCHEDULE_CHANGED',
      now,
      actorId: actor.id,
      requestId,
      ip,
      comparison: { action: 'move', taskIds: tasks.map((t) => t.id), targetListId: input.targetListId },
    });
  }
  return { moved: tasks.map((t) => t.id as string), clearedMilestoneIds: [] };
}

interface TaskSortSpec {
  expr: string;
  dir: 'ASC' | 'DESC';
  alias: string;
}

const TASK_SORT_SPECS: Record<string, TaskSortSpec[]> = {
  default: [
    { expr: "CASE t.status WHEN 'todo' THEN 0 WHEN 'done' THEN 1 ELSE 2 END", dir: 'ASC', alias: '_k_status' },
    { expr: '(t.due_date IS NULL)', dir: 'ASC', alias: '_k_due_null' },
    { expr: "COALESCE(t.due_date, '')", dir: 'ASC', alias: '_k_due' },
    { expr: "CASE t.priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END", dir: 'ASC', alias: '_k_prio' },
    { expr: 't.created_at', dir: 'DESC', alias: '_k_created' },
  ],
  due_asc: [
    { expr: '(t.due_date IS NULL)', dir: 'ASC', alias: '_k_due_null' },
    { expr: "COALESCE(t.due_date, '')", dir: 'ASC', alias: '_k_due' },
    { expr: 't.created_at', dir: 'DESC', alias: '_k_created' },
  ],
  due_desc: [
    { expr: '(t.due_date IS NULL)', dir: 'ASC', alias: '_k_due_null' },
    { expr: "COALESCE(t.due_date, '')", dir: 'DESC', alias: '_k_due' },
    { expr: 't.created_at', dir: 'DESC', alias: '_k_created' },
  ],
  priority_desc: [
    { expr: "CASE t.priority WHEN 'high' THEN 0 WHEN 'medium' THEN 1 ELSE 2 END", dir: 'ASC', alias: '_k_prio' },
    { expr: '(t.due_date IS NULL)', dir: 'ASC', alias: '_k_due_null' },
    { expr: "COALESCE(t.due_date, '')", dir: 'ASC', alias: '_k_due' },
  ],
  created_desc: [{ expr: 't.created_at', dir: 'DESC', alias: '_k_created' }],
  updated_desc: [{ expr: 't.updated_at', dir: 'DESC', alias: '_k_updated' }],
};

function encodeTaskCursor(sort: string, keys: Array<string | number>, id: string): string {
  return Buffer.from(JSON.stringify({ v: 1, s: sort, k: keys, id }), 'utf8').toString('base64url');
}

function decodeTaskCursor(
  cursor: string,
  sort: string,
  specs: TaskSortSpec[],
): { k: Array<string | number>; id: string } {
  let decoded: any;
  try {
    decoded = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
  } catch {
    throw validation({ cursor: '分页游标非法' });
  }
  if (
    !decoded ||
    typeof decoded !== 'object' ||
    decoded.v !== 1 ||
    decoded.s !== sort ||
    !Array.isArray(decoded.k) ||
    decoded.k.length !== specs.length ||
    typeof decoded.id !== 'string' ||
    !decoded.id
  ) {
    throw validation({ cursor: '分页游标非法' });
  }
  for (const v of decoded.k) {
    if (typeof v !== 'string' && typeof v !== 'number') throw validation({ cursor: '分页游标非法' });
  }
  return { k: decoded.k, id: decoded.id };
}

export async function listTasks(
  db: Db,
  actor: Actor,
  query: TaskQuery,
  today: string,
): Promise<Record<string, any>> {
  const where: string[] = ['t.deleted_at IS NULL'];
  const args: Array<string | number> = [];
  if (query.view === 'archive') {
    where[0] = "t.deleted_at IS NULL AND t.status = 'archived'";
  } else if (query.view === 'today') {
    where.push("t.status = 'todo' AND t.due_date = ?");
    args.push(today);
  } else if (query.view === 'overdue') {
    where.push("t.status = 'todo' AND t.due_date IS NOT NULL AND t.due_date < ?");
    args.push(today);
  } else if (query.status && query.status !== 'all') {
    if (!['todo', 'done', 'archived'].includes(query.status)) throw validation({ status: '状态筛选非法' });
    where.push('t.status = ?');
    args.push(query.status);
  } else if (!query.status || query.status === 'all') {
    if (query.view !== 'archive') where.push("t.status <> 'archived'");
  }
  if (query.listId) {
    where.push('t.list_id = ?');
    args.push(query.listId);
  }
  if (query.projectId) {
    where.push('t.project_id = ?');
    args.push(query.projectId);
  }
  if (query.assigneeId) {
    where.push('t.assignee_id = ?');
    args.push(query.assigneeId);
  }
  if (query.priority) {
    where.push('t.priority = ?');
    args.push(mapPriority(query.priority));
  }
  if (query.dueFrom) {
    where.push('t.due_date >= ?');
    args.push(query.dueFrom);
  }
  if (query.dueTo) {
    where.push('t.due_date <= ?');
    args.push(query.dueTo);
  }
  if (query.hasBatch === true) where.push('t.active_batch_id IS NOT NULL');
  if (query.hasBatch === false) where.push('t.active_batch_id IS NULL');
  if (query.q) {
    const q = `%${query.q.replace(/[%_\\]/g, (m) => `\\${m}`).toLowerCase()}%`;
    where.push(`(lower(t.title) LIKE ? ESCAPE '\\' OR lower(t.description) LIKE ? ESCAPE '\\' OR EXISTS (
      SELECT 1 FROM task_tags tt JOIN tags tg ON tg.id = tt.tag_id WHERE tt.task_id = t.id AND lower(tg.name) LIKE ? ESCAPE '\\'))`);
    args.push(q, q, q);
  }
  if (query.tags?.length) {
    for (const tag of query.tags) {
      where.push('EXISTS (SELECT 1 FROM task_tags tt JOIN tags tg ON tg.id = tt.tag_id WHERE tt.task_id=t.id AND tg.name = ? COLLATE NOCASE)');
      args.push(tag);
    }
  }
  // 可见范围
  where.push(`(
    (l.scope = 'personal' AND l.owner_id = ?)
    OR (l.scope = 'project' AND EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id = l.project_id AND pm.user_id = ?))
  )`);
  args.push(actor.id, actor.id);

  const sortName = query.sort ?? 'default';
  const specs = TASK_SORT_SPECS[sortName];
  if (!specs) throw validation({ sort: '排序参数非法' });
  if (query.limit !== undefined && (typeof query.limit !== 'number' || !Number.isInteger(query.limit) || query.limit < 1 || query.limit > 200)) {
    throw validation({ limit: 'limit 必须为 1–200 的整数' });
  }
  const limit = query.limit ?? 50;

  const totalRow = await db.one<{ c: number }>(
    db.client,
    `SELECT COUNT(*) AS c FROM tasks t JOIN lists l ON l.id = t.list_id WHERE ${where.join(' AND ')}`,
    args,
  );

  const pageWhere = [...where];
  const pageArgs = [...args];
  if (query.cursor) {
    const cursor = decodeTaskCursor(query.cursor, sortName, specs);
    const clauses: string[] = [];
    for (let i = 0; i < specs.length; i += 1) {
      const parts: string[] = [];
      for (let j = 0; j < i; j += 1) {
        parts.push(`${specs[j].expr} = ?`);
        pageArgs.push(cursor.k[j]);
      }
      const op = specs[i].dir === 'ASC' ? '>' : '<';
      parts.push(`${specs[i].expr} ${op} ?`);
      pageArgs.push(cursor.k[i]);
      clauses.push(`(${parts.join(' AND ')})`);
    }
    const equalParts: string[] = [];
    for (let j = 0; j < specs.length; j += 1) {
      equalParts.push(`${specs[j].expr} = ?`);
      pageArgs.push(cursor.k[j]);
    }
    clauses.push(`(${equalParts.join(' AND ')} AND t.id > ?)`);
    pageArgs.push(cursor.id);
    pageWhere.push(`(${clauses.join(' OR ')})`);
  }

  const selectKeys = specs.map((s) => `${s.expr} AS ${s.alias}`).join(', ');
  const orderSql = [...specs.map((s) => `${s.expr} ${s.dir}`), 't.id ASC'].join(', ');
  const rows = await db.all<Record<string, any>>(
    db.client,
    `SELECT t.*, l.name AS list_name_live, l.deleted_at AS list_deleted, ${selectKeys}
       FROM tasks t JOIN lists l ON l.id = t.list_id
      WHERE ${pageWhere.join(' AND ')}
      ORDER BY ${orderSql}
      LIMIT ?`,
    [...pageArgs, limit + 1],
  );
  const hasMore = rows.length > limit;
  const page = rows.slice(0, limit);
  const items = [];
  for (const row of page) items.push(await serializeTask(db, db.client, row, actor, today));
  const last = page[page.length - 1];
  const nextCursor =
    hasMore && last ? encodeTaskCursor(sortName, specs.map((s) => last[s.alias] as string | number), last.id as string) : null;
  return {
    items,
    nextCursor,
    hasMore,
    total: query.withTotal === false ? undefined : Number(totalRow?.c ?? 0),
  };
}

export async function getTask(db: Db, actor: Actor, taskId: string, today: string): Promise<Record<string, any>> {
  const { task } = await requireTaskVisible(db, db.client, actor, taskId);
  const serialized = await serializeTask(db, db.client, task, actor, today);
  const prev = task.series_id
    ? await db.one<{ id: string }>(
        db.client,
        'SELECT id FROM tasks WHERE series_id = ? AND period_due_date < ? ORDER BY period_due_date DESC LIMIT 1',
        [task.series_id, task.period_due_date],
      )
    : undefined;
  const next = task.series_id
    ? await db.one<{ id: string }>(
        db.client,
        'SELECT id FROM tasks WHERE series_id = ? AND period_due_date > ? ORDER BY period_due_date ASC LIMIT 1',
        [task.series_id, task.period_due_date],
      )
    : undefined;
  (serialized as any).series = task.series_id
    ? { seriesId: task.series_id, previousTaskId: prev?.id ?? null, nextTaskId: next?.id ?? null, periodDueDate: task.period_due_date }
    : null;
  return serialized;
}

export async function completionStats(
  db: Db,
  actor: Actor,
  today: string,
  timezone: string,
  query: { projectId?: string; assigneeId?: string },
): Promise<Record<string, any>> {
  const from = addDays(today, -6);
  const where = ["t.status IN ('done','archived')", 't.completed_at IS NOT NULL', 't.deleted_at IS NULL'];
  const args: Array<string | number> = [];
  const target = query.assigneeId ?? actor.id;
  // BE-PRM-03 / BAC-05/14：不得通过 assigneeId 读取他人个人清单任务。
  // 查看他人统计必须显式限定到一个自己可见的项目范围；无 projectId 时只允许本人。
  if (target !== actor.id) {
    if (!query.projectId) throw forbidden('只能查看本人完成统计；查看成员工时请限定项目');
  }
  if (query.projectId) {
    await loadProjectForActor(db, db.client, query.projectId, actor);
    where.push('t.project_id = ?');
    args.push(query.projectId);
    if (query.assigneeId) {
      where.push('t.assignee_id = ?');
      args.push(target);
    }
  } else {
    where.push('t.assignee_id = ?');
    args.push(target);
    where.push(`(
      (t.project_id IS NULL AND l.owner_id = ?)
      OR (t.project_id IS NOT NULL AND EXISTS (
        SELECT 1 FROM project_members pm WHERE pm.project_id=t.project_id AND pm.user_id=?))
    )`);
    args.push(actor.id, actor.id);
  }
  const rows = await db.all<Record<string, any>>(
    db.client,
    `SELECT t.* FROM tasks t JOIN lists l ON l.id=t.list_id WHERE ${where.join(' AND ')}`,
    args,
  );
  const days: Array<{ date: string; completed: number; onTime: number; overdue: number }> = [];
  for (let i = 0; i < 7; i += 1) days.push({ date: addDays(from, i), completed: 0, onTime: 0, overdue: 0 });
  const taskIds: string[] = [];
  for (const row of rows) {
    const date = new Intl.DateTimeFormat('en-CA', {
      timeZone: timezone,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date(row.completed_at as string));
    const bucket = days.find((d) => d.date === date);
    if (!bucket) continue;
    bucket.completed += 1;
    if (row.due_date && date > (row.due_date as string)) bucket.overdue += 1;
    else bucket.onTime += 1;
    taskIds.push(row.id as string);
  }
  return { from, to: today, total: taskIds.length, days, taskIds };
}

// ----------------------------- 清单 -----------------------------

export async function createList(
  db: Db,
  tx: Executor,
  actor: Actor,
  input: { name?: string; scope?: string; projectId?: string },
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const name = (input.name ?? '').trim();
  if (!name || name.length > 80) throw validation({ name: '清单名称必填，且不超过 80 个字符' });
  const scope = input.scope ?? 'personal';
  if (scope !== 'personal' && scope !== 'project') throw validation({ scope: '清单类型非法' });
  let projectId: string | null = null;
  if (scope === 'project') {
    if (!input.projectId) throw validation({ projectId: '项目清单必须指定项目' });
    const access = await loadProjectForActor(db, tx, input.projectId, actor);
    if (!canManage(access)) throw forbidden('仅项目负责人可创建项目清单');
    projectId = input.projectId;
  }
  const id = newId('lst');
  await tx.execute(
    'INSERT INTO lists (id, name, scope, owner_id, project_id, is_inbox, sort_order, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0, ?, ?)',
    [id, name, scope, actor.id, projectId, now, now],
  );
  await audit(tx, { actorId: actor.id, action: 'list.create', objectType: 'list', objectId: id, after: { name, scope, projectId }, requestId, ip, at: now });
  return { id, name, scope, projectId, isInbox: false, deleted: false };
}

export async function renameList(
  db: Db,
  tx: Executor,
  actor: Actor,
  listId: string,
  name: string,
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const list = await db.one<Record<string, any>>(tx, 'SELECT * FROM lists WHERE id = ? AND deleted_at IS NULL', [listId]);
  if (!list) throw notFound('清单不存在');
  if (list.scope === 'personal') {
    if (list.owner_id !== actor.id) throw notFound();
  } else {
    const access = await loadProjectForActor(db, tx, list.project_id as string, actor);
    if (!canManage(access)) throw forbidden('仅项目负责人可重命名项目清单');
  }
  const trimmed = name.trim();
  if (!trimmed || trimmed.length > 80) throw validation({ name: '清单名称必填，且不超过 80 个字符' });
  await tx.execute('UPDATE lists SET name=?, updated_at=? WHERE id=?', [trimmed, now, listId]);
  await audit(tx, { actorId: actor.id, action: 'list.rename', objectType: 'list', objectId: listId, before: { name: list.name }, after: { name: trimmed }, requestId, ip, at: now });
  return { id: listId, name: trimmed };
}

export async function deleteList(
  db: Db,
  tx: Executor,
  actor: Actor,
  listId: string,
  migrateTo: string | undefined,
  requestId: string,
  ip: string,
  now: string,
): Promise<{ deleted: true; migrated: number }> {
  const list = await db.one<Record<string, any>>(tx, 'SELECT * FROM lists WHERE id = ? AND deleted_at IS NULL', [listId]);
  if (!list) throw notFound('清单不存在');
  if (list.scope === 'personal') {
    if (list.owner_id !== actor.id) throw notFound();
    if (list.is_inbox === 1) throw invalidState('收件箱不可删除');
  } else {
    const access = await loadProjectForActor(db, tx, list.project_id as string, actor);
    if (!canManage(access)) throw forbidden('仅项目负责人可删除项目清单');
  }
  const open = await db.one<{ c: number }>(
    tx,
    "SELECT COUNT(*) AS c FROM tasks WHERE list_id = ? AND deleted_at IS NULL AND status <> 'archived'",
    [listId],
  );
  let migrated = 0;
  if (Number(open?.c ?? 0) > 0) {
    if (!migrateTo) {
      throw conflict('清单下仍有未归档任务，请先迁移', {
        reason: 'LIST_HAS_UNARCHIVED_TASKS',
        count: Number(open?.c ?? 0),
      });
    }
    const target = await db.one<Record<string, any>>(tx, 'SELECT * FROM lists WHERE id = ? AND deleted_at IS NULL', [migrateTo]);
    if (!target) throw validation({ migrateTo: '目标清单不存在' });
    if (target.scope !== list.scope) throw validation({ migrateTo: '只能迁移到同类型清单' });
    if (list.scope === 'project' && target.project_id !== list.project_id) throw validation({ migrateTo: '只能迁移到同项目清单' });
    if (list.scope === 'personal' && target.owner_id !== actor.id) throw notFound();
    const rows = await db.all<Record<string, any>>(tx, "SELECT * FROM tasks WHERE list_id = ? AND deleted_at IS NULL AND status <> 'archived'", [listId]);
    for (const task of rows) {
      if (target.scope === 'project' && task.assignee_id) {
        const member = await db.one(tx, 'SELECT 1 AS x FROM project_members WHERE project_id=? AND user_id=?', [target.project_id, task.assignee_id]);
        if (!member) throw conflict('迁移后任务负责人不是目标项目成员，请先调整负责人', { taskId: task.id });
      }
    }
    for (const task of rows) {
      await tx.execute('UPDATE tasks SET list_id=?, project_id=?, updated_at=?, version=version+1 WHERE id=?', [
        migrateTo,
        target.scope === 'project' ? target.project_id : null,
        now,
        task.id,
      ]);
    }
    migrated = rows.length;
    await markScheduleChanged(db, tx, {
      projectIds: [list.project_id ?? null, target.project_id ?? null],
      assigneeIds: rows.map((r) => r.assignee_id ?? null),
      predecessorTaskIds: rows.map((r) => r.id as string),
      reason: 'TASK_SCHEDULE_CHANGED',
      now,
      actorId: actor.id,
      requestId,
      ip,
      comparison: { action: 'list_delete_migrate', listId, migrateTo },
    });
  }
  await tx.execute('UPDATE lists SET deleted_at=?, updated_at=? WHERE id=?', [now, now, listId]);
  await audit(tx, { actorId: actor.id, action: 'list.delete', objectType: 'list', objectId: listId, before: { name: list.name }, after: { deleted: true, migrated }, requestId, ip, at: now });
  return { deleted: true, migrated };
}

export async function listLists(db: Db, actor: Actor): Promise<Record<string, any>> {
  const rows = await db.all<Record<string, any>>(
    db.client,
    `SELECT * FROM lists WHERE deleted_at IS NULL AND (
      (scope='personal' AND owner_id = ?) OR
      (scope='project' AND EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=lists.project_id AND pm.user_id=?))
    ) ORDER BY scope DESC, sort_order, created_at`,
    [actor.id, actor.id],
  );
  return {
    items: rows.map((l) => ({
      id: l.id,
      name: l.name,
      scope: l.scope,
      ownerId: l.owner_id,
      projectId: l.project_id,
      isInbox: l.is_inbox === 1,
      sortOrder: l.sort_order,
      deleted: false,
    })),
  };
}
