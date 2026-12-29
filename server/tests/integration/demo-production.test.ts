import { afterEach, describe, expect, it } from 'vitest';
import { Client, createTestApp, type TestApp } from '../helpers/app.js';

let ctx: TestApp | null = null;

afterEach(async () => {
  if (ctx) await ctx.close();
  ctx = null;
});

describe('正式环境演示接口隔离', () => {
  it('DEMO_MODE=0 时管理员与普通成员的四个演示端点均 404，且无数据变化', async () => {
    ctx = await createTestApp({ DEMO_MODE: '0' });
    const before = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM users');
    const beforeAudit = await ctx.db.one<{ c: number }>(
      ctx.db.client,
      "SELECT COUNT(*) AS c FROM audit_logs WHERE action='demo.reset'",
    );

    for (const [username, password] of [['admin', 'test-password'], ['lin', 'test-password']] as const) {
      const client = new Client(ctx.app);
      await client.login(username, password);
      const users = await client.json({ method: 'GET', url: '/api/v1/demo/users' });
      const actor = await client.json({
        method: 'POST',
        url: '/api/v1/demo/actor',
        payload: { actorId: 'usr_missing' },
        idempotencyKey: `prod-actor-${username}`,
      });
      const flags = await client.json({
        method: 'POST',
        url: '/api/v1/demo/flags',
        payload: { failNext: true },
        idempotencyKey: `prod-flags-${username}`,
      });
      const reset = await client.json({
        method: 'POST',
        url: '/api/v1/demo/reset',
        payload: {},
        idempotencyKey: `prod-reset-${username}`,
      });
      expect([users.status, actor.status, flags.status, reset.status]).toEqual([404, 404, 404, 404]);
    }

    const after = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM users');
    const afterAudit = await ctx.db.one<{ c: number }>(
      ctx.db.client,
      "SELECT COUNT(*) AS c FROM audit_logs WHERE action='demo.reset'",
    );
    expect(Number(after!.c)).toBe(Number(before!.c));
    expect(Number(afterAudit!.c)).toBe(Number(beforeAudit!.c));
  });

  it('生产未登录访问演示端点直接返回 404，不暴露端点存在性', async () => {
    ctx = await createTestApp({ DEMO_MODE: '0' });
    const res = await ctx.app.inject({ method: 'GET', url: '/api/v1/demo/users' });
    expect(res.statusCode).toBe(404);
  });

  it('DEMO_MODE=1 时演示身份目录与切换能力保留', async () => {
    ctx = await createTestApp({ DEMO_MODE: '1' });
    const lin = new Client(ctx.app);
    await lin.login('lin');
    const users = await lin.json<{ items: Array<{ id: string; username: string }> }>({
      method: 'GET',
      url: '/api/v1/demo/users',
    });
    expect(users.status).toBe(200);
    expect(users.body.items).toHaveLength(5);
    const zhao = users.body.items.find((u) => u.username === 'zhao');
    const switched = await lin.json<{ user: { username: string } }>({
      method: 'POST',
      url: '/api/v1/demo/actor',
      payload: { actorId: zhao!.id },
    });
    expect(switched.status).toBe(200);
    expect(switched.body.user.username).toBe('zhao');
  });
});
