import type { Db, Executor } from '../db/client.js';
import type { Actor, ProjectAccess } from '../domain/permissions.js';
import {
  canApprove,
  canManage,
  canSubmit,
  loadProjectForActor,
  rolesOf,
} from '../domain/permissions.js';
import {
  bothValid,
  currentEvidence,
  evidenceForSide,
  invalidateSideApprovals,
  setHashOf,
  sideStatus,
} from '../domain/approval.js';
import { newId } from '../domain/ids.js';
import { ApiError, conflict, forbidden, invalidState, notFound, validation } from '../http/errors.js';
import { audit } from '../audit.js';
import { FileStorage } from '../storage/files.js';
import { expireReportsInBatch, reportLifecycleFields, runStaleExpiry } from './report-lifecycle.js';

function batchTaskLocked(taskId: string): ApiError {
  return new ApiError('BATCH_TASK_LOCKED', '任务已关联其他活动批次', {
    details: { taskId, reason: 'TASK_ALREADY_LINKED' },
  });
}

export interface BatchRow extends Record<string, any> {
  id: string;
  project_id: string;
  name: string;
  status: string;
  current_candidate_id: string | null;
}

export async function recomputeBatch(
  db: Db,
  exec: Executor,
  batch: BatchRow,
  now: string,
  actorId: string | null,
  requestId: string,
  ip?: string | null,
): Promise<string> {
  if (batch.status === 'delivered' || batch.status === 'cancelled') return batch.status;
  let next: string;
  if (!batch.current_candidate_id) next = 'draft';
  else if (await bothValid(db, exec, batch.id, batch.current_candidate_id)) next = 'pending_confirmation';
  else next = 'approving';
  if (next !== batch.status) {
    const waiting =
      next === 'draft' ? batch.submitter_id : next === 'pending_confirmation' ? (await ownerOf(db, exec, batch.project_id)) : (await missingApprover(db, exec, batch));
    await exec.execute('UPDATE delivery_batches SET status=?, status_changed_at=?, waiting_since=?, updated_at=? WHERE id=?', [
      next,
      now,
      waiting ? now : null,
      now,
      batch.id,
    ]);
    await audit(exec, {
      actorId,
      action: 'batch.status_changed',
      objectType: 'batch',
      objectId: batch.id,
      before: { status: batch.status },
      after: { status: next },
      requestId,
      at: now,
    });
    await expireReportsInBatch(db, exec, batch.id, 'BATCH_STATUS_CHANGED', now, {
      actorId,
      requestId,
      ip: ip ?? null,
      comparison: { batchId: batch.id, before: batch.status, after: next },
    });
    batch.status = next;
  }
  return next;
}

async function ownerOf(db: Db, exec: Executor, projectId: string): Promise<string | null> {
  const row = await db.one<{ owner_id: string }>(exec, 'SELECT owner_id FROM projects WHERE id=?', [projectId]);
  return row?.owner_id ?? null;
}

async function missingApprover(db: Db, exec: Executor, batch: BatchRow): Promise<string | null> {
  if (!batch.current_candidate_id) return ownerOf(db, exec, batch.project_id);
  const product = await sideStatus(db, exec, batch.id, batch.current_candidate_id, 'product');
  if (product.status !== 'valid') return batch.product_approver_id ?? (await ownerOf(db, exec, batch.project_id));
  const test = await sideStatus(db, exec, batch.id, batch.current_candidate_id, 'test');
  if (test.status !== 'valid') return batch.test_approver_id ?? (await ownerOf(db, exec, batch.project_id));
  return ownerOf(db, exec, batch.project_id);
}

export async function waitingFor(db: Db, exec: Executor, batch: BatchRow, actor: Actor, nowIso: string = new Date().toISOString()) {
  let role: string | null = null;
  let userId: string | null = null;
  if (batch.status === 'draft') {
    role = 'owner';
    userId = await ownerOf(db, exec, batch.project_id);
  } else if (batch.status === 'approving' && batch.current_candidate_id) {
    const product = await sideStatus(db, exec, batch.id, batch.current_candidate_id, 'product');
    if (product.status !== 'valid') {
      role = 'product_approver';
      userId = batch.product_approver_id ?? (await ownerOf(db, exec, batch.project_id));
    } else {
      role = 'test_approver';
      userId = batch.test_approver_id ?? (await ownerOf(db, exec, batch.project_id));
    }
  } else if (batch.status === 'pending_confirmation') {
    role = 'owner';
    userId = await ownerOf(db, exec, batch.project_id);
  }
  if (!role) return null;
  const user = userId ? await db.one<{ display_name: string }>(exec, 'SELECT display_name FROM users WHERE id=?', [userId]) : undefined;
  const nowMs = Date.parse(nowIso);
  const sinceMs = batch.waiting_since ? Date.parse(batch.waiting_since as string) : Number.NaN;
  const waitedSeconds = batch.waiting_since && Number.isFinite(nowMs) && Number.isFinite(sinceMs)
    ? Math.max(0, Math.floor((nowMs - sinceMs) / 1000))
    : 0;
  return {
    role,
    userId,
    displayName: user?.display_name ?? null,
    since: batch.waiting_since,
    waitedSeconds,
    isMe: userId === actor.id,
  };
}

