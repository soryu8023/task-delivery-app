import type { Db, Executor } from '../db/client.js';
import { forbidden, notFound } from '../http/errors.js';

export interface Actor {
  id: string;
  username: string;
  displayName: string;
  systemRole: 'user' | 'admin';
  dailyCapacityHours: number;
  timezone: string;
  status: 'active' | 'disabled';
}

export type ProjectRole = 'owner' | 'member' | 'product_approver' | 'test_approver';

export interface ProjectAccess {
  project: {
    id: string;
    name: string;
    ownerId: string;
    description: string;
    dailyHoursPerMember: number;
    startDate: string | null;
    endDate: string | null;
    scheduleRevision: number;
    createdAt: string;
    updatedAt: string;
  };
  roles: ProjectRole[];
  isMember: boolean;
}

export async function rolesOf(db: Db, exec: Executor, projectId: string, userId: string): Promise<ProjectRole[]> {
  const rows = await db.all<{ role: ProjectRole }>(
    exec,
    'SELECT role FROM project_member_roles WHERE project_id = ? AND user_id = ?',
    [projectId, userId],
  );
  return rows.map((r) => r.role);
}

export async function loadProjectForActor(db: Db, exec: Executor, projectId: string, actor: Actor): Promise<ProjectAccess> {
  const project = await db.one<{
    id: string;
    name: string;
    description: string;
    owner_id: string;
    daily_hours_per_member: number;
    start_date: string | null;
    end_date: string | null;
    schedule_revision: number;
    created_at: string;
    updated_at: string;
  }>(exec, 'SELECT * FROM projects WHERE id = ?', [projectId]);
  if (!project) throw notFound();
  const member = await db.one(exec, 'SELECT 1 AS x FROM project_members WHERE project_id = ? AND user_id = ?', [
    projectId,
    actor.id,
  ]);
  if (!member) throw notFound();
  return {
    project: {
      id: project.id,
      name: project.name,
      description: project.description,
      ownerId: project.owner_id,
      dailyHoursPerMember: project.daily_hours_per_member,
      startDate: project.start_date,
      endDate: project.end_date,
      scheduleRevision: project.schedule_revision,
      createdAt: project.created_at,
      updatedAt: project.updated_at,
    },
    roles: await rolesOf(db, exec, projectId, actor.id),
    isMember: true,
  };
}

export function hasRole(access: ProjectAccess, ...roles: ProjectRole[]): boolean {
  return roles.some((r) => access.roles.includes(r));
}

export function canSubmit(access: ProjectAccess): boolean {
  return hasRole(access, 'owner', 'member');
}

export function canManage(access: ProjectAccess): boolean {
  return hasRole(access, 'owner');
}

export function canApprove(access: ProjectAccess, side: 'product' | 'test'): boolean {
  return hasRole(access, side === 'product' ? 'product_approver' : 'test_approver');
}

export function requireManage(access: ProjectAccess): void {
  if (!canManage(access)) throw forbidden('仅项目负责人可执行该操作');
}

export function requireSubmit(access: ProjectAccess): void {
  if (!canSubmit(access)) throw forbidden('仅项目负责人或成员可执行该操作');
}

export async function taskListScope(
  db: Db,
  exec: Executor,
  listId: string,
): Promise<{ id: string; name: string; scope: 'personal' | 'project'; ownerId: string; projectId: string | null; deletedAt: string | null; isInbox: boolean }> {
  const row = await db.one<{
    id: string;
    name: string;
    scope: 'personal' | 'project';
    owner_id: string;
    project_id: string | null;
    deleted_at: string | null;
    is_inbox: number;
  }>(exec, 'SELECT * FROM lists WHERE id = ?', [listId]);
  if (!row) throw notFound();
  return {
    id: row.id,
    name: row.name,
    scope: row.scope,
    ownerId: row.owner_id,
    projectId: row.project_id,
    deletedAt: row.deleted_at,
    isInbox: row.is_inbox === 1,
  };
}

export async function canEditTaskRow(
  db: Db,
  exec: Executor,
  actor: Actor,
  task: { list_id: string; assignee_id: string | null; creator_id: string; project_id: string | null },
): Promise<{ allowed: boolean; access?: ProjectAccess; listOwnerId?: string; listScope?: 'personal' | 'project' }> {
  const list = await taskListScope(db, exec, task.list_id);
  if (list.scope === 'personal') {
    return { allowed: list.ownerId === actor.id, listOwnerId: list.ownerId, listScope: 'personal' };
  }
  if (!list.projectId) return { allowed: false };
  const exists = await db.one(exec, 'SELECT 1 AS x FROM project_members WHERE project_id = ? AND user_id = ?', [
    list.projectId,
    actor.id,
  ]);
  if (!exists) return { allowed: false, listScope: 'project' };
  const access = await loadProjectForActor(db, exec, list.projectId, actor);
  if (canManage(access)) return { allowed: true, access, listOwnerId: list.ownerId, listScope: 'project' };
  return { allowed: task.assignee_id === actor.id, access, listOwnerId: list.ownerId, listScope: 'project' };
}

export async function requireTaskVisible(
  db: Db,
  exec: Executor,
  actor: Actor,
  taskId: string,
): Promise<{ task: Record<string, any>; access?: ProjectAccess }> {
  const task = await db.one<Record<string, any>>(exec, 'SELECT * FROM tasks WHERE id = ? AND deleted_at IS NULL', [taskId]);
  if (!task) throw notFound();
  const list = await taskListScope(db, exec, task.list_id as string);
  if (list.scope === 'personal') {
    if (list.ownerId !== actor.id) throw notFound();
    return { task };
  }
  if (!list.projectId) throw notFound();
  const access = await loadProjectForActor(db, exec, list.projectId, actor);
  return { task, access };
}

export function projectCapabilities(access: ProjectAccess) {
  return {
    view: true,
    manageProject: canManage(access),
    manageMembers: canManage(access),
    manageLists: canManage(access),
    editTasks: canSubmit(access),
    createBatch: canSubmit(access),
    generateReport: true,
    viewAllWorkload: canManage(access),
  };
}
