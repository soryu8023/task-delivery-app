import type {
  Approval,
  ApprovalSide,
  Database,
  DeliveryBatch,
  Evidence,
  RiskAffectedTask,
  RiskContact,
  RiskContent,
  RiskReason,
  RiskReport,
  RiskSnapshot,
  RiskSnapshotApproval,
  RiskSnapshotDependencyEdge,
  RiskSnapshotEvidence,
  RiskSnapshotImpact,
  RiskSnapshotTask,
  RiskSource,
  Task,
  User,
} from './types';
import { addDays, daysOverdue, diffDays, formatDate, formatDateTime, nowIso } from './date';
import { latestEvidenceByPurpose, effectiveApproval, approvalReasonText, approvalStatusLabel, sideSetHash } from './approval';
import { computeDependencyImpact, milestoneStatus, milestoneStatusLabel } from './dependency';
import { isAdmin, canViewProject, canViewTaskInWorkspace } from './permissions';

function snapshotEvidence(db: Database, batch: DeliveryBatch): RiskSnapshotEvidence[] {
  return latestEvidenceByPurpose(db.evidence, batch.currentCandidateId)
    .sort((a, b) => a.purpose.localeCompare(b.purpose))
    .map((e) => ({
      purpose: e.purpose,
      audience: e.audience,
      versionId: e.id,
      versionNo: e.versionNo,
      contentHash: e.contentHash,
      title: e.title,
    }));
}

function normalizeApproval(db: Database, batch: DeliveryBatch, side: ApprovalSide): RiskSnapshotApproval {
  const view = effectiveApproval(db, batch, side);
  const record = view.record;
  return {
    side,
    status: view.status,
    actedBy: record?.actedBy,
    actedAt: record?.actedAt,
    assignedUserId: side === 'product' ? batch.productApproverId : batch.testApproverId,
    candidateId: record?.candidateId ?? batch.currentCandidateId,
    setHash: record?.setHash,
    approvalEpoch: record?.approvalEpoch ?? batch.approvalEpoch,
  };
}

/**
 * 依赖图指纹：批次任务所在的依赖连通子图 + 由依赖推导出的批次任务/里程碑影响。
 * 用于报告过期判定：依赖边增删或影响传播变化时旧报告必须标记过期。
 */
function dependencySnapshotForBatch(
  db: Database,
  batch: DeliveryBatch,
  today: string,
): { edges: RiskSnapshotDependencyEdge[]; impacts: RiskSnapshotImpact[] } {
  const related = new Set(batch.taskIds);
  let grew = true;
  while (grew) {
    grew = false;
    for (const dep of db.dependencies) {
      if (related.has(dep.predecessorId) || related.has(dep.successorId)) {
        if (!related.has(dep.predecessorId)) {
          related.add(dep.predecessorId);
          grew = true;
        }
        if (!related.has(dep.successorId)) {
          related.add(dep.successorId);
          grew = true;
        }
      }
    }
  }
  const edges = db.dependencies
    .filter((dep) => related.has(dep.predecessorId) && related.has(dep.successorId))
    .map((dep) => ({ id: dep.id, predecessorId: dep.predecessorId, successorId: dep.successorId }))
    .sort((a, b) => a.id.localeCompare(b.id) || a.predecessorId.localeCompare(b.predecessorId));
  const impact = computeDependencyImpact(db, today);
  const impacts = batch.taskIds
    .flatMap((taskId): RiskSnapshotImpact[] => {
      const info = impact.get(taskId);
      const task = db.tasks.find((t) => t.id === taskId);
      if (!info || !task) return [];
      const sources = [...new Set(info.sources)].sort();
      return [{
        taskId,
        delayDays: info.delayDays,
        sources,
        // 冻结每个来源的生成时延迟，查看者投影才能只按可见来源重算影响。
        sourceDelays: sources.map((sourceId) => {
          const source = db.tasks.find((t) => t.id === sourceId);
          return { taskId: sourceId, delayDays: daysOverdue(source?.dueDate, today) };
        }),
        milestoneId: task.milestoneId,
      }];
    })
    .sort((a, b) => a.taskId.localeCompare(b.taskId));
  return { edges, impacts };
}

function compareDependencySnapshot(
  current: { edges: RiskSnapshotDependencyEdge[]; impacts: RiskSnapshotImpact[] },
  snapshot: RiskSnapshot,
): boolean {
  if (JSON.stringify(current.edges) !== JSON.stringify(snapshot.dependencyEdges ?? [])) return true;
  const currentImpacts = [...current.impacts].sort((a, b) => a.taskId.localeCompare(b.taskId));
  const snapshotImpacts = [...(snapshot.dependencyImpacts ?? [])].sort((a, b) => a.taskId.localeCompare(b.taskId));
  if (currentImpacts.length !== snapshotImpacts.length) return true;
  return currentImpacts.some((impact, index) => {
    const stored = snapshotImpacts[index];
    if (!stored || impact.taskId !== stored.taskId || impact.milestoneId !== stored.milestoneId) return true;
    if (JSON.stringify(impact.sources) !== JSON.stringify(stored.sources)) return true;
    // 旧报告没有逐来源延迟，无法按可见来源重算；只比较来源集合，避免历史数据被误判。
    if (!stored.sourceDelays) return false;
    return impact.delayDays !== stored.delayDays
      || JSON.stringify(impact.sourceDelays ?? []) !== JSON.stringify(stored.sourceDelays);
  });
}