export async function listBatches(
  db: Db,
  actor: Actor,
  query: { projectId?: string; status?: string; limit?: number },
  nowIso: string = new Date().toISOString(),
  meta: { timezone?: string; requestId?: string; ip?: string | null } = {},
): Promise<{ items: Record<string, any>[] }> {
  const where = [`EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=b.project_id AND pm.user_id=?)`];
  const args: Array<string | number> = [actor.id];
  if (query.projectId) {
    await loadProjectForActor(db, db.client, query.projectId, actor);
    where.push('b.project_id=?');
    args.push(query.projectId);
  }
  if (query.status) {
    where.push('b.status=?');
    args.push(query.status);
  }
  const rows = await db.all<Record<string, any>>(
    db.client,
    `SELECT b.* FROM delivery_batches b WHERE ${where.join(' AND ')} ORDER BY b.updated_at DESC LIMIT ?`,
    [...args, Math.min(query.limit ?? 50, 200)],
  );
  if (meta.timezone && rows.length) {
    await runStaleExpiry(db, {
      batchIds: rows.map((b) => b.id as string),
      timezone: meta.timezone,
      nowIso,
      actorId: actor.id,
      requestId: meta.requestId,
      ip: meta.ip ?? null,
    });
  }
  const items = [];
  for (const b of rows) items.push(await batchSummary(db, b, actor, nowIso));
  return { items };
}

async function batchSummary(db: Db, b: Record<string, any>, actor: Actor, nowIso: string) {
  const project = await db.one<{ name: string }>(db.client, 'SELECT name FROM projects WHERE id=?', [b.project_id]);
  const counts = await db.one<{ c: number }>(db.client, "SELECT COUNT(*) AS c FROM task_batch_links WHERE batch_id=? AND active=1", [b.id]);
  const latestReport = await db.one<Record<string, any>>(
    db.client,
    "SELECT * FROM risk_reports WHERE batch_id=? ORDER BY CASE status WHEN 'valid' THEN 0 ELSE 1 END, generated_at DESC LIMIT 1",
    [b.id],
  );
  return {
    id: b.id,
    projectId: b.project_id,
    projectName: project?.name ?? null,
    name: b.name,
    description: b.description,
    status: b.status,
    taskCount: Number(counts?.c ?? 0),
    waitingFor: await waitingFor(db, db.client, b as BatchRow, actor, nowIso),
    latestReport: latestReport
      ? { id: latestReport.id, ...reportLifecycleFields(latestReport), generatedAt: latestReport.generated_at }
      : null,
    statusChangedAt: b.status_changed_at,
    updatedAt: b.updated_at,
  };
}

async function batchRow(db: Db, exec: Executor, batchId: string): Promise<BatchRow> {
  const b = await db.one<BatchRow>(exec, 'SELECT * FROM delivery_batches WHERE id=?', [batchId]);
  if (!b) throw notFound('批次不存在或你无权访问');
  return b;
}

export async function loadBatchForActor(db: Db, exec: Executor, actor: Actor, batchId: string): Promise<{ batch: BatchRow; access: ProjectAccess }> {
  const batch = await batchRow(db, exec, batchId);
  const access = await loadProjectForActor(db, exec, batch.project_id, actor);
  return { batch, access };
}

async function validateApprover(db: Db, exec: Executor, projectId: string, userId: string | null | undefined, side: 'product' | 'test') {
  if (!userId) return null;
  const member = await db.one(exec, 'SELECT 1 AS x FROM project_members WHERE project_id=? AND user_id=?', [projectId, userId]);
  if (!member) throw validation({ [`${side}ApproverId`]: '审批人必须是项目成员' });
  const roles = await rolesOf(db, exec, projectId, userId);
  if (!roles.includes(side === 'product' ? 'product_approver' : 'test_approver')) {
    throw validation({ [`${side}ApproverId`]: '审批人必须具备对应审批角色' });
  }
  return userId;
}

