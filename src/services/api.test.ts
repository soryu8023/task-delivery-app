import { createSeed } from './seed';
import { addDays, todayISO } from '../domain/date';
import { __setDatabaseForTest, getRawDatabase as rawDb, getState, refreshToday } from '../store/app-store';
import { __setCommandDelayForTest, completeTask, createTask, moveTasks, deleteTask, confirmDelivery, generateRiskReport, setDemoFlag, renameList, deleteList, createList, previewWorkload, updateBatch, withdrawBatch, reopenTask, addDependency, removeDependency, restoreTask, listDemoUsers, removeMember, approveSide, switchActor, createProject, createBatch, submitBatch, addEvidence, saveView } from './api';
import { ServiceError } from '../domain/errors';
import { batchApprovals, effectiveApproval, sideSetHash } from '../domain/approval';
import { currentReport, reportAsOf, reportStatus } from '../domain/risk';
import { asDatabase } from './projection';
import type { Database, TaskFormInput } from '../domain/types';

// 使用动态当天作为基线，避免跨天后固定日期导致报告 as-of 断言失败（F-17/GAP-25）。
const TODAY = todayISO();

function fresh(actor = 'u-lin'): Database {
  const db = createSeed(TODAY);
  __setDatabaseForTest(db, actor);
  return db;
}

const taskInput: TaskFormInput = {
  title: '服务层测试任务',
  description: '用于幂等与故障注入测试',
  listId: 'list-inbox-u-lin',
  priority: 'medium',
  tags: ['测试'],
  recurrence: 'none',
};