function snapshotTask(db: Database, _batch: DeliveryBatch, task: Task, today: string): RiskSnapshotTask {
  const ms = task.milestoneId ? db.milestones.find((m) => m.id === task.milestoneId) : undefined;
  return {
    taskId: task.id,
    title: task.title,
    assigneeId: task.assigneeId,
    dueDate: task.dueDate,
    promiseDate: task.commitmentDate,
    status: task.status,
    milestoneId: task.milestoneId,
    milestoneName: ms?.name,
    milestoneDate: ms?.date,
    milestoneStatus: ms ? milestoneStatusLabel(milestoneStatus(db, ms, today)) : undefined,
  };
}

export function buildRiskSnapshot(
  db: Database,
  batch: DeliveryBatch,
  actor: User,
  generatedAt: string,
  today: string,
): RiskSnapshot {
  const candidate = db.candidates.find((c) => c.id === batch.currentCandidateId);
  const project = db.projects.find((p) => p.id === batch.projectId);
  const tasks = batch.taskIds
    .map((id) => db.tasks.find((t) => t.id === id))
    .filter((t): t is Task => !!t)
    .map((t) => snapshotTask(db, batch, t, today));
  const dependency = dependencySnapshotForBatch(db, batch, today);
  return {
    batchId: batch.id,
    batchName: batch.name,
    projectName: project?.name,
    batchStatus: batch.status,
    promiseDate: batch.promiseDate,
    projectId: batch.projectId,
    today,
    candidate: {
      id: candidate?.id ?? batch.currentCandidateId,
      versionNo: candidate?.versionNo ?? 0,
      label: candidate?.label ?? '未知候选',
    },
    evidence: snapshotEvidence(db, batch),
    approvals: [normalizeApproval(db, batch, 'product'), normalizeApproval(db, batch, 'test')],
    tasks,
    dependencyEdges: dependency.edges,
    dependencyImpacts: dependency.impacts,
    generatedAt,
    generatedBy: actor.id,
  };
}

function findEvidence(db: Database, versionId: string): Evidence | undefined {
  return db.evidence.find((e) => e.id === versionId);
}

interface RiskBuildContext {
  db: Database;
  batch: DeliveryBatch;
  actor: User;
  today: string;
  visibleProjectIds: Set<string>;
}

/**
 * 报告来源任务的可见性。必须按“任务在工作区里是否可见”判断：
 * 个人清单任务没有 projectId，不能因此默认可见。
 */
function canSeeTask(db: Database, viewer: User, task: Task): boolean {
  return canViewTaskInWorkspace(db, viewer, task);
}

function canSeeTaskRef(db: Database, viewer: User, ref: { taskId?: string; projectId?: string }): boolean {
  if (ref.taskId) {
    const task = db.tasks.find((t) => t.id === ref.taskId);
    if (task) return canSeeTask(db, viewer, task);
  }
  if (!ref.projectId) return false;
  const project = db.projects.find((p) => p.id === ref.projectId);
  return !!project && canViewProject(db, viewer, project);
}

function taskRefTitle(db: Database, ref: { taskId?: string; title: string }): string {
  if (!ref.taskId) return ref.title;
  return db.tasks.find((t) => t.id === ref.taskId)?.title ?? ref.title;
}

