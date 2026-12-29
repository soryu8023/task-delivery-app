import type { Database, TaskSort, WorkloadPreview } from '../domain/types';
import { ServiceError } from '../domain/errors';
import { http, requestMultipart } from './http';

export interface ServerSnapshot extends Database {
  today?: string;
  serverActorId?: string;
}

export interface PublicConfig {
  demoMode: boolean;
}

export interface ServerSession {
  serverTime: string;
  today: string;
  timezone: string;
  demoMode: boolean;
  /** 服务端已保存的演示开关；旧后端可能不返回。 */
  demoFlags?: Partial<Record<'failNext' | 'failAlways' | 'responseLostNext' | 'slowNetwork', boolean>>;
  csrfToken?: string;
  user: {
    id: string;
    username: string;
    displayName: string;
    systemRole: 'user' | 'admin';
    dailyCapacityHours: number;
    timezone: string;
    mustChangePassword: boolean;
  };
  limits?: {
    maxUploadMb: number;
    maxCsvBytes: number;
  };
}

export function serverModeEnabled(): boolean {
  return import.meta.env.VITE_API_MODE === 'server';
}

let refreshHandler: (() => Promise<void>) | null = null;

export function registerServerRefresh(handler: () => Promise<void>): void {
  refreshHandler = handler;
}

async function afterCommand(): Promise<void> {
  if (refreshHandler) await refreshHandler();
}

export async function serverLogin(username: string, password: string): Promise<ServerSession> {
  return http<ServerSession>('/auth/login', { method: 'POST', body: { username, password } });
}

export async function serverLogout(): Promise<void> {
  await http('/auth/logout', { method: 'POST', body: {} });
}

export async function serverSession(): Promise<ServerSession | null> {
  try {
    return await http<ServerSession>('/auth/session');
  } catch (error) {
    if (error instanceof ServiceError && error.code === 'UNAUTHENTICATED') return null;
    throw error;
  }
}

export async function serverSnapshot(): Promise<ServerSnapshot> {
  return http<ServerSnapshot>('/compat/database');
}

export async function serverPublicConfig(): Promise<PublicConfig> {
  const AbortSignalWithTimeout = AbortSignal as typeof AbortSignal & { timeout?: (ms: number) => AbortSignal };
  const signal =
    typeof AbortSignalWithTimeout.timeout === 'function' ? AbortSignalWithTimeout.timeout(3000) : undefined;
  return http<PublicConfig>('/public/config', { signal });
}

export async function serverChangeActor(actorId: string): Promise<ServerSession> {
  return http<ServerSession>('/demo/actor', { method: 'POST', body: { actorId } });
}

export async function serverSetFlag(
  flag: string,
  value: boolean,
): Promise<Partial<Record<'failNext' | 'failAlways' | 'responseLostNext' | 'slowNetwork', boolean>>> {
  const res = await http<{ flags: Record<string, boolean> }>('/demo/flags', { method: 'POST', body: { [flag]: value } });
  return res.flags;
}

export async function serverResetDemo(): Promise<void> {
  await http('/demo/reset', { method: 'POST', body: {} });
}

export async function serverDemoUsers(): Promise<Array<{ id: string; username: string; displayName: string; systemRole: string }>> {
  const res = await http<{ items: Array<{ id: string; username: string; displayName: string; systemRole: string }> }>('/demo/users');
  return res.items;
}

export interface AdminUser {
  id: string;
  username: string;
  displayName: string;
  systemRole: 'user' | 'admin';
  dailyCapacityHours: number;
  timezone: string;
  status: 'active' | 'disabled';
  createdAt: string;
}

export interface CreateAdminUserInput {
  username: string;
  displayName: string;
  password: string;
}

export interface CreateAdminUserResult {
  id: string;
  username: string;
  displayName: string;
}

export async function serverAdminUsers(): Promise<AdminUser[]> {
  const res = await http<{ items: AdminUser[] }>('/admin/users');
  return res.items;
}

export async function serverCreateUser(input: CreateAdminUserInput, idempotencyKey: string): Promise<CreateAdminUserResult> {
  return call<CreateAdminUserResult>('POST', '/admin/users', input, idempotencyKey);
}

async function call<T>(method: 'GET' | 'POST' | 'PATCH' | 'DELETE', path: string, body: unknown, key?: string): Promise<T> {
  return http<T>(path, { method, body, idempotencyKey: key });
}

interface CachedSnapshot {
  database: ServerSnapshot | null;
}

const cache: CachedSnapshot = { database: null };

export function setServerSnapshot(database: ServerSnapshot | null): void {
  cache.database = database;
}

