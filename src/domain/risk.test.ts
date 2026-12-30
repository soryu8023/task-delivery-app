import { createSeed } from '../services/seed';
import { asDatabase, buildVisibleData } from '../services/projection';
import { buildRiskReport, currentReport, redactRiskReport, reportHeadline, reportStatus } from './risk';
import type { Task } from './types';

const TODAY = '2026-12-02';
const seed = () => createSeed(TODAY);

describe('风险报告过期判定', () => {
  it('B1 预置报告因共同材料原样重传而过期，并显示上一版材料', () => {
    const db = seed();
    const report = db.reports.find((r) => r.id === 'r-web-stale')!;
    const status = reportStatus(db, report, TODAY);
    expect(status.stale).toBe(true);
    expect(status.reasons.join(' ')).toContain('基于上一版材料');
    expect(status.reasons.join(' ')).toContain('内容相同');
  });

  it('B2 已交付批次当前报告有效，历史数据变化后过期', () => {
    const db = seed();
    const report = db.reports.find((r) => r.id === 'r-portal-current')!;
    expect(reportStatus(db, report, TODAY).stale).toBe(false);
    const approvalSources = report.content.sources.filter((s) => s.type === 'approval').map((s) => s.label);
    expect(approvalSources.join(' ')).toContain('已通过');
    expect(approvalSources.join(' ')).not.toContain('待审批');
    const changed = structuredClone(db);
    changed.batches.find((b) => b.id === 'b-portal-1')!.promiseDate = '2026-12-10';
    expect(reportStatus(changed, report, TODAY).stale).toBe(true);
    expect(reportStatus(changed, report, TODAY).reasons.join(' ')).toContain('承诺日期');
  });

  it('候选、材料、审批、批次状态、任务日期变化分别触发过期', () => {
    const base = seed();
    const report = base.reports.find((r) => r.id === 'r-portal-current')!;

    const candidateChanged = structuredClone(base);
    candidateChanged.batches.find((b) => b.id === 'b-portal-1')!.currentCandidateId = 'c-web-v1';
    expect(reportStatus(candidateChanged, report, TODAY).reasons.join(' ')).toContain('候选版本');

    const evidenceChanged = structuredClone(base);
    evidenceChanged.evidence.push({ ...evidenceChanged.evidence.find((e) => e.id === 'ev-portal-product')!, id: 'ev-portal-product-v2', versionNo: 2, contentHash: 'different-hash' });
    expect(reportStatus(evidenceChanged, report, TODAY).stale).toBe(true);

    const approvalChanged = structuredClone(base);
    approvalChanged.approvals.find((a) => a.id === 'ap-portal-product')!.comment = '补充意见';
    expect(reportStatus(approvalChanged, report, TODAY).stale).toBe(false); // 意见不属于快照
    approvalChanged.approvals.find((a) => a.id === 'ap-portal-product')!.actedAt = '2026-12-02T12:00:00.000Z';
    expect(reportStatus(approvalChanged, report, TODAY).reasons.join(' ')).toContain('审批');

    const statusChanged = structuredClone(base);
    statusChanged.batches.find((b) => b.id === 'b-portal-1')!.status = 'pending';
    expect(reportStatus(statusChanged, report, TODAY).reasons.join(' ')).toContain('批次状态');

    const taskChanged = structuredClone(base);
    taskChanged.tasks.find((t) => t.id === 't-portal-accept-a')!.dueDate = '2026-11-29';
    expect(reportStatus(taskChanged, report, TODAY).reasons.join(' ')).toContain('关联任务');
  });

  it('任务负责人或标题变化会使报告过期，重新生成后使用新值', () => {
    const base = seed();
    const batch = base.batches.find((b) => b.id === 'b-web-1')!;
    const admin = base.users.find((u) => u.id === 'u-lin')!;
    const visible = new Set(base.projects.map((p) => p.id));
    const report = buildRiskReport(base, batch, admin, visible, TODAY, 'r-title-assignee', '2026-12-02T10:00:00.000Z');
    expect(reportStatus(base, report, TODAY).stale).toBe(false);
    expect(report.content.affected.length).toBeGreaterThan(0);
    const taskId = report.content.affected[0].taskId;
    const original = base.tasks.find((t) => t.id === taskId)!;

    const assigneeChanged = structuredClone(base);
    const assigneeTask = assigneeChanged.tasks.find((t) => t.id === taskId)!;
    assigneeTask.assigneeId = original.assigneeId === 'u-chen' ? 'u-zhou' : 'u-chen';
    const assigneeStatus = reportStatus(assigneeChanged, report, TODAY);
    expect(assigneeStatus.stale).toBe(true);
    expect(assigneeStatus.reasons.join(' ')).toContain('负责人');

    const titleChanged = structuredClone(base);
    titleChanged.tasks.find((t) => t.id === taskId)!.title = '页面集成（改名）';
    const titleStatus = reportStatus(titleChanged, report, TODAY);
    expect(titleStatus.stale).toBe(true);
    expect(titleStatus.reasons.join(' ')).toContain('标题');

    const changedBatch = titleChanged.batches.find((b) => b.id === report.batchId)!;
    const changedAdmin = titleChanged.users.find((u) => u.id === 'u-lin')!;
    const changedVisible = new Set(titleChanged.projects.map((p) => p.id));
    const regenerated = buildRiskReport(
      titleChanged,
      changedBatch,
      changedAdmin,
      changedVisible,
      TODAY,
      'r-after-title-change',
      '2026-12-02T11:00:00.000Z',
    );
    expect(regenerated.content.affected.find((t) => t.taskId === taskId)?.title).toBe('页面集成（改名）');
    expect(reportStatus(titleChanged, regenerated, TODAY).stale).toBe(false);
  });

  it('跨天后报告过期，逾期与影响天数不会继续显示为当前', () => {
    const db = seed();
    const report = db.reports.find((r) => r.id === 'r-portal-current')!;
    expect(reportStatus(db, report, TODAY).stale).toBe(false);
    expect(reportStatus(db, report, TODAY).asOf).toBe(TODAY);
    const nextDay = reportStatus(db, report, '2026-12-03');
    expect(nextDay.stale).toBe(true);
    expect(nextDay.reasons.join(' ')).toContain('跨天');
    expect(nextDay.asOf).toBe(TODAY);
  });

  it('批次、项目、里程碑或任务改名后旧报告过期，正文与表头仍保留生成时名称', () => {
    const db = seed();
    const report = db.reports.find((r) => r.id === 'r-portal-current')!;
    const batch = db.batches.find((b) => b.id === report.batchId)!;
    const originalBatchName = report.snapshot.batchName;
    const originalProjectName = report.snapshot.projectName;
    const originalContent = JSON.stringify(report.content);
    const taskWithMilestone = report.snapshot.tasks.find((t) => t.milestoneId)!;
    const originalTaskTitle = taskWithMilestone.title;
    const originalMilestoneName = taskWithMilestone.milestoneName;
    expect(originalBatchName).toBe(batch.name);
    expect(originalProjectName).toBeTruthy();
    expect(originalMilestoneName).toBeTruthy();

    const renamed = structuredClone(db);
    const renamedBatch = renamed.batches.find((b) => b.id === report.batchId)!;
    renamedBatch.name = '改名后的交付批次';
    renamed.projects.find((p) => p.id === renamedBatch.projectId)!.name = '改名后的项目';
    renamed.tasks.find((t) => t.id === taskWithMilestone.taskId)!.title = '改名后的任务';
    renamed.milestones.find((m) => m.id === taskWithMilestone.milestoneId)!.name = '改名后的里程碑';
    const status = reportStatus(renamed, report, TODAY);
    expect(status.stale).toBe(true);
    expect(status.reasons.join(' ')).toContain('名称');
    // 旧报告正文与快照不因改名被覆盖。
    expect(report.snapshot.batchName).toBe(originalBatchName);
    expect(report.snapshot.projectName).toBe(originalProjectName);
    expect(report.snapshot.tasks.find((t) => t.taskId === taskWithMilestone.taskId)?.title).toBe(originalTaskTitle);
    expect(report.snapshot.tasks.find((t) => t.taskId === taskWithMilestone.taskId)?.milestoneName).toBe(originalMilestoneName);
    expect(JSON.stringify(report.content)).toBe(originalContent);
    expect(reportHeadline(renamed, report)).toContain(originalBatchName!);
    expect(reportHeadline(renamed, report)).not.toContain('改名后的交付批次');
    const admin = renamed.users.find((u) => u.id === 'u-lin')!;
    const redacted = redactRiskReport(renamed, report, admin);
    expect(JSON.stringify(redacted.content)).toBe(originalContent);

    const fresh = buildRiskReport(
      renamed,
      renamedBatch,
      admin,
      new Set(renamed.projects.map((p) => p.id)),
      TODAY,
      'r-renamed',
      '2026-12-02T11:00:00.000Z',
    );
    expect(fresh.snapshot.batchName).toBe('改名后的交付批次');
    expect(fresh.snapshot.projectName).toBe('改名后的项目');
  });

  it('被新版本替代的报告永远标记过期，即使底层数据回到生成时', () => {
    const db = seed();
    const report = db.reports.find((r) => r.id === 'r-portal-current')!;
    const superseded = { ...report, supersededBy: 'r-next-version', supersededAt: '2026-12-02T11:00:00.000Z' };
    const status = reportStatus(db, superseded, TODAY);
    expect(status.stale).toBe(true);
    expect(status.reasons.join(' ')).toContain('上一版数据');
  });

  it('报告正文与快照在判定过期时不被修改', () => {
    const db = seed();
    const report = db.reports.find((r) => r.id === 'r-web-stale')!;
    const before = JSON.stringify(report.snapshot);
    reportStatus(db, report, TODAY);
    expect(JSON.stringify(report.snapshot)).toBe(before);
  });

  it('依赖边新增/删除会使旧报告过期，重新生成后受影响任务随依赖更新', () => {
    const db = seed();
    const batch = db.batches.find((b) => b.id === 'b-web-1')!;
    const admin = db.users.find((u) => u.id === 'u-lin')!;
    const visible = new Set(db.projects.map((p) => p.id));
    const report = buildRiskReport(db, batch, admin, visible, TODAY, 'r-dep-fingerprint', '2026-12-02T10:00:00.000Z');
    expect(reportStatus(db, report, TODAY).stale).toBe(false);
    expect(report.snapshot.dependencyEdges?.length).toBeGreaterThan(0);

    const added = structuredClone(db);
    added.dependencies.push({
      id: 'dep-hotfix-accept',
      predecessorId: 't-web-hotfix',
      successorId: 't-web-accept',
      createdBy: 'u-lin',
      createdAt: '2026-12-02T10:30:00.000Z',
    });
    const afterAdd = reportStatus(added, report, TODAY);
    expect(afterAdd.stale).toBe(true);
    expect(afterAdd.reasons.join(' ')).toContain('依赖');

    const regenerated = buildRiskReport(
      added,
      batch,
      admin,
      visible,
      TODAY,
      'r-dep-fingerprint-2',
      '2026-12-02T10:31:00.000Z',
    );
    expect(regenerated.content.affected.some((task) => task.taskId === 't-web-accept')).toBe(true);
    expect(regenerated.snapshot.dependencyImpacts?.some((impact) => impact.taskId === 't-web-accept')).toBe(true);
    expect(regenerated.snapshot.dependencyEdges?.some((edge) => edge.id === 'dep-hotfix-accept')).toBe(true);

    const removed = structuredClone(db);
    removed.dependencies = removed.dependencies.filter((dep) => dep.id !== 'dep-web-api-page');
    const afterRemove = reportStatus(removed, report, TODAY);
    expect(afterRemove.stale).toBe(true);
    expect(afterRemove.reasons.join(' ')).toContain('依赖');
  });
});


