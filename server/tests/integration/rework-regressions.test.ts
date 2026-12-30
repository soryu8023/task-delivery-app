import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createClock } from '../../src/domain/clock.js';
import { resetDatabase } from '../../src/db/seed.js';
import { FileStorage } from '../../src/storage/files.js';
import { Client, createTestApp, unique, type TestApp } from '../helpers/app.js';

let ctx: TestApp;
let lin: Client;
let boot: any;
let projectA: any;
let listA: string;

function today(): string {
  return '2026-12-02';
}

async function createTask(client: Client, input: Record<string, unknown>, key = unique('task')) {
  const res = await client.json<any>({ method: 'POST', url: '/api/v1/tasks', payload: input, idempotencyKey: key });
  expect(res.status).toBe(201);
  return res.body;
}

async function addMember(owner: Client, projectId: string, userId: string, roles: string[] = ['member']) {
  const res = await owner.json<any>({
    method: 'POST',
    url: `/api/v1/projects/${projectId}/members`,
    payload: { userId, roles },
    idempotencyKey: unique('member'),
  });
  expect(res.status).toBe(201);
}

beforeEach(async () => {
  ctx = await createTestApp();
  lin = new Client(ctx.app);
  await lin.login('lin');
  boot = (await lin.json({ method: 'GET', url: '/api/v1/bootstrap' })).body;
  projectA = boot.projects.find((p: any) => p.name === '官网改版');
  listA = boot.lists.find((l: any) => l.scope === 'project' && l.projectId === projectA.id).id;
});

afterEach(async () => {
  await ctx.close();
});