export function getServerSnapshot(): ServerSnapshot {
  if (!cache.database) throw new ServiceError('NETWORK', '服务端数据尚未加载');
  return cache.database;
}

function mapSort(sort: TaskSort | undefined): string {
  if (sort === 'due-asc') return 'due_asc';
  if (sort === 'priority-desc') return 'priority_desc';
  return 'created_desc';
}

/**
 * 把现有命令门面映射到真实 HTTP API。返回形状保持与 mock 一致，页面无需改动。
 * 服务端成为权威：失败直接抛出统一错误，不做 mock 静默回退。
 */
export async function serverCommand(operation: string, payload: any, idempotencyKey: string): Promise<unknown> {
  switch (operation) {
    case 'createTask': {
      const task = await call<any>('POST', '/tasks', {
        title: payload.title,
        description: payload.description,
        listId: payload.listId,
        assigneeId: payload.assigneeId || null,
        dueDate: payload.dueDate || null,
        commitmentDate: payload.commitmentDate || null,
        priority: payload.priority ?? 'medium',
        tags: payload.tags ?? [],
        estimateHours: payload.estimateHours ?? null,
        recurrence: payload.recurrence ?? 'none',
        milestoneIds: payload.milestoneId ? [payload.milestoneId] : [],
      }, idempotencyKey);
      await afterCommand();
      return { taskId: task.id };
    }
    case 'updateTask': {
      const current = getServerSnapshot().tasks.find((t) => t.id === payload.taskId);
      const version = payload.input.version ?? current?.version;
      if (version == null) throw new ServiceError('CONFLICT', '任务版本缺失，请刷新后重试', { details: { reason: 'VERSION_CONFLICT' } });
      const task = await call<any>('PATCH', `/tasks/${payload.taskId}`, {
        version,
        title: payload.input.title,
        description: payload.input.description,
        listId: payload.input.listId,
        assigneeId: payload.input.assigneeId || null,
        dueDate: payload.input.dueDate || null,
        commitmentDate: payload.input.commitmentDate || null,
        priority: payload.input.priority ?? 'medium',
        tags: payload.input.tags ?? [],
        estimateHours: payload.input.estimateHours ?? null,
        recurrence: payload.input.recurrence ?? 'none',
        milestoneIds: payload.input.milestoneId ? [payload.input.milestoneId] : [],
      }, idempotencyKey);
      await afterCommand();
      return { taskId: task.id };
    }
    case 'completeTask': {
      const res = await call<any>('POST', `/tasks/${payload.taskId}/complete`, {}, idempotencyKey);
      await afterCommand();
      return { taskId: payload.taskId, generatedTaskId: res.generatedTaskId ?? null, alreadyDone: !!res.alreadyDone };
    }
    case 'reopenTask':
      await call('POST', `/tasks/${payload.taskId}/reopen`, {}, idempotencyKey);
      await afterCommand();
      return { taskId: payload.taskId };
    case 'postponeTask': {
      const res = await call<any>('POST', `/tasks/${payload.taskId}/postpone`, {}, idempotencyKey);
      await afterCommand();
      return { taskId: payload.taskId, dueDate: res.dueDate };
    }
    case 'archiveTask':
      await call('POST', `/tasks/${payload.taskId}/archive`, {}, idempotencyKey);
      await afterCommand();
      return { taskId: payload.taskId, alreadyArchived: false };
    case 'restoreTask':
      await call('POST', `/tasks/${payload.taskId}/unarchive`, {}, idempotencyKey);
      await afterCommand();
      return { taskId: payload.taskId };
    case 'deleteTask':
      await call('DELETE', `/tasks/${payload.taskId}`, undefined, idempotencyKey);
      await afterCommand();
      return { taskId: payload.taskId };
    case 'moveTasks': {
      const res = await call<any>('POST', '/tasks/move', { taskIds: payload.taskIds, targetListId: payload.targetListId }, idempotencyKey);
      await afterCommand();
      const target = getServerSnapshot().lists.find((l) => l.id === payload.targetListId);
      return { moved: res.moved?.length ?? payload.taskIds.length, targetProjectId: target?.projectId };
    }
    case 'importTasks': {
      const preview = await call<any>('POST', '/tasks/import/preview', { csvText: payload.csvText });
      if (preview.fatalError) throw new ServiceError('VALIDATION', preview.fatalError);
      if (preview.validCount === 0) throw new ServiceError('VALIDATION', '没有可导入的有效行');
      const res = await call<any>('POST', '/tasks/import/confirm', { importToken: preview.importToken }, idempotencyKey);
      await afterCommand();
      return { imported: res.imported, skipped: res.skipped, firstListId: res.firstListId };
    }
    case 'createList': {
      const res = await call<any>('POST', '/lists', { name: payload.name, scope: payload.scope, projectId: payload.projectId }, idempotencyKey);
      await afterCommand();
      return { listId: res.id };
    }
    case 'renameList':
      await call('PATCH', `/lists/${payload.listId}`, { name: payload.name }, idempotencyKey);
      await afterCommand();
      return { listId: payload.listId };
    case 'deleteList': {
      const res = await call<any>('DELETE', `/lists/${payload.listId}`, { migrateTo: payload.targetListId }, idempotencyKey);
      await afterCommand();
      return { deleted: true, moved: res.migrated ?? 0 };
    }
    case 'saveView': {
      const res = await call<any>('POST', '/saved-views', { name: payload.name, query: payload.filters, sort: mapSort(payload.sort) }, idempotencyKey);
      await afterCommand();
      return { viewId: res.id };
    }
    case 'renameView':
      await call('PATCH', `/saved-views/${payload.viewId}`, { name: payload.name }, idempotencyKey);
      await afterCommand();
      return { viewId: payload.viewId };
    case 'deleteView':
      await call('DELETE', `/saved-views/${payload.viewId}`, undefined, idempotencyKey);
      await afterCommand();
      return { viewId: payload.viewId };
    case 'createProject': {
      const res = await call<any>('POST', '/projects', {
        name: payload.name,
        description: payload.description,
        dailyHoursPerMember: payload.dailyHoursPerMember,
      }, idempotencyKey);
      await afterCommand();
      return { projectId: res.id };
    }
    case 'updateProject':
      await call('PATCH', `/projects/${payload.projectId}`, {
        name: payload.input.name,
        description: payload.input.description,
        dailyHoursPerMember: payload.input.dailyHoursPerMember,
      }, idempotencyKey);
      await afterCommand();
      return { projectId: payload.projectId };
    case 'addMember': {
      const user = getServerSnapshot().users.find((u) => u.id === payload.userId);
      const roles = user?.roles.includes('productApprover')
        ? ['member', 'product_approver']
        : user?.roles.includes('testApprover')
          ? ['member', 'test_approver']
          : ['member'];
      await call('POST', `/projects/${payload.projectId}/members`, { userId: payload.userId, roles }, idempotencyKey);
      await afterCommand();
      return { projectId: payload.projectId, userId: payload.userId };
    }
    case 'removeMember':
      await call('DELETE', `/projects/${payload.projectId}/members/${payload.userId}`, undefined, idempotencyKey);
      await afterCommand();
      return { projectId: payload.projectId, userId: payload.userId };
    case 'transferOwner':
      await call('POST', `/projects/${payload.projectId}/transfer-owner`, { userId: payload.userId }, idempotencyKey);
      await afterCommand();
      return { projectId: payload.projectId, ownerId: payload.userId };
    case 'createMilestone': {
      const res = await call<any>('POST', `/projects/${payload.projectId}/milestones`, {
        name: payload.input.name,
        date: payload.input.date,
        description: payload.input.description,
        taskIds: payload.input.taskIds,
      }, idempotencyKey);
      await afterCommand();
      return { milestoneId: res.id };
    }
    case 'updateMilestone':
      await call('PATCH', `/milestones/${payload.milestoneId}`, {
        name: payload.input.name,
        date: payload.input.date,
        description: payload.input.description,
        taskIds: payload.input.taskIds,
      }, idempotencyKey);
      await afterCommand();
      return { milestoneId: payload.milestoneId };
    case 'deleteMilestone':
      await call('DELETE', `/milestones/${payload.milestoneId}`, undefined, idempotencyKey);
      await afterCommand();
      return { milestoneId: payload.milestoneId };
    case 'addDependency': {
      const res = await call<any>('POST', '/projects/_/dependencies', {
        predecessorId: payload.predecessorId,
        successorId: payload.successorId,
      }, idempotencyKey);
      await afterCommand();
      return { dependencyId: res.id };
    }
    case 'removeDependency':
      await call('DELETE', `/dependencies/${payload.dependencyId}`, undefined, idempotencyKey);
      await afterCommand();
      return { dependencyId: payload.dependencyId };
    case 'createBatch': {
      const res = await call<any>('POST', '/batches', {
        projectId: payload.projectId,
        name: payload.name,
        description: '',
        taskIds: payload.taskIds ?? [],
        productApproverId: payload.productApproverId ?? null,
        testApproverId: payload.testApproverId ?? null,
      }, idempotencyKey);
      await afterCommand();
      return { batchId: res.id };
    }
    case 'updateBatch':
      await call('PATCH', `/batches/${payload.batchId}`, {
        name: payload.input.name,
        taskIds: payload.input.taskIds,
        productApproverId: payload.input.productApproverId ?? null,
        testApproverId: payload.input.testApproverId ?? null,
      }, idempotencyKey);
      await afterCommand();
      return { batchId: payload.batchId };
    case 'submitBatch': {
      const snapshot = getServerSnapshot();
      const batch = snapshot.batches.find((b) => b.id === payload.batchId);
      if (!batch) throw new ServiceError('NOT_FOUND', '批次不存在');
      const candidates = snapshot.candidates.filter((c) => c.batchId === payload.batchId);
      const target = candidates[candidates.length - 1];
      if (!target) throw new ServiceError('INVALID_STATE', '请先创建候选版本，再设置当前候选');
      await call('POST', `/batches/${payload.batchId}/current-candidate`, { candidateId: target.id }, idempotencyKey);
      await afterCommand();
      return { batchId: payload.batchId, status: 'pending' };
    }
    case 'withdrawBatch':
      throw new ServiceError('INVALID_STATE', '服务端不提供撤回（E-01 非必需）；如需终止请取消批次');
    case 'createCandidate': {
      const created = await call<any>('POST', `/batches/${payload.batchId}/candidates`, { label: payload.label, notes: payload.notes }, idempotencyKey);
      await afterCommand();
      // 新建候选不自动切换；只有显式“设为当前候选”才进入审批中（D-BE-06）。
      return { batchId: payload.batchId, candidateId: created.id, versionNo: created.versionNo };
    }
    case 'switchCandidate':
      await call('POST', `/batches/${payload.batchId}/current-candidate`, { candidateId: payload.candidateId }, idempotencyKey);
      await afterCommand();
      return { batchId: payload.batchId, candidateId: payload.candidateId, epoch: 0 };
    case 'addEvidence': {
      if (payload.kind !== 'file' || !payload.fileBytes) {
        throw new ServiceError('UNSUPPORTED_MEDIA_TYPE', '仅支持系统内上传文件材料，不支持外部链接/文本材料');
      }
      const form = new FormData();
      const purpose = payload.audience ?? payload.purpose ?? 'product';
      form.append('purpose', purpose);
      form.append('name', payload.title);
      form.append('note', '');
      form.append('file', new Blob([payload.fileBytes as BlobPart], { type: payload.fileType ?? 'application/octet-stream' }), payload.fileName);
      const res = await requestMultipart<any>(`/batches/${payload.batchId}/evidence`, form, idempotencyKey);
      await afterCommand();
      return { evidenceId: res.versionId, versionNo: res.versionNo, identicalReupload: res.identicalReupload };
    }
    case 'approveSide': {
      const res = await call<any>('POST', `/batches/${payload.batchId}/approvals`, { side: payload.side, decision: 'approved', comment: payload.comment }, idempotencyKey);
      await afterCommand();
      return { approvalId: res.approvalId };
    }
    case 'rejectSide': {
      const res = await call<any>('POST', `/batches/${payload.batchId}/approvals`, { side: payload.side, decision: 'rejected', comment: payload.comment }, idempotencyKey);
      await afterCommand();
      return { approvalId: res.approvalId };
    }
    case 'cancelBatch':
      await call('POST', `/batches/${payload.batchId}/cancel`, {}, idempotencyKey);
      await afterCommand();
      return { batchId: payload.batchId, status: 'cancelled' };
    case 'confirmDelivery':
      await call('POST', `/batches/${payload.batchId}/confirm`, {}, idempotencyKey);
      await afterCommand();
      return { batchId: payload.batchId, status: 'delivered' };
    case 'generateRiskReport': {
      const res = await call<any>('POST', `/batches/${payload.batchId}/reports`, {}, idempotencyKey);
      await afterCommand();
      return { reportId: res.reportId };
    }
    default:
      throw new ServiceError('INVALID_STATE', `服务端未映射的操作：${operation}`);
  }
}

export async function serverPreviewWorkload(input: {
  assigneeId: string;
  date: string;
  estimateHours?: number;
  projectId?: string;
  excludeTaskId?: string;
}): Promise<WorkloadPreview | { visible: false }> {
  const params = new URLSearchParams();
  params.set('assigneeId', input.assigneeId);
  params.set('date', input.date);
  if (input.estimateHours != null) params.set('estimateHours', String(input.estimateHours));
  if (input.projectId) params.set('projectId', input.projectId);
  if (input.excludeTaskId) params.set('excludeTaskId', input.excludeTaskId);
  return http<WorkloadPreview>(`/workload/preview?${params.toString()}`);
}
