import type { Db, Executor } from '../db/client.js';
import type { Actor } from './permissions.js';

/**
 * BE-PRM-08 / BE-RSK-07 / BAC-06 / BAC-27：
 * 报告、实时风险摘要与兼容读模型都必须按“当前查看者”投影。
 * 生成时使用同一套可见性判断，避免把隐藏项目/任务写入正文；
 * 读取时再对已落库快照做一次投影，覆盖“生成者可见、查看者不可见”的情况。
 */

interface TaskInfo {
  id: string;
  title: string;
  projectId: string | null;
  creatorId: string | null;
  assigneeId: string | null;
  listId: string | null;
}

export interface ViewerScope {
  actorId: string;
  projectIds: Set<string>;
  userIds: Set<string>;
  taskCache: Map<string, TaskInfo | null>;
  listOwnerCache: Map<string, string | null>;
}

export interface ProjectedRiskItem {
  id: string;
  category: string;
  severity: string;
  reason: string;
  affectedTask: { id: string; title: string } | { redacted: true } | null;
  affectedMilestone: { id: string; name: string } | { redacted: true } | null;
  originalDate: string | null;
  projectedDate: string | null;
  delayDays: number | null;
  nextRole: string;
  nextUser: { id: string; displayName: string } | null;
  evidenceRefs: Array<Record<string, unknown>>;
  path: Array<{ from: string; to: string; delayDays: number }>;
}

const HIDDEN_DEPENDENCY_REASON = '存在跨项目依赖，部分依据不可见，结论可能被低估';
const HIDDEN_TASK_REASON = '该风险涉及无权限查看的任务';
const HIDDEN_PERSON_PLACEHOLDER = '（无权限查看的人员）';

export async function buildViewerScope(db: Db, exec: Executor, actor: Actor): Promise<ViewerScope> {
  const rows = await db.all<{ project_id: string }>(exec, 'SELECT project_id FROM project_members WHERE user_id=?', [
    actor.id,
  ]);
  const projectIds = new Set(rows.map((r) => r.project_id));
  const userIds = new Set<string>([actor.id]);
  if (projectIds.size) {
    const placeholders = [...projectIds].map(() => '?').join(',');
    const members = await db.all<{ user_id: string }>(
      exec,
      `SELECT DISTINCT user_id FROM project_members WHERE project_id IN (${placeholders})`,
      [...projectIds],
    );
    for (const member of members) userIds.add(member.user_id);
  }
  return { actorId: actor.id, projectIds, userIds, taskCache: new Map(), listOwnerCache: new Map() };
}

/** 与 `projectSchedule` 的节点口径保持一致：只有项目内任务按项目成员可见。 */
export function scheduleNodeVisible(scope: ViewerScope | undefined, projectId: string | null | undefined): boolean {
  if (!scope) return true;
  return !!projectId && scope.projectIds.has(projectId);
}

async function loadTaskInfo(db: Db, exec: Executor, scope: ViewerScope, taskId: string): Promise<TaskInfo | null> {
  if (scope.taskCache.has(taskId)) return scope.taskCache.get(taskId) ?? null;
  const row = await db.one<Record<string, any>>(
    exec,
    'SELECT id, title, project_id, creator_id, assignee_id, list_id FROM tasks WHERE id=?',
    [taskId],
  );
  const info = row
    ? {
        id: row.id as string,
        title: row.title as string,
        projectId: (row.project_id as string | null) ?? null,
        creatorId: (row.creator_id as string | null) ?? null,
        assigneeId: (row.assignee_id as string | null) ?? null,
        listId: (row.list_id as string | null) ?? null,
      }
    : null;
  scope.taskCache.set(taskId, info);
  return info;
}

async function taskVisible(db: Db, exec: Executor, scope: ViewerScope, info: TaskInfo | null): Promise<boolean> {
  if (!info) return false;
  if (info.projectId) return scope.projectIds.has(info.projectId);
  // 个人清单任务：只对本人可见，不能因为“没有 project_id”就放行。
  if (info.creatorId === scope.actorId || info.assigneeId === scope.actorId) return true;
  if (!info.listId) return false;
  if (!scope.listOwnerCache.has(info.listId)) {
    const list = await db.one<{ owner_id: string | null }>(exec, 'SELECT owner_id FROM lists WHERE id=?', [info.listId]);
    scope.listOwnerCache.set(info.listId, list?.owner_id ?? null);
  }
  return scope.listOwnerCache.get(info.listId) === scope.actorId;
}