function buildReasons(ctx: RiskBuildContext): RiskReason[] {
  const { db, batch, today } = ctx;
  const reasons: RiskReason[] = [];
  const tasks = batch.taskIds
    .map((id) => db.tasks.find((t) => t.id === id))
    .filter((t): t is Task => !!t);
  const impact = computeDependencyImpact(db, today);

  for (const task of tasks) {
    const overdue = daysOverdue(task.dueDate, today);
    if (task.status === 'todo' && overdue > 0) {
      reasons.push({
        id: `overdue-${task.id}`,
        category: 'overdue',
        title: `任务逾期：${task.title}`,
        detail: `截止日期 ${task.dueDate}，已逾期 ${overdue} 天，负责人 ${userName(db, task.assigneeId)}。`,
        taskId: task.id,
      });
    }
    const info = impact.get(task.id);
    if (info) {
      const sources = info.sources
        .map((id) => db.tasks.find((t) => t.id === id))
        .filter((t): t is Task => !!t);
      const visibleSourceIds = new Set(sources.filter((s) => canSeeTask(db, ctx.actor, s)).map((s) => s.id));
      const visibleSources = sources.filter((s) => visibleSourceIds.has(s.id));
      const hiddenCount = sources.length - visibleSources.length;
      const names = visibleSources.map((s) => `「${s.title}」`).join('、') || '其他项目任务';
      const ms = task.milestoneId ? db.milestones.find((m) => m.id === task.milestoneId) : undefined;
      reasons.push({
        id: `dependency-${task.id}`,
        category: 'dependency',
        title: `前置延期影响：${task.title}`,
        detail: `${names} 延期，影响「${task.title}」${ms ? `与里程碑「${ms.name}」` : ''}，最大延期 ${info.delayDays} 天。${hiddenCount ? `另有 ${hiddenCount} 条其他项目记录（无权限查看详情）。` : ''}`,
        taskId: task.id,
        milestoneId: ms?.id,
        // 生成者看不到的来源不落明文标题；查看者侧再按任务可见性投影。
        sourceRefs: sources.map((s) => ({
          taskId: s.id,
          projectId: s.projectId,
          title: visibleSourceIds.has(s.id) ? s.title : '',
        })),
        subjectTitle: task.title,
        milestoneName: ms?.name,
        delayDays: info.delayDays,
      });
    }
  }

  for (const side of ['product', 'test'] as ApprovalSide[]) {
    const view = effectiveApproval(db, batch, side);
    const sideName = side === 'product' ? '产品侧' : '测试侧';
    if (view.status !== 'approved') {
      reasons.push({
        id: `approval-${side}`,
        category: 'approval',
        title: `${sideName}审批未通过`,
        detail: `${sideName}${approvalReasonText(view)}。审批人：${userName(db, view.assignedUserId)}。`,
        approvalSide: side,
      });
    }
    if (view.evidence.length === 0) {
      reasons.push({
        id: `evidence-${side}`,
        category: 'evidence',
        title: `${sideName}验收材料缺失`,
        detail: `${sideName}尚未上传对应验收材料，无法完成审批。`,
        approvalSide: side,
      });
    }
  }

  if (batch.status !== 'delivered') {
    const remain = diffDays(today, batch.promiseDate);
    if (remain < 0) {
      reasons.push({
        id: 'promise-past',
        category: 'promise',
        title: '承诺日期已过',
        detail: `承诺日期 ${batch.promiseDate}，已过期 ${Math.abs(remain)} 天，批次仍未交付。`,
      });
    } else if (remain <= 3) {
      reasons.push({
        id: 'promise-near',
        category: 'promise',
        title: '承诺日期临近',
        detail: `承诺日期 ${batch.promiseDate}，剩余 ${remain} 天，批次仍未交付。`,
      });
    }
  }
  return reasons;
}

function buildAffected(ctx: RiskBuildContext): RiskAffectedTask[] {
  const { db, batch, today } = ctx;
  const impact = computeDependencyImpact(db, today);
  return batch.taskIds
    .map((id) => db.tasks.find((t) => t.id === id))
    .filter((t): t is Task => !!t && t.status === 'todo')
    .map((task) => {
      const ms = task.milestoneId ? db.milestones.find((m) => m.id === task.milestoneId) : undefined;
      const ownOverdue = daysOverdue(task.dueDate, today);
      const impactDays = Math.max(ownOverdue, impact.get(task.id)?.delayDays ?? 0);
      return {
        taskId: task.id,
        title: task.title,
        assigneeId: task.assigneeId,
        dueDate: task.dueDate,
        promiseDate: task.commitmentDate,
        milestoneName: ms?.name,
        impactDays,
        status: task.status,
      };
    })
    // 已完成/无影响的任务不进入“受影响”表，避免与“未发现风险”自相矛盾。
    .filter((task) => task.impactDays > 0);
}

