import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../app.js';
import { authGuard, requireAuth } from '../http/auth.js';
import { todayFor } from '../domain/clock.js';
import { ownDelay } from '../domain/delay.js';
import { buildViewerScope, projectRiskItems } from '../domain/redaction.js';
import { expiredReasonText as reportExpiredReasonText } from '../services/report-lifecycle.js';

/**
 * 过渡兼容读模型：把服务端真实数据投影为现有前端 `Database` 形状，
 * 供 W1–W5 迁移期页面在 `VITE_API_MODE=server` 下读取。
 *
 * 约束：
 * - 只返回当前身份可见数据（服务端先投影），不把全库下发给浏览器；
 * - 写操作仍走 `/api/v1/*` 权威接口，前端不落本地业务库；
 * - 五态批次/三级优先级等新语义在旧 DTO 上做显式映射，映射损失在 implementation.md 记录。
 */
export async function registerCompatRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const { db, clock } = ctx;

  app.get('/api/v1/compat/database', { preHandler: authGuard }, async (request) => {
    const auth = requireAuth(request);
    const today = todayFor(auth.actor.timezone, clock.now());
    const actorId = auth.actor.id;

    const projectRows = await db.all<Record<string, any>>(
      db.client,
      `SELECT p.* FROM projects p WHERE EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=p.id AND pm.user_id=?) ORDER BY p.name`,
      [actorId],
    );
    const projectIds = projectRows.map((p) => p.id as string);
    const projectIdSet = new Set(projectIds);
    // D-BE-03 / BAC-38：已删除清单下的归档任务仍需通过兼容读模型可见。
    // 保留清单占位（deleted=true）与任务 list_id 快照，前端据此显示“原清单（已删除）”。
    const listRows = await db.all<Record<string, any>>(
      db.client,
      `SELECT * FROM lists WHERE (
        (scope='personal' AND owner_id=?) OR
        (scope='project' AND project_id IN (${projectIds.length ? projectIds.map(() => '?').join(',') : "''"})))
       ORDER BY scope DESC, sort_order, created_at`,
      [actorId, ...projectIds],
    );
    const listIds = listRows.map((l) => l.id as string);
    const taskRows =
      listIds.length === 0
        ? []
        : await db.all<Record<string, any>>(
            db.client,
            `SELECT * FROM tasks WHERE deleted_at IS NULL AND list_id IN (${listIds.map(() => '?').join(',')}) ORDER BY created_at`,
            listIds,
          );
    const taskIds = taskRows.map((t) => t.id as string);
    const taskIdSet = new Set(taskIds);
    const milestoneRows = await db.all<Record<string, any>>(
      db.client,
      `SELECT * FROM milestones WHERE project_id IN (${projectIds.length ? projectIds.map(() => '?').join(',') : "''"}) ORDER BY date`,
      projectIds,
    );
    const milestoneLinks = await db.all<Record<string, any>>(db.client, 'SELECT * FROM milestone_tasks');
    const depRows = await db.all<Record<string, any>>(db.client, 'SELECT * FROM task_dependencies');
    const batchRows = await db.all<Record<string, any>>(
      db.client,
      `SELECT * FROM delivery_batches WHERE project_id IN (${projectIds.length ? projectIds.map(() => '?').join(',') : "''"}) ORDER BY created_at`,
      projectIds,
    );
    const batchIds = batchRows.map((b) => b.id as string);
    const candidateRows =
      batchIds.length === 0
        ? []
        : await db.all<Record<string, any>>(db.client, `SELECT * FROM candidates WHERE batch_id IN (${batchIds.map(() => '?').join(',')}) ORDER BY version_no`, batchIds);
    const itemRows =
      batchIds.length === 0
        ? []
        : await db.all<Record<string, any>>(db.client, `SELECT * FROM evidence_items WHERE batch_id IN (${batchIds.map(() => '?').join(',')})`, batchIds);
    const itemIds = itemRows.map((i) => i.id as string);
    const versionRows =
      itemIds.length === 0
        ? []
        : await db.all<Record<string, any>>(
            db.client,
            `SELECT ev.*, f.id AS file_id FROM evidence_versions ev JOIN file_objects f ON f.id=ev.file_id WHERE ev.item_id IN (${itemIds.map(() => '?').join(',')}) ORDER BY ev.item_id, ev.version_no`,
            itemIds,
          );
    const approvalRows =
      batchIds.length === 0
        ? []
        : await db.all<Record<string, any>>(db.client, `SELECT * FROM approvals WHERE batch_id IN (${batchIds.map(() => '?').join(',')}) ORDER BY created_at`, batchIds);
    const reportRows =
      batchIds.length === 0
        ? []
        : await db.all<Record<string, any>>(db.client, `SELECT * FROM risk_reports WHERE batch_id IN (${batchIds.map(() => '?').join(',')}) ORDER BY generated_at`, batchIds);
    const reportIds = reportRows.map((r) => r.id as string);
    const itemRiskRows =
      reportIds.length === 0
        ? []
        : await db.all<Record<string, any>>(db.client, `SELECT * FROM risk_items WHERE report_id IN (${reportIds.map(() => '?').join(',')})`, reportIds);
    // BE-PRM-08 / BE-RSK-07：兼容读模型也要按查看者投影风险项，
    // 不能把生成者可见的隐藏项目任务 ID/标题通过旧 DTO 带回浏览器。
    const viewerScope = await buildViewerScope(db, db.client, auth.actor);
    const projectedRiskByReport = new Map<string, Awaited<ReturnType<typeof projectRiskItems>>>();
    for (const report of reportRows) {
      const rows = itemRiskRows.filter((i) => i.report_id === report.id);
      projectedRiskByReport.set(report.id as string, await projectRiskItems(db, db.client, viewerScope, rows));
    }
    const viewRows = await db.all<Record<string, any>>(db.client, 'SELECT * FROM saved_views WHERE user_id=? ORDER BY name', [actorId]);
    const memberRows = await db.all<Record<string, any>>(
      db.client,
      `SELECT pm.project_id, pm.user_id, u.username, u.display_name, u.daily_capacity_hours
         FROM project_members pm JOIN users u ON u.id=pm.user_id WHERE u.status='active'`,
    );
    const roleRows = await db.all<Record<string, any>>(db.client, 'SELECT * FROM project_member_roles');
    const commitments = await db.all<Record<string, any>>(db.client, "SELECT * FROM commitment_dates WHERE status='confirmed'");
    const commitmentByProject = new Map(commitments.map((c) => [c.project_id as string, c.effective_date as string]));

    const rolesByUser = new Map<string, Set<string>>();
    for (const r of roleRows) {
      if (!projectIdSet.has(r.project_id as string)) continue;
      const set = rolesByUser.get(r.user_id as string) ?? new Set<string>();
      if (r.role === 'owner') set.add('owner');
      if (r.role === 'member') set.add('member');
      if (r.role === 'product_approver') set.add('productApprover');
      if (r.role === 'test_approver') set.add('testApprover');
      rolesByUser.set(r.user_id as string, set);
    }
    const userMap = new Map<string, Record<string, any>>();
    userMap.set(actorId, auth.actor);
    for (const m of memberRows) {
      if (!projectIdSet.has(m.project_id as string)) continue;
      if (!userMap.has(m.user_id as string)) {
        userMap.set(m.user_id as string, {
          id: m.user_id,
          username: m.username,
          displayName: m.display_name,
          dailyCapacityHours: m.daily_capacity_hours,
        });
      }
    }
    const users = [...userMap.values()].map((u) => ({
      id: u.id,
      name: u.displayName,
      displayName: u.displayName,
      username: u.username ?? '',
      email: `${u.username ?? 'user'}@workplan.local`,
      roles: [...(rolesByUser.get(u.id as string) ?? new Set<string>())],
      dailyCapacityHours: u.dailyCapacityHours ?? 8,
    }));
    if (auth.actor.systemRole === 'admin') {
      const self = users.find((u) => u.id === actorId);
      if (self) self.roles = [...self.roles, 'admin'];
    }

    const projects = projectRows.map((p) => ({
      id: p.id,
      name: p.name,
      description: p.description,
      ownerId: p.owner_id,
      memberIds: memberRows.filter((m) => m.project_id === p.id).map((m) => m.user_id),
      startDate: p.start_date ?? undefined,
      endDate: p.end_date ?? undefined,
      dailyHoursPerMember: p.daily_hours_per_member,
      createdAt: p.created_at,
      updatedAt: p.updated_at,
    }));
    const lists = listRows.map((l) => ({
      id: l.id,
      name: l.name,
      scope: l.scope,
      ownerId: l.owner_id,
      projectId: l.project_id ?? undefined,
      deleted: !!l.deleted_at,
      createdAt: l.created_at,
    }));
    const listById = new Map(listRows.map((l) => [l.id as string, l]));
    const milestoneByTask = new Map<string, string>();
    for (const link of milestoneLinks) {
      if (!milestoneByTask.has(link.task_id as string)) milestoneByTask.set(link.task_id as string, link.milestone_id as string);
    }
    const taskTagRows = taskIds.length
      ? await db.all<Record<string, any>>(
          db.client,
          `SELECT tt.task_id, t.name FROM task_tags tt JOIN tags t ON t.id=tt.tag_id WHERE tt.task_id IN (${taskIds.map(() => '?').join(',')})`,
          taskIds,
        )
      : [];
    const tagsByTask = new Map<string, string[]>();
    for (const row of taskTagRows) {
      const list = tagsByTask.get(row.task_id as string) ?? [];
      list.push(row.name as string);
      tagsByTask.set(row.task_id as string, list);
    }
    const tasks = taskRows.map((t) => ({
      id: t.id,
      title: t.title,
      description: t.description,
      listId: t.list_id,
      listName: t.list_name_snapshot ?? listById.get(t.list_id as string)?.name ?? null,
      listDeleted: !!listById.get(t.list_id as string)?.deleted_at,
      projectId: t.project_id ?? undefined,
      milestoneId: milestoneByTask.get(t.id as string),
      assigneeId: t.assignee_id ?? undefined,
      creatorId: t.creator_id,
      dueDate: t.due_date ?? undefined,
      promiseDate: t.commitment_date ?? undefined,
      commitmentDate: t.commitment_date ?? undefined,
      version: t.version,
      priority: t.priority ?? 'medium',
      tags: tagsByTask.get(t.id as string) ?? [],
      estimateHours: t.estimate_hours ?? undefined,
      status: t.status,
      completedAt: t.completed_at ?? undefined,
      archivedAt: t.archived_at ?? undefined,
      preArchiveStatus: t.status === 'archived' ? 'done' : undefined,
      recurrence: t.recurrence,
      seriesId: t.series_id ?? undefined,
      recurrenceGenerated: false,
      createdAt: t.created_at,
      updatedAt: t.updated_at,
    }));
    const dependencies = depRows
      .filter((d) => taskIdSet.has(d.predecessor_id as string) && taskIdSet.has(d.successor_id as string))
      .map((d) => ({
        id: d.id,
        predecessorId: d.predecessor_id,
        successorId: d.successor_id,
        createdBy: d.created_by,
        createdAt: d.created_at,
      }));
    // BE-PRM-05 / BAC-06：隐藏来源的跨项目依赖只给固定文案，不返回来源任务 ID/项目/日期。
    const hiddenDependencies = [];
    for (const d of depRows) {
      if (taskIdSet.has(d.predecessor_id as string) && taskIdSet.has(d.successor_id as string)) continue;
      if (!taskIdSet.has(d.successor_id as string)) continue;
      const pred = await db.one<Record<string, any>>(db.client, 'SELECT * FROM tasks WHERE id=? AND deleted_at IS NULL', [
        d.predecessor_id,
      ]);
      if (!pred) continue;
      const days = ownDelay(
        {
          id: pred.id,
          title: pred.title,
          status: pred.status,
          dueDate: pred.due_date,
          completedAt: pred.completed_at,
          projectId: pred.project_id,
          assigneeId: pred.assignee_id,
        },
        today,
      );
      hiddenDependencies.push({
        id: d.id,
        successorId: d.successor_id,
        crossProject: true,
        hidden: true,
        delayed: days > 0,
        delayDays: days,
        text: '存在跨项目依赖，部分依据不可见',
      });
    }
    const milestones = milestoneRows.map((m) => ({
      id: m.id,
      projectId: m.project_id,
      name: m.name,
      date: m.date,
      description: m.description,
      taskIds: milestoneLinks.filter((l) => l.milestone_id === m.id).map((l) => l.task_id),
      createdAt: m.created_at,
      updatedAt: m.updated_at,
    }));
    const batchStatusMap: Record<string, string> = {
      draft: 'draft',
      approving: 'pending',
      pending_confirmation: 'pending',
      delivered: 'delivered',
      cancelled: 'draft',
    };
    const batches: any[] = batchRows.map((b) => ({
      id: b.id,
      projectId: b.project_id,
      name: b.name,
      taskIds: [],
      currentCandidateId: b.current_candidate_id ?? '',
      approvalEpoch: b.approval_epoch,
      promiseDate: commitmentByProject.get(b.project_id as string) ?? '',
      status: batchStatusMap[b.status as string] ?? 'draft',
      serverStatus: b.status,
      productApproverId: b.product_approver_id ?? undefined,
      testApproverId: b.test_approver_id ?? undefined,
      createdBy: b.submitter_id,
      deliveredAt: b.delivered_at ?? undefined,
      deliveredBy: b.delivered_by ?? undefined,
      createdAt: b.created_at,
      updatedAt: b.updated_at,
    }));
    // 任务与批次关联（历史关联也保留在旧 DTO 的任务清单中，用于任务详情提示）
    const linkRows =
      batchIds.length === 0
        ? []
        : await db.all<Record<string, any>>(
            db.client,
            `SELECT * FROM task_batch_links WHERE batch_id IN (${batchIds.map(() => '?').join(',')})`,
            batchIds,
          );
    for (const link of linkRows) {
      if (!link.active) continue;
      const batch = batches.find((b) => b.id === link.batch_id);
      if (batch) batch.taskIds.push(link.task_id);
    }
    const candidates = candidateRows.map((c) => ({
      id: c.id,
      batchId: c.batch_id,
      versionNo: c.version_no,
      label: c.label,
      notes: c.notes,
      createdBy: c.created_by,
      createdAt: c.created_at,
    }));
    const evidence: any[] = [];
    for (const v of versionRows) {
      const item = itemRows.find((i) => i.id === v.item_id);
      if (!item) continue;
      const previous = versionRows
        .filter((x) => x.item_id === v.item_id && x.version_no < v.version_no)
        .sort((a, b) => b.version_no - a.version_no)[0];
      evidence.push({
        id: v.id,
        batchId: item.batch_id,
        candidateId: item.candidate_id,
        purpose: item.purpose,
        audience: item.purpose,
        kind: 'file',
        title: item.name,
        fileName: v.file_name,
        size: v.size,
        url: `/api/v1/files/${v.file_id}`,
        contentHash: v.sha256,
        versionNo: v.version_no,
        previousVersionId: previous?.id,
        identicalReupload: false,
        createdBy: v.uploaded_by,
        createdAt: v.uploaded_at,
        updatedAt: v.uploaded_at,
      });
    }
    const approvals: any[] = approvalRows.map((a) => ({
      id: a.id,
      batchId: a.batch_id,
      candidateId: a.candidate_id,
      side: a.side,
      status: a.decision === 'rejected' ? 'rejected' : a.status === 'valid' ? 'approved' : 'pending',
      setHash: a.set_hash,
      approvalEpoch: a.approval_epoch,
      actedBy: a.approver_id,
      actedAt: a.created_at,
      comment: a.status === 'invalidated' ? `[已失效] ${a.comment ?? ''}` : a.comment,
      createdAt: a.created_at,
    }));
    const reports: any[] = reportRows.map((r) => {
      const items = projectedRiskByReport.get(r.id as string) ?? [];
      let basis: any = {};
      try {
        basis = JSON.parse(r.basis_json as string);
      } catch {
        basis = {};
      }
      const snapshotEvidence = [
        ...(basis.evidence?.product ?? []).map((e: any) => ({ ...e, purpose: 'product', audience: 'product', title: e.name, contentHash: e.sha256, versionId: e.versionId, versionNo: e.versionNo })),
        ...(basis.evidence?.test ?? []).map((e: any) => ({ ...e, purpose: 'test', audience: 'test', title: e.name, contentHash: e.sha256, versionId: e.versionId, versionNo: e.versionNo })),
        ...(basis.evidence?.shared ?? []).map((e: any) => ({ ...e, purpose: 'shared', audience: 'shared', title: e.name, contentHash: e.sha256, versionId: e.versionId, versionNo: e.versionNo })),
      ];
      const batch = batches.find((b) => b.id === r.batch_id);
      return {
        id: r.id,
        batchId: r.batch_id,
        generatedBy: r.generated_by,
        generatedAt: r.generated_at,
        serverStatus: r.status,
        serverExpiredReason: r.expired_reason ?? undefined,
        serverExpiredReasonText: r.expired_reason
          ? (reportExpiredReasonText(r.expired_reason as string) ?? undefined)
          : undefined,
        disposition: r.status === 'expired' ? (r.superseded_by_report_id ? 'superseded' : 'expired') : 'valid',
        supersededBy: r.superseded_by_report_id ?? undefined,
        snapshot: {
          batchId: r.batch_id,
          batchName: batch?.name,
          projectName: projects.find((p) => p.id === r.project_id)?.name,
          batchStatus: batch?.status ?? 'draft',
          promiseDate: basis.commitment?.effectiveDate ?? '',
          projectId: r.project_id,
          today: r.as_of_date,
          candidate: {
            id: basis.candidate?.id ?? '',
            versionNo: basis.candidate?.versionNo ?? 0,
            label: basis.candidate?.label ?? '',
          },
          evidence: snapshotEvidence,
          approvals: ['product', 'test']
            .filter((side) => basis.approvals?.[side])
            .map((side) => ({
              side,
              status: basis.approvals[side].status === 'valid' ? 'approved' : basis.approvals[side].status === 'rejected' ? 'rejected' : 'pending',
              actedBy: basis.approvals[side].approverId,
              actedAt: basis.approvals[side].actedAt,
              candidateId: basis.candidate?.id,
              setHash: basis.approvals[side].setHash,
              approvalEpoch: 0,
            })),
          tasks: [],
          dependencyEdges: dependencies,
          dependencyImpacts: [],
          generatedAt: r.generated_at,
          generatedBy: r.generated_by,
        },
        content: {
          reasons: items.map((item) => {
            const taskId = item.affectedTask && 'id' in item.affectedTask ? item.affectedTask.id : undefined;
            const milestoneId =
              item.affectedMilestone && 'id' in item.affectedMilestone ? item.affectedMilestone.id : undefined;
            return {
              id: item.id,
              category: mapCategory(item.category),
              title: item.reason,
              detail: item.reason,
              taskId,
              milestoneId,
              delayDays: item.delayDays ?? undefined,
            };
          }),
          affected: items.flatMap((item) => {
            if (!item.affectedTask || !('id' in item.affectedTask)) return [];
            return [
              {
                taskId: item.affectedTask.id,
                title: item.affectedTask.title,
                impactDays: item.delayDays ?? 0,
                status: 'todo',
                dueDate: item.originalDate ?? undefined,
              },
            ];
          }),
          contacts: items.map((item) => ({
            role: item.nextRole,
            userId: item.nextUser?.id,
            name: item.nextUser?.displayName ?? '（无权限查看详情）',
            action: '跟进处理',
            hidden: !item.nextUser,
          })),
          sources: items.map((item) => ({
            type: 'batch',
            id: item.id,
            label: item.reason,
            updatedAt: r.generated_at,
            hidden: !!item.affectedTask && 'redacted' in item.affectedTask,
          })),
          basedOn: `${basis.candidate?.label ?? ''} · ${snapshotEvidence.length} 项材料`,
        },
      };
    });
    const savedViews = viewRows.map((v) => {
      let query: any = {};
      try {
        query = JSON.parse(v.query_json as string);
      } catch {
        query = {};
      }
      return {
        id: v.id,
        userId: v.user_id,
        name: v.name,
        filters: query,
        sort: query.sort === 'due_asc' ? 'due-asc' : query.sort === 'priority_desc' ? 'priority-desc' : 'created-desc',
        createdAt: v.created_at,
        updatedAt: v.updated_at,
      };
    });
    return {
      meta: { schemaVersion: 1, seedVersion: 1, revision: 1, createdAt: clock.nowIso(), updatedAt: clock.nowIso() },
      users,
      projects,
      lists,
      tasks,
      dependencies,
      hiddenDependencies,
      milestones,
      batches,
      candidates,
      evidence,
      approvals,
      reports,
      savedViews,
      today,
      serverActorId: actorId,
    };
  });
}

function mapCategory(category: string): string {
  if (category === 'approval_pending' || category === 'approval_rejected') return 'approval';
  if (category === 'evidence_missing' || category === 'candidate_missing') return 'evidence';
  if (category === 'commitment') return 'promise';
  if (category === 'dependency') return 'dependency';
  return 'overdue';
}
