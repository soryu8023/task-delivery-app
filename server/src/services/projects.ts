import type { Db, Executor } from '../db/client.js';
import type { Actor } from '../domain/permissions.js';
import {
  canManage,
  hasRole,
  loadProjectForActor,
  projectCapabilities,
  requireManage,
  rolesOf,
} from '../domain/permissions.js';
import { computeDelays, type DelayTask } from '../domain/delay.js';
import { addDays, diffDays, isDate } from '../domain/clock.js';
import { newId } from '../domain/ids.js';
import { ApiError, conflict, forbidden, invalidState, notFound, validation } from '../http/errors.js';
import { audit } from '../audit.js';
import { expireReportsInProject, markScheduleChanged } from './report-lifecycle.js';

export async function listProjects(
  db: Db,
  actor: Actor,
  today: string,
): Promise<{ items: Record<string, any>[] }> {
  const rows = await db.all<Record<string, any>>(
    db.client,
    `SELECT p.* FROM projects p WHERE EXISTS (
      SELECT 1 FROM project_members pm WHERE pm.project_id=p.id AND pm.user_id=?) ORDER BY p.updated_at DESC`,
    [actor.id],
  );
  const items = [];
  for (const p of rows) {
    const access = await loadProjectForActor(db, db.client, p.id, actor);
    const counts = await projectCounts(db, db.client, p.id, today);
    const risk = await projectRisk(db, db.client, p.id, today);
    const members = await db.all<{ user_id: string; display_name: string; roles: string }>(
      db.client,
      `SELECT pm.user_id, u.display_name, group_concat(r.role) AS roles FROM project_members pm
         JOIN users u ON u.id=pm.user_id LEFT JOIN project_member_roles r ON r.project_id=pm.project_id AND r.user_id=pm.user_id
        WHERE pm.project_id=? GROUP BY pm.user_id`,
      [p.id],
    );
    items.push({
      id: p.id,
      name: p.name,
      description: p.description,
      ownerId: p.owner_id,
      memberIds: members.map((m) => m.user_id),
      roles: access.roles,
      capabilities: projectCapabilities(access),
      dailyHoursPerMember: p.daily_hours_per_member,
      counts,
      risk,
      createdAt: p.created_at,
      updatedAt: p.updated_at,
    });
  }
  return { items };
}

async function projectCounts(db: Db, exec: Executor, projectId: string, today: string) {
  const open = await db.one<{ c: number }>(
    exec,
    "SELECT COUNT(*) AS c FROM tasks WHERE project_id=? AND status='todo' AND deleted_at IS NULL",
    [projectId],
  );
  const overdue = await db.one<{ c: number }>(
    exec,
    "SELECT COUNT(*) AS c FROM tasks WHERE project_id=? AND status='todo' AND deleted_at IS NULL AND due_date < ?",
    [projectId, today],
  );
  const milestones = await db.one<{ c: number }>(exec, 'SELECT COUNT(*) AS c FROM milestones WHERE project_id=?', [projectId]);
  return { openTasks: Number(open?.c ?? 0), overdueTasks: Number(overdue?.c ?? 0), milestones: Number(milestones?.c ?? 0) };
}

export async function projectSchedule(db: Db, exec: Executor, projectId: string, today: string) {
  const taskRows = await db.all<Record<string, any>>(exec, 'SELECT * FROM tasks WHERE project_id=? AND deleted_at IS NULL', [projectId]);
  const tasks: DelayTask[] = taskRows.map((t) => ({
    id: t.id,
    title: t.title,
    status: t.status,
    dueDate: t.due_date,
    completedAt: t.completed_at,
    projectId: t.project_id,
    assigneeId: t.assignee_id,
  }));
  const edges = await db.all<{ id: string; predecessor_id: string; successor_id: string }>(
    exec,
    `SELECT d.* FROM task_dependencies d JOIN tasks a ON a.id=d.predecessor_id JOIN tasks b ON b.id=d.successor_id
      WHERE (a.project_id=? OR b.project_id=?) AND a.deleted_at IS NULL AND b.deleted_at IS NULL`,
    [projectId, projectId],
  );
  // 跨项目前置任务也必须进入延误计算，否则可见端的后继不会传播隐藏端的延期。
  // 这些节点只参与内部计算；对外响应按查看者可见性裁剪。
  const known = new Set(tasks.map((t) => t.id));
  const missingPredIds = [
    ...new Set(edges.map((e) => e.predecessor_id).filter((id) => !known.has(id))),
  ];
  for (const id of missingPredIds) {
    const t = await db.one<Record<string, any>>(exec, 'SELECT * FROM tasks WHERE id=? AND deleted_at IS NULL', [id]);
    if (!t) continue;
    tasks.push({
      id: t.id,
      title: t.title,
      status: t.status,
      dueDate: t.due_date,
      completedAt: t.completed_at,
      projectId: t.project_id,
      assigneeId: t.assignee_id,
    });
  }
  return computeDelays(
    tasks,
    edges.map((e) => ({ id: e.id, predecessorId: e.predecessor_id, successorId: e.successor_id })),
    today,
  );
}