describe('返工回归：任务生命周期与批次范围', () => {
  it('R-BE-01 重复任务改期后下一期按编辑后的本期截止日计算', async () => {
    const task = await createTask(lin, {
      title: '改期重复任务',
      listId: boot.lists.find((l: any) => l.isInbox).id,
      dueDate: '2026-12-02',
      recurrence: 'daily',
    });
    const patched = await lin.json<any>({
      method: 'PATCH',
      url: `/api/v1/tasks/${task.id}`,
      payload: { dueDate: '2026-12-05', version: task.version },
      idempotencyKey: unique('patch'),
    });
    expect(patched.status).toBe(200);
    expect(patched.body.dueDate).toBe('2026-12-05');
    expect(patched.body.periodDueDate).toBe('2026-12-05');

    const completed = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/tasks/${task.id}/complete`,
      payload: {},
      idempotencyKey: unique('complete'),
    });
    expect(completed.status).toBe(200);
    expect(completed.body.generatedPeriodDueDate).toBe('2026-12-06');
    const generated = await ctx.db.one<{ period_due_date: string }>(
      ctx.db.client,
      'SELECT period_due_date FROM tasks WHERE id=?',
      [completed.body.generatedTaskId],
    );
    expect(generated!.period_due_date).toBe('2026-12-06');
  });

  it('R-BE-02 归档任务不能批量移动，归属与清单快照不变', async () => {
    const task = await createTask(lin, { title: '归档后锁定', listId: boot.lists.find((l: any) => l.isInbox).id });
    await lin.json({ method: 'POST', url: `/api/v1/tasks/${task.id}/complete`, payload: {}, idempotencyKey: unique('done') });
    const archived = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/tasks/${task.id}/archive`,
      payload: {},
      idempotencyKey: unique('archive'),
    });
    expect(archived.status).toBe(200);
    expect(archived.body.status).toBe('archived');

    const moved = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks/move',
      payload: { taskIds: [task.id], targetListId: listA },
      idempotencyKey: unique('move'),
    });
    expect(moved.status).toBe(409);
    expect(moved.body.error.code).toBe('BATCH_TASK_LOCKED');
    const row = await ctx.db.one<Record<string, any>>(ctx.db.client, 'SELECT * FROM tasks WHERE id=?', [task.id]);
    expect(row!.status).toBe('archived');
    expect(row!.project_id).toBeNull();
    expect(row!.list_name_snapshot).toBe('收件箱');
  });

  it('R-BE-03 批次详情/报告/兼容 DTO 只使用 active 关联，历史关联单独返回', async () => {
    const task = await createTask(lin, { title: '批次历史任务', listId: listA, dueDate: '2026-11-28' });
    const batch = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/batches',
      payload: { projectId: projectA.id, name: '移除任务批次', taskIds: [task.id] },
      idempotencyKey: unique('batch'),
    });
    expect(batch.status).toBe(201);
    const batchId = batch.body.id;

    const removed = await lin.json<any>({
      method: 'PATCH',
      url: `/api/v1/batches/${batchId}`,
      payload: { taskIds: [] },
      idempotencyKey: unique('batch-update'),
    });
    expect(removed.status).toBe(200);
    expect(removed.body.tasks).toEqual([]);
    const detail = await lin.json<any>({ method: 'GET', url: `/api/v1/batches/${batchId}` });
    expect(detail.body.tasks).toEqual([]);
    expect(detail.body.historicalTasks.map((t: any) => t.id)).toContain(task.id);

    const compat = await lin.json<any>({ method: 'GET', url: '/api/v1/compat/database' });
    const compatBatch = compat.body.batches.find((b: any) => b.id === batchId);
    expect(compatBatch.taskIds).toEqual([]);

    // 报告计算同样只认 active=1：解除关联后，已移除任务不再进入实时风险摘要。
    const overdue = await createTask(lin, { title: '已移除的逾期任务', listId: listA, dueDate: '2026-11-28' });
    const zhaoId = boot.users.find((u: any) => u.username === 'zhao').id;
    const qianId = boot.users.find((u: any) => u.username === 'qian').id;
    const reportBatch = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/batches',
      payload: {
        projectId: projectA.id,
        name: '报告范围批次',
        taskIds: [overdue.id],
        productApproverId: zhaoId,
        testApproverId: qianId,
      },
      idempotencyKey: unique('report-batch'),
    });
    const candidate = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${reportBatch.body.id}/candidates`,
      payload: { label: 'v1' },
      idempotencyKey: unique('report-candidate'),
    });
    await lin.json({
      method: 'POST',
      url: `/api/v1/batches/${reportBatch.body.id}/current-candidate`,
      payload: { candidateId: candidate.body.id },
      idempotencyKey: unique('report-current'),
    });
    const before = await lin.json<any>({ method: 'GET', url: `/api/v1/batches/${reportBatch.body.id}/risk-summary` });
    expect(before.body.risks.some((r: any) => r.affectedTaskId === overdue.id)).toBe(true);
    await ctx.db.run(
      ctx.db.client,
      'UPDATE task_batch_links SET active=0, unlinked_at=? WHERE batch_id=? AND task_id=?',
      ['2026-12-02T04:00:00.000Z', reportBatch.body.id, overdue.id],
    );
    const after = await lin.json<any>({ method: 'GET', url: `/api/v1/batches/${reportBatch.body.id}/risk-summary` });
    expect(after.body.risks.some((r: any) => r.affectedTaskId === overdue.id)).toBe(false);
  });
});

describe('返工回归：归档清单、跨项目脱敏与工时', () => {
  it('R-BE-04 删除含归档任务的清单后，兼容投影仍返回任务与已删除清单占位', async () => {
    const list = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/lists',
      payload: { name: '返工临时清单', scope: 'personal' },
      idempotencyKey: unique('list'),
    });
    const task = await createTask(lin, { title: '归档保留任务', listId: list.body.id });
    await lin.json({ method: 'POST', url: `/api/v1/tasks/${task.id}/complete`, payload: {}, idempotencyKey: unique('done') });
    await lin.json({ method: 'POST', url: `/api/v1/tasks/${task.id}/archive`, payload: {}, idempotencyKey: unique('archive') });
    const deleted = await lin.json<any>({
      method: 'DELETE',
      url: `/api/v1/lists/${list.body.id}`,
      payload: {},
      idempotencyKey: unique('list-delete'),
    });
    expect(deleted.status).toBe(200);

    const compat = await lin.json<any>({ method: 'GET', url: '/api/v1/compat/database' });
    const mapped = compat.body.tasks.find((t: any) => t.id === task.id);
    expect(mapped).toBeTruthy();
    expect(mapped.listId).toBe(list.body.id);
    expect(mapped.listName).toBe('返工临时清单');
    expect(mapped.listDeleted).toBe(true);
    const listRow = compat.body.lists.find((l: any) => l.id === list.body.id);
    expect(listRow.deleted).toBe(true);
  });

  it('R-BE-05 跨项目依赖隐藏端不返回来源 ID，可见端传播延期并进入报告风险', async () => {
    const zhao = new Client(ctx.app);
    await zhao.login('zhao');
    const qian = new Client(ctx.app);
    await qian.login('qian');
    const zhaoId = boot.users.find((u: any) => u.username === 'zhao').id;
    const linId = boot.user.id;

    const projectC = await zhao.json<any>({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { name: '隐藏来源项目', dailyHoursPerMember: 8 },
      idempotencyKey: unique('project-c'),
    });
    expect(projectC.status).toBe(201);
    await addMember(zhao, projectC.body.id, linId, ['member']);
    const listsC = await zhao.json<any>({ method: 'GET', url: '/api/v1/lists' });
    const listC = listsC.body.items.find((l: any) => l.projectId === projectC.body.id).id;

    const pred = await createTask(zhao, {
      title: '隐藏前置任务',
      listId: listC,
      assigneeId: zhaoId,
      dueDate: '2026-11-29',
      estimateHours: 1,
    });
    const succ = await createTask(lin, {
      title: '可见后继任务',
      listId: listA,
      dueDate: '2026-12-05',
      estimateHours: 1,
    });
    const dep = await zhao.json<any>({
      method: 'POST',
      url: `/api/v1/projects/${projectC.body.id}/dependencies`,
      payload: { predecessorId: pred.id, successorId: succ.id },
      idempotencyKey: unique('dep'),
    });
    expect(dep.status).toBe(201);

    const removed = await zhao.json<any>({
      method: 'DELETE',
      url: `/api/v1/projects/${projectC.body.id}/members/${linId}`,
      payload: {},
      idempotencyKey: unique('member-remove'),
    });
    expect(removed.status).toBe(200);

    const detail = await lin.json<any>({ method: 'GET', url: `/api/v1/projects/${projectA.id}` });
    const edge = detail.body.dependencies.find((d: any) => d.id === dep.body.id);
    expect(edge.hidden).toBe(true);
    expect(edge.crossProject).toBe(true);
    expect(edge.predecessorId).toBeUndefined();
    expect(edge.text).toContain('存在跨项目依赖');
    const detailJson = JSON.stringify(detail.body);
    expect(detailJson).not.toContain(pred.id);
    expect(detailJson).not.toContain('隐藏前置任务');
    expect(detailJson).not.toContain('2026-11-29');

    const impact = await lin.json<any>({ method: 'GET', url: `/api/v1/projects/${projectA.id}/delay-impact` });
    const node = impact.body.nodes.find((n: any) => n.id === succ.id);
    expect(node.delayDays).toBe(3);
    expect(node.projectedDate).toBe('2026-12-08');
    expect(JSON.stringify(impact.body)).not.toContain(pred.id);

    const zhaoUserId = boot.users.find((u: any) => u.username === 'zhao').id;
    const qianUserId = boot.users.find((u: any) => u.username === 'qian').id;
    const batch = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/batches',
      payload: {
        projectId: projectA.id,
        name: '跨项目依赖报告',
        taskIds: [succ.id],
        productApproverId: zhaoUserId,
        testApproverId: qianUserId,
      },
      idempotencyKey: unique('batch-dep'),
    });
    const candidate = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batch.body.id}/candidates`,
      payload: { label: 'v1' },
      idempotencyKey: unique('candidate'),
    });
    await lin.json({
      method: 'POST',
      url: `/api/v1/batches/${batch.body.id}/current-candidate`,
      payload: { candidateId: candidate.body.id },
      idempotencyKey: unique('candidate-current'),
    });
    const report = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batch.body.id}/reports`,
      payload: {},
      idempotencyKey: unique('report'),
    });
    expect(report.status).toBe(201);
    const reportDetail = await lin.json<any>({ method: 'GET', url: `/api/v1/reports/${report.body.reportId}` });
    const dependencyRisk = reportDetail.body.items.find((item: any) => item.category === 'dependency');
    expect(dependencyRisk).toBeTruthy();
    expect(dependencyRisk.reason).toContain('存在跨项目依赖');

    // 读取侧：qian 只是项目 A 成员，不属于项目 C。实时摘要、qian 生成的报告、
    // lin 生成的报告（由 qian 读取）以及兼容读模型都不得出现 C 的任务 ID/标题/日期/项目名。
    const assertNoHiddenSource = (label: string, payload: unknown, checkDate = true) => {
      const text = JSON.stringify(payload);
      expect(text, `${label} 不应包含隐藏前置任务 ID`).not.toContain(pred.id);
      expect(text, `${label} 不应包含隐藏前置任务标题`).not.toContain('隐藏前置任务');
      if (checkDate) expect(text, `${label} 不应包含隐藏前置任务日期`).not.toContain('2026-11-29');
      expect(text, `${label} 不应包含隐藏项目名`).not.toContain('隐藏来源项目');
    };

    const summary = await qian.json<any>({
      method: 'GET',
      url: `/api/v1/batches/${batch.body.id}/risk-summary`,
    });
    expect(summary.status).toBe(200);
    assertNoHiddenSource('risk-summary', summary.body);
    const summaryDependency = summary.body.risks.find((item: any) => item.category === 'dependency');
    expect(summaryDependency.reason).toContain('存在跨项目依赖');
    const summaryDelay = summary.body.risks.find((item: any) => item.category === 'task_delay' && item.affectedTaskId === succ.id);
    expect(summaryDelay).toBeTruthy();
    expect(summaryDelay.path).toEqual([]);

    const qianReport = await qian.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batch.body.id}/reports`,
      payload: {},
      idempotencyKey: unique('report-qian'),
    });
    expect(qianReport.status).toBe(201);
    const qianReportView = await qian.json<any>({ method: 'GET', url: `/api/v1/reports/${qianReport.body.reportId}` });
    assertNoHiddenSource('qian 生成的报告', qianReportView.body);
    expect(qianReportView.body.items.find((item: any) => item.category === 'dependency').reason).toContain('存在跨项目依赖');

    const readLinReport = await qian.json<any>({ method: 'GET', url: `/api/v1/reports/${report.body.reportId}` });
    expect(readLinReport.status).toBe(200);
    assertNoHiddenSource('qian 读取 lin 的报告', readLinReport.body);
    expect(readLinReport.body.items.find((item: any) => item.category === 'dependency').reason).toContain('存在跨项目依赖');
    const readLinDelay = readLinReport.body.items.find((item: any) => item.category === 'task_delay' && item.affectedTask?.id === succ.id);
    expect(readLinDelay).toBeTruthy();
    expect(readLinDelay.path).toEqual([]);

    // 关键读取侧场景：lin 在项目 C 内生成报告（快照含 C 的标题/路径），
    // qian 只属于 A，读取同一报告时必须二次投影。先证明快照里确实有隐藏信息，
    // 再断言 API 响应已裁剪，避免“生成侧已脱敏”掩盖读取侧缺失。
    await addMember(zhao, projectC.body.id, linId, ['member']);
    const visibleReport = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batch.body.id}/reports`,
      payload: {},
      idempotencyKey: unique('report-lin-visible'),
    });
    expect(visibleReport.status).toBe(201);
    const storedItems = await ctx.db.all<Record<string, any>>(
      ctx.db.client,
      'SELECT reason, path_json FROM risk_items WHERE report_id=?',
      [visibleReport.body.reportId],
    );
    expect(storedItems.some((item) => String(item.reason).includes('隐藏前置任务'))).toBe(true);
    expect(storedItems.some((item) => String(item.path_json).includes(pred.id))).toBe(true);

    const qianReadVisibleReport = await qian.json<any>({
      method: 'GET',
      url: `/api/v1/reports/${visibleReport.body.reportId}`,
    });
    expect(qianReadVisibleReport.status).toBe(200);
    assertNoHiddenSource('qian 读取跨项目可见者生成的报告', qianReadVisibleReport.body);
    expect(qianReadVisibleReport.body.items.find((item: any) => item.category === 'dependency').reason).toContain(
      '存在跨项目依赖',
    );
    const visibleDelay = qianReadVisibleReport.body.items.find(
      (item: any) => item.category === 'task_delay' && item.affectedTask?.id === succ.id,
    );
    expect(visibleDelay).toBeTruthy();
    expect(visibleDelay.path).toEqual([]);

    const compat = await qian.json<any>({ method: 'GET', url: '/api/v1/compat/database' });
    expect(compat.status).toBe(200);
    // 兼容读模型会返回可见项目内其他任务的日期，日期断言只针对报告正文。
    assertNoHiddenSource('compat database', compat.body, false);
    const compatReport = compat.body.reports.find((r: any) => r.id === report.body.reportId);
    expect(compatReport).toBeTruthy();
    assertNoHiddenSource('compat report', compatReport);
    expect(compatReport.content.reasons.some((r: any) => r.detail.includes('存在跨项目依赖'))).toBe(true);
    expect(compatReport.content.sources.every((s: any) => !s.label.includes('隐藏前置任务'))).toBe(true);
  });

  it('R-BE-05b 已交付批次的历史关联仍锁定任务：不能移到个人清单或其他项目', async () => {
    const zhao = new Client(ctx.app);
    await zhao.login('zhao');
    const qian = new Client(ctx.app);
    await qian.login('qian');
    const zhaoId = boot.users.find((u: any) => u.username === 'zhao').id;
    const qianId = boot.users.find((u: any) => u.username === 'qian').id;

    const task = await createTask(lin, {
      title: '已交付批次锁定任务',
      listId: listA,
      dueDate: '2026-12-02',
      estimateHours: 1,
    });
    const batch = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/batches',
      payload: {
        projectId: projectA.id,
        name: '已交付锁定批次',
        taskIds: [task.id],
        productApproverId: zhaoId,
        testApproverId: qianId,
      },
      idempotencyKey: unique('batch-delivered'),
    });
    expect(batch.status).toBe(201);
    const candidate = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batch.body.id}/candidates`,
      payload: { label: 'v1' },
      idempotencyKey: unique('cand-delivered'),
    });
    const switched = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batch.body.id}/current-candidate`,
      payload: { candidateId: candidate.body.id },
      idempotencyKey: unique('switch-delivered'),
    });
    expect(switched.body.status).toBe('approving');
    expect(
      (
        await zhao.json<any>({
          method: 'POST',
          url: `/api/v1/batches/${batch.body.id}/approvals`,
          payload: { side: 'product', decision: 'approved', comment: '产品通过' },
          idempotencyKey: unique('approve-product-delivered'),
        })
      ).status,
    ).toBe(201);
    expect(
      (
        await qian.json<any>({
          method: 'POST',
          url: `/api/v1/batches/${batch.body.id}/approvals`,
          payload: { side: 'test', decision: 'approved', comment: '测试通过' },
          idempotencyKey: unique('approve-test-delivered'),
        })
      ).status,
    ).toBe(201);
    const confirmed = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batch.body.id}/confirm`,
      payload: {},
      idempotencyKey: unique('confirm-delivered'),
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.status).toBe('delivered');
    // 交付确认会把活动关联置为历史关联；F-10 要求任意未取消批次（含已交付）都占锁。
    const link = await ctx.db.one<Record<string, any>>(ctx.db.client, 'SELECT * FROM task_batch_links WHERE task_id=?', [task.id]);
    expect(link!.active).toBe(0);

    const inboxId = boot.lists.find((l: any) => l.isInbox).id;
    const toPersonal = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks/move',
      payload: { taskIds: [task.id], targetListId: inboxId },
      idempotencyKey: unique('move-delivered-personal'),
    });
    expect(toPersonal.status).toBe(409);
    expect(toPersonal.body.error.code).toBe('BATCH_TASK_LOCKED');
    expect(JSON.stringify(toPersonal.body)).toContain('个人清单');

    const lists = await lin.json<any>({ method: 'GET', url: '/api/v1/lists' });
    const projectB = boot.projects.find((p: any) => p.name === '移动端上线');
    const listB = lists.body.items.find((l: any) => l.scope === 'project' && l.projectId === projectB.id);
    const toOtherProject = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks/move',
      payload: { taskIds: [task.id], targetListId: listB.id },
      idempotencyKey: unique('move-delivered-project'),
    });
    expect(toOtherProject.status).toBe(409);
    expect(toOtherProject.body.error.code).toBe('BATCH_TASK_LOCKED');
    expect(JSON.stringify(toOtherProject.body)).toContain('其他项目');

    const after = await ctx.db.one<Record<string, any>>(ctx.db.client, 'SELECT * FROM tasks WHERE id=?', [task.id]);
    expect(after!.project_id).toBe(projectA.id);
    expect(after!.list_id).toBe(listA);
  });

  it('R-BE-06 工时返回隐藏项目计数与固定文案，不泄露隐藏项目明细', async () => {
    const zhao = new Client(ctx.app);
    await zhao.login('zhao');
    const qianId = boot.users.find((u: any) => u.username === 'qian').id;

    const projectC = await zhao.json<any>({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { name: '隐藏工时项目', dailyHoursPerMember: 8 },
      idempotencyKey: unique('project-c'),
    });
    await addMember(zhao, projectC.body.id, qianId, ['member']);
    const listsC = await zhao.json<any>({ method: 'GET', url: '/api/v1/lists' });
    const listC = listsC.body.items.find((l: any) => l.projectId === projectC.body.id).id;

    await createTask(zhao, { title: '隐藏项目 4h', listId: listC, assigneeId: qianId, dueDate: today(), estimateHours: 4 });
    await createTask(lin, { title: '可见项目 5h', listId: listA, assigneeId: qianId, dueDate: today(), estimateHours: 5 });

    const workload = await lin.json<any>({
      method: 'GET',
      url: `/api/v1/projects/${projectA.id}/workload?assigneeId=${qianId}&date=${today()}`,
    });
    expect(workload.status).toBe(200);
    expect(workload.body.personalHours).toBe(9);
    expect(workload.body.hiddenProjectCount).toBe(1);
    expect(workload.body.note).toContain('另有 1 个项目未展示');
    const body = JSON.stringify(workload.body);
    expect(body).not.toContain('隐藏工时项目');
  });
});