export async function createBatch(
  db: Db,
  tx: Executor,
  actor: Actor,
  input: {
    projectId?: string;
    name?: string;
    description?: string;
    taskIds?: string[];
    productApproverId?: string | null;
    testApproverId?: string | null;
  },
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  if (!input.projectId) throw validation({ projectId: '项目必填' });
  const access = await loadProjectForActor(db, tx, input.projectId, actor);
  if (!canSubmit(access)) throw forbidden('仅项目负责人或成员可创建批次');
  const name = (input.name ?? '').trim();
  if (!name || name.length > 100) throw validation({ name: '批次名称必填，且不超过 100 个字符' });
  const productApproverId = await validateApprover(db, tx, input.projectId, input.productApproverId, 'product');
  const testApproverId = await validateApprover(db, tx, input.projectId, input.testApproverId, 'test');
  const taskIds = [...new Set(input.taskIds ?? [])];
  for (const taskId of taskIds) {
    const task = await db.one<Record<string, any>>(tx, 'SELECT * FROM tasks WHERE id=? AND deleted_at IS NULL', [taskId]);
    if (!task || task.project_id !== input.projectId) throw validation({ taskIds: '任务必须属于本项目且未删除' });
    const active = await db.one(tx, 'SELECT 1 AS x FROM task_batch_links WHERE task_id=? AND active=1', [taskId]);
    if (active) throw batchTaskLocked(taskId);
  }
  const id = newId('bat');
  await tx.execute(
    `INSERT INTO delivery_batches (id, project_id, name, description, status, submitter_id, product_approver_id,
      test_approver_id, created_at, updated_at, status_changed_at, waiting_since)
     VALUES (?, ?, ?, ?, 'draft', ?, ?, ?, ?, ?, ?, ?)`,
    [id, input.projectId, name, input.description ?? '', actor.id, productApproverId, testApproverId, now, now, now, now],
  );
  for (const taskId of taskIds) {
    await tx.execute('INSERT INTO task_batch_links (id, task_id, batch_id, linked_at, active) VALUES (?, ?, ?, ?, 1)', [
      newId('tbl'),
      taskId,
      id,
      now,
    ]);
    await tx.execute('UPDATE tasks SET active_batch_id=?, updated_at=? WHERE id=?', [id, now, taskId]);
  }
  await audit(tx, { actorId: actor.id, action: 'batch.create', objectType: 'batch', objectId: id, after: { name, taskIds }, requestId, ip, at: now });
  const b = await batchRow(db, tx, id);
  return (await batchDetail(db, tx, actor, b, access, now, now)) as any;
}

export async function updateBatch(
  db: Db,
  tx: Executor,
  actor: Actor,
  batchId: string,
  input: {
    name?: string;
    description?: string;
    taskIds?: string[];
    productApproverId?: string | null;
    testApproverId?: string | null;
  },
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const { batch, access } = await loadBatchForActor(db, tx, actor, batchId);
  if (batch.status === 'delivered') throw new ApiError('DELIVERED_LOCKED', '已交付批次只读');
  if (batch.status === 'cancelled') throw invalidState('已取消批次只读');
  if (batch.status !== 'draft') throw invalidState('只有草稿批次可以编辑');
  if (!canManage(access)) throw forbidden('仅项目负责人可编辑批次');
  const name = input.name != null ? input.name.trim() : batch.name;
  if (!name) throw validation({ name: '批次名称必填' });
  const productApproverId =
    input.productApproverId !== undefined
      ? await validateApprover(db, tx, batch.project_id, input.productApproverId, 'product')
      : batch.product_approver_id;
  const testApproverId =
    input.testApproverId !== undefined ? await validateApprover(db, tx, batch.project_id, input.testApproverId, 'test') : batch.test_approver_id;
  await tx.execute('UPDATE delivery_batches SET name=?, description=?, product_approver_id=?, test_approver_id=?, updated_at=? WHERE id=?', [
    name,
    input.description ?? batch.description,
    productApproverId,
    testApproverId,
    now,
    batchId,
  ]);
  if (input.taskIds) {
    const next = [...new Set(input.taskIds)];
    for (const taskId of next) {
      const task = await db.one<Record<string, any>>(tx, 'SELECT * FROM tasks WHERE id=? AND deleted_at IS NULL', [taskId]);
      if (!task || task.project_id !== batch.project_id) throw validation({ taskIds: '任务必须属于本项目且未删除' });
      const other = await db.one(tx, 'SELECT batch_id FROM task_batch_links WHERE task_id=? AND active=1', [taskId]);
      if (other && other.batch_id !== batchId) throw batchTaskLocked(taskId);
    }
    const current = await db.all<{ task_id: string }>(tx, 'SELECT task_id FROM task_batch_links WHERE batch_id=? AND active=1', [batchId]);
    for (const row of current) {
      if (!next.includes(row.task_id)) {
        await tx.execute('UPDATE task_batch_links SET active=0, unlinked_at=? WHERE task_id=? AND batch_id=?', [now, row.task_id, batchId]);
        await tx.execute('UPDATE tasks SET active_batch_id=NULL, updated_at=? WHERE id=?', [now, row.task_id]);
      }
    }
    for (const taskId of next) {
      const existing = await db.one(tx, 'SELECT 1 AS x FROM task_batch_links WHERE task_id=? AND batch_id=?', [taskId, batchId]);
      if (existing) {
        await tx.execute('UPDATE task_batch_links SET active=1, unlinked_at=NULL WHERE task_id=? AND batch_id=?', [taskId, batchId]);
      } else {
        await tx.execute('INSERT INTO task_batch_links (id, task_id, batch_id, linked_at, active) VALUES (?, ?, ?, ?, 1)', [newId('tbl'), taskId, batchId, now]);
      }
      await tx.execute('UPDATE tasks SET active_batch_id=?, updated_at=? WHERE id=?', [batchId, now, taskId]);
    }
  }
  await audit(tx, { actorId: actor.id, action: 'batch.update', objectType: 'batch', objectId: batchId, after: { name }, requestId, ip, at: now });
  return (await batchDetail(db, tx, actor, { ...batch, name }, access, now, now)) as any;
}