export async function projectRisk(db: Db, exec: Executor, projectId: string, today: string) {
  const schedule = await projectSchedule(db, exec, projectId, today);
  const milestones = await db.all<Record<string, any>>(exec, 'SELECT * FROM milestones WHERE project_id=?', [projectId]);
  const reasons: string[] = [];
  let mayDelay = false;
  let affectedTaskCount = 0;
  let affectedMilestoneCount = 0;
  for (const n of schedule.nodes.values()) {
    if (n.projectId === projectId && n.status !== 'done' && n.delayDays > 0) {
      mayDelay = true;
      affectedTaskCount += 1;
    }
  }
  for (const m of milestones) {
    if (m.status !== 'pending') continue;
    const own = m.date < today ? diffDays(m.date, today) : 0;
    const linked = await db.all<{ task_id: string }>(exec, 'SELECT task_id FROM milestone_tasks WHERE milestone_id=?', [m.id]);
    const path = Math.max(0, ...linked.map((l) => schedule.nodes.get(l.task_id)?.delayDays ?? 0));
    const delay = Math.max(own, path);
    if (delay > 0) {
      mayDelay = true;
      affectedMilestoneCount += 1;
      reasons.push(`里程碑「${m.name}」预计推迟 ${delay} 天`);
    }
  }
  const commitment = await db.one<Record<string, any>>(
    exec,
    "SELECT * FROM commitment_dates WHERE project_id=? AND status='confirmed'",
    [projectId],
  );
  if (commitment) {
    const delayed = [...schedule.nodes.values()].filter((n) => n.status !== 'done' && n.delayDays > 0);
    const maxDelay = Math.max(0, ...delayed.map((n) => n.delayDays));
    if (commitment.effective_date < today || (maxDelay > 0 && addDays(today, maxDelay) > commitment.effective_date)) {
      mayDelay = true;
      reasons.push('承诺日期存在风险');
    }
  }
  if (affectedTaskCount) reasons.push(`${affectedTaskCount} 个任务存在逾期或预计延期`);
  if (!reasons.length) reasons.push('未发现延期风险');
  return { mayDelay, reasons, affectedTaskCount, affectedMilestoneCount };
}

export async function getProject(db: Db, actor: Actor, projectId: string, today: string): Promise<Record<string, any>> {
  const access = await loadProjectForActor(db, db.client, projectId, actor);
  const p = access.project;
  const memberRows = await db.all<Record<string, any>>(
    db.client,
    `SELECT pm.user_id, u.display_name FROM project_members pm JOIN users u ON u.id=pm.user_id WHERE pm.project_id=? ORDER BY pm.joined_at`,
    [projectId],
  );
  const members = [];
  for (const m of memberRows) {
    members.push({ userId: m.user_id, displayName: m.display_name, roles: await rolesOf(db, db.client, projectId, m.user_id) });
  }
  const schedule = await projectSchedule(db, db.client, projectId, today);
  const milestoneRows = await db.all<Record<string, any>>(db.client, 'SELECT * FROM milestones WHERE project_id=? ORDER BY date', [projectId]);
  const milestones = [];
  for (const m of milestoneRows) {
    const linked = await db.all<{ task_id: string }>(db.client, 'SELECT task_id FROM milestone_tasks WHERE milestone_id=?', [m.id]);
    const own = m.status === 'pending' && m.date < today ? diffDays(m.date, today) : 0;
    const path = Math.max(0, ...linked.map((l) => schedule.nodes.get(l.task_id)?.delayDays ?? 0));
    const delay = Math.max(own, path);
    milestones.push({
      id: m.id,
      name: m.name,
      date: m.date,
      status: m.status,
      description: m.description,
      taskIds: linked.map((l) => l.task_id),
      ownDelayDays: own,
      projectDate: m.date,
      projectedDate: delay > 0 ? addDays(m.date, delay) : m.date,
      delayDays: delay,
      achievedAt: m.achieved_at,
    });
  }
  const commitments = await db.all<Record<string, any>>(db.client, 'SELECT * FROM commitment_dates WHERE project_id=? ORDER BY created_at DESC', [projectId]);
  const current = commitments.find((c) => c.status === 'confirmed') ?? null;
  const proposed = commitments.find((c) => c.status === 'proposed') ?? null;
  const depRows = await db.all<Record<string, any>>(
    db.client,
    `SELECT d.*, a.project_id AS predecessor_project_id, a.title AS predecessor_title,
            b.project_id AS successor_project_id
       FROM task_dependencies d JOIN tasks a ON a.id=d.predecessor_id JOIN tasks b ON b.id=d.successor_id
      WHERE (a.project_id=? OR b.project_id=?) AND a.deleted_at IS NULL AND b.deleted_at IS NULL`,
    [projectId, projectId],
  );
  const myProjects = await db.all<{ project_id: string }>(db.client, 'SELECT project_id FROM project_members WHERE user_id=?', [actor.id]);
  const visibleProjectIds = new Set(myProjects.map((p) => p.project_id));
  const dependencies = depRows
    .filter(
      (d) =>
        d.successor_project_id === projectId ||
        (d.predecessor_project_id === projectId && visibleProjectIds.has(d.successor_project_id as string)),
    )
    .map((d) => {
      const node = schedule.nodes.get(d.successor_id);
      const delay = node?.delayDays ?? 0;
      const crossProject = d.predecessor_project_id !== d.successor_project_id;
      const predecessorVisible = !!d.predecessor_project_id && visibleProjectIds.has(d.predecessor_project_id as string);
      if (!predecessorVisible) {
        // BE-PRM-05 / BAC-06：隐藏端不返回来源任务/项目/日期/ID，只给固定文案。
        return {
          id: d.id,
          successorId: d.successor_id,
          crossProject: true,
          hidden: true,
          delayed: delay > 0,
          delayDays: delay,
          text: '存在跨项目依赖，部分依据不可见',
        };
      }
      return {
        id: d.id,
        predecessorId: d.predecessor_id,
        successorId: d.successor_id,
        crossProject,
        hidden: false,
        delayed: delay > 0,
        delayDays: delay,
      };
    });
  const counts = await projectCounts(db, db.client, projectId, today);
  const risk = await projectRisk(db, db.client, projectId, today);
  const visibleTaskIds = new Set(
    [...schedule.nodes.values()].filter((n) => n.projectId === projectId).map((n) => n.id),
  );
  const visiblePaths = schedule.paths.filter(
    (p) => visibleTaskIds.has(p.sourceTaskId) && p.edges.every((e) => visibleTaskIds.has(e.from) && visibleTaskIds.has(e.to)),
  );
  return {
    id: p.id,
    name: p.name,
    description: p.description,
    ownerId: p.ownerId,
    ownerName: members.find((m) => m.userId === p.ownerId)?.displayName ?? null,
    dailyHoursPerMember: p.dailyHoursPerMember,
    startDate: p.startDate,
    endDate: p.endDate,
    roles: access.roles,
    capabilities: projectCapabilities(access),
    members,
    milestones,
    commitment: {
      current: current
        ? { id: current.id, effectiveDate: current.effective_date, confirmedBy: current.confirmed_by, confirmedAt: current.confirmed_at }
        : null,
      proposed: proposed ? { id: proposed.id, proposedDate: proposed.proposed_date, createdAt: proposed.created_at } : null,
    },
    commitments: commitments.map((c) => ({
      id: c.id,
      proposedDate: c.proposed_date,
      effectiveDate: c.effective_date,
      status: c.status,
      confirmedBy: c.confirmed_by,
      confirmedAt: c.confirmed_at,
    })),
    dependencies,
    schedule: {
      paths: visiblePaths,
      mayDelay: schedule.mayDelay,
    },
    risk,
    counts,
    createdAt: p.updatedAt,
    updatedAt: p.updatedAt,
  };
}