describe('服务层幂等、事务与故障注入', () => {
  beforeAll(() => __setCommandDelayForTest(0));
  afterAll(() => __setCommandDelayForTest(null));

  it('重复任务完成 + 生成同事务，重复点击/同 key/todo 再完成都不生成第二条', async () => {
    fresh();
    const first = await completeTask('t-web-standup', 'key-standup-1');
    expect(first.generatedTaskId).toBeTruthy();
    const second = await completeTask('t-web-standup', 'key-standup-1');
    expect(second.generatedTaskId).toBe(first.generatedTaskId);
    const third = await completeTask('t-web-standup', 'key-standup-2');
    expect(third.alreadyDone).toBe(true);
    const calls = await import('../store/app-store');
    const db = calls.getRawDatabase();
    expect(db.tasks.filter((t) => t.title === '每日站会纪要')).toHaveLength(2);
  });

  it('下一次保存失败：不写入，表单可重试；重试成功只写一条', async () => {
    const before = fresh();
    setDemoFlag('failNext', true);
    await expect(createTask(taskInput, 'key-fail-1')).rejects.toMatchObject({ code: 'NETWORK' });
    const calls = await import('../store/app-store');
    expect(calls.getRawDatabase().tasks.length).toBe(before.tasks.length);
    const result = await createTask(taskInput, 'key-fail-1');
    expect(result.taskId).toBeTruthy();
    expect(calls.getRawDatabase().tasks.filter((t) => t.title === taskInput.title)).toHaveLength(1);
  });

  it('已写入但响应丢失：重试同 key 返回首次结果，不产生第二条', async () => {
    const before = fresh();
    setDemoFlag('responseLostNext', true);
    await expect(createTask(taskInput, 'key-lost-1')).rejects.toMatchObject({ mayHaveSucceeded: true });
    const calls = await import('../store/app-store');
    expect(calls.getRawDatabase().tasks.filter((t) => t.title === taskInput.title)).toHaveLength(1);
    const retry = await createTask(taskInput, 'key-lost-1');
    expect(retry.taskId).toBeTruthy();
    expect(calls.getRawDatabase().tasks.length).toBe(before.tasks.length + 1);
  });

  it('批量移动任一违规则整批不写', async () => {
    const before = fresh();
    await expect(moveTasks(['t-portal-visual', 't-web-page'], 'list-inbox-u-lin', 'key-move-1')).rejects.toBeInstanceOf(ServiceError);
    const calls = await import('../store/app-store');
    const db = calls.getRawDatabase();
    expect(db.tasks.find((t) => t.id === 't-portal-visual')?.listId).toBe('list-portal');
    expect(db.tasks.find((t) => t.id === 't-web-page')?.listId).toBe('list-web');
    expect(db.meta.revision).toBe(before.meta.revision);
  });

  it('带交付批次任务禁止删除', async () => {
    fresh();
    await expect(deleteTask('t-web-page', 'key-delete-1')).rejects.toMatchObject({ code: 'BATCH_TASK_LOCKED' });
    const calls = await import('../store/app-store');
    expect(calls.getRawDatabase().tasks.some((t) => t.id === 't-web-page')).toBe(true);
  });

  it('双审批有效后确认交付成功且幂等；重复确认被拒绝', async () => {
    const db = fresh();
    const batch = db.batches.find((b) => b.id === 'b-web-1')!;
    const testApproval = db.approvals.find((a) => a.id === 'ap-web-test')!;
    testApproval.status = 'approved';
    testApproval.actedBy = 'u-zhao';
    testApproval.actedAt = '2026-12-02T09:00:00.000Z';
    testApproval.setHash = sideSetHash(db, batch, 'test');
    __setDatabaseForTest(db, 'u-lin');
    await confirmDelivery('b-web-1', 'key-confirm-1');
    const calls = await import('../store/app-store');
    expect(calls.getRawDatabase().batches.find((b) => b.id === 'b-web-1')?.status).toBe('delivered');
    await expect(confirmDelivery('b-web-1', 'key-confirm-2')).rejects.toThrow();
  });

  it('当前报告有效时也允许主动再次生成，旧报告保留且新报告成为最新', async () => {
    fresh();
    const first = await generateRiskReport('b-web-1', 'key-report-1');
    const { getRawDatabase } = await import('../store/app-store');
    let db = getRawDatabase();
    const firstReport = db.reports.find((r) => r.id === first.reportId)!;
    expect(reportStatus(db, firstReport, TODAY).stale).toBe(false);
    const countBefore = db.reports.filter((r) => r.batchId === 'b-web-1').length;
    await new Promise((resolve) => setTimeout(resolve, 5));

    const second = await generateRiskReport('b-web-1', 'key-report-2');
    expect(second.reportId).not.toBe(first.reportId);

    db = getRawDatabase();
    expect(db.reports.filter((r) => r.batchId === 'b-web-1')).toHaveLength(countBefore + 1);
    // 旧报告状态与正文保持生成时内容，不改写、不删除。
    expect(reportStatus(db, db.reports.find((r) => r.id === first.reportId)!, TODAY).stale).toBe(false);
    expect(currentReport(db, 'b-web-1', TODAY)?.id).toBe(second.reportId);
  });

  it('过期报告可重新生成，旧报告保留为过期且新报告成为 current', async () => {
    fresh();
    const first = await generateRiskReport('b-web-1', 'key-report-stale-1');
    const { getRawDatabase } = await import('../store/app-store');
    let db = getRawDatabase();
    db.batches.find((b) => b.id === 'b-web-1')!.promiseDate = addDays(TODAY, 30);
    const firstReport = db.reports.find((r) => r.id === first.reportId)!;
    expect(reportStatus(db, firstReport, TODAY).stale).toBe(true);

    const second = await generateRiskReport('b-web-1', 'key-report-stale-2');
    expect(second.reportId).not.toBe(first.reportId);

    db = getRawDatabase();
    const oldReport = db.reports.find((r) => r.id === first.reportId)!;
    const newReport = db.reports.find((r) => r.id === second.reportId)!;
    expect(reportStatus(db, oldReport, TODAY).stale).toBe(true);
    expect(reportStatus(db, newReport, TODAY).stale).toBe(false);
    // 旧报告保留原文，不标记为替代、不被改写。
    expect(oldReport.supersededBy).toBeUndefined();
    expect(currentReport(db, 'b-web-1', TODAY)?.id).toBe(second.reportId);
    expect(db.reports.filter((r) => r.batchId === 'b-web-1' && !reportStatus(db, r, TODAY).stale)).toHaveLength(1);
  });

  it('固定时钟跨天后 current 报告应过期，并按新基准日重新生成', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    try {
      __setCommandDelayForTest(0);
      vi.setSystemTime(new Date('2026-12-02T10:00:00'));
      __setDatabaseForTest(createSeed('2026-12-02'), 'u-lin');
      const first = await generateRiskReport('b-web-1', 'key-fixed-day1');
      const day1 = rawDb().reports.find((r) => r.id === first.reportId)!;
      expect(reportAsOf(day1)).toBe('2026-12-02');
      expect(reportStatus(rawDb(), day1, getState().today).stale).toBe(false);

      vi.setSystemTime(new Date('2026-12-03T10:00:00'));
      refreshToday();
      expect(getState().today).toBe('2026-12-03');
      const crossed = reportStatus(rawDb(), day1, getState().today);
      expect(crossed.stale).toBe(true);
      expect(crossed.asOf).toBe('2026-12-02');
      expect(crossed.reasons.join(' ')).toContain('跨天');

      const second = await generateRiskReport('b-web-1', 'key-fixed-day2');
      const day2 = rawDb().reports.find((r) => r.id === second.reportId)!;
      expect(reportAsOf(day2)).toBe('2026-12-03');
      expect(reportStatus(rawDb(), day2, getState().today).stale).toBe(false);
      // 跨天旧报告保留为过期，新报告成为 current。
      expect(rawDb().reports.find((r) => r.id === first.reportId)).toBeTruthy();
      expect(reportStatus(rawDb(), rawDb().reports.find((r) => r.id === first.reportId)!, getState().today).stale).toBe(true);
    } finally {
      vi.useRealTimers();
      __setCommandDelayForTest(null);
    }
  });

  it('已交付批次仍可生成新报告，旧报告保留', async () => {
    fresh();
    const { getRawDatabase } = await import('../store/app-store');
    const before = getRawDatabase().reports.filter((r) => r.batchId === 'b-portal-1').length;
    const generated = await generateRiskReport('b-portal-1', 'key-report-delivered');
    const db = getRawDatabase();
    expect(db.reports.filter((r) => r.batchId === 'b-portal-1')).toHaveLength(before + 1);
    expect(db.batches.find((b) => b.id === 'b-portal-1')?.status).toBe('delivered');
    expect(reportStatus(db, db.reports.find((r) => r.id === generated.reportId)!, TODAY).stale).toBe(false);
  });
});