export async function cancelBatch(
  db: Db,
  tx: Executor,
  actor: Actor,
  batchId: string,
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const { batch, access } = await loadBatchForActor(db, tx, actor, batchId);
  if (batch.status === 'delivered') throw new ApiError('DELIVERED_LOCKED', '已交付批次不能取消');
  if (batch.status === 'cancelled') throw invalidState('批次已取消');
  if (batch.status === 'pending_confirmation') throw invalidState('待确认交付批次不能取消');
  if (!canManage(access)) throw forbidden('仅项目负责人可取消批次');
  await tx.execute("UPDATE delivery_batches SET status='cancelled', cancelled_at=?, cancelled_by=?, waiting_since=NULL, status_changed_at=?, updated_at=? WHERE id=?", [
    now,
    actor.id,
    now,
    now,
    batchId,
  ]);
  await tx.execute('UPDATE task_batch_links SET active=0, unlinked_at=? WHERE batch_id=? AND active=1', [now, batchId]);
  await tx.execute('UPDATE tasks SET active_batch_id=NULL, updated_at=? WHERE active_batch_id=?', [now, batchId]);
  await expireReportsInBatch(db, tx, batchId, 'BATCH_STATUS_CHANGED', now, {
    actorId: actor.id,
    requestId,
    ip,
    comparison: { batchId, before: batch.status, after: 'cancelled' },
  });
  await audit(tx, { actorId: actor.id, action: 'batch.cancel', objectType: 'batch', objectId: batchId, before: { status: batch.status }, after: { status: 'cancelled' }, requestId, ip, at: now });
  const b = await batchRow(db, tx, batchId);
  return (await batchDetail(db, tx, actor, b, access, now, now)) as any;
}

export async function createCandidate(
  db: Db,
  tx: Executor,
  actor: Actor,
  batchId: string,
  input: { label?: string; notes?: string },
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const { batch, access } = await loadBatchForActor(db, tx, actor, batchId);
  if (batch.status === 'delivered') throw new ApiError('DELIVERED_LOCKED', '已交付批次只读');
  if (batch.status === 'cancelled') throw invalidState('已取消批次只读');
  if (!canSubmit(access)) throw forbidden('仅项目负责人或成员可新增候选');
  const max = await db.one<{ m: number }>(tx, 'SELECT COALESCE(MAX(version_no),0) AS m FROM candidates WHERE batch_id=?', [batchId]);
  const versionNo = Number(max?.m ?? 0) + 1;
  const id = newId('cnd');
  const label = (input.label ?? `v${versionNo}`).trim() || `v${versionNo}`;
  if (label.length > 40) throw validation({ label: '候选标签不超过 40 个字符' });
  await tx.execute('INSERT INTO candidates (id, batch_id, version_no, label, notes, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [
    id,
    batchId,
    versionNo,
    label,
    input.notes ?? '',
    actor.id,
    now,
  ]);
  await audit(tx, { actorId: actor.id, action: 'batch.candidate_create', objectType: 'candidate', objectId: id, after: { batchId, versionNo, label }, requestId, ip, at: now });
  return { id, batchId, versionNo, label, notes: input.notes ?? '', isCurrent: false, createdAt: now };
}

export async function setCurrentCandidate(
  db: Db,
  tx: Executor,
  actor: Actor,
  batchId: string,
  candidateId: string,
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const { batch, access } = await loadBatchForActor(db, tx, actor, batchId);
  if (batch.status === 'delivered') throw new ApiError('DELIVERED_LOCKED', '已交付批次只读');
  if (batch.status === 'cancelled') throw invalidState('已取消批次只读');
  if (!canSubmit(access)) throw forbidden('仅项目负责人或成员可设置当前候选');
  const candidate = await db.one<Record<string, any>>(tx, 'SELECT * FROM candidates WHERE id=? AND batch_id=?', [candidateId, batchId]);
  if (!candidate) throw validation({ candidateId: '候选版本不属于该批次' });
  if (batch.current_candidate_id === candidateId) {
    return {
      batchId,
      currentCandidateId: candidateId,
      status: batch.status,
      invalidatedApprovalIds: [],
      reportIdsExpired: [],
      approvalEpoch: batch.approval_epoch,
    };
  }
  if (!batch.product_approver_id || !batch.test_approver_id) {
    throw invalidState('设置当前候选前必须指派产品与测试审批人', { reason: 'APPROVERS_REQUIRED' });
  }
  const invalidated: string[] = [];
  for (const side of ['product', 'test'] as const) {
    invalidated.push(
      ...(await invalidateSideApprovals(db, tx, batchId, batch.current_candidate_id ?? candidateId, side, 'CANDIDATE_SWITCHED', { from: batch.current_candidate_id, to: candidateId }, now, (p) => newId(p))),
    );
  }
  await tx.execute('UPDATE delivery_batches SET current_candidate_id=?, status=\'approving\', approval_epoch=approval_epoch+1, waiting_since=?, status_changed_at=?, updated_at=? WHERE id=?', [
    candidateId,
    now,
    now,
    now,
    batchId,
  ]);
  const expired = await expireReportsInBatch(db, tx, batchId, 'CANDIDATE_CHANGED', now, {
    actorId: actor.id,
    requestId,
    ip,
    comparison: { batchId, before: batch.current_candidate_id, after: candidateId },
  });
  await audit(tx, { actorId: actor.id, action: 'batch.candidate_switch', objectType: 'batch', objectId: batchId, before: { candidateId: batch.current_candidate_id }, after: { candidateId }, requestId, ip, at: now });
  return {
    batchId,
    currentCandidateId: candidateId,
    status: 'approving',
    invalidatedApprovalIds: invalidated,
    reportIdsExpired: expired,
    approvalEpoch: Number(batch.approval_epoch) + 1,
  };
}