export async function createProject(
  db: Db,
  tx: Executor,
  actor: Actor,
  input: { name?: string; description?: string; dailyHoursPerMember?: number },
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const name = (input.name ?? '').trim();
  const errors: Record<string, string> = {};
  if (!name || name.length > 100) errors.name = '项目名称必填，且不超过 100 个字符';
  if ((input.description ?? '').length > 2000) errors.description = '描述不超过 2000 个字符';
  const capacity = input.dailyHoursPerMember ?? 8;
  if (!(capacity > 0)) errors.dailyHoursPerMember = '项目单人日容量必须大于 0';
  if (Object.keys(errors).length) throw validation(errors);
  const id = newId('prj');
  await tx.execute(
    'INSERT INTO projects (id, name, description, owner_id, daily_hours_per_member, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
    [id, name, input.description ?? '', actor.id, capacity, now, now],
  );
  await tx.execute('INSERT INTO project_members (project_id, user_id, joined_at) VALUES (?, ?, ?)', [id, actor.id, now]);
  await tx.execute("INSERT INTO project_member_roles (project_id, user_id, role) VALUES (?, ?, 'owner')", [id, actor.id]);
  await tx.execute("INSERT INTO project_member_roles (project_id, user_id, role) VALUES (?, ?, 'member')", [id, actor.id]);
  await tx.execute(
    "INSERT INTO lists (id, name, scope, owner_id, project_id, is_inbox, sort_order, created_at, updated_at) VALUES (?, '项目待办', 'project', ?, ?, 0, 0, ?, ?)",
    [newId('lst'), actor.id, id, now, now],
  );
  await audit(tx, { actorId: actor.id, action: 'project.create', objectType: 'project', objectId: id, after: { name }, requestId, ip, at: now });
  return { id, name, ownerId: actor.id, status: 'active' };
}

export async function updateProject(
  db: Db,
  tx: Executor,
  actor: Actor,
  projectId: string,
  input: { name?: string; description?: string; dailyHoursPerMember?: number },
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const access = await loadProjectForActor(db, tx, projectId, actor);
  requireManage(access);
  const p = access.project;
  const name = input.name != null ? input.name.trim() : p.name;
  if (!name || name.length > 100) throw validation({ name: '项目名称必填，且不超过 100 个字符' });
  if (input.dailyHoursPerMember != null && !(input.dailyHoursPerMember > 0)) {
    throw validation({ dailyHoursPerMember: '项目单人日容量必须大于 0' });
  }
  await tx.execute('UPDATE projects SET name=?, description=?, daily_hours_per_member=?, updated_at=? WHERE id=?', [
    name,
    input.description ?? p.description,
    input.dailyHoursPerMember ?? p.dailyHoursPerMember,
    now,
    projectId,
  ]);
  await markScheduleChanged(db, tx, {
    projectIds: [projectId],
    reason: 'PROJECT_CAPACITY_CHANGED',
    now,
    actorId: actor.id,
    requestId,
    ip,
    triggerObjectId: projectId,
    comparison: { projectId, name, dailyHoursPerMember: input.dailyHoursPerMember ?? p.dailyHoursPerMember },
  });
  await audit(tx, { actorId: actor.id, action: 'project.update', objectType: 'project', objectId: projectId, before: p, after: { name }, requestId, ip, at: now });
  return { id: projectId, name };
}

