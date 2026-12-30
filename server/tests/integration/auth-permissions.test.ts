import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client, createTestApp, type TestApp } from '../helpers/app.js';

let ctx: TestApp;

beforeEach(async () => {
  ctx = await createTestApp();
});

afterEach(async () => {
  await ctx.close();
});

describe('认证、会话与权限投影', () => {
  it('错误密码返回统一错误信封，正确密码建立会话', async () => {
    const bad = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'lin', password: 'wrong-password' },
    });
    expect(bad.statusCode).toBe(401);
    const envelope = bad.json().error;
    expect(envelope.code).toBe('UNAUTHENTICATED');
    expect(envelope.requestId).toBeTruthy();
    expect(envelope.retryable).toBe(false);

    const client = new Client(ctx.app);
    const session = await client.login();
    expect(session.user.username).toBe('lin');
    expect(session.csrfToken).toHaveLength(43);
    expect(client.cookieHeader()).toContain('wp_session=');
    expect(client.cookieHeader()).toContain('wp_csrf=');

    const me = await client.json({ method: 'GET', url: '/api/v1/auth/session' });
    expect(me.status).toBe(200);
    expect(me.body.user.username).toBe('lin');
    expect(me.body.today).toBe('2026-12-02');
  });

  it('缺 CSRF 的写请求被拒绝，未登录读取返回 401', async () => {
    const anonymous = await ctx.app.inject({ method: 'GET', url: '/api/v1/bootstrap' });
    expect(anonymous.statusCode).toBe(401);

    const client = new Client(ctx.app);
    await client.login();
    const res = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tasks',
      headers: { cookie: client.cookieHeader() },
      payload: { title: 'x' },
    });
    expect(res.statusCode).toBe(403);
    expect(res.json().error.details).toEqual({});
    expect(res.json().error.message).toContain('CSRF');
  });

  it('停用账号后旧会话立即失效且不能再次登录', async () => {
    const admin = new Client(ctx.app);
    await admin.login('admin');
    const users = await admin.json<{ items: any[] }>({ method: 'GET', url: '/api/v1/admin/users' });
    const wang = users.body.items.find((u) => u.username === 'wang');
    expect(wang).toBeTruthy();

    const wangClient = new Client(ctx.app);
    await wangClient.login('wang');
    const disabled = await admin.json({
      method: 'PATCH',
      url: `/api/v1/admin/users/${wang.id}`,
      payload: { status: 'disabled' },
      idempotencyKey: 'disable-wang-1',
    });
    if (disabled.status !== 200) console.error('DISABLE_RESP', disabled.status, JSON.stringify(disabled.body));
    expect(disabled.status).toBe(200);

    const oldSession = await wangClient.json({ method: 'GET', url: '/api/v1/auth/session' });
    expect(oldSession.status).toBe(401);

    const relogin = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/auth/login',
      payload: { username: 'wang', password: 'test-password' },
    });
    expect(relogin.statusCode).toBe(401);
  });

  it('管理员未加入项目时业务端点返回 404，不泄露项目存在性', async () => {
    const lin = new Client(ctx.app);
    await lin.login('lin');
    const boot = await lin.json<{ projects: any[] }>({ method: 'GET', url: '/api/v1/bootstrap' });
    expect(boot.body.projects.length).toBe(2);
    const projectId = boot.body.projects[0].id;

    const admin = new Client(ctx.app);
    await admin.login('admin');
    const adminProjects = await admin.json<{ projects: any[] }>({ method: 'GET', url: '/api/v1/bootstrap' });
    expect(adminProjects.body.projects).toEqual([]);
    const denied = await admin.json({ method: 'GET', url: `/api/v1/projects/${projectId}` });
    expect(denied.status).toBe(404);
    expect(JSON.stringify(denied.body)).not.toContain('官网改版');
  });

  it('普通成员只能编辑本人任务，负责人可编辑他人任务', async () => {
    const lin = new Client(ctx.app);
    await lin.login('lin');
    const boot = await lin.json<{ projects: any[] }>({ method: 'GET', url: '/api/v1/bootstrap' });
    const projectId = boot.body.projects.find((p) => p.name === '官网改版').id;
    const tasks = await lin.json<{ items: any[] }>({ method: 'GET', url: `/api/v1/tasks?projectId=${projectId}&view=all` });
    const linTask = tasks.body.items.find((t) => t.assigneeName === '林知远' && t.status === 'todo');
    expect(linTask).toBeTruthy();

    const wang = new Client(ctx.app);
    await wang.login('wang');
    const forbidden = await wang.json({
      method: 'PATCH',
      url: `/api/v1/tasks/${linTask.id}`,
      payload: { title: '越权修改', version: linTask.version },
      idempotencyKey: 'wang-edit-other-1',
    });
    expect(forbidden.status).toBe(403);

    const owner = await lin.json({
      method: 'PATCH',
      url: `/api/v1/tasks/${linTask.id}`,
      payload: { title: '负责人可编辑', version: linTask.version },
      idempotencyKey: 'lin-edit-other-1',
    });
    expect(owner.status).toBe(200);
    expect(owner.body.title).toBe('负责人可编辑');
  });
});