describe('返工回归：CSV、统计与重置可靠性', () => {
  it('R-BE-07 同名清单 CSV 行无效，确认不创建任务', async () => {
    const csv = [
      'title,list,due_date,priority,tags,assignee,estimate_hours,description',
      `同名清单任务,项目待办,2026-12-02,high,,lin,1,说明`,
    ].join('\n');
    const preview = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks/import/preview',
      payload: { csvText: csv },
    });
    expect(preview.status).toBe(200);
    expect(preview.body.validCount).toBe(0);
    expect(preview.body.rows[0].errors.join('；')).toContain('清单重名');

    const confirm = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks/import/confirm',
      payload: { importToken: preview.body.importToken },
      idempotencyKey: unique('csv-confirm'),
    });
    expect(confirm.status).toBe(200);
    expect(confirm.body.imported).toBe(0);
    expect(confirm.body.skipped).toBe(1);
    const rows = await ctx.db.all<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM tasks WHERE title=?', ['同名清单任务']);
    expect(Number(rows[0].c)).toBe(0);
  });

  it('R-BE-08 普通成员 CSV 指派他人预览即无效，确认不写库', async () => {
    const zhao = new Client(ctx.app);
    await zhao.login('zhao');
    const wangId = boot.users.find((u: any) => u.username === 'wang').id;
    const before = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM tasks');
    const csv = [
      'title,list,due_date,priority,tags,assignee,estimate_hours,description',
      `越权指派任务,项目待办,2026-12-02,medium,,wang,1,说明`,
    ].join('\n');
    const preview = await zhao.json<any>({
      method: 'POST',
      url: '/api/v1/tasks/import/preview',
      payload: { csvText: csv },
    });
    expect(preview.status).toBe(200);
    expect(preview.body.validCount).toBe(0);
    expect(preview.body.rows[0].errors.join('；')).toContain('普通成员只能把任务指派给自己');

    const confirm = await zhao.json<any>({
      method: 'POST',
      url: '/api/v1/tasks/import/confirm',
      payload: { importToken: preview.body.importToken },
      idempotencyKey: unique('csv-confirm'),
    });
    expect(confirm.status).toBe(200);
    expect(confirm.body.imported).toBe(0);
    const after = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM tasks');
    expect(Number(after!.c)).toBe(Number(before!.c));
    expect(wangId).toBeTruthy();
  });

  it('R-BE-10 完成统计不能通过 assigneeId 读取他人个人任务', async () => {
    const zhao = new Client(ctx.app);
    await zhao.login('zhao');
    const zhaoId = boot.users.find((u: any) => u.username === 'zhao').id;
    const zhaoInbox = (await zhao.json<any>({ method: 'GET', url: '/api/v1/bootstrap' })).body.lists.find((l: any) => l.isInbox).id;
    const personal = await createTask(zhao, { title: '赵可欣个人任务', listId: zhaoInbox, assigneeId: zhaoId });
    await zhao.json({ method: 'POST', url: `/api/v1/tasks/${personal.id}/complete`, payload: {}, idempotencyKey: unique('done') });

    const denied = await lin.json<any>({ method: 'GET', url: `/api/v1/tasks/stats/completion?assigneeId=${zhaoId}` });
    expect(denied.status).toBe(403);

    const scoped = await lin.json<any>({
      method: 'GET',
      url: `/api/v1/tasks/stats/completion?projectId=${projectA.id}&assigneeId=${zhaoId}`,
    });
    expect(scoped.status).toBe(200);
    expect(scoped.body.taskIds).not.toContain(personal.id);
  });

  it('R-BE-09 重置失败回滚到重置前数据，并恢复外键开关', async () => {
    const before = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM tasks');
    const failingStorage = {
      save: async () => {
        throw new Error('disk full');
      },
      read: async () => Buffer.from(''),
    } as any;
    await expect(resetDatabase(ctx.db, ctx.config, failingStorage)).rejects.toThrow('disk full');
    const after = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM tasks');
    expect(Number(after!.c)).toBe(Number(before!.c));
    const users = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM users');
    expect(Number(users!.c)).toBe(5);
    const fk = await ctx.db.one<{ foreign_keys: number }>(ctx.db.client, 'PRAGMA foreign_keys');
    expect(Number(fk!.foreign_keys)).toBe(1);
  });

  it('R-BE-09 并发重置串行化，最终回到完整种子基线', async () => {
    const storage = new FileStorage(`${ctx.dir}/files`);
    await Promise.all([
      resetDatabase(ctx.db, ctx.config, storage),
      resetDatabase(ctx.db, ctx.config, storage),
    ]);
    const users = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM users');
    expect(Number(users!.c)).toBe(5);
    const projects = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM projects');
    expect(Number(projects!.c)).toBe(2);
    const batches = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM delivery_batches');
    expect(Number(batches!.c)).toBe(1);
  });
});