export async function addMember(
  db: Db,
  tx: Executor,
  actor: Actor,
  projectId: string,
  input: { userId?: string; roles?: string[] },
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const access = await loadProjectForActor(db, tx, projectId, actor);
  requireManage(access);
  const userId = input.userId;
  if (!userId) throw validation({ userId: '成员必填' });
  const user = await db.one<Record<string, any>>(tx, 'SELECT * FROM users WHERE id=? AND status=\'active\'', [userId]);
  if (!user) throw validation({ userId: '成员必须是有效账号' });
  const roles = [...new Set(input.roles ?? ['member'])];
  const allowed = ['member', 'product_approver', 'test_approver'];
  for (const r of roles) {
    if (!allowed.includes(r)) throw validation({ roles: '角色必须为 member/product_approver/test_approver' });
  }
  if (!roles.length) throw validation({ roles: '至少授予一个角色' });
  await tx.execute('INSERT OR IGNORE INTO project_members (project_id, user_id, joined_at) VALUES (?, ?, ?)', [projectId, userId, now]);
  for (const r of roles) {
    await tx.execute('INSERT OR IGNORE INTO project_member_roles (project_id, user_id, role) VALUES (?, ?, ?)', [projectId, userId, r]);
  }
  await audit(tx, { actorId: actor.id, action: 'project.member_add', objectType: 'project', objectId: projectId, after: { userId, roles }, requestId, ip, at: now });
  return { userId, roles: await rolesOf(db, tx, projectId, userId) };
}

export async function patchMember(
  db: Db,
  tx: Executor,
  actor: Actor,
  projectId: string,
  userId: string,
  roles: string[],
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const access = await loadProjectForActor(db, tx, projectId, actor);
  requireManage(access);
  if (userId === access.project.ownerId) throw conflict('不能直接修改负责人角色，请走负责人转移');
  const member = await db.one(tx, 'SELECT 1 AS x FROM project_members WHERE project_id=? AND user_id=?', [projectId, userId]);
  if (!member) throw notFound('成员不存在');
  const next = [...new Set(roles)];
  const allowed = ['member', 'product_approver', 'test_approver'];
  for (const r of next) if (!allowed.includes(r)) throw validation({ roles: '角色非法' });
  const current = await rolesOf(db, tx, projectId, userId);
  for (const removed of ['product_approver', 'test_approver'] as const) {
    if (current.includes(removed) && !next.includes(removed)) {
      const pending = await db.one(
        tx,
        `SELECT 1 AS x FROM delivery_batches b WHERE b.project_id=? AND b.status IN ('draft','approving','pending_confirmation')
          AND ((b.product_approver_id=? AND ?='product_approver') OR (b.test_approver_id=? AND ?='test_approver')) LIMIT 1`,
        [projectId, userId, removed, userId, removed],
      );
      if (pending) throw conflict('该成员仍是未终结批次的审批人，请先改派或取消批次', { reason: 'MEMBER_HAS_PENDING_APPROVALS' });
    }
  }
  await tx.execute('DELETE FROM project_member_roles WHERE project_id=? AND user_id=?', [projectId, userId]);
  for (const r of next) {
    await tx.execute('INSERT INTO project_member_roles (project_id, user_id, role) VALUES (?, ?, ?)', [projectId, userId, r]);
  }
  await audit(tx, { actorId: actor.id, action: 'project.member_roles', objectType: 'project', objectId: projectId, before: { userId, roles: current }, after: { userId, roles: next }, requestId, ip, at: now });
  return { userId, roles: next };
}

export async function removeMember(
  db: Db,
  tx: Executor,
  actor: Actor,
  projectId: string,
  userId: string,
  requestId: string,
  ip: string,
  now: string,
): Promise<{ removed: true }> {
  const access = await loadProjectForActor(db, tx, projectId, actor);
  requireManage(access);
  if (userId === access.project.ownerId) throw conflict('不能移除项目负责人，请先转移负责人');
  const member = await db.one(tx, 'SELECT 1 AS x FROM project_members WHERE project_id=? AND user_id=?', [projectId, userId]);
  if (!member) throw notFound('成员不存在');
  const openTasks = await db.one<{ c: number }>(
    tx,
    "SELECT COUNT(*) AS c FROM tasks WHERE project_id=? AND assignee_id=? AND status='todo' AND deleted_at IS NULL",
    [projectId, userId],
  );
  const pending = await db.one<{ c: number }>(
    tx,
    `SELECT COUNT(*) AS c FROM delivery_batches WHERE project_id=? AND status IN ('draft','approving','pending_confirmation')
      AND (product_approver_id=? OR test_approver_id=?)`,
    [projectId, userId, userId],
  );
  if (Number(openTasks?.c ?? 0) > 0 || Number(pending?.c ?? 0) > 0) {
    throw conflict('该成员仍有未完成任务或待审批批次，请先转移/改派', {
      reason: 'MEMBER_HAS_OPEN_WORK',
      openTasks: Number(openTasks?.c ?? 0),
      pendingBatches: Number(pending?.c ?? 0),
    });
  }
  await tx.execute('DELETE FROM project_member_roles WHERE project_id=? AND user_id=?', [projectId, userId]);
  await tx.execute('DELETE FROM project_members WHERE project_id=? AND user_id=?', [projectId, userId]);
  await audit(tx, { actorId: actor.id, action: 'project.member_remove', objectType: 'project', objectId: projectId, after: { userId }, requestId, ip, at: now });
  return { removed: true };
}

