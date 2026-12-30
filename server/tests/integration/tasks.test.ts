import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client, createTestApp, type TestApp } from '../helpers/app.js';

let ctx: TestApp;
let lin: Client;
let boot: any;

beforeEach(async () => {
  ctx = await createTestApp();
  lin = new Client(ctx.app);
  await lin.login('lin');
  boot = (await lin.json({ method: 'GET', url: '/api/v1/bootstrap' })).body;
});

afterEach(async () => {
  await ctx.close();
});

const inbox = () => boot.lists.find((l: any) => l.isInbox);
const projectA = () => boot.projects.find((p: any) => p.name === '官网改版');
const projectB = () => boot.projects.find((p: any) => p.name === '移动端上线');

describe('任务、幂等与批量操作', () => {
  it('创建任务：同键同载荷重放同一 ID，同键不同载荷 409，缺键 422', async () => {
    const first = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks',
      payload: { title: '幂等任务', listId: inbox().id, priority: 'high', estimateHours: 1.5 },
      idempotencyKey: 'task-create-1',
    });
    expect(first.status).toBe(201);
    expect(first.body.id).toBeTruthy();

    const replay = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks',
      payload: { title: '幂等任务', listId: inbox().id, priority: 'high', estimateHours: 1.5 },
      idempotencyKey: 'task-create-1',
    });
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(first.body.id);

    const conflict = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks',
      payload: { title: '另一个标题', listId: inbox().id },
      idempotencyKey: 'task-create-1',
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');

    const missing = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks',
      payload: { title: '无幂等键', listId: inbox().id },
    });
    expect(missing.status).toBe(422);
    expect(missing.body.error.details.reason).toBe('IDEMPOTENCY_KEY_REQUIRED');
  });

  it('每日重复任务完成只生成一期，重复完成不重复生成', async () => {
    const created = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks',
      payload: { title: '每日站会', listId: inbox().id, dueDate: '2026-12-02', recurrence: 'daily' },
      idempotencyKey: 'recurring-create-1',
    });
    expect(created.status).toBe(201);
    const taskId = created.body.id;

    const completed = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/tasks/${taskId}/complete`,
      payload: {},
      idempotencyKey: 'recurring-complete-1',
    });
    expect(completed.status).toBe(200);
    expect(completed.body.task.status).toBe('done');
    expect(completed.body.generatedPeriodDueDate).toBe('2026-12-03');
    expect(completed.body.generatedTaskId).toBeTruthy();

    const completedAgain = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/tasks/${taskId}/complete`,
      payload: {},
      idempotencyKey: 'recurring-complete-2',
    });
    expect(completedAgain.status).toBe(200);
    expect(completedAgain.body.generatedTaskId).toBe(completed.body.generatedTaskId);

    const rows = await ctx.db.all<{ c: number }>(
      ctx.db.client,
      'SELECT COUNT(*) AS c FROM tasks WHERE series_id=?',
      [taskId],
    );
    expect(Number(rows[0].c)).toBe(2);
  });

  it('“明天再提醒”只改 remind_after，不改 due_date，今天视图仍按截止日判定', async () => {
    const created = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks',
      payload: { title: '延后提醒任务', listId: inbox().id, dueDate: '2026-12-02' },
      idempotencyKey: 'postpone-create-1',
    });
    const taskId = created.body.id;
    const postponed = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/tasks/${taskId}/postpone`,
      payload: {},
      idempotencyKey: 'postpone-1',
    });
    expect(postponed.status).toBe(200);
    expect(postponed.body.dueDate).toBe('2026-12-02');
    expect(postponed.body.remindAfter).toBe('2026-12-03');
    expect(postponed.body.overdueDays).toBe(0);

    const today = await lin.json<any>({ method: 'GET', url: '/api/v1/tasks?view=today&limit=200' });
    expect(today.body.items.some((t: any) => t.id === taskId)).toBe(true);
    const all = await lin.json<any>({ method: 'GET', url: '/api/v1/tasks?view=all&limit=200' });
    expect(all.body.items.some((t: any) => t.id === taskId)).toBe(true);
  });

  it('批量归档全有或全无：混选未完成任务整批拒绝且无写入', async () => {
    const done = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks',
      payload: { title: '已完成任务', listId: inbox().id },
      idempotencyKey: 'archive-create-1',
    });
    const todo = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks',
      payload: { title: '未完成任务', listId: inbox().id },
      idempotencyKey: 'archive-create-2',
    });
    await lin.json({
      method: 'POST',
      url: `/api/v1/tasks/${done.body.id}/complete`,
      payload: {},
      idempotencyKey: 'archive-complete-1',
    });

    const rejected = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks/batch-archive',
      payload: { taskIds: [done.body.id, todo.body.id] },
      idempotencyKey: 'batch-archive-1',
    });
    expect(rejected.status).toBe(409);
    expect(rejected.body.error.code).toBe('BATCH_OPERATION_REJECTED');
    expect(rejected.body.error.details.items[0].taskId).toBe(todo.body.id);

    const rows = await ctx.db.all<{ id: string; status: string }>(
      ctx.db.client,
      'SELECT id, status FROM tasks WHERE id IN (?, ?)',
      [done.body.id, todo.body.id],
    );
    expect(rows.find((r) => r.id === done.body.id)?.status).toBe('done');
    expect(rows.find((r) => r.id === todo.body.id)?.status).toBe('todo');

    await lin.json({
      method: 'POST',
      url: `/api/v1/tasks/${todo.body.id}/complete`,
      payload: {},
      idempotencyKey: 'archive-complete-2',
    });
    const archived = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks/batch-archive',
      payload: { taskIds: [done.body.id, todo.body.id] },
      idempotencyKey: 'batch-archive-2',
    });
    expect(archived.status).toBe(200);
    expect(archived.body.count).toBe(2);
  });

  it('已关联未取消批次的任务跨项目移动被拒，取消批次后可移动', async () => {
    const tasks = await lin.json<any>({
      method: 'GET',
      url: `/api/v1/tasks?projectId=${projectA().id}&limit=200`,
    });
    const linked = tasks.body.items.find((t: any) => t.activeBatch) ?? tasks.body.items[0];
    expect(linked).toBeTruthy();
    const targetList = boot.lists.find((l: any) => l.scope === 'project' && l.projectId === projectB().id);
    expect(targetList).toBeTruthy();

    const rejected = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks/move',
      payload: { taskIds: [linked.id], targetListId: targetList.id },
      idempotencyKey: 'move-locked-1',
    });
    expect(rejected.status).toBe(409);
    expect(rejected.body.error.code).toBe('BATCH_TASK_LOCKED');

    const batches = await lin.json<any>({ method: 'GET', url: '/api/v1/batches' });
    const batch = batches.body.items.find((b: any) => b.status === 'approving');
    const cancelled = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batch.id}/cancel`,
      payload: {},
      idempotencyKey: 'cancel-batch-1',
    });
    expect(cancelled.status).toBe(200);
    expect(cancelled.body.status).toBe('cancelled');

    const moved = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks/move',
      payload: { taskIds: [linked.id], targetListId: targetList.id },
      idempotencyKey: 'move-after-cancel-1',
    });
    expect(moved.status).toBe(200);
    expect(moved.body.moved).toEqual([linked.id]);
  });

  it('CSV 预览不写库，确认只创建有效行并返回无效行号', async () => {
    const before = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM tasks');
    const csv = [
      'title,list,due_date,priority,tags,assignee,estimate_hours,description',
      'CSV 有效行,收件箱,2026-12-05,高,联调,林知远,2,说明',
      'CSV 无效优先级,收件箱,2026-12-05,P0,,林知远,1,旧优先级',
    ].join('\n');
    const preview = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks/import/preview',
      payload: { csvText: csv },
    });
    expect(preview.status).toBe(200);
    expect(preview.body.total).toBe(2);
    expect(preview.body.validCount).toBe(1);
    expect(preview.body.invalidCount).toBe(1);
    expect(preview.body.rows[1].errors.join()).toContain('优先级');
    const afterPreview = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM tasks');
    expect(Number(afterPreview!.c)).toBe(Number(before!.c));

    const confirm = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks/import/confirm',
      payload: { importToken: preview.body.importToken },
      idempotencyKey: 'csv-confirm-1',
    });
    expect(confirm.status).toBe(200);
    expect(confirm.body.imported).toBe(1);
    expect(confirm.body.skipped).toBe(1);
    const afterConfirm = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM tasks');
    expect(Number(afterConfirm!.c)).toBe(Number(before!.c) + 1);

    const replay = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks/import/confirm',
      payload: { importToken: preview.body.importToken },
      idempotencyKey: 'csv-confirm-1',
    });
    expect(replay.body.imported).toBe(1);
    const afterReplay = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM tasks');
    expect(Number(afterReplay!.c)).toBe(Number(before!.c) + 1);
  });

  it('幂等记录超过活跃窗口返回 IDEMPOTENCY_EXPIRED', async () => {
    const first = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks',
      payload: { title: '过期幂等任务', listId: inbox().id },
      idempotencyKey: 'expired-key-1',
    });
    expect(first.status).toBe(201);
    await ctx.db.run(ctx.db.client, "UPDATE idempotency_records SET expires_at='2020-01-01T00:00:00.000Z' WHERE idempotency_key='expired-key-1'");
    const replay = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks',
      payload: { title: '过期幂等任务', listId: inbox().id },
      idempotencyKey: 'expired-key-1',
    });
    expect(replay.status).toBe(409);
    expect(replay.body.error.code).toBe('IDEMPOTENCY_EXPIRED');
    expect(replay.body.error.mayHaveSucceeded).toBe(true);
    const count = await ctx.db.one<{ c: number }>(ctx.db.client, "SELECT COUNT(*) AS c FROM idempotency_records WHERE idempotency_key='expired-key-1'");
    expect(Number(count!.c)).toBe(1);
  });
});