describe('返工回归：注入时钟覆盖过期与等待', () => {
  it('R-BE-11 注入时钟推进后幂等、CSV、会话与批次等待均按注入时间计算', async () => {
    const clock = createClock('2026-12-02T03:00:00.000Z');
    const appCtx = await createTestApp({}, true, clock);
    try {
      const client = new Client(appCtx.app);
      await client.login('lin');
      const inbox = (await client.json<any>({ method: 'GET', url: '/api/v1/bootstrap' })).body.lists.find((l: any) => l.isInbox).id;
      const created = await client.json<any>({
        method: 'POST',
        url: '/api/v1/tasks',
        payload: { title: '时钟幂等任务', listId: inbox },
        idempotencyKey: 'clock-task',
      });
      expect(created.status).toBe(201);

      const csv = 'title,list,due_date,priority,tags,assignee,estimate_hours,description\n时钟 CSV,收件箱,2026-12-02,medium,,lin,1,说明';
      const preview = await client.json<any>({
        method: 'POST',
        url: '/api/v1/tasks/import/preview',
        payload: { csvText: csv },
      });
      expect(preview.status).toBe(200);
      expect(preview.body.validCount).toBe(1);

      const project = (await client.json<any>({ method: 'GET', url: '/api/v1/bootstrap' })).body.projects.find(
        (p: any) => p.name === '官网改版',
      );
      const batch = await client.json<any>({
        method: 'POST',
        url: '/api/v1/batches',
        payload: { projectId: project.id, name: '等待时钟批次', taskIds: [] },
        idempotencyKey: 'clock-batch',
      });
      expect(batch.status).toBe(201);

      clock.advance(31 * 60_000);
      const expiredCsv = await client.json<any>({
        method: 'POST',
        url: '/api/v1/tasks/import/confirm',
        payload: { importToken: preview.body.importToken },
        idempotencyKey: 'clock-csv-confirm',
      });
      expect(expiredCsv.status).toBe(409);
      expect(expiredCsv.body.error.details.reason).toBe('IMPORT_PREVIEW_EXPIRED');

      clock.advance(2 * 60 * 60_000);
      const batches = await client.json<any>({ method: 'GET', url: '/api/v1/batches' });
      const waiting = batches.body.items.find((b: any) => b.id === batch.body.id).waitingFor;
      expect(waiting.waitedSeconds).toBeGreaterThanOrEqual(2 * 60 * 60);

      clock.advance(31 * 24 * 60 * 60_000);
      // 原会话已超过绝对有效期；重新登录后只验证幂等保留期，避免把 401 误判为幂等结果。
      const renewed = new Client(appCtx.app);
      await renewed.login('lin');
      const expiredIdem = await renewed.json<any>({
        method: 'POST',
        url: '/api/v1/tasks',
        payload: { title: '时钟幂等任务', listId: inbox },
        idempotencyKey: 'clock-task',
      });
      expect(expiredIdem.status).toBe(409);
      expect(expiredIdem.body.error.code).toBe('IDEMPOTENCY_EXPIRED');

      clock.advance(400 * 24 * 60 * 60_000);
      const session = await renewed.json<any>({ method: 'GET', url: '/api/v1/bootstrap' });
      expect(session.status).toBe(401);
    } finally {
      await appCtx.close();
    }
  });
});
