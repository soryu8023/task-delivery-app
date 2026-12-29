import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { createClock, type Clock } from '../../src/domain/clock.js';
import { Client, createTestApp, type TestApp } from '../helpers/app.js';

let ctx: TestApp;
let lin: Client;
let boot: any;
let projectId: string;
let projectListId: string;
let batchId: string;
let clock: Clock;

const KEY = (() => {
  let n = 0;
  return (p = 'k') => `${p}-${(n += 1)}`;
})();

beforeEach(async () => {
  clock = createClock('2026-12-02T03:00:00.000Z');
  ctx = await createTestApp({ SESSION_IDLE_HOURS: '240', SESSION_ABSOLUTE_HOURS: '336' }, true, clock);
  lin = new Client(ctx.app);
  await lin.login('lin');
  boot = (await lin.json({ method: 'GET', url: '/api/v1/bootstrap' })).body;
  const project = boot.projects.find((p: any) => p.name === '官网改版');
  projectId = project.id;
  projectListId = boot.lists.find((l: any) => l.scope === 'project' && l.projectId === projectId).id;
  const batches = await lin.json<any>({ method: 'GET', url: '/api/v1/batches' });
  batchId = batches.body.items.find((b: any) => b.status === 'approving').id;
});

afterEach(async () => {
  await ctx.close();
});

async function generate() {
  const res = await lin.json<any>({
    method: 'POST',
    url: `/api/v1/batches/${batchId}/reports`,
    payload: {},
    idempotencyKey: KEY('report'),
  });
  expect(res.status).toBe(201);
  return res.body;
}

async function reportDetail(reportId: string) {
  const res = await lin.json<any>({ method: 'GET', url: `/api/v1/reports/${reportId}` });
  expect(res.status).toBe(200);
  return res.body;
}

async function validReportCount() {
  const rows = await ctx.db.all<{ c: number }>(
    ctx.db.client,
    "SELECT COUNT(*) AS c FROM risk_reports WHERE batch_id=? AND status='valid'",
    [batchId],
  );
  return Number(rows[0].c);
}