export async function transferOwner(
  db: Db,
  tx: Executor,
  actor: Actor,
  projectId: string,
  targetUserId: string,
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const access = await loadProjectForActor(db, tx, projectId, actor);
  requireManage(access);
  if (targetUserId === actor.id) throw validation({ userId: '目标负责人不能是当前负责人' });
  const target = await db.one(tx, 'SELECT 1 AS x FROM project_members WHERE project_id=? AND user_id=?', [projectId, targetUserId]);
  if (!target) throw validation({ userId: '目标负责人必须是项目成员' });
  await tx.execute("DELETE FROM project_member_roles WHERE project_id=? AND user_id=? AND role='owner'", [projectId, access.project.ownerId]);
  await tx.execute('INSERT OR IGNORE INTO project_member_roles (project_id, user_id, role) VALUES (?, ?, \'member\')', [projectId, access.project.ownerId]);
  await tx.execute('INSERT OR IGNORE INTO project_member_roles (project_id, user_id, role) VALUES (?, ?, \'owner\')', [projectId, targetUserId]);
  await tx.execute('INSERT OR IGNORE INTO project_member_roles (project_id, user_id, role) VALUES (?, ?, \'member\')', [projectId, targetUserId]);
  await tx.execute('UPDATE projects SET owner_id=?, updated_at=? WHERE id=?', [targetUserId, now, projectId]);
  await audit(tx, { actorId: actor.id, action: 'project.owner_transfer', objectType: 'project', objectId: projectId, before: { ownerId: access.project.ownerId }, after: { ownerId: targetUserId }, requestId, ip, at: now });
  return { projectId, ownerId: targetUserId };
}

export async function proposeCommitment(
  db: Db,
  tx: Executor,
  actor: Actor,
  projectId: string,
  proposedDate: string,
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const access = await loadProjectForActor(db, tx, projectId, actor);
  requireManage(access);
  if (!isDate(proposedDate)) throw validation({ proposedDate: '承诺日期格式必须为 YYYY-MM-DD' });
  const id = newId('cmt');
  await tx.execute('INSERT INTO commitment_dates (id, project_id, proposed_date, status, created_at) VALUES (?, ?, ?, \'proposed\', ?)', [id, projectId, proposedDate, now]);
  await audit(tx, { actorId: actor.id, action: 'commitment.propose', objectType: 'commitment', objectId: id, after: { proposedDate }, requestId, ip, at: now });
  return { id, proposedDate, status: 'proposed' };
}

export async function confirmCommitment(
  db: Db,
  tx: Executor,
  actor: Actor,
  projectId: string,
  commitmentId: string,
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const access = await loadProjectForActor(db, tx, projectId, actor);
  requireManage(access);
  const c = await db.one<Record<string, any>>(tx, 'SELECT * FROM commitment_dates WHERE id=? AND project_id=?', [commitmentId, projectId]);
  if (!c) throw notFound('承诺日期不存在');
  if (c.status !== 'proposed') throw invalidState('只有拟议承诺日期可以确认');
  const old = await db.one<Record<string, any>>(tx, "SELECT * FROM commitment_dates WHERE project_id=? AND status='confirmed'", [projectId]);
  if (old) {
    await tx.execute("UPDATE commitment_dates SET status='superseded', superseded_at=? WHERE id=?", [now, old.id]);
  }
  await tx.execute("UPDATE commitment_dates SET status='confirmed', effective_date=?, confirmed_by=?, confirmed_at=? WHERE id=?", [
    c.proposed_date,
    actor.id,
    now,
    commitmentId,
  ]);
  await markScheduleChanged(db, tx, {
    projectIds: [projectId],
    reason: 'COMMITMENT_CHANGED',
    now,
    actorId: actor.id,
    requestId,
    ip,
    triggerObjectId: commitmentId,
    comparison: { projectId, commitmentId, effectiveDate: c.proposed_date },
  });
  await audit(tx, { actorId: actor.id, action: 'commitment.confirm', objectType: 'commitment', objectId: commitmentId, before: old ? { effectiveDate: old.effective_date } : undefined, after: { effectiveDate: c.proposed_date }, requestId, ip, at: now });
  return { id: commitmentId, effectiveDate: c.proposed_date, status: 'confirmed' };
}

