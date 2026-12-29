import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client, createTestApp, type TestApp } from '../helpers/app.js';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
});

afterEach(async () => {
  await ctx.close();
});

describe('前端过渡兼容读模型', () => {
  it('返回当前身份可见的旧 DTO，且不泄露其他用户个人任务与无权项目', async () => {
    const lin = new Client(ctx.app);
    await lin.login('lin');
    const res = await lin.json<any>({ method: 'GET', url: '/api/v1/compat/database' });
    expect(res.status).toBe(200);
    expect(res.body.projects.length).toBe(2);
    expect(res.body.tasks.length).toBeGreaterThan(0);
    expect(res.body.idempotency).toBeUndefined();
    expect(res.body.serverActorId).toBeTruthy();
    expect(res.body.today).toBe('2026-12-02');
    const wang = res.body.users.find((u: any) => u.username === 'wang');
    expect(wang.roles).toContain('member');
    const zhao = res.body.users.find((u: any) => u.username === 'zhao');
    expect(zhao.roles).toContain('productApprover');
    // 旧 DTO 优先级映射为三级 → P0–P3
    expect(['high', 'medium', 'low']).toContain(res.body.tasks[0].priority);
    // 批次状态映射：approving → pending
    const batch = res.body.batches[0];
    expect(batch.status).toBe('pending');
    expect(batch.serverStatus).toBe('approving');

    const admin = new Client(ctx.app);
    await admin.login('admin');
    const adminRes = await admin.json<any>({ method: 'GET', url: '/api/v1/compat/database' });
    expect(adminRes.status).toBe(200);
    expect(adminRes.body.projects).toEqual([]);
    expect(adminRes.body.tasks).toEqual([]);
    expect(adminRes.body.batches).toEqual([]);
  });

  it('服务端报告状态进入旧 DTO，供前端直接展示过期而不重算', async () => {
    const lin = new Client(ctx.app);
    await lin.login('lin');
    const batch = (await lin.json<any>({ method: 'GET', url: '/api/v1/batches' })).body.items[0];
    const report = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batch.id}/reports`,
      payload: {},
      idempotencyKey: 'compat-report-1',
    });
    expect(report.status).toBe(201);
    const snapshot = await lin.json<any>({ method: 'GET', url: '/api/v1/compat/database' });
    const mapped = snapshot.body.reports.find((r: any) => r.id === report.body.reportId);
    expect(mapped).toBeTruthy();
    expect(mapped.serverStatus).toBe('valid');
    expect(mapped.content.reasons.length).toBeGreaterThan(0);
    expect(mapped.snapshot.candidate.id).toBeTruthy();
  });
});