export async function uploadEvidence(
  db: Db,
  tx: Executor,
  actor: Actor,
  batchId: string,
  file: { buffer: Buffer; originalName: string; mime: string; purpose: 'product' | 'test' | 'shared'; name: string; note?: string },
  storage: FileStorage,
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const { batch, access } = await loadBatchForActor(db, tx, actor, batchId);
  if (batch.status === 'delivered') throw new ApiError('DELIVERED_LOCKED', '已交付批次只读');
  if (batch.status === 'cancelled') throw invalidState('已取消批次只读');
  if (batch.status !== 'approving' && batch.status !== 'pending_confirmation') {
    throw invalidState('只有审批中或待确认交付批次可以上传材料');
  }
  if (!batch.current_candidate_id) throw invalidState('批次没有当前候选，不能上传材料');
  if (!canSubmit(access)) throw forbidden('仅项目负责人或成员可上传材料');
  const name = file.name?.trim();
  if (!name || name.length > 120) throw validation({ name: '材料名称必填，且不超过 120 个字符' });
  if (!['product', 'test', 'shared'].includes(file.purpose)) throw validation({ purpose: '材料用途必须为 product/test/shared' });
  if ((file.note ?? '').length > 500) throw validation({ note: '说明不超过 500 个字符' });
  const candidateId = batch.current_candidate_id;
  const beforeEv = await currentEvidence(db, tx, batchId, candidateId);
  const beforeHashes: Record<string, string> = {
    product: setHashOf(evidenceForSide(beforeEv, 'product')),
    test: setHashOf(evidenceForSide(beforeEv, 'test')),
  };
  const stored = await storage.save(file.buffer, file.originalName);
  let item = await db.one<Record<string, any>>(tx, 'SELECT * FROM evidence_items WHERE batch_id=? AND candidate_id=? AND purpose=? AND name=?', [
    batchId,
    candidateId,
    file.purpose,
    name,
  ]);
  if (!item) {
    const itemId = newId('evi');
    await tx.execute('INSERT INTO evidence_items (id, batch_id, candidate_id, purpose, name, created_by, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [
      itemId,
      batchId,
      candidateId,
      file.purpose,
      name,
      actor.id,
      now,
    ]);
    item = { id: itemId };
  }
  const max = await db.one<{ m: number }>(tx, 'SELECT COALESCE(MAX(version_no),0) AS m FROM evidence_versions WHERE item_id=?', [item.id]);
  const versionNo = Number(max?.m ?? 0) + 1;
  let fileRow = await db.one<{ id: string }>(tx, 'SELECT id FROM file_objects WHERE sha256=? LIMIT 1', [stored.sha256]);
  if (!fileRow) {
    const fileId = newId('fil');
    await tx.execute('INSERT INTO file_objects (id, storage_key, sha256, size, mime, original_name, uploaded_by, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
      fileId,
      stored.storageKey,
      stored.sha256,
      stored.size,
      file.mime || 'application/octet-stream',
      file.originalName,
      actor.id,
      now,
    ]);
    fileRow = { id: fileId };
  }
  const versionId = newId('evv');
  await tx.execute(
    'INSERT INTO evidence_versions (id, item_id, version_no, file_id, file_name, size, sha256, note, uploaded_by, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    [versionId, item.id, versionNo, fileRow.id, file.originalName, stored.size, stored.sha256, file.note ?? '', actor.id, now],
  );
  const afterEv = await currentEvidence(db, tx, batchId, candidateId);
  const afterHashes: Record<string, string> = {
    product: setHashOf(evidenceForSide(afterEv, 'product')),
    test: setHashOf(evidenceForSide(afterEv, 'test')),
  };
  const identicalReupload = beforeEv.some((e) => e.purpose === file.purpose && e.sha256 === stored.sha256);
  const changedSides: Array<'product' | 'test'> = [];
  const invalidated: string[] = [];
  for (const side of ['product', 'test'] as const) {
    if (beforeHashes[side] !== afterHashes[side]) {
      changedSides.push(side);
      invalidated.push(
        ...(await invalidateSideApprovals(db, tx, batchId, candidateId, side, 'EVIDENCE_CONTENT_CHANGED', {
          before: beforeHashes[side],
          after: afterHashes[side],
        }, now, (p) => newId(p))),
      );
    }
  }
  await recomputeBatch(db, tx, batch, now, actor.id, requestId, ip);
  const expired = await expireReportsInBatch(db, tx, batchId, 'EVIDENCE_VERSION_CHANGED', now, {
    actorId: actor.id,
    requestId,
    ip,
    comparison: { batchId, contentSame: identicalReupload, changedSides, versionNo },
  });
  await audit(tx, {
    actorId: actor.id,
    action: 'evidence.upload',
    objectType: 'evidence',
    objectId: versionId,
    after: { batchId, purpose: file.purpose, name, versionNo, sha256: stored.sha256, identicalReupload },
    requestId,
    ip,
    at: now,
  });
  const current = await db.one<Record<string, any>>(tx, 'SELECT status FROM delivery_batches WHERE id=?', [batchId]);
  return {
    itemId: item.id,
    versionId,
    versionNo,
    sha256: stored.sha256,
    identicalReupload,
    invalidatedSides: changedSides,
    batchStatus: current?.status,
    reportIdsExpired: expired,
  };
}