function buildContacts(ctx: RiskBuildContext): RiskContact[] {
  const { db, batch, visibleProjectIds } = ctx;
  const project = db.projects.find((p) => p.id === batch.projectId);
  const contacts: RiskContact[] = [];
  const seen = new Set<string>();
  const push = (c: RiskContact) => {
    const key = `${c.role}:${c.userId ?? c.name}`;
    if (seen.has(key)) return;
    seen.add(key);
    contacts.push(c);
  };
  const owner = db.users.find((u) => u.id === project?.ownerId);
  if (owner) {
    push({
      role: '项目负责人',
      userId: owner.id,
      name: owner.name,
      action: '确认排期，推动逾期任务并评估承诺日期',
      hidden: false,
      projectId: project?.id,
    });
  }
  const approvals = [effectiveApproval(db, batch, 'product'), effectiveApproval(db, batch, 'test')];
  for (const view of approvals) {
    if (view.status !== 'approved') {
      const assigned = db.users.find((u) => u.id === view.assignedUserId);
      push({
        role: view.side === 'product' ? '产品审批人' : '测试审批人',
        userId: assigned?.id,
        name: assigned?.name ?? '未指派',
        action: view.side === 'product' ? '完成产品侧验收审批' : '完成测试侧验收审批',
        hidden: false,
        projectId: project?.id,
      });
    }
  }
  for (const view of approvals) {
    if (view.evidence.length === 0) {
      push({
        role: '材料提交人',
        userId: owner?.id,
        name: owner?.name ?? '项目成员',
        action: `补充${view.side === 'product' ? '产品' : '测试'}侧验收材料`,
        hidden: false,
        projectId: project?.id,
      });
    }
  }
  const impact = computeDependencyImpact(db, ctx.today);
  for (const taskId of batch.taskIds) {
    const info = impact.get(taskId);
    if (!info) continue;
    for (const sourceId of info.sources) {
      const source = db.tasks.find((t) => t.id === sourceId);
      const sourceProject = source?.projectId ? db.projects.find((p) => p.id === source.projectId) : undefined;
      // 个人清单任务没有 projectId，必须按任务可见性判断，不能用“无项目即可见”。
      const visible = source
        ? canSeeTask(db, ctx.actor, source)
        : !!sourceProject && visibleProjectIds.has(sourceProject.id);
      if (!visible) {
        push({
          role: '前置项目负责人',
          // 生成侧不落隐藏任务的标题或 ID，查看者视图也不需要靠它反查。
          name: '前置项目负责人',
          action: '确认前置任务排期（无权限查看详情）',
          hidden: true,
          projectId: sourceProject?.id,
        });
        continue;
      }
      const sourceOwner = db.users.find((u) => u.id === sourceProject?.ownerId);
      push({
        role: '前置项目负责人',
        taskId: source?.id,
        userId: sourceOwner?.id,
        name: sourceOwner?.name ?? '项目负责人',
        action: `确认前置任务「${source?.title ?? '任务'}」的排期`,
        hidden: false,
        projectId: sourceProject?.id,
      });
    }
  }
  return contacts;
}

function buildSources(ctx: RiskBuildContext, snapshot: RiskSnapshot): RiskSource[] {
  const { db, batch, visibleProjectIds } = ctx;
  const sources: RiskSource[] = [];
  const project = db.projects.find((p) => p.id === batch.projectId);
  sources.push({
    type: 'batch',
    id: batch.id,
    label: `交付批次 ${batch.name}`,
    updatedAt: batch.updatedAt,
    hidden: false,
    href: `/delivery/${batch.id}`,
    projectId: batch.projectId,
  });
  for (const st of snapshot.tasks) {
    const task = db.tasks.find((t) => t.id === st.taskId);
    if (!task) continue;
    sources.push({
      type: 'task',
      id: task.id,
      label: `任务 ${st.title}`,
      updatedAt: task.updatedAt,
      hidden: false,
      href: `/tasks/${task.id}`,
      projectId: task.projectId,
    });
    if (st.milestoneId && st.milestoneDate) {
      const ms = db.milestones.find((m) => m.id === st.milestoneId);
      sources.push({
        type: 'milestone',
        id: st.milestoneId,
        label: `里程碑 ${st.milestoneName ?? ms?.name ?? st.milestoneId} · ${st.milestoneDate}`,
        updatedAt: ms?.updatedAt ?? task.updatedAt,
        hidden: false,
        href: project ? `/projects/${project.id}?tab=plan` : undefined,
        projectId: project?.id,
      });
    }
  }
  for (const ev of snapshot.evidence) {
    const evidence = findEvidence(db, ev.versionId);
    sources.push({
      type: 'evidence',
      id: ev.versionId,
      label: `材料 ${ev.purpose} v${ev.versionNo} · 指纹 ${ev.contentHash.slice(0, 8)}`,
      updatedAt: evidence?.updatedAt ?? snapshot.generatedAt,
      hidden: false,
      href: `/delivery/${batch.id}`,
      projectId: batch.projectId,
    });
  }
  for (const ap of snapshot.approvals) {
    const record = db.approvals.find(
      (a) => a.side === ap.side && a.candidateId === batch.currentCandidateId && a.actedAt === ap.actedAt,
    );
    sources.push({
      type: 'approval',
      id: record?.id ?? `approval-${ap.side}`,
      label: `${ap.side === 'product' ? '产品侧' : '测试侧'}审批 · ${approvalStatusLabel(ap.status as Parameters<typeof approvalStatusLabel>[0])}`,
      updatedAt: record?.createdAt ?? snapshot.generatedAt,
      hidden: false,
      href: `/delivery/${batch.id}`,
      projectId: batch.projectId,
    });
  }
  // 跨项目隐藏来源：只显示占位，不泄露标题/负责人。
  const hiddenTasks = db.tasks.filter(
    (t) => !!t.projectId && !visibleProjectIds.has(t.projectId) && !isAdmin(ctx.actor),
  );
  for (const task of hiddenTasks) {
    if (batch.taskIds.includes(task.id)) continue;
    sources.push({
      type: 'task',
      id: 'hidden-record',
      label: '其他项目记录',
      updatedAt: task.updatedAt,
      hidden: true,
      projectId: task.projectId,
    });
    break;
  }
  return sources;
}

