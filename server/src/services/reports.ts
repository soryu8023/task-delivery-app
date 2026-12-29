import type { Db, Executor } from '../db/client.js';
import type { Actor, ProjectAccess } from '../domain/permissions.js';
import { loadProjectForActor } from '../domain/permissions.js';
import { currentEvidence, evidenceForSide, sideStatus } from '../domain/approval.js';
import { addDays, diffDays } from '../domain/clock.js';
import { newId } from '../domain/ids.js';
import { ApiError, invalidState, notFound } from '../http/errors.js';
import { audit } from '../audit.js';
import { expireReportsInBatch, expireStaleReportsInTx, reportLifecycleFields } from './report-lifecycle.js';
import { projectSchedule } from './projects.js';
import { loadBatchForActor, type BatchRow } from './batches.js';
import {
  buildViewerScope,
  projectNextHandler,
  projectReportBasis,
  projectRiskItems,
  scheduleNodeVisible,
} from '../domain/redaction.js';

interface RiskItemDraft {
  category: string;
  severity: 'blocker' | 'attention';
  reason: string;
  affectedTaskId?: string | null;
  affectedMilestoneId?: string | null;
  originalDate?: string | null;
  projectedDate?: string | null;
  delayDays?: number | null;
  nextRole: string;
  nextUserId?: string | null;
  evidenceRefs?: Array<Record<string, unknown>>;
  path?: Array<Record<string, unknown>>;
}

interface RiskComputation {
  items: RiskItemDraft[];
  conclusion: string;
  blockedCount: number;
  attentionCount: number;
  basis: Record<string, unknown>;
}