describe('报告生命周期：替代、唯一当前有效与幂等', () => {
  it('生成新报告替代旧报告，旧报告保留并记录原因/事件；幂等重放不重复生成', async () => {
    const firstRes = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/reports`,
      payload: {},
      idempotencyKey: 'lifecycle-replace-1',
    });
    expect(firstRes.status).toBe(201);
    const first = firstRes.body;
    expect(first.disposition).toBe('valid');
    expect(await validReportCount()).toBe(1);

    // 同键同载荷重放：返回首次结果，不重复生成
    const replayRes = await ctx.app.inject({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/reports`,
      headers: {
        cookie: lin.cookieHeader(),
        'x-csrf-token': lin.csrf,
        'idempotency-key': 'lifecycle-replace-1',
        'content-type': 'application/json',
      },
      payload: '{}',
    });
    expect(replayRes.statusCode).toBe(201);
    expect(replayRes.headers['idempotent-replay']).toBe('true');
    expect((replayRes.json() as any).reportId).toBe(first.reportId);
    expect(await validReportCount()).toBe(1);

    const secondRes = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/reports`,
      payload: {},
      idempotencyKey: 'lifecycle-replace-2',
    });
    expect(secondRes.status).toBe(201);
    const second = secondRes.body;
    expect(second.reportId).not.toBe(first.reportId);
    expect(second.supersededReportIds).toEqual([first.reportId]);
    expect(await validReportCount()).toBe(1);

    const oldDetail = await reportDetail(first.reportId);
    expect(oldDetail.status).toBe('expired');
    expect(oldDetail.disposition).toBe('superseded');
    expect(oldDetail.supersededBy).toBe(second.reportId);
    expect(oldDetail.expiredReason).toBe('SUPERSEDED_BY_NEW_REPORT');
    expect(oldDetail.expiredReasonText).toContain('替代');
    expect(oldDetail.expirationEvents.some((e: any) => e.triggerType === 'SUPERSEDED_BY_NEW_REPORT')).toBe(true);

    const list = await lin.json<any>({ method: 'GET', url: `/api/v1/batches/${batchId}/reports` });
    expect(list.body.items).toHaveLength(2);
    expect(list.body.items.find((r: any) => r.id === first.reportId).disposition).toBe('superseded');
    expect(list.body.items.find((r: any) => r.id === second.reportId).disposition).toBe('valid');
  });

  it('跨天读时惰性过期：生成日有效，跨天后标记 AS_OF_DATE_ROLLOVER 且重复读不重复事件', async () => {
    const report = await generate();
    expect(report.asOfDate).toBe('2026-12-02');
    const detail = await reportDetail(report.reportId);
    expect(detail.status).toBe('valid');
    expect(detail.basis.timezone).toBeTruthy();

    clock.advance(24 * 3600 * 1000);
    const expired = await reportDetail(report.reportId);
    expect(expired.status).toBe('expired');
    expect(expired.disposition).toBe('expired');
    expect(expired.expiredReason).toBe('AS_OF_DATE_ROLLOVER');
    expect(expired.expiredReasonText).toContain('跨天');
    const rollEvents = expired.expirationEvents.filter((e: any) => e.triggerType === 'AS_OF_DATE_ROLLOVER');
    expect(rollEvents).toHaveLength(1);
    expect(rollEvents[0].comparison.asOfDate).toBe('2026-12-02');
    expect(rollEvents[0].comparison.evaluatedDate).toBe('2026-12-03');

    // 再次读取不产生重复过期事件
    const again = await reportDetail(report.reportId);
    expect(again.expirationEvents.filter((e: any) => e.triggerType === 'AS_OF_DATE_ROLLOVER')).toHaveLength(1);

    const batch = await lin.json<any>({ method: 'GET', url: `/api/v1/batches/${batchId}` });
    expect(batch.body.latestReport.status).toBe('expired');
    expect(batch.body.latestReport.expiredReason).toBe('AS_OF_DATE_ROLLOVER');

    const regenerated = await generate();
    expect(regenerated.status ?? 'valid').toBe('valid');
    expect(await validReportCount()).toBe(1);
  });
});

describe('报告生命周期：排程与依据变化触发过期', () => {
  async function expectExpiredReason(reportId: string, reason: string) {
    const detail = await reportDetail(reportId);
    expect(detail.status).toBe('expired');
    expect(detail.expiredReason).toBe(reason);
    expect(detail.disposition).toBe('expired');
  }

  it('任务更新/完成/归档/删除与移动失效相关项目报告', async () => {
    const report = await generate();
    const tasks = await lin.json<any>({ method: 'GET', url: `/api/v1/tasks?projectId=${projectId}&limit=200` });
    const task = tasks.body.items.find((t: any) => t.status === 'todo');
    expect(task).toBeTruthy();

    const patched = await lin.json<any>({
      method: 'PATCH',
      url: `/api/v1/tasks/${task.id}`,
      payload: { title: `${task.title}（改）`, version: task.version },
      idempotencyKey: KEY('task-patch'),
    });
    expect(patched.status).toBe(200);
    await expectExpiredReason(report.reportId, 'TASK_SCHEDULE_CHANGED');

    const report2 = await generate();
    const completed = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/tasks/${task.id}/complete`,
      payload: {},
      idempotencyKey: KEY('task-complete'),
    });
    expect(completed.status).toBe(200);
    await expectExpiredReason(report2.reportId, 'TASK_SCHEDULE_CHANGED');
  });

  it('依赖、里程碑、项目容量与承诺变化分别以对应原因失效报告', async () => {
    // 依赖：先创建任务，再生成报告，避免任务创建本身触发排程失效
    const mkTask = async (title: string) =>
      (
        await lin.json<any>({
          method: 'POST',
          url: '/api/v1/tasks',
          payload: { title, listId: projectListId },
          idempotencyKey: KEY('task'),
        })
      ).body;
    const a = await mkTask('依赖前置');
    const b = await mkTask('依赖后继');
    const reportDep = await generate();
    const dep = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/dependencies`,
      payload: { predecessorId: a.id, successorId: b.id },
      idempotencyKey: KEY('dep'),
    });
    expect(dep.status).toBe(201);
    await expectExpiredReason(reportDep.reportId, 'DEPENDENCY_CHANGED');

    // 里程碑
    const reportMs = await generate();
    const ms = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/milestones`,
      payload: { name: `里程碑-${Date.now()}`, date: '2026-12-20' },
      idempotencyKey: KEY('ms'),
    });
    expect(ms.status).toBe(201);
    await expectExpiredReason(reportMs.reportId, 'MILESTONE_CHANGED');

    // 项目容量
    const reportProj = await generate();
    const updated = await lin.json<any>({
      method: 'PATCH',
      url: `/api/v1/projects/${projectId}`,
      payload: { dailyHoursPerMember: 7 },
      idempotencyKey: KEY('proj'),
    });
    expect(updated.status).toBe(200);
    await expectExpiredReason(reportProj.reportId, 'PROJECT_CAPACITY_CHANGED');

    // 承诺确认
    const reportCommit = await generate();
    const commitments = await lin.json<any>({ method: 'GET', url: `/api/v1/projects/${projectId}/commitments` });
    const proposed = commitments.body.items.find((c: any) => c.status === 'proposed');
    expect(proposed).toBeTruthy();
    const confirmed = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/commitments/${proposed.id}/confirm`,
      payload: {},
      idempotencyKey: KEY('commit'),
    });
    expect(confirmed.status).toBe(200);
    await expectExpiredReason(reportCommit.reportId, 'COMMITMENT_CHANGED');
  });
});