export async function expireReportsForProject(db: Db, tx: Executor, projectId: string, reason: string, now: string): Promise<void> {
  await expireReportsInProject(db, tx, projectId, reason, now, { comparison: { projectId } });
}

export async function createMilestone(
  db: Db,
  tx: Executor,
  actor: Actor,
  projectId: string,
  input: { name?: string; date?: string; description?: string; taskIds?: string[] },
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const access = await loadProjectForActor(db, tx, projectId, actor);
  requireManage(access);
  const name = (input.name ?? '').trim();
  if (!name || name.length > 100) throw validation({ name: '里程碑名称必填，且不超过 100 个字符' });
  if (!isDate(input.date)) throw validation({ date: '里程碑日期格式必须为 YYYY-MM-DD' });
  const id = newId('mil');
  await tx.execute('INSERT INTO milestones (id, project_id, name, date, description, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, \'pending\', ?, ?)', [id, projectId, name, input.date, input.description ?? '', now, now]);
  for (const taskId of input.taskIds ?? []) {
    const t = await db.one(tx, 'SELECT project_id FROM tasks WHERE id=? AND deleted_at IS NULL', [taskId]);
    if (!t || t.project_id !== projectId) throw validation({ taskIds: '关联任务必须属于本项目' });
    await tx.execute('INSERT OR IGNORE INTO milestone_tasks (milestone_id, task_id) VALUES (?, ?)', [id, taskId]);
  }
  await markScheduleChanged(db, tx, {
    projectIds: [projectId],
    reason: 'MILESTONE_CHANGED',
    now,
    actorId: actor.id,
    requestId,
    ip,
    triggerObjectId: id,
    comparison: { projectId, milestoneId: id, action: 'create' },
  });
  await audit(tx, { actorId: actor.id, action: 'milestone.create', objectType: 'milestone', objectId: id, after: { name, date: input.date }, requestId, ip, at: now });
  return { id, name, date: input.date, status: 'pending' };
}

export async function updateMilestone(
  db: Db,
  tx: Executor,
  actor: Actor,
  milestoneId: string,
  input: { name?: string; date?: string; description?: string; taskIds?: string[] },
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const m = await db.one<Record<string, any>>(tx, 'SELECT * FROM milestones WHERE id=?', [milestoneId]);
  if (!m) throw notFound('里程碑不存在');
  const access = await loadProjectForActor(db, tx, m.project_id as string, actor);
  requireManage(access);
  const name = input.name != null ? input.name.trim() : m.name;
  if (!name) throw validation({ name: '里程碑名称必填' });
  if (input.date != null && !isDate(input.date)) throw validation({ date: '日期格式必须为 YYYY-MM-DD' });
  await tx.execute('UPDATE milestones SET name=?, date=?, description=?, updated_at=? WHERE id=?', [
    name,
    input.date ?? m.date,
    input.description ?? m.description,
    now,
    milestoneId,
  ]);
  if (input.taskIds) {
    await tx.execute('DELETE FROM milestone_tasks WHERE milestone_id=?', [milestoneId]);
    for (const taskId of input.taskIds) {
      const t = await db.one(tx, 'SELECT project_id FROM tasks WHERE id=? AND deleted_at IS NULL', [taskId]);
      if (!t || t.project_id !== m.project_id) throw validation({ taskIds: '关联任务必须属于本项目' });
      await tx.execute('INSERT OR IGNORE INTO milestone_tasks (milestone_id, task_id) VALUES (?, ?)', [milestoneId, taskId]);
    }
  }
  await markScheduleChanged(db, tx, {
    projectIds: [m.project_id as string],
    reason: 'MILESTONE_CHANGED',
    now,
    actorId: actor.id,
    requestId,
    ip,
    triggerObjectId: milestoneId,
    comparison: { projectId: m.project_id, milestoneId, action: 'update' },
  });
  await audit(tx, { actorId: actor.id, action: 'milestone.update', objectType: 'milestone', objectId: milestoneId, before: { name: m.name }, after: { name }, requestId, ip, at: now });
  return { id: milestoneId, name };
}

export async function deleteMilestone(db: Db, tx: Executor, actor: Actor, milestoneId: string, requestId: string, ip: string, now: string) {
  const m = await db.one<Record<string, any>>(tx, 'SELECT * FROM milestones WHERE id=?', [milestoneId]);
  if (!m) throw notFound('里程碑不存在');
  const access = await loadProjectForActor(db, tx, m.project_id as string, actor);
  requireManage(access);
  await tx.execute('DELETE FROM milestone_tasks WHERE milestone_id=?', [milestoneId]);
  await tx.execute('DELETE FROM milestones WHERE id=?', [milestoneId]);
  await markScheduleChanged(db, tx, {
    projectIds: [m.project_id as string],
    reason: 'MILESTONE_CHANGED',
    now,
    actorId: actor.id,
    requestId,
    ip,
    triggerObjectId: milestoneId,
    comparison: { projectId: m.project_id, milestoneId, action: 'delete' },
  });
  await audit(tx, { actorId: actor.id, action: 'milestone.delete', objectType: 'milestone', objectId: milestoneId, before: { name: m.name }, requestId, ip, at: now });
  return { deleted: true };
}