/**
 * 把依赖快照投影到查看者可见图。这里必须是真正的图投影，而不是只按端点裁剪：
 * 1. 先删除隐藏任务节点及其全部相连边（包括仅经隐藏节点连通的传递边）；
 * 2. 在剩余图上从批次任务出发做连通遍历，只保留批次任务所在连通分量；
 * 3. 影响来源只保留仍在分量内、且沿有向边仍能到达被影响任务的来源，并按逐来源
 *    延迟重算 delayDays。
 *
 * 注意：真实删除的任务不在此处删除。删除发生后该任务已不在当前库中，而快照仍保留
 * 其边/来源，比较时才能发现“快照中的依赖边与被影响来源已不存在”并判为过期。
 */
function projectDependencySnapshot(
  snapshot: RiskSnapshot,
  hiddenTaskIds: ReadonlySet<string>,
  roots: readonly string[],
): RiskSnapshot {
  if (!snapshot.dependencyEdges || !snapshot.dependencyImpacts) return snapshot;
  const edges = snapshot.dependencyEdges.filter(
    (edge) => !hiddenTaskIds.has(edge.predecessorId) && !hiddenTaskIds.has(edge.successorId),
  );
  const undirected = new Map<string, string[]>();
  const successors = new Map<string, string[]>();
  const link = (map: Map<string, string[]>, from: string, to: string) => {
    const list = map.get(from) ?? [];
    list.push(to);
    map.set(from, list);
  };
  for (const edge of edges) {
    link(undirected, edge.predecessorId, edge.successorId);
    link(undirected, edge.successorId, edge.predecessorId);
    link(successors, edge.predecessorId, edge.successorId);
  }
  const component = new Set<string>();
  const stack = roots.filter((id) => !hiddenTaskIds.has(id));
  while (stack.length) {
    const id = stack.pop() as string;
    if (component.has(id)) continue;
    component.add(id);
    for (const next of undirected.get(id) ?? []) stack.push(next);
  }
  const dependencyEdges = edges.filter(
    (edge) => component.has(edge.predecessorId) && component.has(edge.successorId),
  );
  const reaches = (from: string, to: string): boolean => {
    const seen = new Set<string>();
    const queue = [from];
    while (queue.length) {
      const id = queue.pop() as string;
      if (id === to) return true;
      if (seen.has(id)) continue;
      seen.add(id);
      for (const next of successors.get(id) ?? []) queue.push(next);
    }
    return false;
  };
  const dependencyImpacts = snapshot.dependencyImpacts.flatMap((impact): RiskSnapshotImpact[] => {
    if (!component.has(impact.taskId)) return [];
    const sources = impact.sources.filter(
      (sourceId) => component.has(sourceId) && reaches(sourceId, impact.taskId),
    );
    if (sources.length === 0) return [];
    if (!impact.sourceDelays) return [{ ...impact, sources }];
    const sourceDelays = impact.sourceDelays.filter((source) => sources.includes(source.taskId));
    return [{
      ...impact,
      sources,
      sourceDelays,
      delayDays: sourceDelays.reduce((max, source) => Math.max(max, source.delayDays), 0),
    }];
  });
  return { ...snapshot, dependencyEdges, dependencyImpacts };
}

/**
 * 按“查看者”重新脱敏报告正文。报告正文在生成时可能由管理员写入了
 * 申请者可见、查看者不可见的跨项目标题/联系人；这里以查看者可见项目集合
 * 重新投影，快照与正文本身不被修改。
 */