describe('风险报告按查看者脱敏', () => {
  it('管理员生成的跨项目报告在无权限成员查看时替换标题与联系人', () => {
    const db = seed();
    const batch = db.batches.find((b) => b.id === 'b-portal-1')!;
    batch.taskIds = ['t-portal-api'];
    const admin = db.users.find((u) => u.id === 'u-lin')!;
    const report = buildRiskReport(
      db,
      batch,
      admin,
      new Set(db.projects.map((p) => p.id)),
      TODAY,
      'r-leak-check',
      '2026-12-02T10:00:00.000Z',
    );

    expect(JSON.stringify(report.content)).toContain('移动端埋点');
    expect(JSON.stringify(report.content)).toContain('确认前置任务「移动端埋点」');

    const chen = db.users.find((u) => u.id === 'u-chen')!;
    const redacted = redactRiskReport(db, report, chen);
    const text = JSON.stringify(redacted.content);
    expect(text).not.toContain('移动端埋点');
    expect(text).not.toContain('t-app-track');
    expect(text).not.toContain('确认前置任务「移动端埋点」');
    expect(redacted.content.reasons.some((r) => r.detail.includes('无权限查看详情'))).toBe(true);
    expect(redacted.content.contacts.some((c) => c.hidden && c.name === '前置项目负责人')).toBe(true);
    // 快照里的隐藏依赖边/来源也按查看者投影，不把隐藏任务 ID 发送到客户端。
    const redactedSnapshot = JSON.stringify(redacted.snapshot);
    expect(redactedSnapshot).not.toContain('t-app-track');
    expect(redactedSnapshot).not.toContain('移动端埋点');
    expect(redacted.snapshot.dependencyEdges?.some((edge) => edge.predecessorId === 't-app-track')).toBe(false);
    expect(redacted.snapshot.dependencyImpacts?.some((impact) => impact.sources.includes('t-app-track'))).toBe(false);
    // 原始报告快照保持不变，脱敏只发生在查看者副本上。
    expect(report.snapshot.dependencyEdges?.some((edge) => edge.predecessorId === 't-app-track')).toBe(true);
  });

  it('已完成任务不进入“受影响任务”表', () => {
    const db = seed();
    const report = db.reports.find((r) => r.id === 'r-portal-current')!;
    expect(report.content.affected).toHaveLength(0);
  });

  it('个人清单前置任务不会通过风险报告泄露给项目成员', () => {
    const db = seed();
    const privateTask: Task = {
      id: 't-zhou-private',
      title: '周雨私人前置任务',
      description: '',
      listId: 'list-inbox-u-zhou',
      assigneeId: 'u-zhou',
      creatorId: 'u-zhou',
      dueDate: '2026-11-29',
      priority: 'medium',
      tags: [],
      estimateHours: 1,
      status: 'todo',
      recurrence: 'none',
      recurrenceGenerated: false,
      createdAt: '2026-11-20T10:00:00.000Z',
      updatedAt: '2026-11-20T10:00:00.000Z',
    };
    db.tasks.push(privateTask);
    db.dependencies.push({
      id: 'dep-private-page',
      predecessorId: privateTask.id,
      successorId: 't-web-page',
      createdBy: 'u-zhou',
      createdAt: '2026-11-20T10:00:00.000Z',
    });

    const batch = db.batches.find((b) => b.id === 'b-web-1')!;
    const admin = db.users.find((u) => u.id === 'u-lin')!;
    const report = buildRiskReport(
      db,
      batch,
      admin,
      new Set(db.projects.map((p) => p.id)),
      TODAY,
      'r-private-leak-check',
      '2026-12-02T10:00:00.000Z',
    );

    // 生成侧：管理员也不能把别人的个人清单标题写进报告正文/来源引用/联系人。
    expect(JSON.stringify(report.content)).not.toContain('周雨私人前置任务');
    expect(JSON.stringify(report.content)).toContain('无权限查看详情');
    const hiddenContact = report.content.contacts.find((c) => c.hidden)!;
    expect(hiddenContact.taskId).toBeUndefined();

    // 渲染侧：普通项目成员拿不到该标题和联系人。
    const chen = db.users.find((u) => u.id === 'u-chen')!;
    const chenView = redactRiskReport(db, report, chen);
    expect(JSON.stringify(chenView.content)).not.toContain('周雨私人前置任务');
    expect(chenView.content.reasons.some((r) => r.detail.includes('无权限查看详情'))).toBe(true);
    expect(chenView.content.contacts.some((c) => c.hidden && c.name === '前置项目负责人')).toBe(true);

    // 个人清单 owner 本人仍能看到自己的任务标题。
    const zhou = db.users.find((u) => u.id === 'u-zhou')!;
    const zhouView = redactRiskReport(db, report, zhou);
    expect(JSON.stringify(zhouView.content)).toContain('周雨私人前置任务');
  });

  it('可见来源保留生成时刻标题，任务改名不会改写旧报告正文', () => {
    const db = seed();
    const report = db.reports.find((r) => r.id === 'r-web-stale')!;
    const reason = report.content.reasons.find(
      (r) => r.category === 'dependency' && r.sourceRefs?.some((ref) => ref.title),
    )!;
    const ref = reason.sourceRefs!.find((item) => item.title)!;
    const original = ref.title;
    db.tasks.find((t) => t.id === ref.taskId)!.title = '改名后的前置任务';
    const admin = db.users.find((u) => u.id === 'u-lin')!;
    const view = redactRiskReport(db, report, admin);
    expect(JSON.stringify(view.content)).toContain(original);
    expect(JSON.stringify(view.content)).not.toContain('改名后的前置任务');
  });

  it('旧报告缺少结构化来源时隐藏未校验的依赖明细', () => {
    const db = seed();
    const report = db.reports.find((r) => r.id === 'r-portal-current')!;
    const legacy = structuredClone(report);
    legacy.content.reasons = [{
      id: 'legacy-unstructured',
      category: 'dependency',
      title: '前置延期影响：页面集成',
      detail: '「周雨私人前置任务」 延期，影响「页面集成」',
      sourceRefs: [],
      subjectTitle: '页面集成',
      delayDays: 1,
    }];
    const chen = db.users.find((u) => u.id === 'u-chen')!;
    const view = redactRiskReport(db, legacy, chen);
    expect(JSON.stringify(view.content)).not.toContain('周雨私人前置任务');
    expect(view.content.reasons[0].detail).toContain('已隐藏明细');
  });

  it('旧报告缺少 projectId 时按 taskId 回查任务可见性，不默认放行', () => {
    const db = seed();
    const report = db.reports.find((r) => r.id === 'r-portal-current')!;
    const legacy = structuredClone(report);
    legacy.content.reasons = [{
      id: 'legacy-personal',
      category: 'dependency',
      title: '前置延期影响：页面集成',
      detail: '「周雨私人前置任务」 延期，影响「页面集成」',
      sourceRefs: [{ taskId: 't-inbox-zhou', projectId: undefined, title: '审批规范草案' }],
      subjectTitle: '页面集成',
      delayDays: 1,
    }];
    const chen = db.users.find((u) => u.id === 'u-chen')!;
    const view = redactRiskReport(db, legacy, chen);
    expect(JSON.stringify(view.content)).not.toContain('审批规范草案');
    expect(view.content.reasons[0].detail).toContain('无权限查看详情');
  });
});

