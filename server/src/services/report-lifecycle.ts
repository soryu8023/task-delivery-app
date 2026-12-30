import type { Db, Executor } from '../db/client.js';
import { audit } from '../audit.js';
import { newId } from '../domain/ids.js';
import { isValidTimeZone, todayFor } from '../domain/clock.js';

export const REPORT_EXPIRED_REASON_TEXT: Record<string, string> = {
  CANDIDATE_CHANGED: '当前候选版本已切换，请重新生成报告',
  EVIDENCE_VERSION_CHANGED: '材料内容已变化，请重新生成报告',
  APPROVAL_CHANGED: '审批状态已变化，请重新生成报告',
  BATCH_STATUS_CHANGED: '批次状态已变化，请重新生成报告',
  COMMITMENT_CHANGED: '项目承诺日期已变化，请重新生成报告',
  TASK_SCHEDULE_CHANGED: '任务排程/工时依据已变化，请重新生成报告',
  DEPENDENCY_CHANGED: '任务依赖已变化，请重新生成报告',
  MILESTONE_CHANGED: '里程碑已变化，请重新生成报告',
  PROJECT_CAPACITY_CHANGED: '项目容量/周期/名称等依据已变化，请重新生成报告',
  AS_OF_DATE_ROLLOVER: '报告基准日已跨天，请重新生成报告',
  SUPERSEDED_BY_NEW_REPORT: '已被新报告替代，请查看最新报告或重新生成',
};

export function expiredReasonText(reason: string | null | undefined): string | null {
  if (!reason) return null;
  return REPORT_EXPIRED_REASON_TEXT[reason] ?? '报告依据已变化，请重新生成';
}

export function reportLifecycleFields(row: Record<string, any>) {
  const status = row.status as 'valid' | 'expired';
  const supersededBy = (row.superseded_by_report_id as string | null) ?? (row.supersededBy as string | null) ?? null;
  const disposition = status === 'expired' ? (supersededBy ? 'superseded' : 'expired') : 'valid';
  return {
    status,
    disposition,
    supersededBy,
    expiredAt: row.expired_at ?? null,
    expiredReason: row.expired_reason ?? null,
    expiredReasonText: status === 'valid' ? null : expiredReasonText(row.expired_reason as string | null),
  };
}

export interface ExpireMeta {
  actorId?: string | null;
  requestId?: string;
  ip?: string | null;
}

/**
 * 条件更新同批次仍为 valid 的报告；只有实际更新成功（rowsAffected=1）才写事件与审计，
 * 保证并发/重复调用不会产生重复事件。
 */
export async function expireReportsInBatch(
  db: Db,
  exec: Executor,
  batchId: string,
  reason: string,
  now: string,
  meta: ExpireMeta & {
    comparison?: Record<string, unknown>;
    supersededBy?: string | null;
    triggerObjectId?: string | null;
  } = {},
): Promise<string[]> {
  const reports = await db.all<{ id: string }>(
    exec,
    "SELECT id FROM risk_reports WHERE batch_id=? AND status='valid'",
    [batchId],
  );
  return expireReportRows(db, exec, reports, reason, now, batchId, meta);
}

export async function expireReportsInProject(
  db: Db,
  exec: Executor,
  projectId: string,
  reason: string,
  now: string,
  meta: ExpireMeta & { comparison?: Record<string, unknown>; triggerObjectId?: string | null } = {},
): Promise<string[]> {
  const reports = await db.all<{ id: string }>(
    exec,
    "SELECT id FROM risk_reports WHERE project_id=? AND status='valid'",
    [projectId],
  );
  return expireReportRows(db, exec, reports, reason, now, meta.triggerObjectId ?? projectId, {
    ...meta,
    comparison: { projectId, ...(meta.comparison ?? {}) },
  });
}