export function redactRiskReport(db: Database, report: RiskReport, viewer: User): RiskReport {
  const visibleProjects = new Set(db.projects.filter((p) => canViewProject(db, viewer, p)).map((p) => p.id));
  // 依赖快照也要按“任务在工作区中是否可见”投影，而不是只看项目：
  // 个人清单任务没有 projectId，不能因为“无项目”就暴露给其他人。
  const visibleTaskIds = new Set(db.tasks.filter((t) => canSeeTask(db, viewer, t)).map((t) => t.id));
  const hiddenTaskIds = new Set(db.tasks.filter((t) => !visibleTaskIds.has(t.id)).map((t) => t.id));
  const canSeeProject = (projectId: string | undefined) =>
    !!projectId && visibleProjects.has(projectId);
  const reasons = report.content.reasons.map((reason) => {
    if (reason.category !== 'dependency') return reason;
    if (!reason.sourceRefs?.length) {
      // 旧报告可能只有拼好的文案、没有结构化来源；无法校验可见性时隐藏明细。
      const subject = reason.subjectTitle ?? '本批次任务';
      return {
        ...reason,
        title: `前置延期影响：${subject}`,
        detail: `${subject} 存在前置延期影响。该报告缺少可核对的结构化来源，已隐藏明细；请重新生成报告查看有权限的信息。`,
        sourceRefs: [],
      };
    }
    // 按查看者的任务可见性重投影；projectId 缺失的个人任务必须回查 taskId。
    const shown = reason.sourceRefs
      .filter((ref) => canSeeTaskRef(db, viewer, ref))
      // 可见来源优先保留生成时刻标题；生成时不可见的来源才回查当前任务标题。
      .map((ref) => ({ ...ref, title: ref.title || taskRefTitle(db, ref) }));
    const hidden = reason.sourceRefs.length - shown.length;
    const names = shown.map((ref) => `「${ref.title}」`).join('、') || '其他项目任务';
    const subject = reason.subjectTitle ?? '本批次任务';
    return {
      ...reason,
      title: `前置延期影响：${subject}`,
      detail: `${names} 延期，影响「${subject}」${reason.milestoneName ? `与里程碑「${reason.milestoneName}」` : ''}，最大延期 ${reason.delayDays ?? 0} 天。${hidden ? `另有 ${hidden} 条其他项目记录（无权限查看详情）。` : ''}`,
      // 移除隐藏任务的标题，避免标题继续随报告数据传送到客户端。
      sourceRefs: shown,
    };
  });
  const contacts = report.content.contacts.map((contact) => {
    const task = contact.taskId ? db.tasks.find((t) => t.id === contact.taskId) : undefined;
    const visible = task
      ? canSeeTask(db, viewer, task)
      : contact.taskId
        ? false
        : canSeeProject(contact.projectId);
    if (!visible) {
      return {
        ...contact,
        userId: undefined,
        // 隐藏联系人连 taskId 也不返回，避免通过 ID 反查任务标题。
        taskId: undefined,
        name: '前置项目负责人',
        action: '确认前置任务排期（无权限查看详情）',
        hidden: true,
      };
    }
    return contact;
  });
  const sources = report.content.sources.map((source) => {
    const task = source.type === 'task' && source.id !== 'hidden-record'
      ? db.tasks.find((t) => t.id === source.id)
      : undefined;
    const visible = task
      ? canSeeTask(db, viewer, task)
      : source.projectId
        ? canSeeProject(source.projectId)
        : false;
    return visible
      ? source
      : { ...source, label: '其他项目记录', href: undefined, hidden: true };
  });
  // 兼容旧报告快照：已完成/零影响的任务不再出现在“受影响”表中。
  const affected = report.content.affected.filter((task) => task.status === 'todo' && task.impactDays > 0);
  // 依赖快照与正文一样按查看者投影：隐藏节点及其边、来源 ID 不进入客户端数据；
  // 与 reportStatus/generateRiskReport 用同一个“删除隐藏节点后按批次任务取连通分量”的投影。
  const batch = db.batches.find((b) => b.id === report.batchId);
  const roots = batch?.taskIds ?? report.snapshot.tasks.map((task) => task.taskId);
  const projectedSnapshot = projectDependencySnapshot(report.snapshot, hiddenTaskIds, roots);
  return {
    ...report,
    snapshot: projectedSnapshot,
    content: { ...report.content, reasons, contacts, sources, affected },
  };
}

export function buildRiskReport(
  db: Database,
  batch: DeliveryBatch,
  actor: User,
  visibleProjectIds: Set<string>,
  today: string,
  id: string,
  generatedAt: string = nowIso(),
): RiskReport {
  const ctx: RiskBuildContext = { db, batch, actor, today, visibleProjectIds };
  const snapshot = buildRiskSnapshot(db, batch, actor, generatedAt, today);
  const candidate = snapshot.candidate;
  const evidenceLabel = snapshot.evidence.length
    ? snapshot.evidence.map((e) => `${e.purpose} v${e.versionNo}`).join('、')
    : '无材料';
  const content: RiskContent = {
    reasons: buildReasons(ctx),
    affected: buildAffected(ctx),
    contacts: buildContacts(ctx),
    sources: buildSources(ctx, snapshot),
    basedOn: `${candidate.label} · ${evidenceLabel}`,
  };
  return {
    id,
    batchId: batch.id,
    snapshot,
    content,
    generatedBy: actor.id,
    generatedAt,
  };
}