export async function computeRisks(
  db: Db,
  exec: Executor,
  batch: BatchRow,
  access: ProjectAccess,
  today: string,
  options: { persistable: boolean; timezone?: string },
  actor?: Actor,
): Promise<RiskComputation> {
  const items: RiskItemDraft[] = [];
  // 生成侧与读取侧共用同一套可见性判断；无 actor 时退回旧行为（当前无此调用方）。
  const viewer = actor ? await buildViewerScope(db, exec, actor) : undefined;
  const candidate = batch.current_candidate_id
    ? await db.one<Record<string, any>>(exec, 'SELECT * FROM candidates WHERE id=?', [batch.current_candidate_id])
    : undefined;
  const allEvidence = candidate ? await currentEvidence(db, exec, batch.id, candidate.id) : [];
  const productEvidence = evidenceForSide(allEvidence, 'product');
  const testEvidence = evidenceForSide(allEvidence, 'test');
  const productStatus = candidate ? await sideStatus(db, exec, batch.id, candidate.id, 'product') : null;
  const testStatus = candidate ? await sideStatus(db, exec, batch.id, candidate.id, 'test') : null;
  const batchTasks = await db.all<Record<string, any>>(
    exec,
    `SELECT t.* FROM task_batch_links l JOIN tasks t ON t.id=l.task_id
      WHERE l.batch_id=? AND l.active=1 AND t.deleted_at IS NULL`,
    [batch.id],
  );
  const schedule = await projectSchedule(db, exec, batch.project_id, today);
  const commitment = await db.one<Record<string, any>>(
    exec,
    "SELECT * FROM commitment_dates WHERE project_id=? AND status='confirmed'",
    [batch.project_id],
  );
  const projectRow = await db.one<{ owner_id: string; schedule_revision: number }>(exec, 'SELECT owner_id, schedule_revision FROM projects WHERE id=?', [batch.project_id]);
  const owner = projectRow ? { owner_id: projectRow.owner_id } : undefined;

  if (!candidate) {
    items.push({
      category: 'candidate_missing',
      severity: 'blocker',
      reason: '批次尚未设置当前候选版本，不能生成正式报告',
      nextRole: 'batch_submitter',
      nextUserId: batch.submitter_id,
    });
  }

  // 批次任务及其下游
  const relevant = new Set<string>(batchTasks.map((t) => t.id as string));
  let changed = true;
  while (changed) {
    changed = false;
    const deps = await db.all<{ predecessor_id: string; successor_id: string }>(
      exec,
      'SELECT predecessor_id, successor_id FROM task_dependencies',
    );
    for (const d of deps) {
      if (relevant.has(d.predecessor_id) && !relevant.has(d.successor_id)) {
        relevant.add(d.successor_id);
        changed = true;
      }
    }
  }
  // BE-RSK-08 / BE-PRM-05：跨项目依赖阻塞必须进入风险原因；隐藏来源只给固定提示，
  // 不返回来源项目/任务/日期，受影响任务只使用当前查看者可见的本项目任务。
  const projectTaskRows = await db.all<{ id: string }>(
    exec,
    'SELECT id FROM tasks WHERE project_id=? AND deleted_at IS NULL',
    [batch.project_id],
  );
  const projectTaskIds = new Set(projectTaskRows.map((t) => t.id));
  const dependencies = await db.all<Record<string, any>>(
    exec,
    `SELECT d.*, p.title AS predecessor_title, p.project_id AS predecessor_project_id
       FROM task_dependencies d JOIN tasks p ON p.id=d.predecessor_id AND p.deleted_at IS NULL
       JOIN tasks s ON s.id=d.successor_id AND s.deleted_at IS NULL`,
  );
  for (const dep of dependencies) {
    if (!projectTaskIds.has(dep.successor_id as string) || !relevant.has(dep.successor_id as string)) continue;
    const predProjectId = dep.predecessor_project_id as string | null;
    if (!predProjectId || predProjectId === batch.project_id) continue;
    const predVisible = viewer ? viewer.projectIds.has(predProjectId) : false;
    const succNode = schedule.nodes.get(dep.successor_id as string);
    const delay = succNode?.delayDays ?? 0;
    if (!predVisible) {
      items.push({
        category: 'dependency',
        severity: 'blocker',
        reason: '存在跨项目依赖，部分依据不可见，结论可能被低估',
        affectedTaskId: dep.successor_id as string,
        delayDays: delay,
        nextRole: 'project_owner',
        nextUserId: owner?.owner_id ?? null,
        evidenceRefs: [{ type: 'task', id: dep.successor_id as string, accessible: true }],
      });
    } else if (delay > 0) {
      items.push({
        category: 'dependency',
        severity: 'blocker',
        reason: `跨项目前置任务「${dep.predecessor_title}」延期，导致任务「${succNode?.title ?? ''}」预计延期 ${delay} 天`,
        affectedTaskId: dep.successor_id as string,
        delayDays: delay,
        nextRole: 'project_owner',
        nextUserId: owner?.owner_id ?? null,
        evidenceRefs: [{ type: 'task', id: dep.successor_id as string, accessible: true }],
      });
    }
  }
  for (const taskId of relevant) {
    const node = schedule.nodes.get(taskId);
    if (!node || node.status === 'done' || node.delayDays <= 0) continue;
    // 下游任务可能属于其他项目：查看者不可见时整项不进入生成快照，避免标题/日期泄露。
    if (!scheduleNodeVisible(viewer, node.projectId)) continue;
    const rawPath = schedule.paths.find((p) => p.edges.some((e) => e.to === taskId))?.edges ?? [];
    const visiblePath = rawPath.filter((edge) => {
      const from = schedule.nodes.get(edge.from);
      const to = schedule.nodes.get(edge.to);
      return scheduleNodeVisible(viewer, from?.projectId) && scheduleNodeVisible(viewer, to?.projectId);
    });
    items.push({
      category: 'task_delay',
      severity: 'blocker',
      reason: `任务「${node.title}」逾期或预计延期 ${node.delayDays} 天`,
      affectedTaskId: taskId,
      originalDate: node.originalDate,
      projectedDate: node.projectedDate,
      delayDays: node.delayDays,
      nextRole: 'task_assignee',
      nextUserId: node.status === 'todo' ? (await db.one<{ assignee_id: string | null }>(exec, 'SELECT assignee_id FROM tasks WHERE id=?', [taskId]))?.assignee_id ?? owner?.owner_id : owner?.owner_id,
      evidenceRefs: [{ type: 'task', id: taskId, accessible: true }],
      path: visiblePath,
    });
  }
  const milestoneRows = await db.all<Record<string, any>>(exec, 'SELECT * FROM milestones WHERE project_id=?', [batch.project_id]);
  for (const m of milestoneRows) {
    if (m.status !== 'pending') continue;
    const own = m.date < today ? diffDays(m.date, today) : 0;
    const linked = await db.all<{ task_id: string }>(exec, 'SELECT task_id FROM milestone_tasks WHERE milestone_id=?', [m.id]);
    const path = Math.max(0, ...linked.map((l) => schedule.nodes.get(l.task_id)?.delayDays ?? 0));
    const delay = Math.max(own, path);
    if (delay <= 0) continue;
    items.push({
      category: 'milestone_delay',
      severity: 'blocker',
      reason: `里程碑「${m.name}」预计推迟 ${delay} 天`,
      affectedMilestoneId: m.id,
      originalDate: m.date,
      projectedDate: addDays(m.date, delay),
      delayDays: delay,
      nextRole: 'project_owner',
      nextUserId: owner?.owner_id ?? null,
      evidenceRefs: [{ type: 'milestone', id: m.id, accessible: true }],
    });
  }
  if (commitment) {
    const delayed = [...schedule.nodes.values()].filter((n) => n.status !== 'done' && n.delayDays > 0);
    const maxDelay = Math.max(0, ...delayed.map((n) => n.delayDays));
    if (commitment.effective_date < today || (maxDelay > 0 && addDays(today, maxDelay) > commitment.effective_date)) {
      items.push({
        category: 'commitment',
        severity: 'blocker',
        reason: `项目承诺日期 ${commitment.effective_date} 存在无法按期达成的风险`,
        originalDate: commitment.effective_date,
        projectedDate: addDays(today, maxDelay),
        delayDays: maxDelay,
        nextRole: 'project_owner',
        nextUserId: owner?.owner_id ?? null,
        evidenceRefs: [{ type: 'commitment', id: commitment.id, accessible: true }],
      });
    }
  }
  if (candidate) {
    if (!productEvidence.length) {
      items.push({
        category: 'evidence_missing',
        severity: 'blocker',
        reason: '产品侧关注材料缺失',
        nextRole: 'batch_submitter',
        nextUserId: batch.submitter_id,
        evidenceRefs: [{ type: 'batch', id: batch.id, accessible: true }],
      });
    }
    if (!testEvidence.length) {
      items.push({
        category: 'evidence_missing',
        severity: 'blocker',
        reason: '测试侧关注材料缺失',
        nextRole: 'batch_submitter',
        nextUserId: batch.submitter_id,
        evidenceRefs: [{ type: 'batch', id: batch.id, accessible: true }],
      });
    }
    for (const side of ['product', 'test'] as const) {
      const state = side === 'product' ? productStatus! : testStatus!;
      const userId = side === 'product' ? batch.product_approver_id : batch.test_approver_id;
      if (!state || state.status === 'pending' || state.status === 'invalidated') {
        items.push({
          category: 'approval_pending',
          severity: 'blocker',
          reason: `${side === 'product' ? '产品' : '测试'}侧审批${state?.status === 'invalidated' ? '已失效' : '尚未完成'}`,
          nextRole: side === 'product' ? 'product_approver' : 'test_approver',
          nextUserId: userId ?? owner?.owner_id ?? null,
          evidenceRefs: [{ type: 'approval', id: state?.approvalId ?? batch.id, accessible: true }],
        });
      }
      if (state?.status === 'rejected') {
        items.push({
          category: 'approval_rejected',
          severity: 'blocker',
          reason: `${side === 'product' ? '产品' : '测试'}侧审批被驳回：${state.comment ?? ''}`,
          nextRole: side === 'product' ? 'product_approver' : 'test_approver',
          nextUserId: userId ?? null,
          evidenceRefs: [{ type: 'approval', id: state.approvalId ?? '', accessible: true }],
        });
      }
    }
  }
  // 工时：只统计批次任务负责人（共享项目任务口径）
  const assignees = new Set(batchTasks.map((t) => t.assignee_id as string | null).filter(Boolean));
  for (const userId of assignees) {
    const tasks = await db.all<Record<string, any>>(
      exec,
      "SELECT * FROM tasks WHERE assignee_id=? AND status='todo' AND deleted_at IS NULL AND due_date IS NOT NULL AND due_date <= ?",
      [userId, today],
    );
    const hours = tasks.reduce((s, t) => s + Number(t.estimate_hours ?? 0), 0);
    const user = await db.one<{ daily_capacity_hours: number; display_name: string }>(exec, 'SELECT * FROM users WHERE id=?', [userId]);
    if (!user) continue;
    if (hours > Number(user.daily_capacity_hours)) {
      items.push({
        category: 'personal_workload',
        severity: 'attention',
        reason: `${user.display_name} 当天工时 ${hours}h 超过个人容量 ${user.daily_capacity_hours}h`,
        originalDate: today,
        nextRole: 'self',
        nextUserId: userId,
        evidenceRefs: [{ type: 'user', id: userId, accessible: true }],
      });
    }
    const projectTasks = tasks.filter((t) => t.project_id === batch.project_id);
    const projectHours = projectTasks.reduce((s, t) => s + Number(t.estimate_hours ?? 0), 0);
    if (projectHours > access.project.dailyHoursPerMember) {
      items.push({
        category: 'project_workload',
        severity: 'attention',
        reason: `${user.display_name} 在本项目当天工时 ${projectHours}h 超过项目容量 ${access.project.dailyHoursPerMember}h`,
        originalDate: today,
        nextRole: 'project_owner',
        nextUserId: owner?.owner_id ?? null,
        evidenceRefs: [{ type: 'project', id: batch.project_id, accessible: true }],
      });
    }
  }
  const blockedCount = items.filter((i) => i.severity === 'blocker').length;
  const attentionCount = items.filter((i) => i.severity === 'attention').length;
  const conclusion = blockedCount > 0 ? '存在阻断交付的风险' : attentionCount > 0 ? '存在需关注的风险' : '未发现阻断风险';
  const basis = {
    asOfDate: today,
    candidate: candidate ? { id: candidate.id, versionNo: candidate.version_no, label: candidate.label } : null,
    evidence: {
      product: productEvidence.map((e) => ({ itemId: e.itemId, versionId: e.versionId, versionNo: e.versionNo, sha256: e.sha256, name: e.name, purpose: e.purpose })),
      test: testEvidence.map((e) => ({ itemId: e.itemId, versionId: e.versionId, versionNo: e.versionNo, sha256: e.sha256, name: e.name, purpose: e.purpose })),
      shared: allEvidence.filter((e) => e.purpose === 'shared').map((e) => ({ itemId: e.itemId, versionId: e.versionId, versionNo: e.versionNo, sha256: e.sha256, name: e.name, purpose: e.purpose })),
    },
    approvals: {
      product: productStatus,
      test: testStatus,
    },
    commitment: commitment
      ? { id: commitment.id, effectiveDate: commitment.effective_date, status: commitment.status, confirmedAt: commitment.confirmed_at }
      : null,
    batchStatus: batch.status,
    scheduleRevision: Number(projectRow?.schedule_revision ?? 0),
    scheduleTracked: true,
    timezone: options.timezone ?? null,
  };
  return { items, conclusion, blockedCount, attentionCount, basis };
}