export async function achieveMilestone(db: Db, tx: Executor, actor: Actor, milestoneId: string, achieved: boolean, requestId: string, ip: string, now: string) {
  const m = await db.one<Record<string, any>>(tx, 'SELECT * FROM milestones WHERE id=?', [milestoneId]);
  if (!m) throw notFound('里程碑不存在');
  const access = await loadProjectForActor(db, tx, m.project_id as string, actor);
  requireManage(access);
  if (achieved) {
    await tx.execute("UPDATE milestones SET status='achieved', achieved_at=?, achieved_by=?, updated_at=? WHERE id=?", [now, actor.id, now, milestoneId]);
  } else {
    await tx.execute("UPDATE milestones SET status='pending', achieved_at=NULL, achieved_by=NULL, updated_at=? WHERE id=?", [now, milestoneId]);
  }
  await markScheduleChanged(db, tx, {
    projectIds: [m.project_id as string],
    reason: 'MILESTONE_CHANGED',
    now,
    actorId: actor.id,
    requestId,
    ip,
    triggerObjectId: milestoneId,
    comparison: { projectId: m.project_id, milestoneId, action: achieved ? 'achieve' : 'unachieve' },
  });
  await audit(tx, { actorId: actor.id, action: 'milestone.achieve', objectType: 'milestone', objectId: milestoneId, after: { achieved }, requestId, ip, at: now });
  return { id: milestoneId, status: achieved ? 'achieved' : 'pending' };
}

function wouldCycle(edges: Array<{ predecessorId: string; successorId: string }>, from: string, to: string): string[] | null {
  const adj = new Map<string, string[]>();
  for (const e of edges) {
    const list = adj.get(e.predecessorId) ?? [];
    list.push(e.successorId);
    adj.set(e.predecessorId, list);
  }
  const stack = [to];
  const parent = new Map<string, string | null>();
  parent.set(to, null);
  while (stack.length) {
    const cur = stack.pop()!;
    if (cur === from) {
      const path: string[] = [];
      let node: string | null = cur;
      while (node) {
        path.push(node);
        node = parent.get(node) ?? null;
      }
      return path;
    }
    for (const next of adj.get(cur) ?? []) {
      if (!parent.has(next)) {
        parent.set(next, cur);
        stack.push(next);
      }
    }
  }
  return null;
}

export async function addDependency(
  db: Db,
  tx: Executor,
  actor: Actor,
  projectId: string,
  predecessorId: string,
  successorId: string,
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  if (predecessorId === successorId) throw new ApiError('CYCLE', '任务不能依赖自身', { details: { path: [predecessorId] } });
  const pred = await db.one<Record<string, any>>(tx, 'SELECT * FROM tasks WHERE id=? AND deleted_at IS NULL', [predecessorId]);
  const succ = await db.one<Record<string, any>>(tx, 'SELECT * FROM tasks WHERE id=? AND deleted_at IS NULL', [successorId]);
  if (!pred || !succ) throw notFound('任务不存在');
  if (pred.status === 'archived' || succ.status === 'archived') throw invalidState('归档任务不能变更依赖');
  const predProject = pred.project_id as string | null;
  const succProject = succ.project_id as string | null;
  const sameProject = predProject && predProject === succProject;
  if (sameProject) {
    const access = await loadProjectForActor(db, tx, predProject!, actor);
    requireManage(access);
  } else {
    if (!predProject || !succProject) throw forbidden('跨项目依赖必须两端都是项目任务');
    const a = await loadProjectForActor(db, tx, predProject, actor);
    const b = await loadProjectForActor(db, tx, succProject, actor);
    if (!hasRole(a, 'owner') && !hasRole(b, 'owner')) throw forbidden('跨项目依赖至少需要一端项目负责人');
  }
  const edges = await db.all<{ predecessor_id: string; successor_id: string }>(tx, 'SELECT predecessor_id, successor_id FROM task_dependencies');
  const cycle = wouldCycle(edges.map((e) => ({ predecessorId: e.predecessor_id, successorId: e.successor_id })), predecessorId, successorId);
  if (cycle) throw new ApiError('CYCLE', '依赖关系成环', { details: { path: cycle } });
  const existing = await db.one<Record<string, any>>(tx, 'SELECT * FROM task_dependencies WHERE predecessor_id=? AND successor_id=?', [predecessorId, successorId]);
  if (existing) return { id: existing.id, predecessorId, successorId };
  const id = newId('dep');
  await tx.execute('INSERT INTO task_dependencies (id, predecessor_id, successor_id, created_by, created_at) VALUES (?, ?, ?, ?, ?)', [id, predecessorId, successorId, actor.id, now]);
  await markScheduleChanged(db, tx, {
    projectIds: [predProject, succProject],
    predecessorTaskIds: [predecessorId],
    reason: 'DEPENDENCY_CHANGED',
    now,
    actorId: actor.id,
    requestId,
    ip,
    triggerObjectId: id,
    comparison: { projectId: predProject, dependencyId: id, action: 'add', predecessorId, successorId },
  });
  await audit(tx, { actorId: actor.id, action: 'dependency.add', objectType: 'dependency', objectId: id, after: { predecessorId, successorId }, requestId, ip, at: now });
  return { id, predecessorId, successorId };
}