function compareEvidence(current: RiskSnapshotEvidence[], snapshot: RiskSnapshotEvidence[]): boolean {
  if (current.length !== snapshot.length) return true;
  return current.some((e, i) => {
    const s = snapshot[i];
    return (
      !s ||
      e.purpose !== s.purpose ||
      e.versionId !== s.versionId ||
      e.versionNo !== s.versionNo ||
      e.contentHash !== s.contentHash
    );
  });
}

function compareApprovals(current: RiskSnapshotApproval[], snapshot: RiskSnapshotApproval[]): boolean {
  if (current.length !== snapshot.length) return true;
  return current.some((a, i) => {
    const s = snapshot[i];
    return (
      !s ||
      a.side !== s.side ||
      a.status !== s.status ||
      a.actedBy !== s.actedBy ||
      a.actedAt !== s.actedAt ||
      a.assignedUserId !== s.assignedUserId ||
      a.candidateId !== s.candidateId ||
      a.setHash !== s.setHash ||
      a.approvalEpoch !== s.approvalEpoch
    );
  });
}

function compareTasks(current: RiskSnapshotTask[], snapshot: RiskSnapshotTask[]): boolean {
  const sortFn = (a: RiskSnapshotTask, b: RiskSnapshotTask) => a.taskId.localeCompare(b.taskId);
  const c = [...current].sort(sortFn);
  const s = [...snapshot].sort(sortFn);
  if (c.length !== s.length) return true;
  return c.some((t, i) => {
    const x = s[i];
    return (
      !x ||
      t.taskId !== x.taskId ||
      t.title !== x.title ||
      t.assigneeId !== x.assigneeId ||
      t.dueDate !== x.dueDate ||
      t.promiseDate !== x.promiseDate ||
      t.status !== x.status ||
      t.milestoneId !== x.milestoneId ||
      t.milestoneName !== x.milestoneName ||
      t.milestoneDate !== x.milestoneDate ||
      t.milestoneStatus !== x.milestoneStatus
    );
  });
}

export interface ReportStatus {
  stale: boolean;
  reasons: string[];
  basedOn: string;
  /** 报告生成时刻的本地自然日；逾期/影响天数均以此日为 as-of 基准。 */
  asOf: string;
}

/** 报告的数据基准日：优先使用生成时冻结的日期，兼容缺少该字段的旧报告。 */
export function reportAsOf(report: RiskReport): string {
  if (report.snapshot.today) return report.snapshot.today;
  const generated = new Date(report.generatedAt);
  return Number.isNaN(generated.getTime()) ? '' : formatDate(generated);
}

