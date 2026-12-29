import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client, createTestApp, type TestApp } from '../helpers/app.js';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
});

afterEach(async () => {
  await ctx.close();
});

describe('演示重置与身份切换（仅 DEMO_MODE）', () => {
  it('管理员重置后回到种子基线，旧会话失效', async () => {
    const admin = new Client(ctx.app);
    await admin.login('admin');
    const before = await admin.json<any>({ method: 'GET', url: '/api/v1/admin/users' });
    const reset = await admin.json<any>({ method: 'POST', url: '/api/v1/demo/reset', payload: {}, idempotencyKey: 'reset-1' });
    expect(reset.status).toBe(200);
    expect(reset.body.reset).toBe(true);

    const oldSession = await admin.json({ method: 'GET', url: '/api/v1/auth/session' });
    expect(oldSession.status).toBe(401);

    const lin = new Client(ctx.app);
    await lin.login('lin');
    const boot = await lin.json<any>({ method: 'GET', url: '/api/v1/bootstrap' });
    expect(boot.body.projects.length).toBe(2);
    const users = await ctx.db.all<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM users');
    expect(Number(users[0].c)).toBe(5);
    expect(before.body.items.length).toBe(5);
  });

  it('演示身份切换复用会话并切换可见投影', async () => {
    const lin = new Client(ctx.app);
    await lin.login('lin');
    const demoUsers = await lin.json<any>({ method: 'GET', url: '/api/v1/demo/users' });
    const zhao = demoUsers.body.items.find((u: any) => u.username === 'zhao');
    const switched = await lin.json<any>({ method: 'POST', url: '/api/v1/demo/actor', payload: { actorId: zhao.id } });
    expect(switched.status).toBe(200);
    expect(switched.body.user.username).toBe('zhao');
    const boot = await lin.json<any>({ method: 'GET', url: '/api/v1/bootstrap' });
    expect(boot.body.user.username).toBe('zhao');
    expect(boot.body.projects.length).toBe(1);
  });
});