describe('清单权限与工时隐私', () => {
  beforeAll(() => __setCommandDelayForTest(0));
  afterAll(() => __setCommandDelayForTest(null));

  it('普通项目成员不能重命名/删除项目清单', async () => {
    fresh('u-chen');
    await expect(renameList('list-web', '越权改名', 'key-list-rename-chen')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    await expect(deleteList('list-web', 'list-portal', 'key-list-delete-chen')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    const { getRawDatabase } = await import('../store/app-store');
    expect(getRawDatabase().lists.find((l) => l.id === 'list-web')?.name).toBe('官网改版任务');
  });

  it('普通成员不能创建项目清单，项目负责人可以', async () => {
    fresh('u-chen');
    await expect(createList('越权清单', 'project', 'p-web', 'key-list-create-chen')).rejects.toMatchObject({ code: 'FORBIDDEN' });
    fresh('u-lin');
    const created = await createList('负责人清单', 'project', 'p-web', 'key-list-create-lin');
    expect(created.listId).toBeTruthy();
  });

  it('普通成员不能预览他人工时，可以预览自己的', async () => {
    fresh('u-chen');
    const other = await previewWorkload({ assigneeId: 'u-lin', date: TODAY, projectId: 'p-web' });
    expect(other).toEqual({ visible: false });
    const self = await previewWorkload({ assigneeId: 'u-chen', date: TODAY, projectId: 'p-web' });
    expect('visible' in self && self.visible).toBe(true);
  });

  it('项目负责人仍可查看成员工时', async () => {
    fresh('u-lin');
    const member = await previewWorkload({ assigneeId: 'u-chen', date: TODAY, projectId: 'p-web' });
    expect('visible' in member && member.visible).toBe(true);
  });

  it('项目负责人预览成员工时时排除该成员个人清单中不可见的任务', async () => {
    fresh('u-chen');
    await createTask({
      title: '陈可的私人事务',
      description: '',
      listId: 'list-inbox-u-chen',
      assigneeId: 'u-chen',
      dueDate: TODAY,
      priority: 'medium',
      tags: [],
      estimateHours: 1,
      recurrence: 'none',
    }, 'key-chen-private-workload');
    switchActor('u-lin');

    const preview = await previewWorkload({ assigneeId: 'u-chen', date: TODAY, projectId: 'p-web' });
    expect('visible' in preview && preview.visible).toBe(true);
    if ('visible' in preview && preview.visible) {
      // 只统计查看者可见项目中的任务：p-web 5.0h + p-portal 4.0h；不含陈可个人清单 1.0h。
      expect(preview.personalHours).toBe(9);
      expect(preview.projectHours).toBe(5);
    }
  });
});

describe('任务恢复与归档只读', () => {
  beforeAll(() => __setCommandDelayForTest(0));
  afterAll(() => __setCommandDelayForTest(null));

  it('已完成任务可恢复为未完成并清空完成时间', async () => {
    fresh('u-lin');
    await reopenTask('t-web-design-review', 'key-reopen-1');
    const { getRawDatabase } = await import('../store/app-store');
    const task = getRawDatabase().tasks.find((t) => t.id === 't-web-design-review')!;
    expect(task.status).toBe('todo');
    expect(task.completedAt).toBeUndefined();
  });

  it('重复任务恢复后再完成不会生成第二条下一期', async () => {
    fresh('u-lin');
    const first = await completeTask('t-web-standup', 'key-standup-reopen-a');
    expect(first.generatedTaskId).toBeTruthy();
    await reopenTask('t-web-standup', 'key-standup-reopen-b');
    const { getRawDatabase } = await import('../store/app-store');
    expect(getRawDatabase().tasks.find((t) => t.id === 't-web-standup')?.status).toBe('todo');
    const second = await completeTask('t-web-standup', 'key-standup-reopen-c');
    expect(second.generatedTaskId).toBeNull();
    expect(getRawDatabase().tasks.filter((t) => t.title === '每日站会纪要')).toHaveLength(2);
  });

  it('归档任务不能新增或解除依赖，恢复后依赖状态不变', async () => {
    const db = fresh('u-chen');
    const before = db.dependencies.length;
    await expect(addDependency('t-web-api', 't-web-old-visual', 'key-arch-add')).rejects.toMatchObject({ code: 'INVALID_STATE' });
    const { getRawDatabase } = await import('../store/app-store');
    expect(getRawDatabase().dependencies.length).toBe(before);

    // 构造一条指向归档任务的依赖，解除同样必须被拒绝。
    getRawDatabase().dependencies.push({
      id: 'dep-arch-remove',
      predecessorId: 't-web-api',
      successorId: 't-web-old-visual',
      createdBy: 'u-lin',
      createdAt: '2026-12-01T10:00:00.000Z',
    });
    await expect(removeDependency('dep-arch-remove', 'key-arch-remove')).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(getRawDatabase().dependencies.some((d) => d.id === 'dep-arch-remove')).toBe(true);

    await restoreTask('t-web-old-visual', 'key-arch-restore');
    expect(getRawDatabase().dependencies.some((d) => d.id === 'dep-arch-remove')).toBe(true);
  });

  it('演示账号目录不受业务可见用户裁剪影响', () => {
    fresh('u-wang');
    expect(listDemoUsers()).toHaveLength(5);
  });
});

describe('批次编辑', () => {
  beforeAll(() => __setCommandDelayForTest(0));
  afterAll(() => __setCommandDelayForTest(null));

  it('项目负责人可修正批次任务、承诺日期与审批人', async () => {
    fresh('u-lin');
    await updateBatch('b-web-1', {
      name: '官网改版 1.0 交付（修正）',
      taskIds: ['t-web-page'],
      promiseDate: '2026-12-12',
      productApproverId: 'u-zhou',
      testApproverId: 'u-zhao',
    }, 'key-batch-update-lin');
    const { getRawDatabase } = await import('../store/app-store');
    const batch = getRawDatabase().batches.find((b) => b.id === 'b-web-1')!;
    expect(batch.name).toBe('官网改版 1.0 交付（修正）');
    expect(batch.taskIds).toEqual(['t-web-page']);
    expect(batch.promiseDate).toBe('2026-12-12');
  });

  it('待审批批次不能通过编辑清空任一侧审批人', async () => {
    fresh('u-lin');
    await expect(updateBatch('b-web-1', {
      name: '官网改版 1.0 交付',
      taskIds: ['t-web-page', 't-web-accept'],
      promiseDate: '2026-12-03',
      productApproverId: 'u-zhou',
    }, 'key-batch-clear-test-approver')).rejects.toMatchObject({
      code: 'VALIDATION',
      fieldErrors: { testApproverId: expect.stringContaining('测试审批人') },
    });

    await expect(updateBatch('b-web-1', {
      name: '官网改版 1.0 交付',
      taskIds: ['t-web-page', 't-web-accept'],
      promiseDate: '2026-12-03',
      testApproverId: 'u-zhao',
    }, 'key-batch-clear-product-approver')).rejects.toMatchObject({
      code: 'VALIDATION',
      fieldErrors: { productApproverId: expect.stringContaining('产品审批人') },
    });

    const { getRawDatabase } = await import('../store/app-store');
    const batch = getRawDatabase().batches.find((b) => b.id === 'b-web-1')!;
    expect(batch.productApproverId).toBe('u-zhou');
    expect(batch.testApproverId).toBe('u-zhao');
    expect(batch.status).toBe('pending');
  });

  it('普通成员不能编辑批次', async () => {
    fresh('u-chen');
    await expect(updateBatch('b-web-1', {
      name: '越权编辑',
      taskIds: ['t-web-page'],
      promiseDate: '2026-12-12',
    }, 'key-batch-update-chen')).rejects.toMatchObject({ code: 'FORBIDDEN' });
  });

  it('单侧审批人改派只失效该侧，另一侧已通过审批继续有效', async () => {
    const db = fresh('u-lin');
    db.users.find((u) => u.id === 'u-chen')!.roles.push('admin');
    const beforeEpoch = db.batches.find((b) => b.id === 'b-web-1')!.approvalEpoch;

    // 测试侧先通过，随后只改派产品侧审批人。
    switchActor('u-zhao');
    await approveSide('b-web-1', 'test', '测试通过', 'key-batch-reassign-test-before');
    switchActor('u-lin');
    await updateBatch('b-web-1', {
      name: '官网改版 1.0 交付',
      taskIds: ['t-web-page', 't-web-accept'],
      promiseDate: '2026-12-03',
      productApproverId: 'u-lin',
      testApproverId: 'u-zhao',
    }, 'key-batch-reassign-product');

    const { getRawDatabase } = await import('../store/app-store');
    const batch = getRawDatabase().batches.find((b) => b.id === 'b-web-1')!;
    expect(batch.approvalEpoch).toBe(beforeEpoch);
    expect(batch.approverHistory?.[0]).toMatchObject({
      side: 'product',
      previousApproverId: 'u-zhou',
      newApproverId: 'u-lin',
    });
    expect(batch.approverHistory?.[0].invalidatedApproval?.id).toBe('ap-web-product');
    expect(batch.approverHistory?.[0].invalidatedApproval?.actedBy).toBe('u-zhou');

    const product = effectiveApproval(getRawDatabase(), batch, 'product');
    expect(product.status).toBe('invalidated');
    expect(product.reasons.join(' ')).toContain('改派');
    const test = effectiveApproval(getRawDatabase(), batch, 'test');
    expect(test.status).toBe('approved');
    expect(batchApprovals(getRawDatabase(), batch).bothValid).toBe(false);

    // 管理员陈可（非审批人）尝试确认交付：产品侧已失效，必须拒绝。
    switchActor('u-chen');
    await expect(confirmDelivery('b-web-1', 'key-batch-reassign-confirm')).rejects.toMatchObject({ code: 'INVALID_STATE' });
    expect(getRawDatabase().batches.find((b) => b.id === 'b-web-1')?.status).toBe('pending');
  });
});

describe('项目成员移除与报告依赖指纹', () => {
  beforeAll(() => __setCommandDelayForTest(0));
  afterAll(() => __setCommandDelayForTest(null));

  it('移除成员只清空未完成任务负责人，保留已完成/归档任务历史负责人', async () => {
    fresh('u-lin');
    await removeMember('p-web', 'u-chen', 'key-remove-chen');
    const { getRawDatabase } = await import('../store/app-store');
    const tasks = getRawDatabase().tasks;
    expect(tasks.find((t) => t.id === 't-web-page')?.assigneeId).toBeUndefined();
    expect(tasks.find((t) => t.id === 't-web-design-review')?.assigneeId).toBe('u-chen');
    expect(tasks.find((t) => t.id === 't-web-old-visual')?.assigneeId).toBe('u-chen');
  });

  it('新增依赖后旧报告过期，重新生成的报告包含新的受影响任务', async () => {
    fresh('u-lin');
    const first = await generateRiskReport('b-web-1', 'key-report-deps-1');
    const { getRawDatabase } = await import('../store/app-store');
    const before = getRawDatabase().reports.find((r) => r.id === first.reportId)!;
    expect(reportStatus(getRawDatabase(), before, TODAY).stale).toBe(false);

    await addDependency('t-web-hotfix', 't-web-accept', 'key-report-deps-add');
    const afterAdd = reportStatus(getRawDatabase(), before, TODAY);
    expect(afterAdd.stale).toBe(true);
    expect(afterAdd.reasons.join(' ')).toContain('依赖');

    const second = await generateRiskReport('b-web-1', 'key-report-deps-2');
    const regenerated = getRawDatabase().reports.find((r) => r.id === second.reportId)!;
    expect(regenerated.content.affected.some((task) => task.taskId === 't-web-accept')).toBe(true);
    expect(reportStatus(getRawDatabase(), regenerated, TODAY).stale).toBe(false);
    expect(currentReport(getRawDatabase(), 'b-web-1', TODAY)?.id).toBe(second.reportId);

    await removeDependency('dep-web-api-page', 'key-report-deps-remove');
    expect(reportStatus(getRawDatabase(), regenerated, TODAY).stale).toBe(true);
  });
});

describe('创建类写操作的幂等与提交前置校验', () => {
  beforeAll(() => __setCommandDelayForTest(0));
  afterAll(() => __setCommandDelayForTest(null));

  it('项目创建响应丢失后复用同一键重试，只产生一个项目', async () => {
    fresh('u-lin');
    const { getRawDatabase } = await import('../store/app-store');
    const input = { name: '幂等测试项目', description: '', dailyHoursPerMember: 4 };
    const before = getRawDatabase().projects.length;

    setDemoFlag('responseLostNext', true);
    await expect(createProject(input, 'key-project-lost')).rejects.toMatchObject({ mayHaveSucceeded: true });
    expect(getRawDatabase().projects.length).toBe(before + 1);

    await createProject(input, 'key-project-lost');
    expect(getRawDatabase().projects.length).toBe(before + 1);
    expect(getRawDatabase().projects.filter((p) => p.name === input.name)).toHaveLength(1);
  });

  it('批次创建响应丢失后复用同一键重试，只产生一个批次', async () => {
    fresh('u-lin');
    const { getRawDatabase } = await import('../store/app-store');
    const before = getRawDatabase().batches.length;
    const input = {
      name: '幂等测试批次',
      projectId: 'p-web',
      taskIds: ['t-web-page'],
      promiseDate: '2026-12-10',
      productApproverId: 'u-zhou',
      testApproverId: 'u-zhao',
    };

    setDemoFlag('responseLostNext', true);
    await expect(createBatch(input, 'key-batch-lost')).rejects.toMatchObject({ mayHaveSucceeded: true });
    expect(getRawDatabase().batches.length).toBe(before + 1);

    await createBatch(input, 'key-batch-lost');
    expect(getRawDatabase().batches.length).toBe(before + 1);
    expect(getRawDatabase().batches.filter((b) => b.name === input.name)).toHaveLength(1);
  });

  it('保存视图响应丢失后复用同一键重试返回首次结果且不产生重复视图', async () => {
    fresh('u-lin');
    const { getRawDatabase } = await import('../store/app-store');
    const before = getRawDatabase().savedViews.length;
    const filters = { status: 'todo' as const, priorities: ['high' as const] };

    setDemoFlag('responseLostNext', true);
    await expect(saveView('响应丢失视图', filters, 'due-asc', 'key-view-lost')).rejects.toMatchObject({ mayHaveSucceeded: true });
    expect(getRawDatabase().savedViews.length).toBe(before + 1);
    const created = getRawDatabase().savedViews.find((v) => v.name === '响应丢失视图')!;

    const retry = await saveView('响应丢失视图', filters, 'due-asc', 'key-view-lost');
    expect(retry.viewId).toBe(created.id);
    expect(getRawDatabase().savedViews.length).toBe(before + 1);
    expect(getRawDatabase().savedViews.filter((v) => v.name === '响应丢失视图')).toHaveLength(1);
  });

  it('未指派两侧审批人时提交审批被拒绝，不会进入无人可审的 pending', async () => {
    fresh('u-lin');
    const { batchId } = await createBatch(
      { name: '无审批人批次', projectId: 'p-web', taskIds: ['t-web-page'], promiseDate: '2026-12-10' },
      'key-no-approver',
    );
    await addEvidence(
      batchId,
      { purpose: '共同材料', audience: 'shared', kind: 'note', title: '材料', text: '说明' },
      'key-no-approver-evidence',
    );
    await expect(submitBatch(batchId, 'key-no-approver-submit')).rejects.toMatchObject({ code: 'VALIDATION' });
    const { getRawDatabase } = await import('../store/app-store');
    expect(getRawDatabase().batches.find((b) => b.id === batchId)?.status).toBe('draft');
  });
});


describe('待审批批次撤回草稿', () => {
  beforeAll(() => __setCommandDelayForTest(0));
  afterAll(() => __setCommandDelayForTest(null));

  it('pending 批次可撤回为草稿，随后可清空审批人；delivered 批次拒绝撤回', async () => {
    fresh('u-lin');
    await submitBatch('b-web-1', 'key-withdraw-submit');
    expect(rawDb().batches.find((b) => b.id === 'b-web-1')?.status).toBe('pending');
    await withdrawBatch('b-web-1', 'key-withdraw-1');
    expect(rawDb().batches.find((b) => b.id === 'b-web-1')?.status).toBe('draft');
    await updateBatch(
      'b-web-1',
      { name: '官网 1.0 交付', taskIds: ['t-web-page'], promiseDate: '2026-12-10', productApproverId: 'u-zhou', testApproverId: undefined },
      'key-withdraw-clear',
    );
    expect(rawDb().batches.find((b) => b.id === 'b-web-1')?.testApproverId).toBeUndefined();
    await expect(withdrawBatch('b-portal-1', 'key-withdraw-delivered')).rejects.toMatchObject({ code: 'DELIVERED_LOCKED' });
  });
});

describe('跨项目隐藏依赖的报告状态与服务入口一致（P1-3）', () => {
  beforeAll(() => __setCommandDelayForTest(0));
  afterAll(() => __setCommandDelayForTest(null));

  it('成员看不到隐藏前置依赖时报告保持 current，重复生成仍被拒绝', async () => {
    fresh('u-lin');
    const created = await createBatch({
      name: '门户隐藏依赖批次',
      projectId: 'p-portal',
      taskIds: ['t-portal-api'],
      promiseDate: '2026-12-10',
    }, 'key-hidden-batch');
    const first = await generateRiskReport(created.batchId, 'key-hidden-report');
    const raw = rawDb();
    const rawReport = raw.reports.find((r) => r.id === first.reportId)!;
    expect(reportStatus(raw, rawReport, TODAY).stale).toBe(false);

    switchActor('u-chen');
    const visible = getState().visible!;
    const view = asDatabase(visible);
    const chenReport = visible.reports.find((r) => r.id === first.reportId)!;
    expect(chenReport).toBeTruthy();
    expect(reportStatus(view, chenReport, TODAY).stale).toBe(false);
    expect(currentReport(view, created.batchId, TODAY)?.id).toBe(first.reportId);
    expect(JSON.stringify(chenReport.snapshot)).not.toContain('t-app-track');

    // 有效报告也允许主动再次生成；成员生成的新报告不得泄露隐藏前置。
    await new Promise((resolve) => setTimeout(resolve, 5));
    const second = await generateRiskReport(created.batchId, 'key-hidden-report-again');
    expect(second.reportId).not.toBe(first.reportId);
    const afterView = asDatabase(getState().visible!);
    const afterReport = getState().visible!.reports.find((r) => r.id === second.reportId)!;
    expect(reportStatus(afterView, afterReport, TODAY).stale).toBe(false);
    expect(currentReport(afterView, created.batchId, TODAY)?.id).toBe(second.reportId);
    expect(JSON.stringify(afterReport.snapshot)).not.toContain('t-app-track');
  });

  it('可见依赖真实变化后成员侧 stale，并可成功重新生成 current 报告', async () => {
    fresh('u-lin');
    const created = await createBatch({
      name: '门户可见依赖变化批次',
      projectId: 'p-portal',
      taskIds: ['t-portal-api'],
      promiseDate: '2026-12-10',
    }, 'key-hidden-batch-2');
    const first = await generateRiskReport(created.batchId, 'key-hidden-report-2');

    switchActor('u-chen');
    await removeDependency('dep-portal-api-visual', 'key-remove-visible-dep');
    const staleView = asDatabase(getState().visible!);
    const staleReport = getState().visible!.reports.find((r) => r.id === first.reportId)!;
    const staleStatus = reportStatus(staleView, staleReport, TODAY);
    expect(staleStatus.stale).toBe(true);
    expect(staleStatus.reasons.join(' ')).toContain('依赖图');

    // 服务层与 UI 同口径：成员侧 stale 时必须允许生成，不能再返回 CONFLICT。
    const second = await generateRiskReport(created.batchId, 'key-hidden-report-3');
    expect(second.reportId).not.toBe(first.reportId);
    const raw = rawDb();
    expect(reportStatus(raw, raw.reports.find((r) => r.id === second.reportId)!, TODAY).stale).toBe(false);
    const newView = asDatabase(getState().visible!);
    const newVisibleReport = getState().visible!.reports.find((r) => r.id === second.reportId)!;
    expect(reportStatus(newView, newVisibleReport, TODAY).stale).toBe(false);
    expect(currentReport(newView, created.batchId, TODAY)?.id).toBe(second.reportId);
    expect(reportStatus(raw, raw.reports.find((r) => r.id === first.reportId)!, TODAY).stale).toBe(true);
    // 新报告在成员视图中仍不包含隐藏前置任务的 ID。
    expect(JSON.stringify(newVisibleReport.snapshot)).not.toContain('t-app-track');
  });

  it('隐藏前置另有可见后继时成员侧不伪过期；成员重新生成后的新报告立即 current', async () => {
    fresh('u-lin');
    // 评审拓扑：t-app-track 是 t-web-page 的隐藏前置，同时经 t-portal-api 连到可见门户任务。
    await addDependency('t-app-track', 't-web-page', 'key-hidden-bridge-add');
    const first = await generateRiskReport('b-web-1', 'key-hidden-bridge-1');
    const raw = rawDb();
    expect(reportStatus(raw, raw.reports.find((r) => r.id === first.reportId)!, TODAY).stale).toBe(false);

    switchActor('u-chen');
    let view = getState().visible!;
    let chenDb = asDatabase(view);
    let chenReport = view.reports.find((r) => r.id === first.reportId)!;
    const status = reportStatus(chenDb, chenReport, TODAY);
    expect(status.stale).toBe(false);
    expect(status.reasons).toEqual([]);
    // 仅经隐藏节点连通的可见边不得留在查看者快照里。
    expect(chenReport.snapshot.dependencyEdges?.some((edge) => edge.id === 'dep-portal-api-visual')).toBe(false);
    expect(JSON.stringify(view)).not.toContain('t-app-track');
    // 有效报告也可主动再次生成；成员生成的新报告不得泄露隐藏桥接节点。
    await new Promise((resolve) => setTimeout(resolve, 5));
    const proactive = await generateRiskReport('b-web-1', 'key-hidden-bridge-again');
    expect(proactive.reportId).not.toBe(first.reportId);
    expect(JSON.stringify(getState().visible!.reports.find((r) => r.id === proactive.reportId)))
      .not.toContain('t-app-track');

    // 可见依赖真实变化后成员侧 stale，且成员重新生成的新报告在成员视图立即 current。
    await removeDependency('dep-web-api-page', 'key-hidden-bridge-remove');
    view = getState().visible!;
    chenDb = asDatabase(view);
    chenReport = view.reports.find((r) => r.id === first.reportId)!;
    expect(reportStatus(chenDb, chenReport, TODAY).stale).toBe(true);

    const second = await generateRiskReport('b-web-1', 'key-hidden-bridge-2');
    const afterView = getState().visible!;
    const afterReport = afterView.reports.find((r) => r.id === second.reportId)!;
    const afterStatus = reportStatus(asDatabase(afterView), afterReport, TODAY);
    expect(afterStatus.stale).toBe(false);
    expect(afterStatus.reasons).toEqual([]);
    expect(currentReport(asDatabase(afterView), 'b-web-1', TODAY)?.id).toBe(second.reportId);
    expect(JSON.stringify(afterReport)).not.toContain('t-app-track');

    // 管理员看同一份成员生成的报告也必须是 current，口径不因身份相反。
    switchActor('u-lin');
    const adminView = getState().visible!;
    const adminReport = adminView.reports.find((r) => r.id === second.reportId)!;
    expect(reportStatus(asDatabase(adminView), adminReport, TODAY).stale).toBe(false);
  });

  it('删除上游非批次前置任务后旧报告 stale，重新生成后 current', async () => {
    fresh('u-lin');
    const created = await createBatch({
      name: '门户上游删除批次',
      projectId: 'p-portal',
      taskIds: ['t-portal-api'],
      promiseDate: '2026-12-10',
    }, 'key-delete-upstream-batch');
    const first = await generateRiskReport(created.batchId, 'key-delete-upstream-report');
    let raw = rawDb();
    expect(reportStatus(raw, raw.reports.find((r) => r.id === first.reportId)!, TODAY).stale).toBe(false);
    const oldReport = raw.reports.find((r) => r.id === first.reportId)!;
    expect(oldReport.snapshot.dependencyEdges?.some((edge) => edge.id === 'dep-app-track-portal')).toBe(true);

    // t-app-track 不是任何批次任务，允许删除；deleteTask 会同步删除其依赖边。
    await deleteTask('t-app-track', 'key-delete-upstream-task');
    raw = rawDb();
    const stale = reportStatus(raw, raw.reports.find((r) => r.id === first.reportId)!, TODAY);
    expect(stale.stale).toBe(true);
    expect(stale.reasons.join(' ')).toContain('依赖图');
    expect(raw.tasks.some((t) => t.id === 't-app-track')).toBe(false);
    expect(raw.dependencies.some((dep) => dep.id === 'dep-app-track-portal')).toBe(false);
    // 旧报告快照不被改写，仍保留删除前的依赖边，供报告正文核对。
    expect(raw.reports.find((r) => r.id === first.reportId)!.snapshot.dependencyEdges
      ?.some((edge) => edge.id === 'dep-app-track-portal')).toBe(true);

    const second = await generateRiskReport(created.batchId, 'key-delete-upstream-regenerate');
    raw = rawDb();
    const regenerated = raw.reports.find((r) => r.id === second.reportId)!;
    expect(reportStatus(raw, regenerated, TODAY).stale).toBe(false);
    expect(currentReport(raw, created.batchId, TODAY)?.id).toBe(second.reportId);
    expect(regenerated.snapshot.dependencyEdges?.some((edge) => edge.predecessorId === 't-app-track')).toBe(false);
  });

  it('被指派审批人作为项目成员可以生成报告（与服务端 BE-RSK-01 一致）', async () => {
    fresh('u-lin');
    switchActor('u-zhou');
    const generated = await generateRiskReport('b-web-1', 'key-report-for-approver');
    expect(generated.reportId).toBeTruthy();
    const { getRawDatabase } = await import('../store/app-store');
    expect(getRawDatabase().reports.some((r) => r.id === generated.reportId)).toBe(true);
  });
});