export async function riskSummary(
  db: Db,
  actor: Actor,
  batchId: string,
  today: string,
  timezone?: string,
): Promise<Record<string, any>> {
  const { batch, access } = await loadBatchForActor(db, db.client, actor, batchId);
  const computed = await computeRisks(db, db.client, batch, access, today, { persistable: false, timezone }, actor);
  return {
    persisted: false,
    asOfDate: today,
    conclusion: computed.conclusion,
    blockedCount: computed.blockedCount,
    attentionCount: computed.attentionCount,
    risks: computed.items,
  };
}

export async function generateReport(
  db: Db,
  tx: Executor,
  actor: Actor,
  batchId: string,
  today: string,
  timezone: string,
  requestId: string,
  ip: string,
  now: string,
): Promise<Record<string, any>> {
  const { batch, access } = await loadBatchForActor(db, tx, actor, batchId);
  if (batch.status === 'draft') {
    throw invalidState('草稿批次尚未设置当前候选，不能生成正式报告，请先设置候选', {
      reason: 'DRAFT_HAS_NO_CURRENT_CANDIDATE',
    });
  }
  if (batch.status === 'cancelled') {
    throw invalidState('已取消批次不能生成正式报告', { reason: 'BATCH_CANCELLED' });
  }
  if (!batch.current_candidate_id) {
    throw invalidState('批次尚未设置当前候选，不能生成正式报告', { reason: 'NO_CURRENT_CANDIDATE' });
  }
  await expireStaleReportsInTx(db, tx, {
    batchId,
    timezone,
    nowIso: now,
    actorId: actor.id,
    requestId,
    ip,
  });
  const computed = await computeRisks(db, tx, batch, access, today, { persistable: true, timezone }, actor);
  const id = newId('rpt');
  // 先插入占位（status=expired，不参与唯一有效索引），使旧报告的 superseded_by_report_id
  // 外键引用在失效更新时已存在；随后条件失效旧报告，最后把新报告切换为 valid。
  await tx.execute(
    `INSERT INTO risk_reports (id, batch_id, project_id, generated_by, generated_at, as_of_date, status,
      conclusion, blocked_count, attention_count, basis_json, schedule_revision, expired_at, expired_reason)
     VALUES (?, ?, ?, ?, ?, ?, 'expired', ?, ?, ?, ?, ?, ?, 'PENDING_SUPERSESSION')`,
    [
      id,
      batchId,
      batch.project_id,
      actor.id,
      now,
      today,
      computed.conclusion,
      computed.blockedCount,
      computed.attentionCount,
      JSON.stringify(computed.basis),
      Number(computed.basis.scheduleRevision ?? 0),
      now,
    ],
  );
  const supersededReportIds = await expireReportsInBatch(db, tx, batchId, 'SUPERSEDED_BY_NEW_REPORT', now, {
    actorId: actor.id,
    requestId,
    ip,
    supersededBy: id,
    comparison: { batchId },
  });
  try {
    await tx.execute(
      `UPDATE risk_reports
          SET status='valid', expired_at=NULL, expired_reason=NULL, comparison_json=NULL
        WHERE id=?`,
      [id],
    );
  } catch (error) {
    const message = String((error as Error)?.message ?? '');
    if (message.includes('UNIQUE constraint failed') || message.includes('ux_reports_current_valid')) {
      throw new ApiError('CONFLICT', '报告正在并发生成，请重试', {
        details: { reason: 'REPORT_CONCURRENT_GENERATE' },
        retryable: true,
      });
    }
    throw error;
  }
  for (const item of computed.items) {
    await tx.execute(
      `INSERT INTO risk_items (id, report_id, category, severity, reason, affected_task_id, affected_milestone_id,
        original_date, projected_date, delay_days, next_role, next_user_id, evidence_json, path_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        newId('rit'),
        id,
        item.category,
        item.severity,
        item.reason,
        item.affectedTaskId ?? null,
        item.affectedMilestoneId ?? null,
        item.originalDate ?? null,
        item.projectedDate ?? null,
        item.delayDays ?? null,
        item.nextRole,
        item.nextUserId ?? null,
        JSON.stringify(item.evidenceRefs ?? []),
        JSON.stringify(item.path ?? []),
      ],
    );
  }
  await audit(tx, {
    actorId: actor.id,
    action: 'report.generate',
    objectType: 'report',
    objectId: id,
    after: { batchId, conclusion: computed.conclusion, blockedCount: computed.blockedCount, supersededReportIds },
    requestId,
    ip,
    at: now,
  });
  return {
    reportId: id,
    status: 'valid',
    disposition: 'valid',
    supersededBy: null,
    generatedAt: now,
    asOfDate: today,
    conclusion: computed.conclusion,
    blockedCount: computed.blockedCount,
    attentionCount: computed.attentionCount,
    supersededReportIds,
  };
}

export async function listBatchReports(
  db: Db,
  actor: Actor,
  batchId: string,
): Promise<Record<string, any>> {
  await loadBatchForActor(db, db.client, actor, batchId);
  const rows = await db.all<Record<string, any>>(
    db.client,
    'SELECT * FROM risk_reports WHERE batch_id=? ORDER BY generated_at DESC, id DESC',
    [batchId],
  );
  return {
    items: rows.map((r) => ({
      id: r.id,
      batchId: r.batch_id,
      ...reportLifecycleFields(r),
      generatedAt: r.generated_at,
      asOfDate: r.as_of_date,
      conclusion: r.conclusion,
      blockedCount: r.blocked_count,
      attentionCount: r.attention_count,
    })),
  };
}

export async function getReport(
  db: Db,
  actor: Actor,
  reportId: string,
): Promise<Record<string, any>> {
  const report = await db.one<Record<string, any>>(db.client, 'SELECT * FROM risk_reports WHERE id=?', [reportId]);
  if (!report) throw notFound();
  await loadProjectForActor(db, db.client, report.project_id as string, actor);
  const batch = await db.one<Record<string, any>>(db.client, 'SELECT * FROM delivery_batches WHERE id=?', [report.batch_id]);
  const generator = await db.one<{ id: string; display_name: string }>(db.client, 'SELECT id, display_name FROM users WHERE id=?', [report.generated_by]);
  const owner = await db.one<{ owner_id: string }>(db.client, 'SELECT owner_id FROM projects WHERE id=?', [report.project_id]);
  const scope = await buildViewerScope(db, db.client, actor);
  const items = await db.all<Record<string, any>>(db.client, 'SELECT * FROM risk_items WHERE report_id=? ORDER BY severity, category', [reportId]);
  // BE-PRM-08 / BE-RSK-07：读取时按查看者再投影一次。生成者可见的跨项目标题/ID
  // 不能因为报告已落库就泄露给其他项目成员。
  const mappedItems = await projectRiskItems(db, db.client, scope, items);
  const rawNextHandler = report.status === 'expired'
    ? {
        role: '报告生成人',
        userId: generator?.id ?? owner?.owner_id ?? null,
        displayName: generator?.display_name ?? null,
        fallback: generator ? null : '生成人缺失，回退项目负责人',
      }
    : {
        role: 'project_owner',
        userId: owner?.owner_id ?? null,
        displayName: null,
        fallback: null,
      };
  const nextHandler = projectNextHandler(rawNextHandler, scope);
  const eventRows = await db.all<Record<string, any>>(
    db.client,
    'SELECT * FROM report_expiration_events WHERE report_id=? ORDER BY expired_at ASC, id ASC',
    [reportId],
  );
  const expirationEvents = eventRows.map((e) => ({
    id: e.id,
    triggerType: e.trigger_type,
    triggerObjectId: e.trigger_object_id ?? null,
    reason: e.reason,
    comparison: safeJson(e.comparison_json, null),
    expiredAt: e.expired_at,
  }));
  return {
    id: report.id,
    batchId: report.batch_id,
    batchName: batch?.name ?? null,
    projectId: report.project_id,
    ...reportLifecycleFields(report),
    generatedBy: generator ? { id: generator.id, displayName: generator.display_name } : null,
    generatedAt: report.generated_at,
    asOfDate: report.as_of_date,
    conclusion: report.conclusion,
    blockedCount: report.blocked_count,
    attentionCount: report.attention_count,
    basis: projectReportBasis(safeJson(report.basis_json, {}), scope),
    comparison: safeJson(report.comparison_json, null),
    expirationEvents,
    nextHandler,
    items: mappedItems,
  };
}

function safeJson<T>(value: string | null, fallback: T): T {
  if (!value) return fallback;
  try {
    return JSON.parse(value) as T;
  } catch {
    return fallback;
  }
}