async function expireReportRows(
  db: Db,
  exec: Executor,
  reports: Array<{ id: string }>,
  reason: string,
  now: string,
  triggerObjectId: string | null,
  meta: ExpireMeta & { comparison?: Record<string, unknown>; supersededBy?: string | null } = {},
): Promise<string[]> {
  const out: string[] = [];
  for (const r of reports) {
    const comparison: Record<string, unknown> = {
      reason,
      at: now,
      ...(meta.comparison ?? {}),
      ...(meta.supersededBy ? { supersededBy: meta.supersededBy } : {}),
    };
    const result = await exec.execute({
      sql: `UPDATE risk_reports
              SET status='expired', expired_at=?, expired_reason=?, comparison_json=?,
                  superseded_by_report_id=COALESCE(?, superseded_by_report_id)
            WHERE id=? AND status='valid'`,
      args: [now, reason, JSON.stringify(comparison), meta.supersededBy ?? null, r.id],
    });
    if (Number(result.rowsAffected ?? 0) !== 1) continue;
    await exec.execute({
      sql: `INSERT INTO report_expiration_events
              (id, report_id, trigger_type, trigger_object_id, reason, comparison_json, expired_at)
            VALUES (?, ?, ?, ?, ?, ?, ?)`,
      args: [
        newId('rex'),
        r.id,
        reason,
        meta.supersededBy ?? triggerObjectId,
        reason,
        JSON.stringify(comparison),
        now,
      ],
    });
    await audit(exec, {
      actorId: meta.actorId ?? null,
      action: 'report.expire',
      objectType: 'report',
      objectId: r.id,
      after: { reason, supersededBy: meta.supersededBy ?? null, ...(meta.comparison ?? {}) },
      requestId: meta.requestId ?? 'system',
      ip: meta.ip ?? null,
      at: now,
    });
    out.push(r.id);
  }
  return out;
}

/**
 * 跨天惰性过期：basis.timezone 优先，历史报告缺失时回退请求时区。
 * 在调用方提供的写事务内执行。
 */
export async function expireStaleReportsInTx(
  db: Db,
  exec: Executor,
  opts: {
    batchId?: string;
    batchIds?: string[];
    projectId?: string;
    reportId?: string;
    timezone: string;
    nowIso: string;
  } & ExpireMeta,
): Promise<string[]> {
  const where: string[] = ["status='valid'"];
  const args: string[] = [];
  if (opts.reportId) {
    where.push('id=?');
    args.push(opts.reportId);
  } else if (opts.batchId) {
    where.push('batch_id=?');
    args.push(opts.batchId);
  } else if (opts.batchIds) {
    if (!opts.batchIds.length) return [];
    where.push(`batch_id IN (${opts.batchIds.map(() => '?').join(',')})`);
    args.push(...opts.batchIds);
  } else if (opts.projectId) {
    where.push('project_id=?');
    args.push(opts.projectId);
  } else {
    return [];
  }
  const rows = await db.all<Record<string, any>>(
    exec,
    `SELECT * FROM risk_reports WHERE ${where.join(' AND ')}`,
    args,
  );
  const nowDate = new Date(opts.nowIso);
  const expired: string[] = [];
  for (const row of rows) {
    let basis: Record<string, any> = {};
    try {
      basis = row.basis_json ? (JSON.parse(row.basis_json as string) as Record<string, any>) : {};
    } catch {
      basis = {};
    }
    const reportTz = typeof basis.timezone === 'string' && isValidTimeZone(basis.timezone) ? basis.timezone : opts.timezone;
    const tz = isValidTimeZone(reportTz) ? reportTz : 'Asia/Shanghai';
    const evaluatedDate = todayFor(tz, nowDate);
    if (String(row.as_of_date) >= evaluatedDate) continue;
    const comparison = {
      reason: 'AS_OF_DATE_ROLLOVER',
      reportId: row.id,
      asOfDate: row.as_of_date,
      evaluatedDate,
      timezone: tz,
      at: opts.nowIso,
    };
    const result = await exec.execute({
      sql: `UPDATE risk_reports
              SET status='expired', expired_at=?, expired_reason='AS_OF_DATE_ROLLOVER', comparison_json=?
            WHERE id=? AND status='valid'`,
      args: [opts.nowIso, JSON.stringify(comparison), row.id],
    });
    if (Number(result.rowsAffected ?? 0) !== 1) continue;
    await exec.execute({
      sql: `INSERT INTO report_expiration_events
              (id, report_id, trigger_type, trigger_object_id, reason, comparison_json, expired_at)
            VALUES (?, ?, 'AS_OF_DATE_ROLLOVER', ?, 'AS_OF_DATE_ROLLOVER', ?, ?)`,
      args: [newId('rex'), row.id, row.batch_id, JSON.stringify(comparison), opts.nowIso],
    });
    await audit(exec, {
      actorId: opts.actorId ?? null,
      action: 'report.expire',
      objectType: 'report',
      objectId: row.id,
      after: { reason: 'AS_OF_DATE_ROLLOVER', asOfDate: row.as_of_date, evaluatedDate, timezone: tz },
      requestId: opts.requestId ?? 'system',
      ip: opts.ip ?? null,
      at: opts.nowIso,
    });
    expired.push(row.id);
  }
  return expired;
}