describe('跨项目隐藏依赖下的报告状态（P1-3）', () => {
  const allProjectIds = (db: ReturnType<typeof seed>) => new Set(db.projects.map((p) => p.id));

  function reportWithHiddenPredecessor() {
    const db = seed();
    const batch = db.batches.find((b) => b.id === 'b-portal-1')!;
    batch.taskIds = ['t-portal-api'];
    const admin = db.users.find((u) => u.id === 'u-lin')!;
    const report = buildRiskReport(db, batch, admin, allProjectIds(db), TODAY, 'r-hidden-dep', '2026-12-02T10:00:00.000Z');
    db.reports.push(report);
    return { db, batch, report };
  }

  it('隐藏前置边不参与查看者过期比较，也不把隐藏任务带进查看者数据', () => {
    const { db, report } = reportWithHiddenPredecessor();
    // 管理员原始视图：报告基于当前数据，current。
    expect(reportStatus(db, report, TODAY).stale).toBe(false);

    // 陈可无权访问移动端 App，只能看到门户相关任务。
    const chenView = buildVisibleData(db, 'u-chen', TODAY);
    const chenDb = asDatabase(chenView);
    const chenReport = chenView.reports.find((r) => r.id === report.id)!;
    const status = reportStatus(chenDb, chenReport, TODAY);

    expect(status.stale).toBe(false);
    expect(status.reasons).toEqual([]);
    expect(currentReport(chenDb, 'b-portal-1', TODAY)?.id).toBe(report.id);
    // 评审探针口径：即使调用方拿着原始报告对象，只要 db 是查看者投影，也不应误判。
    expect(reportStatus(chenDb, report, TODAY).stale).toBe(false);
    const chenReportText = JSON.stringify(chenReport);
    expect(chenReportText).not.toContain('t-app-track');
    expect(chenReportText).not.toContain('移动端埋点');
    const chenViewText = JSON.stringify(chenView);
    expect(chenViewText).not.toContain('t-app-track');
    expect(chenViewText).not.toContain('移动端埋点');
    expect(chenReport.snapshot.dependencyEdges?.some((edge) => edge.predecessorId === 't-app-track')).toBe(false);

    // 隐藏前置任务的延期天数变化只影响管理员视图，不应把查看者报告标成过期。
    const hiddenChanged = structuredClone(db);
    hiddenChanged.tasks.find((t) => t.id === 't-app-track')!.dueDate = '2026-11-20';
    expect(reportStatus(hiddenChanged, report, TODAY).stale).toBe(true);
    const hiddenChangedView = buildVisibleData(hiddenChanged, 'u-chen', TODAY);
    const hiddenChangedDb = asDatabase(hiddenChangedView);
    const hiddenChangedReport = hiddenChangedView.reports.find((r) => r.id === report.id)!;
    expect(reportStatus(hiddenChangedDb, hiddenChangedReport, TODAY).stale).toBe(false);

    // 跨天仍然按生成基准日判定过期。
    expect(reportStatus(chenDb, chenReport, '2026-12-03').reasons.join(' ')).toContain('跨天');
  });

  it('可见依赖真实变化后查看者报告过期，重新生成的新报告恢复 current', () => {
    const { db, batch, report } = reportWithHiddenPredecessor();
    const admin = db.users.find((u) => u.id === 'u-lin')!;
    const beforeView = buildVisibleData(db, 'u-chen', TODAY);
    const beforeDb = asDatabase(beforeView);
    const beforeReport = beforeView.reports.find((r) => r.id === report.id)!;
    expect(reportStatus(beforeDb, beforeReport, TODAY).stale).toBe(false);

    // 删除一条陈可可见的依赖边（dep-portal-api-visual），依赖图真实变化。
    db.dependencies = db.dependencies.filter((dep) => dep.id !== 'dep-portal-api-visual');
    const changedView = buildVisibleData(db, 'u-chen', TODAY);
    const changedDb = asDatabase(changedView);
    const changedReport = changedView.reports.find((r) => r.id === report.id)!;
    const changedStatus = reportStatus(changedDb, changedReport, TODAY);
    expect(changedStatus.stale).toBe(true);
    expect(changedStatus.reasons.join(' ')).toContain('依赖图');

    const regenerated = buildRiskReport(db, batch, admin, allProjectIds(db), TODAY, 'r-hidden-dep-2', '2026-12-02T11:00:00.000Z');
    db.reports.push(regenerated);
    const afterView = buildVisibleData(db, 'u-chen', TODAY);
    const afterDb = asDatabase(afterView);
    const afterReport = afterView.reports.find((r) => r.id === regenerated.id)!;
    expect(reportStatus(afterDb, afterReport, TODAY).stale).toBe(false);
    expect(currentReport(afterDb, 'b-portal-1', TODAY)?.id).toBe(regenerated.id);
  });

  it('隐藏前置另有可见后继时只保留批次任务的可见连通分量，不产生伪过期', () => {
    const db = seed();
    // 复现评审拓扑：可见批次任务 t-web-page 经隐藏任务 t-app-track 连到可见门户任务；
    // 门户边 dep-portal-api-visual 两端都可见，但只有经过隐藏节点才与批次任务连通。
    db.dependencies.push({
      id: 'dep-app-track-page',
      predecessorId: 't-app-track',
      successorId: 't-web-page',
      createdBy: 'u-lin',
      createdAt: '2026-12-02T09:00:00.000Z',
    });
    const batch = db.batches.find((b) => b.id === 'b-web-1')!;
    const admin = db.users.find((u) => u.id === 'u-lin')!;
    const report = buildRiskReport(db, batch, admin, allProjectIds(db), TODAY, 'r-hidden-bridge', '2026-12-02T10:00:00.000Z');
    db.reports.push(report);
    expect(reportStatus(db, report, TODAY).stale).toBe(false);
    // 原始快照确实含经隐藏节点连通的可见门户边，作为回归拓扑的探针。
    expect(report.snapshot.dependencyEdges?.some((edge) => edge.id === 'dep-portal-api-visual')).toBe(true);

    const chenView = buildVisibleData(db, 'u-chen', TODAY);
    const chenDb = asDatabase(chenView);
    const chenReport = chenView.reports.find((r) => r.id === report.id)!;
    const status = reportStatus(chenDb, chenReport, TODAY);
    expect(status.stale).toBe(false);
    expect(status.reasons).toEqual([]);
    expect(currentReport(chenDb, 'b-web-1', TODAY)?.id).toBe(report.id);
    // 隐藏桥接被删除后，仅经它连通的可见边也必须从查看者快照中消失。
    expect(chenReport.snapshot.dependencyEdges?.some((edge) => edge.id === 'dep-portal-api-visual')).toBe(false);
    expect(chenReport.snapshot.dependencyEdges?.some((edge) => edge.predecessorId === 't-app-track')).toBe(false);
    expect(JSON.stringify(chenReport)).not.toContain('t-app-track');
    expect(reportStatus(chenDb, report, TODAY).stale).toBe(false);
  });

  it('删除上游非批次前置任务后旧报告过期，快照边与被影响来源保留用于核对', () => {
    const db = seed();
    const batch = db.batches.find((b) => b.id === 'b-portal-1')!;
    batch.taskIds = ['t-portal-api'];
    const admin = db.users.find((u) => u.id === 'u-lin')!;
    const report = buildRiskReport(db, batch, admin, allProjectIds(db), TODAY, 'r-deleted-upstream', '2026-12-02T10:00:00.000Z');
    expect(reportStatus(db, report, TODAY).stale).toBe(false);
    expect(report.snapshot.dependencyEdges?.some((edge) => edge.id === 'dep-app-track-portal')).toBe(true);

    const deleted = structuredClone(db);
    deleted.tasks = deleted.tasks.filter((t) => t.id !== 't-app-track');
    deleted.dependencies = deleted.dependencies.filter(
      (dep) => dep.predecessorId !== 't-app-track' && dep.successorId !== 't-app-track',
    );
    const status = reportStatus(deleted, report, TODAY);
    expect(status.stale).toBe(true);
    expect(status.reasons.join(' ')).toContain('依赖图');
    // 快照不可变：删除后旧报告仍保留生成时的边，供“与当前数据不一致”核对。
    expect(report.snapshot.dependencyEdges?.some((edge) => edge.id === 'dep-app-track-portal')).toBe(true);
    expect(deleted.dependencies.some((dep) => dep.id === 'dep-app-track-portal')).toBe(false);
  });

  it('可见前置任务的逾期天数变化仍按逐来源延迟标记过期', () => {
    const db = seed();
    const batch = db.batches.find((b) => b.id === 'b-web-1')!;
    const admin = db.users.find((u) => u.id === 'u-lin')!;
    const report = buildRiskReport(db, batch, admin, allProjectIds(db), TODAY, 'r-visible-delay', '2026-12-02T10:00:00.000Z');
    db.reports.push(report);

    const beforeView = buildVisibleData(db, 'u-chen', TODAY);
    const beforeDb = asDatabase(beforeView);
    const beforeReport = beforeView.reports.find((r) => r.id === report.id)!;
    expect(reportStatus(beforeDb, beforeReport, TODAY).stale).toBe(false);

    // 依赖边和来源集合都不变，只把可见前置任务从逾期 2 天改为逾期 1 天。
    const changed = structuredClone(db);
    changed.tasks.find((t) => t.id === 't-web-api')!.dueDate = '2026-12-01';
    const changedView = buildVisibleData(changed, 'u-chen', TODAY);
    const changedDb = asDatabase(changedView);
    const changedReport = changedView.reports.find((r) => r.id === report.id)!;
    const status = reportStatus(changedDb, changedReport, TODAY);
    expect(status.stale).toBe(true);
    expect(status.reasons.join(' ')).toContain('依赖');
  });

  it('服务端模式使用服务端替代状态与原因文案，不重算客户端过期', () => {
    const db = seed();
    const report = db.reports.find((r) => r.id === 'r-web-stale')!;
    const serverExpired = {
      ...report,
      serverStatus: 'expired' as const,
      serverDisposition: 'superseded' as const,
      serverExpiredReason: 'SUPERSEDED_BY_NEW_REPORT',
      serverExpiredReasonText: '已被新报告替代，请查看最新报告或重新生成',
      supersededBy: 'r-new',
    };
    const status = reportStatus(db, serverExpired, TODAY);
    expect(status.stale).toBe(true);
    expect(status.reasons).toEqual(['已被新报告替代，请查看最新报告或重新生成']);
    expect(status.basedOn).toBe('基于上一版数据');
  });
});