export function reportStatus(db: Database, report: RiskReport, today: string): ReportStatus {
  // 服务端模式：过期判定由服务端在触发变更的同一事务内完成，客户端只做展示，避免双口径。
  if (report.serverStatus) {
    const stale = report.serverStatus === 'expired';
    const fallbackText: Record<string, string> = {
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
    const reason = report.serverExpiredReason;
    return {
      stale,
      reasons: stale
        ? [report.serverExpiredReasonText ?? (reason ? fallbackText[reason] ?? '报告依据已变化，请重新生成' : '报告依据已变化，请重新生成')]
        : [],
      basedOn: report.serverDisposition === 'superseded' ? '基于上一版数据' : (report.content.basedOn ?? ''),
      asOf: reportAsOf(report),
    };
  }
  const batch = db.batches.find((b) => b.id === report.batchId);
  if (!batch) return { stale: true, reasons: ['交付批次已不存在'], basedOn: report.content.basedOn ?? '', asOf: reportAsOf(report) };
  // 被新版报告显式替代后，旧报告必须永远过期，即使底层数据后来回到生成时的值。
  if (report.supersededBy) {
    return {
      stale: true,
      reasons: ['已被新版报告替代（基于上一版数据）'],
      basedOn: '基于上一版数据',
      asOf: reportAsOf(report),
    };
  }
  const reasons: string[] = [];
  const snapshot = report.snapshot;
  const asOf = reportAsOf(report);
  // 报告中的逾期天数、影响天数与承诺日期倒计时都依赖生成当天；跨天后必须过期，
  // 后续比对也统一按 as-of 日计算，避免把日期变化误报成任务/依赖变化。
  if (asOf && asOf !== today) {
    reasons.push(`报告基准日 ${asOf} 与当前日期 ${today} 已跨天，逾期天数与影响天数已过期`);
  }
  const currentProject = db.projects.find((p) => p.id === batch.projectId);
  if (snapshot.batchName !== undefined && snapshot.batchName !== batch.name) {
    reasons.push('批次名称已变化（报告正文保留生成时名称）');
  }
  if (snapshot.projectName !== undefined && snapshot.projectName !== (currentProject?.name ?? '')) {
    reasons.push('项目名称已变化（报告正文保留生成时名称）');
  }
  const candidate = db.candidates.find((c) => c.id === batch.currentCandidateId);
  if (snapshot.candidate.id !== batch.currentCandidateId || snapshot.candidate.versionNo !== (candidate?.versionNo ?? 0)) {
    reasons.push(`候选版本已从 ${snapshot.candidate.label} 变化为 ${candidate?.label ?? '未知'}`);
  }
  const currentEvidence = snapshotEvidence(db, batch);
  if (compareEvidence(currentEvidence, snapshot.evidence)) {
    const currentMap = new Map(currentEvidence.map((e) => [e.purpose, e]));
    let identical = false;
    for (const old of snapshot.evidence) {
      const now = currentMap.get(old.purpose);
      if (now && now.contentHash === old.contentHash && now.versionId !== old.versionId) {
        identical = true;
        reasons.push(`基于上一版材料 ${old.purpose} v${old.versionNo}（内容相同）`);
        break;
      }
    }
    if (!identical) reasons.push('材料版本已变化');
  }
  const currentApprovals = [
    normalizeApproval(db, batch, 'product'),
    normalizeApproval(db, batch, 'test'),
  ];
  if (compareApprovals(currentApprovals, snapshot.approvals)) reasons.push('审批状态或依据已变化');
  if (snapshot.promiseDate !== batch.promiseDate) reasons.push('批次承诺日期已变化');
  if (snapshot.batchStatus !== batch.status) reasons.push('批次状态已变化');
  const currentTasks = batch.taskIds
    .map((id) => db.tasks.find((t) => t.id === id))
    .filter((t): t is Task => !!t)
    .map((t) => snapshotTask(db, batch, t, asOf || today));
  if (compareTasks(currentTasks, snapshot.tasks)) reasons.push('关联任务标题、负责人、状态、日期、里程碑或任务集合已变化');
  // 查看者投影必须与 UI 报告数据、generateRiskReport 的 current 判定使用同一算法：
  // 先删除隐藏节点及其全部相连边，再在剩余可见图上从批次任务取连通分量；
  // 原始库中已不存在的任务不会被当作“隐藏”，因此其快照边/来源会与当前图不一致而判为过期。
  const scopedSnapshot = projectDependencySnapshot(
    snapshot,
    new Set(db.hiddenTaskIds ?? []),
    batch.taskIds,
  );
  if (!scopedSnapshot.dependencyEdges || !scopedSnapshot.dependencyImpacts) {
    reasons.push('报告生成时未记录依赖图快照，请重新生成');
  } else if (compareDependencySnapshot(dependencySnapshotForBatch(db, batch, asOf || today), scopedSnapshot)) {
    reasons.push('依赖图或依赖影响已变化');
  }
  const basedOn =
    reasons.find((r) => r.startsWith('基于上一版材料')) ?? report.content.basedOn ?? snapshot.candidate.label;
  return { stale: reasons.length > 0, reasons, basedOn, asOf };
}

export function currentReport(db: Database, batchId: string, today: string): RiskReport | undefined {
  return db.reports
    .filter((r) => r.batchId === batchId && !reportStatus(db, r, today).stale)
    .sort((a, b) => b.generatedAt.localeCompare(a.generatedAt) || b.id.localeCompare(a.id))[0];
}

export function reportHistory(db: Database, batchId: string): RiskReport[] {
  return [...db.reports.filter((r) => r.batchId === batchId)].sort(
    (a, b) => b.generatedAt.localeCompare(a.generatedAt) || b.id.localeCompare(a.id),
  );
}

export function reportHeadline(db: Database, report: RiskReport): string {
  const batch = db.batches.find((b) => b.id === report.batchId);
  const name = report.snapshot.batchName ?? batch?.name;
  return name ? `${name} · 风险报告 ${formatDateTime(report.generatedAt)}` : '风险报告';
}

export function userName(db: Database, userId: string | undefined): string {
  if (!userId) return '未分配';
  return db.users.find((u) => u.id === userId)?.name ?? '未知用户';
}

export function sourceProjectVisible(db: Database, actor: User, projectId: string | undefined): boolean {
  if (!projectId) return true;
  const project = db.projects.find((p) => p.id === projectId);
  return !!project && canViewProject(db, actor, project);
}

export function approvalRaw(
  db: Database,
  batch: DeliveryBatch,
  side: ApprovalSide,
): Approval | undefined {
  const candidates = db.approvals.filter(
    (a) => a.batchId === batch.id && a.candidateId === batch.currentCandidateId && a.side === side,
  );
  return candidates.sort((a, b) => a.createdAt.localeCompare(b.createdAt))[candidates.length - 1];
}

export function nextPromiseForDisplay(promiseDate: string, today: string): string {
  return addDays(today, Math.max(0, diffDays(today, promiseDate)));
}

export function setHashPreview(db: Database, batch: DeliveryBatch, side: ApprovalSide): string {
  return sideSetHash(db, batch, side);
}
