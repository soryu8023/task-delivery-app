import { afterEach, describe, expect, it } from 'vitest';
import { Client, createTestApp, type TestApp } from '../helpers/app.js';

let ctx: TestApp | null = null;

afterEach(async () => {
  if (ctx) await ctx.close();
  ctx = null;
});

describe('管理员账号与审计契约', () => {
  it('创建账号只认三字段并固定普通用户；审计响应包含 ip 且不可篡改', async () => {
    ctx = await createTestApp({ DEMO_MODE: '0' });
    const admin = new Client(ctx.app);
    await admin.login('admin');
    const created = await admin.json<any>({
      method: 'POST',
      url: '/api/v1/admin/users',
      payload: {
        username: 'bob',
        displayName: 'Bob',
        password: 'member-pass-123',
        systemRole: 'admin',
        timezone: 'UTC',
        dailyCapacityHours: 99,
      },
      idempotencyKey: 'create-bob-extra-fields',
    });
    expect(created.status).toBe(201);
    expect(Object.keys(created.body).sort()).toEqual(['displayName', 'id', 'username']);

    const row = await ctx.db.one<Record<string, any>>(ctx.db.client, 'SELECT * FROM users WHERE username=?', ['bob']);
    expect(row?.system_role).toBe('user');
    expect(row?.daily_capacity_hours).toBe(8);
    expect(row?.timezone).toBe('Asia/Shanghai');

    const audit = await admin.json<any>({
      method: 'GET',
      url: `/api/v1/admin/audit?objectType=user&objectId=${created.body.id}`,
    });
    expect(audit.status).toBe(200);
    const item = audit.body.items.find((a: any) => a.action === 'user.create');
    expect(item).toBeTruthy();
    expect(item).toHaveProperty('ip');
    expect(item.ip).toBeTruthy();
    expect(item.requestId).toBeTruthy();

    await expect(
      ctx.db.run(ctx.db.client, "UPDATE audit_logs SET action='forged' WHERE id=?", [item.id]),
    ).rejects.toThrow(/immutable/);
    await expect(ctx.db.run(ctx.db.client, 'DELETE FROM audit_logs WHERE id=?', [item.id])).rejects.toThrow(/immutable/);

    const ordinary = new Client(ctx.app);
    await ordinary.login('lin');
    const denied = await ordinary.json({ method: 'GET', url: '/api/v1/admin/audit' });
    expect(denied.status).toBe(403);
  });
});