function safeJson<T>(value: unknown, fallback: T): T {
  if (typeof value !== 'string' || !value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}

export async function projectRiskItem(
  db: Db,
  exec: Executor,
  scope: ViewerScope,
  item: Record<string, any>,
): Promise<ProjectedRiskItem> {
  const category = String(item.category ?? '');
  const affectedTaskId = (item.affected_task_id as string | null) ?? null;
  const affectedMilestoneId = (item.affected_milestone_id as string | null) ?? null;
  const task = affectedTaskId ? await loadTaskInfo(db, exec, scope, affectedTaskId) : null;
  const taskIsVisible = await taskVisible(db, exec, scope, task);
  const milestone = affectedMilestoneId
    ? await db.one<{ id: string; name: string; project_id: string | null }>(
        exec,
        'SELECT id, name, project_id FROM milestones WHERE id=?',
        [affectedMilestoneId],
      )
    : undefined;

  let reason = String(item.reason ?? '');
  let affectedTask: ProjectedRiskItem['affectedTask'] = null;
  let affectedMilestone: ProjectedRiskItem['affectedMilestone'] = null;
  let originalDate = (item.original_date as string | null) ?? null;
  let projectedDate = (item.projected_date as string | null) ?? null;

  if (task) {
    if (taskIsVisible) {
      affectedTask = { id: task.id, title: task.title };
    } else {
      // 隐藏任务不返回 ID/标题/日期；保留风险项本身用于解释“存在不可见影响”。
      affectedTask = { redacted: true };
      reason = HIDDEN_TASK_REASON;
      originalDate = null;
      projectedDate = null;
    }
  }
  if (milestone) {
    affectedMilestone = milestone.project_id && scope.projectIds.has(milestone.project_id)
      ? { id: milestone.id, name: milestone.name }
      : { redacted: true };
  }

  // 跨项目依赖：只要来源里存在查看者不可见的项目，就退回固定文案。
  // 旧报告只有拼好的正文，无法核对来源时同样隐藏明细（不猜测）。
  if (category === 'dependency') {
    if (!task) {
      reason = HIDDEN_DEPENDENCY_REASON;
    } else {
      const predecessors = await db.all<{ predecessor_id: string; project_id: string | null }>(
        exec,
        `SELECT d.predecessor_id, p.project_id FROM task_dependencies d
           LEFT JOIN tasks p ON p.id=d.predecessor_id WHERE d.successor_id=?`,
        [task.id],
      );
      const hidden = predecessors.length === 0 || predecessors.some((p) => !p.project_id || !scope.projectIds.has(p.project_id));
      if (hidden) reason = HIDDEN_DEPENDENCY_REASON;
    }
  }

  // 处理人无权限只显示角色：不返回用户 ID/显示名，正文中的姓名也替换掉。
  let nextUser: ProjectedRiskItem['nextUser'] = null;
  const nextUserId = (item.next_user_id as string | null) ?? null;
  if (nextUserId) {
    const user = await db.one<{ id: string; display_name: string }>(exec, 'SELECT id, display_name FROM users WHERE id=?', [
      nextUserId,
    ]);
    if (user && scope.userIds.has(user.id)) {
      nextUser = { id: user.id, displayName: user.display_name };
    } else if (user && reason.includes(user.display_name)) {
      reason = reason.split(user.display_name).join(HIDDEN_PERSON_PLACEHOLDER);
    }
  }

  // 路径只保留两端都对查看者可见的边；隐藏来源的 ID 不进入响应。
  const rawPath = safeJson<Array<Record<string, any>>>(item.path_json, []);
  const path: ProjectedRiskItem['path'] = [];
  for (const edge of rawPath) {
    const from = typeof edge.from === 'string' ? await loadTaskInfo(db, exec, scope, edge.from) : null;
    const to = typeof edge.to === 'string' ? await loadTaskInfo(db, exec, scope, edge.to) : null;
    if (!from || !to) continue;
    if (!(await taskVisible(db, exec, scope, from)) || !(await taskVisible(db, exec, scope, to))) continue;
    path.push({ from: from.id, to: to.id, delayDays: Number(edge.delayDays ?? 0) });
  }

  // 引用同样过滤：任务/里程碑/人员引用不可见时直接移除，避免通过 ID 反查。
  const evidenceRefs: Array<Record<string, unknown>> = [];
  for (const ref of safeJson<Array<Record<string, any>>>(item.evidence_json, [])) {
    if (ref?.type === 'task' && typeof ref.id === 'string') {
      const refTask = await loadTaskInfo(db, exec, scope, ref.id);
      if (!(await taskVisible(db, exec, scope, refTask))) continue;
    }
    if (ref?.type === 'milestone' && typeof ref.id === 'string') {
      const refMilestone = await db.one<{ project_id: string | null }>(
        exec,
        'SELECT project_id FROM milestones WHERE id=?',
        [ref.id],
      );
      if (!refMilestone?.project_id || !scope.projectIds.has(refMilestone.project_id)) continue;
    }
    if (ref?.type === 'user' && typeof ref.id === 'string' && !scope.userIds.has(ref.id)) continue;
    evidenceRefs.push(ref);
  }

  return {
    id: String(item.id ?? ''),
    category,
    severity: String(item.severity ?? 'attention'),
    reason,
    affectedTask,
    affectedMilestone,
    originalDate,
    projectedDate,
    delayDays: item.delay_days === null || item.delay_days === undefined ? null : Number(item.delay_days),
    nextRole: String(item.next_role ?? ''),
    nextUser,
    evidenceRefs,
    path,
  };
}

export async function projectRiskItems(
  db: Db,
  exec: Executor,
  scope: ViewerScope,
  items: Array<Record<string, any>>,
): Promise<ProjectedRiskItem[]> {
  const out: ProjectedRiskItem[] = [];
  for (const item of items) out.push(await projectRiskItem(db, exec, scope, item));
  return out;
}

/** `basis.approvals` 中处理人不可见时只保留审批状态，不返回用户 ID。 */
export function projectReportBasis(basis: unknown, scope: ViewerScope): Record<string, any> {
  const copy = safeJson<Record<string, any>>(JSON.stringify(basis ?? {}), {});
  for (const side of ['product', 'test']) {
    const state = copy.approvals?.[side];
    if (state && state.approverId && !scope.userIds.has(String(state.approverId))) {
      copy.approvals[side] = { ...state, approverId: null, redacted: true };
    }
  }
  return copy;
}

/** 下一步处理人不可见时只返回角色。 */
export function projectNextHandler(
  handler: Record<string, any>,
  scope: ViewerScope,
): Record<string, any> {
  if (!handler.userId || scope.userIds.has(String(handler.userId))) return handler;
  return {
    role: handler.role,
    userId: null,
    displayName: null,
    fallback: '处理人不在当前可见范围，仅显示角色',
    redacted: true,
  };
}