export async function removeDependency(db: Db, tx: Executor, actor: Actor, dependencyId: string, requestId: string, ip: string, now: string) {
  const d = await db.one<Record<string, any>>(tx, 'SELECT * FROM task_dependencies WHERE id=?', [dependencyId]);
  if (!d) throw notFound('依赖不存在');
  const pred = await db.one<Record<string, any>>(tx, 'SELECT project_id FROM tasks WHERE id=?', [d.predecessor_id]);
  const succ = await db.one<Record<string, any>>(tx, 'SELECT project_id FROM tasks WHERE id=?', [d.successor_id]);
  const p1 = pred?.project_id as string | null;
  const p2 = succ?.project_id as string | null;
  if (p1 && p2 && p1 === p2) {
    const access = await loadProjectForActor(db, tx, p1, actor);
    requireManage(access);
  } else {
    if (!p1 || !p2) throw forbidden('跨项目依赖必须两端都是项目任务');
    const a = await loadProjectForActor(db, tx, p1, actor);
    const b = await loadProjectForActor(db, tx, p2, actor);
    if (!hasRole(a, 'owner') && !hasRole(b, 'owner')) throw forbidden('跨项目依赖至少需要一端项目负责人');
  }
  await tx.execute('DELETE FROM task_dependencies WHERE id=?', [dependencyId]);
  await markScheduleChanged(db, tx, {
    projectIds: [p1, p2],
    predecessorTaskIds: [d.predecessor_id as string],
    reason: 'DEPENDENCY_CHANGED',
    now,
    actorId: actor.id,
    requestId,
    ip,
    triggerObjectId: dependencyId,
    comparison: { projectId: p1, dependencyId, action: 'remove', predecessorId: d.predecessor_id, successorId: d.successor_id },
  });
  await audit(tx, { actorId: actor.id, action: 'dependency.remove', objectType: 'dependency', objectId: dependencyId, before: { predecessorId: d.predecessor_id, successorId: d.successor_id }, requestId, ip, at: now });
  return { deleted: true };
}

export async function workloadFor(
  db: Db,
  actor: Actor,
  query: { assigneeId?: string; date?: string; projectId?: string; estimateHours?: number; excludeTaskId?: string },
  today: string,
): Promise<Record<string, any>> {
  const date = query.date ?? today;
  if (!isDate(date)) throw validation({ date: '日期格式必须为 YYYY-MM-DD' });
  const userId = query.assigneeId ?? actor.id;
  if (userId !== actor.id) {
    if (query.projectId) {
      const access = await loadProjectForActor(db, db.client, query.projectId, actor);
      if (!canManage(access)) throw forbidden('只有项目负责人可以查看成员工时');
    } else {
      throw forbidden('只能查看本人工时');
    }
  }
  const personalRows = await db.all<Record<string, any>>(
    db.client,
    `SELECT t.* FROM tasks t WHERE t.assignee_id=? AND t.status='todo' AND t.deleted_at IS NULL
      AND t.due_date IS NOT NULL AND t.due_date <= ?`,
    [userId, date],
  );
  const user = await db.one<Record<string, any>>(db.client, 'SELECT * FROM users WHERE id=?', [userId]);
  if (!user) throw notFound('用户不存在');
  const personalHours = personalRows.reduce((sum, t) => sum + Number(t.estimate_hours ?? 0), 0) + Number(query.estimateHours ?? 0);
  let projectOver = false;
  let projectHours = 0;
  let projectCapacity = 0;
  let projectName: string | null = null;
  if (query.projectId) {
    const access = await loadProjectForActor(db, db.client, query.projectId, actor);
    projectName = access.project.name;
    projectCapacity = access.project.dailyHoursPerMember;
    const rows = personalRows.filter((t) => t.project_id === query.projectId && t.id !== query.excludeTaskId);
    projectHours = rows.reduce((sum, t) => sum + Number(t.estimate_hours ?? 0), 0) + Number(query.estimateHours ?? 0);
    projectOver = projectHours > projectCapacity;
  }
  const unestimated = personalRows.filter((t) => t.estimate_hours == null).length;
  const visibleProjects = await db.all<{ project_id: string }>(
    db.client,
    'SELECT project_id FROM project_members WHERE user_id=?',
    [actor.id],
  );
  const visibleProjectIds = new Set(visibleProjects.map((p) => p.project_id));
  const involvedProjectIds = new Set(
    personalRows.map((t) => t.project_id as string | null).filter((pid): pid is string => !!pid),
  );
  const hiddenProjectCount = [...involvedProjectIds].filter(
    (pid) => pid !== query.projectId && !visibleProjectIds.has(pid),
  ).length;
  const notes: string[] = [];
  if (hiddenProjectCount > 0) notes.push(`另有 ${hiddenProjectCount} 个项目未展示，结论可能被低估`);
  if (unestimated) notes.push(`${unestimated} 条任务未估算，结论可能偏低`);
  return {
    visible: true,
    userId,
    date,
    personalHours,
    personalCapacity: user.daily_capacity_hours,
    personalOver: personalHours > Number(user.daily_capacity_hours),
    projectId: query.projectId ?? null,
    projectName,
    projectHours,
    projectCapacity,
    projectOver,
    hiddenProjectCount,
    unestimatedCount: unestimated,
    note: notes.join('；'),
  };
}
