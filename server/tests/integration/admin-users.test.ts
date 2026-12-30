import { afterEach, describe, expect, it } from 'vitest';
import { Client, createTestApp, type TestApp } from '../helpers/app.js';

let ctx: TestApp | null = null;

afterEach(async () => {
  if (ctx) await ctx.close();
  ctx = null;
});

const ALICE = {
  username: 'alice',
  displayName: 'Alice Chen',
  password: 'member-pass-123',
};

describe('管理员创建成员账号', () => {
  it('管理员创建 201，默认普通用户与个人收件箱，并写入 user.create 审计', async () => {
    ctx = await createTestApp({ DEMO_MODE: '0' });
    const admin = new Client(ctx.app);
    await admin.login('admin');
    const created = await admin.json<{ id: string; username: string; displayName: string }>({
      method: 'POST',
      url: '/api/v1/admin/users',
      payload: ALICE,
      idempotencyKey: 'create-alice-1',
    });
    expect(created.status).toBe(201);
    expect(created.body.username).toBe('alice');

    const row = await ctx.db.one<Record<string, any>>(ctx.db.client, 'SELECT * FROM users WHERE username=?', ['alice']);
    expect(row?.system_role).toBe('user');
    expect(row?.status).toBe('active');
    const inbox = await ctx.db.one<{ c: number }>(
      ctx.db.client,
      'SELECT COUNT(*) AS c FROM lists WHERE owner_id=? AND is_inbox=1',
      [created.body.id],
    );
    expect(Number(inbox!.c)).toBe(1);
    const audit = await ctx.db.one<{ c: number }>(
      ctx.db.client,
      "SELECT COUNT(*) AS c FROM audit_logs WHERE action='user.create' AND object_id=?",
      [created.body.id],
    );
    expect(Number(audit!.c)).toBe(1);

    const list = await admin.json<{ items: Array<Record<string, any>> }>({ method: 'GET', url: '/api/v1/admin/users' });
    const listed = list.body.items.find((u) => u.username === 'alice');
    expect(listed).toMatchObject({ systemRole: 'user', status: 'active' });
  });

  it('新账号可登录，登录后没有管理员能力，管理员接口 403', async () => {
    ctx = await createTestApp({ DEMO_MODE: '0' });
    const admin = new Client(ctx.app);
    await admin.login('admin');
    const created = await admin.json<{ id: string }>({
      method: 'POST',
      url: '/api/v1/admin/users',
      payload: ALICE,
      idempotencyKey: 'create-alice-login',
    });
    expect(created.status).toBe(201);

    const alice = new Client(ctx.app);
    const session = await alice.login(ALICE.username, ALICE.password);
    expect(session.user.username).toBe('alice');
    const boot = await alice.json<{ capabilities: { admin: boolean }; user: { username: string } }>({
      method: 'GET',
      url: '/api/v1/bootstrap',
    });
    expect(boot.status).toBe(200);
    expect(boot.body.user.username).toBe('alice');
    expect(boot.body.capabilities.admin).toBe(false);
    const denied = await alice.json({ method: 'GET', url: '/api/v1/admin/users' });
    expect(denied.status).toBe(403);
  });

  it('普通用户 POST/GET 管理员接口均 403，且不新增账号、不写成功审计', async () => {
    ctx = await createTestApp({ DEMO_MODE: '0' });
    const lin = new Client(ctx.app);
    await lin.login('lin');
    const before = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM users');
    const denied = await lin.json({
      method: 'POST',
      url: '/api/v1/admin/users',
      payload: { username: 'mallory', displayName: 'Mallory', password: 'member-pass-123' },
      idempotencyKey: 'ordinary-create-1',
    });
    expect(denied.status).toBe(403);
    expect(JSON.stringify(denied.body)).toContain('仅系统管理员可访问');
    const after = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM users');
    expect(Number(after!.c)).toBe(Number(before!.c));
    const audit = await ctx.db.one<{ c: number }>(
      ctx.db.client,
      "SELECT COUNT(*) AS c FROM audit_logs WHERE action='user.create' AND after_json LIKE '%mallory%'",
    );
    expect(Number(audit!.c)).toBe(0);
    const listDenied = await lin.json({ method: 'GET', url: '/api/v1/admin/users' });
    expect(listDenied.status).toBe(403);
  });

  it('重复用户名（大小写不敏感）与非法字段返回 422 字段错误', async () => {
    ctx = await createTestApp({ DEMO_MODE: '0' });
    const admin = new Client(ctx.app);
    await admin.login('admin');

    const duplicate = await admin.json<{ error: { fieldErrors: Record<string, string> } }>({
      method: 'POST',
      url: '/api/v1/admin/users',
      payload: { username: 'Lin', displayName: '重复账号', password: 'member-pass-123' },
      idempotencyKey: 'dup-lin-1',
    });
    expect(duplicate.status).toBe(422);
    expect(duplicate.body.error.fieldErrors.username).toContain('已存在');

    const shortPassword = await admin.json<{ error: { fieldErrors: Record<string, string> } }>({
      method: 'POST',
      url: '/api/v1/admin/users',
      payload: { username: 'shortpw', displayName: '短密码', password: 'short' },
      idempotencyKey: 'short-pw-1',
    });
    expect(shortPassword.status).toBe(422);
    expect(shortPassword.body.error.fieldErrors.password).toContain('至少 8');

    const badName = await admin.json<{ error: { fieldErrors: Record<string, string> } }>({
      method: 'POST',
      url: '/api/v1/admin/users',
      payload: { username: 'badname', displayName: '', password: 'member-pass-123' },
      idempotencyKey: 'bad-name-1',
    });
    expect(badName.status).toBe(422);
    expect(badName.body.error.fieldErrors.displayName).toBeTruthy();
  });

  it('同键同载荷重放返回同一账号，同键不同载荷返回 409', async () => {
    ctx = await createTestApp({ DEMO_MODE: '0' });
    const admin = new Client(ctx.app);
    await admin.login('admin');
    const first = await admin.json<{ id: string }>({
      method: 'POST',
      url: '/api/v1/admin/users',
      payload: ALICE,
      idempotencyKey: 'idem-alice-1',
    });
    expect(first.status).toBe(201);
    const replay = await admin.json<{ id: string }>({
      method: 'POST',
      url: '/api/v1/admin/users',
      payload: ALICE,
      idempotencyKey: 'idem-alice-1',
    });
    expect(replay.status).toBe(201);
    expect(replay.body.id).toBe(first.body.id);
    const conflict = await admin.json<{ error: { code: string } }>({
      method: 'POST',
      url: '/api/v1/admin/users',
      payload: { ...ALICE, displayName: 'Alice Changed' },
      idempotencyKey: 'idem-alice-1',
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    const count = await ctx.db.one<{ c: number }>(ctx.db.client, "SELECT COUNT(*) AS c FROM users WHERE username='alice'");
    expect(Number(count!.c)).toBe(1);
  });

  it('缺 CSRF 的创建请求被拒绝，账号不落库', async () => {
    ctx = await createTestApp({ DEMO_MODE: '0' });
    const admin = new Client(ctx.app);
    await admin.login('admin');
    const before = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM users');
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/admin/users',
      headers: {
        cookie: admin.cookieHeader(),
        'idempotency-key': 'no-csrf-1',
        'content-type': 'application/json',
      },
      payload: { username: 'nocsrf', displayName: 'No CSRF', password: 'member-pass-123' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.message).toContain('CSRF');
    const after = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM users');
    expect(Number(after!.c)).toBe(Number(before!.c));
  });
});