export async function submitApproval(
  db: Db,
  tx: Executor,
  actor: Actor,
  batchId: string,
  input: { side?: 'product' | 'test'; decision?: 'approved' | 'rejected'; comment?: string },
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const { batch, access } = await loadBatchForActor(db, tx, actor, batchId);
  if (batch.status === 'delivered') throw new ApiError('DELIVERED_LOCKED', '已交付批次只读');
  if (batch.status !== 'approving') throw invalidState('只有审批中批次可以审批');
  const side = input.side;
  if (side !== 'product' && side !== 'test') throw validation({ side: '审批侧必须为 product/test' });
  const decision = input.decision;
  if (decision !== 'approved' && decision !== 'rejected') throw validation({ decision: '审批结论必须为 approved/rejected' });
  const assigned = side === 'product' ? batch.product_approver_id : batch.test_approver_id;
  if (!assigned) throw invalidState('该侧尚未指派审批人', { reason: 'APPROVER_NOT_ASSIGNED', side });
  if (assigned !== actor.id) throw forbidden('你不是该侧被指派的审批人');
  if (!canApprove(access, side)) throw forbidden('缺少对应审批角色');
  if (!batch.current_candidate_id) throw invalidState('批次没有当前候选');
  const comment = (input.comment ?? '').trim();
  if (decision === 'rejected' && !comment) throw validation({ comment: '驳回必须填写意见' });
  if (comment.length > 500) throw validation({ comment: '意见不超过 500 个字符' });
  const current = await sideStatus(db, tx, batchId, batch.current_candidate_id, side);
  if (current.status === 'valid' && decision === 'approved') {
    throw conflict('该侧已存在有效通过，不能重复审批', { reason: 'ALREADY_APPROVED' });
  }
  const evidence = evidenceForSide(await currentEvidence(db, tx, batchId, batch.current_candidate_id), side);
  const basis = {
    candidateId: batch.current_candidate_id,
    side,
    evidence: evidence.map((e) => ({ itemId: e.itemId, versionId: e.versionId, versionNo: e.versionNo, sha256: e.sha256, name: e.name, purpose: e.purpose })),
    setHash: setHashOf(evidence),
    approvalEpoch: batch.approval_epoch,
    approverId: actor.id,
    assignedApproverId: assigned,
    submittedBy: batch.submitter_id,
    asOfDate: now.slice(0, 10),
  };
  const id = newId('apr');
  const status = decision === 'rejected' ? 'rejected' : 'valid';
  await tx.execute(
    `INSERT INTO approvals (id, batch_id, candidate_id, side, approver_id, assigned_approver_id, decision, comment,
      basis_json, set_hash, approval_epoch, status, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, batchId, batch.current_candidate_id, side, actor.id, assigned, decision, comment, JSON.stringify(basis), basis.setHash, batch.approval_epoch, status, now],
  );
  await recomputeBatch(db, tx, batch, now, actor.id, requestId, ip);
  const expired = await expireReportsInBatch(db, tx, batchId, 'APPROVAL_CHANGED', now, {
    actorId: actor.id,
    requestId,
    ip,
    comparison: { batchId, side, decision },
  });
  await audit(tx, {
    actorId: actor.id,
    action: decision === 'approved' ? 'batch.approve' : 'batch.reject',
    objectType: 'approval',
    objectId: id,
    after: { batchId, side, decision },
    requestId,
    ip,
    at: now,
  });
  const updated = await batchRow(db, tx, batchId);
  return {
    approvalId: id,
    side,
    decision,
    status,
    batchStatus: updated.status,
    setHash: basis.setHash,
    actedAt: now,
    reportIdsExpired: expired,
  };
}

export async function confirmDelivery(
  db: Db,
  tx: Executor,
  actor: Actor,
  batchId: string,
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const { batch, access } = await loadBatchForActor(db, tx, actor, batchId);
  if (batch.status === 'delivered') throw invalidState('批次已交付');
  if (batch.status === 'cancelled') throw invalidState('已取消批次不能确认交付');
  if (!canManage(access)) throw forbidden('仅项目负责人可确认交付');
  if (batch.status !== 'pending_confirmation') throw invalidState('批次尚未完成双方审批，不能确认交付');
  if (!batch.current_candidate_id || !(await bothValid(db, tx, batchId, batch.current_candidate_id))) {
    throw invalidState('双方审批未全部有效，不能确认交付');
  }
  const product = await sideStatus(db, tx, batchId, batch.current_candidate_id, 'product');
  const test = await sideStatus(db, tx, batchId, batch.current_candidate_id, 'test');
  const confirmationId = newId('dcf');
  const snapshot = {
    candidateId: batch.current_candidate_id,
    confirmedBy: actor.id,
    confirmedAt: now,
    approvals: { product, test },
  };
  await tx.execute('INSERT INTO delivery_confirmations (id, batch_id, candidate_id, confirmed_by, confirmed_at, approval_snapshot_json) VALUES (?, ?, ?, ?, ?, ?)', [
    confirmationId,
    batchId,
    batch.current_candidate_id,
    actor.id,
    now,
    JSON.stringify(snapshot),
  ]);
  await tx.execute("UPDATE delivery_batches SET status='delivered', delivered_at=?, delivered_by=?, waiting_since=NULL, status_changed_at=?, updated_at=? WHERE id=?", [
    now,
    actor.id,
    now,
    now,
    batchId,
  ]);
  await tx.execute('UPDATE task_batch_links SET active=0, unlinked_at=? WHERE batch_id=? AND active=1', [now, batchId]);
  await tx.execute('UPDATE tasks SET active_batch_id=NULL, updated_at=? WHERE active_batch_id=?', [now, batchId]);
  const expired = await expireReportsInBatch(db, tx, batchId, 'BATCH_STATUS_CHANGED', now, {
    actorId: actor.id,
    requestId,
    ip,
    comparison: { batchId, after: 'delivered' },
  });
  await audit(tx, { actorId: actor.id, action: 'batch.deliver', objectType: 'batch', objectId: batchId, after: { confirmationId }, requestId, ip, at: now });
  return { batchId, confirmationId, status: 'delivered', deliveredAt: now, reportIdsExpired: expired };
}

export async function batchDetail(
  db: Db,
  exec: Executor,
  actor: Actor,
  batch: BatchRow,
  access: ProjectAccess,
  _today: string,
  nowIso: string = new Date().toISOString(),
): Promise<Record<string, any>> {
  const project = await db.one<{ name: string }>(exec, 'SELECT name FROM projects WHERE id=?', [batch.project_id]);
  const submitter = await db.one<{ display_name: string }>(exec, 'SELECT display_name FROM users WHERE id=?', [batch.submitter_id]);
  const candidates = await db.all<Record<string, any>>(exec, 'SELECT * FROM candidates WHERE batch_id=? ORDER BY version_no', [batch.id]);
  const current = candidates.find((c) => c.id === batch.current_candidate_id);
  // BE-DLV-04 / BAC-19/23：批次的“当前范围”只包含 active=1 的关联；
  // 历史关联单独返回，避免已移除任务重新出现在编辑表单或参与报告计算。
  const taskRows = await db.all<Record<string, any>>(
    exec,
    `SELECT t.id, t.title, t.status, t.due_date FROM task_batch_links l JOIN tasks t ON t.id=l.task_id
      WHERE l.batch_id=? AND l.active=1 ORDER BY l.linked_at`,
    [batch.id],
  );
  const historicalTaskRows = await db.all<Record<string, any>>(
    exec,
    `SELECT t.id, t.title, t.status, t.due_date, l.linked_at, l.unlinked_at FROM task_batch_links l JOIN tasks t ON t.id=l.task_id
      WHERE l.batch_id=? AND l.active=0 ORDER BY l.linked_at`,
    [batch.id],
  );
  const approvers = {
    product: await approverInfo(db, exec, batch.product_approver_id),
    test: await approverInfo(db, exec, batch.test_approver_id),
  };
  const approvalStates: Record<string, any> = {};
  if (batch.current_candidate_id) {
    for (const side of ['product', 'test'] as const) {
      const s = await sideStatus(db, exec, batch.id, batch.current_candidate_id, side);
      const approver = s.approverId ? await approverInfo(db, exec, s.approverId) : null;
      approvalStates[side] = {
        status: s.status,
        decision: s.decision,
        approvalId: s.approvalId,
        approver,
        actedAt: s.actedAt,
        comment: s.comment,
        invalidatedAt: s.invalidatedAt,
        invalidatedReason: s.invalidatedReason,
      };
    }
  }
  const history = await db.all<Record<string, any>>(
    exec,
    'SELECT * FROM approvals WHERE batch_id=? ORDER BY created_at DESC, id DESC',
    [batch.id],
  );
  const evidenceRows = batch.current_candidate_id ? await currentEvidence(db, exec, batch.id, batch.current_candidate_id) : [];
  const evidence = [];
  for (const item of await db.all<Record<string, any>>(exec, 'SELECT * FROM evidence_items WHERE batch_id=? AND candidate_id=?', [batch.id, batch.current_candidate_id])) {
    const versions = await db.all<Record<string, any>>(exec, 'SELECT * FROM evidence_versions WHERE item_id=? ORDER BY version_no', [item.id]);
    const latest = evidenceRows.find((e) => e.itemId === item.id);
    evidence.push({
      itemId: item.id,
      purpose: item.purpose,
      name: item.name,
      currentVersion: latest?.versionNo ?? null,
      current: latest
        ? {
            versionId: latest.versionId,
            versionNo: latest.versionNo,
            sha256: latest.sha256,
            fileName: latest.fileName,
            size: latest.size,
            uploadedAt: latest.uploadedAt,
            fileId: latest.fileId,
            downloadUrl: `/api/v1/files/${latest.fileId}`,
          }
        : null,
      versions: versions.map((v) => ({
        versionNo: v.version_no,
        sha256: v.sha256,
        fileId: v.file_id,
        fileName: v.file_name,
        size: v.size,
        downloadUrl: `/api/v1/files/${v.file_id}`,
      })),
    });
  }
  const confirmation = await db.one<Record<string, any>>(exec, 'SELECT * FROM delivery_confirmations WHERE batch_id=?', [batch.id]);
  const projectCommitment = await db.one<Record<string, any>>(
    exec,
    "SELECT id, effective_date, confirmed_at FROM commitment_dates WHERE project_id=? AND status='confirmed'",
    [batch.project_id],
  );
  const latestReport = await db.one<Record<string, any>>(
    exec,
    "SELECT * FROM risk_reports WHERE batch_id=? ORDER BY CASE status WHEN 'valid' THEN 0 ELSE 1 END, generated_at DESC LIMIT 1",
    [batch.id],
  );
  const capabilities = {
    view: true,
    manage: batch.status === 'draft' && canManage(access),
    uploadEvidence:
      canSubmit(access) && (batch.status === 'approving' || batch.status === 'pending_confirmation') && !!batch.current_candidate_id,
    approveProduct: batch.status === 'approving' && batch.product_approver_id === actor.id && canApprove(access, 'product'),
    approveTest: batch.status === 'approving' && batch.test_approver_id === actor.id && canApprove(access, 'test'),
    confirmDelivery: batch.status === 'pending_confirmation' && canManage(access),
    generateReport: batch.status !== 'draft' && batch.status !== 'cancelled',
    cancel: (batch.status === 'draft' || batch.status === 'approving') && canManage(access),
  };
  return {
    id: batch.id,
    projectId: batch.project_id,
    projectName: project?.name ?? null,
    name: batch.name,
    description: batch.description,
    status: batch.status,
    submitter: { id: batch.submitter_id, displayName: submitter?.display_name ?? null },
    currentCandidate: current
      ? { id: current.id, versionNo: current.version_no, label: current.label, notes: current.notes, createdAt: current.created_at }
      : null,
    candidates: candidates.map((c) => ({ id: c.id, versionNo: c.version_no, label: c.label, notes: c.notes, isCurrent: c.id === batch.current_candidate_id, createdAt: c.created_at })),
    tasks: taskRows,
    historicalTasks: historicalTaskRows,
    approvers,
    approvals: approvalStates,
    approvalHistory: history.map((a) => ({
      id: a.id,
      candidateId: a.candidate_id,
      side: a.side,
      decision: a.decision,
      status: a.status,
      approverId: a.approver_id,
      comment: a.comment,
      createdAt: a.created_at,
      invalidatedAt: a.invalidated_at,
      invalidatedReason: a.invalidated_reason,
    })),
    evidence,
    confirmation: confirmation
      ? { id: confirmation.id, candidateId: confirmation.candidate_id, confirmedBy: confirmation.confirmed_by, confirmedAt: confirmation.confirmed_at }
      : null,
    latestReport: latestReport
      ? { id: latestReport.id, ...reportLifecycleFields(latestReport), generatedAt: latestReport.generated_at }
      : null,
    projectCommitment: projectCommitment
      ? { id: projectCommitment.id, effectiveDate: projectCommitment.effective_date, confirmedAt: projectCommitment.confirmed_at }
      : null,
    waitingFor: await waitingFor(db, exec, batch, actor, nowIso),
    capabilities,
    statusChangedAt: batch.status_changed_at,
    approvalEpoch: batch.approval_epoch,
    createdAt: batch.created_at,
    updatedAt: batch.updated_at,
  };
}

async function approverInfo(db: Db, exec: Executor, userId: string | null) {
  if (!userId) return null;
  const u = await db.one<{ id: string; display_name: string }>(exec, 'SELECT id, display_name FROM users WHERE id=?', [userId]);
  return u ? { userId: u.id, displayName: u.display_name } : null;
}