export async function runStaleExpiry(
  db: Db,
  opts: {
    batchId?: string;
    batchIds?: string[];
    projectId?: string;
    reportId?: string;
    timezone: string;
    nowIso: string;
  } & ExpireMeta,
): Promise<string[]> {
  return db.tx((tx) => expireStaleReportsInTx(db, tx, opts));
}

/**
 * 任务/依赖/里程碑/项目依据变化时统一更新项目 schedule_revision 并失效相关有效报告。
 * 失败/无报告时仍递增 revision（依据已变化）；条件更新保证只产生一次过期事件。
 */
export async function markScheduleChanged(
  db: Db,
  exec: Executor,
  params: {
    projectIds?: Iterable<string | null | undefined>;
    assigneeIds?: Iterable<string | null | undefined>;
    predecessorTaskIds?: Iterable<string>;
    reason: string;
    now: string;
    triggerObjectId?: string | null;
    comparison?: Record<string, unknown>;
  } & ExpireMeta,
): Promise<{ projectIds: string[]; expiredReportIds: string[] }> {
  const projects = new Set<string>();
  for (const id of params.projectIds ?? []) if (id) projects.add(id);

  for (const taskId of params.predecessorTaskIds ?? []) {
    const successors = await db.all<{ pid: string | null }>(
      exec,
      `SELECT DISTINCT s.project_id AS pid
         FROM task_dependencies d JOIN tasks s ON s.id=d.successor_id
        WHERE d.predecessor_id=? AND s.deleted_at IS NULL AND s.project_id IS NOT NULL`,
      [taskId],
    );
    for (const row of successors) if (row.pid) projects.add(row.pid);
  }

  for (const userId of params.assigneeIds ?? []) {
    if (!userId) continue;
    const active = await db.all<{ pid: string | null }>(
      exec,
      `SELECT DISTINCT b.project_id AS pid
         FROM task_batch_links l
         JOIN delivery_batches b ON b.id=l.batch_id
         JOIN tasks t ON t.id=l.task_id
        WHERE l.active=1 AND t.assignee_id=?`,
      [userId],
    );
    for (const row of active) if (row.pid) projects.add(row.pid);
  }

  const projectIds = [...projects];
  const expiredReportIds: string[] = [];
  for (const projectId of projectIds) {
    await exec.execute(
      'UPDATE projects SET schedule_revision = schedule_revision + 1, updated_at = ? WHERE id = ?',
      [params.now, projectId],
    );
    expiredReportIds.push(
      ...(await expireReportsInProject(db, exec, projectId, params.reason, params.now, {
        actorId: params.actorId,
        requestId: params.requestId,
        ip: params.ip,
        triggerObjectId: params.triggerObjectId ?? projectId,
        comparison: params.comparison,
      })),
    );
  }
  return { projectIds, expiredReportIds };
}
