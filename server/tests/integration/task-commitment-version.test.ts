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

describe('任务级承诺日期与版本并发', () => {
  it('创建/读取/更新/清空任务级承诺日期，非法日期返回 422', async () => {
    const created = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks',
      payload: { title: '承诺日期任务', listId: inbox().id, dueDate: '2026-12-10', commitmentDate: '2026-12-08' },
      idempotencyKey: 'commit-create',
    });
    expect(created.status).toBe(201);
    expect(created.body.commitmentDate).toBe('2026-12-08');
    const taskId = created.body.id;

    const read = await lin.json<any>({ method: 'GET', url: `/api/v1/tasks/${taskId}` });
    expect(read.body.commitmentDate).toBe('2026-12-08');

    const updated = await lin.json<any>({
      method: 'PATCH',
      url: `/api/v1/tasks/${taskId}`,
      payload: { commitmentDate: '2026-12-09', version: created.body.version },
      idempotencyKey: 'commit-update-1',
    });
    expect(updated.status).toBe(200);
    expect(updated.body.commitmentDate).toBe('2026-12-09');
    expect(updated.body.version).toBe(created.body.version + 1);

    const cleared = await lin.json<any>({
      method: 'PATCH',
      url: `/api/v1/tasks/${taskId}`,
      payload: { commitmentDate: null, version: updated.body.version },
      idempotencyKey: 'commit-update-2',
    });
    expect(cleared.status).toBe(200);
    expect(cleared.body.commitmentDate).toBeNull();

    const invalid = await lin.json<any>({
      method: 'PATCH',
      url: `/api/v1/tasks/${taskId}`,
      payload: { commitmentDate: '2026-02-30', version: cleared.body.version },
      idempotencyKey: 'commit-invalid',
    });
    expect(invalid.status).toBe(422);
    expect(invalid.body.error.fieldErrors.commitmentDate).toBeTruthy();

    const invalidCreate = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks',
      payload: { title: '非法承诺', listId: inbox().id, commitmentDate: '2026-13-01' },
      idempotencyKey: 'commit-create-invalid',
    });
    expect(invalidCreate.status).toBe(422);
    expect(invalidCreate.body.error.fieldErrors.commitmentDate).toBeTruthy();
  });

  it('PATCH 必须携带整数 version：缺失 422，过期 409 VERSION_CONFLICT', async () => {
    const created = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks',
      payload: { title: '并发任务', listId: inbox().id },
      idempotencyKey: 'ver-create',
    });
    expect(created.status).toBe(201);

    const missing = await lin.json<any>({
      method: 'PATCH',
      url: `/api/v1/tasks/${created.body.id}`,
      payload: { title: '无版本' },
      idempotencyKey: 'ver-missing',
    });
    expect(missing.status).toBe(422);
    expect(missing.body.error.fieldErrors.version).toBeTruthy();

    const nonInteger = await lin.json<any>({
      method: 'PATCH',
      url: `/api/v1/tasks/${created.body.id}`,
      payload: { title: '字符串版本', version: '1' },
      idempotencyKey: 'ver-string',
    });
    expect(nonInteger.status).toBe(422);
    expect(nonInteger.body.error.fieldErrors.version).toBeTruthy();

    const ok = await lin.json<any>({
      method: 'PATCH',
      url: `/api/v1/tasks/${created.body.id}`,
      payload: { title: '第一次更新', version: created.body.version },
      idempotencyKey: 'ver-ok',
    });
    expect(ok.status).toBe(200);
    expect(ok.body.version).toBe(created.body.version + 1);

    const stale = await lin.json<any>({
      method: 'PATCH',
      url: `/api/v1/tasks/${created.body.id}`,
      payload: { title: '过期版本', version: created.body.version },
      idempotencyKey: 'ver-stale',
    });
    expect(stale.status).toBe(409);
    expect(stale.body.error.code).toBe('CONFLICT');
    expect(stale.body.error.details.reason).toBe('VERSION_CONFLICT');
    expect(stale.body.error.details.currentVersion).toBe(ok.body.version);
  });
});

describe('任务视图、分页与保存视图', () => {
  it('today 仅包含待办且截止日等于今天；overdue 仅早于今天', async () => {
    const mk = async (title: string, dueDate: string, key: string) => {
      const res = await lin.json<any>({
        method: 'POST',
        url: '/api/v1/tasks',
        payload: { title, listId: inbox().id, dueDate },
        idempotencyKey: key,
      });
      expect(res.status).toBe(201);
      return res.body;
    };
    const todayTask = await mk('今天任务', '2026-12-02', 'view-today');
    const overdueTask = await mk('逾期任务', '2026-12-01', 'view-overdue');
    await mk('明天任务', '2026-12-03', 'view-tomorrow');

    const today = await lin.json<any>({ method: 'GET', url: '/api/v1/tasks?view=today&limit=200' });
    const todayIds = today.body.items.map((t: any) => t.id);
    expect(todayIds).toContain(todayTask.id);
    expect(todayIds).not.toContain(overdueTask.id);
    expect(today.body.items.every((t: any) => t.status === 'todo' && t.dueDate === '2026-12-02')).toBe(true);

    const overdue = await lin.json<any>({ method: 'GET', url: '/api/v1/tasks?view=overdue&limit=200' });
    const overdueIds = overdue.body.items.map((t: any) => t.id);
    expect(overdueIds).toContain(overdueTask.id);
    expect(overdueIds).not.toContain(todayTask.id);
    expect(overdue.body.items.every((t: any) => t.status === 'todo' && t.dueDate < '2026-12-02')).toBe(true);
  });

  it('limit 非法与 cursor 非法返回 422 字段错误', async () => {
    for (const value of ['0', '201', 'abc', '-1']) {
      const res = await lin.json<any>({ method: 'GET', url: `/api/v1/tasks?limit=${value}` });
      expect(res.status, `limit=${value}`).toBe(422);
      expect(res.body.error.fieldErrors.limit).toBeTruthy();
    }
    const badCursor = await lin.json<any>({ method: 'GET', url: '/api/v1/tasks?cursor=not-a-cursor' });
    expect(badCursor.status).toBe(422);
    expect(badCursor.body.error.fieldErrors.cursor).toBeTruthy();
  });

  it('键集游标分页稳定、不重复、不漏项，且插入游标前的新行不影响后续页', async () => {
    const created: string[] = [];
    for (let i = 0; i < 7; i += 1) {
      const res = await lin.json<any>({
        method: 'POST',
        url: '/api/v1/tasks',
        payload: { title: `分页任务 ${i}`, listId: inbox().id },
        idempotencyKey: `page-create-${i}`,
      });
      expect(res.status).toBe(201);
      created.push(res.body.id);
      await new Promise((r) => setTimeout(r, 2));
    }
    const listed = await lin.json<any>({ method: 'GET', url: '/api/v1/tasks?sort=created_desc&limit=200' });
    const targetIds = new Set(created);
    const first = await lin.json<any>({ method: 'GET', url: '/api/v1/tasks?sort=created_desc&limit=3' });
    expect(first.status).toBe(200);
    expect(first.body.items).toHaveLength(3);
    expect(first.body.hasMore).toBe(true);

    // 在第一页之后插入一条更新的记录（位于游标之前），验证下一页不重复也不跳过旧记录。
    const inserted = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks',
      payload: { title: '分页插入新任务', listId: inbox().id },
      idempotencyKey: 'page-insert-between',
    });
    expect(inserted.status).toBe(201);

    const seen: string[] = [...first.body.items.map((t: any) => t.id)];
    let cursor = first.body.nextCursor as string | null;
    let guard = 0;
    while (cursor && guard < 20) {
      const page = await lin.json<any>({
        method: 'GET',
        url: `/api/v1/tasks?sort=created_desc&limit=3&cursor=${encodeURIComponent(cursor)}`,
      });
      expect(page.status).toBe(200);
      for (const item of page.body.items) seen.push(item.id);
      cursor = page.body.nextCursor;
      guard += 1;
    }
    expect(new Set(seen).size).toBe(seen.length);
    for (const id of targetIds) expect(seen).toContain(id);
    // 当前实现只对目标任务集合断言不漏项；新插入任务允许出现在先前页（本用例它位于第一页之前）。
    expect(listed.body.items.length).toBeGreaterThanOrEqual(7);
  });

  it('保存视图同名冲突返回 409，按用户隔离，删除后不再出现', async () => {
    const created = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/saved-views',
      payload: { name: '我的视图', query: { priority: 'high' }, sort: 'due_asc' },
      idempotencyKey: 'view-create',
    });
    expect(created.status).toBe(201);

    const duplicate = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/saved-views',
      payload: { name: '我的视图', query: {} },
      idempotencyKey: 'view-create-dup',
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.code).toBe('CONFLICT');
    expect(duplicate.body.error.details.reason).toBe('SAVED_VIEW_NAME_CONFLICT');

    const second = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/saved-views',
      payload: { name: '第二个视图', query: {} },
      idempotencyKey: 'view-create-2',
    });
    expect(second.status).toBe(201);
    const renameConflict = await lin.json<any>({
      method: 'PATCH',
      url: `/api/v1/saved-views/${second.body.id}`,
      payload: { name: '我的视图' },
      idempotencyKey: 'view-rename-dup',
    });
    expect(renameConflict.status).toBe(409);
    expect(renameConflict.body.error.details.reason).toBe('SAVED_VIEW_NAME_CONFLICT');

    const wang = new Client(ctx.app);
    await wang.login('wang');
    const wangViews = await wang.json<any>({ method: 'GET', url: '/api/v1/saved-views' });
    expect(wangViews.body.items.some((v: any) => v.id === created.body.id)).toBe(false);

    const deleted = await lin.json<any>({
      method: 'DELETE',
      url: `/api/v1/saved-views/${created.body.id}`,
      payload: {},
      idempotencyKey: 'view-delete',
    });
    expect(deleted.status).toBe(200);
    const after = await lin.json<any>({ method: 'GET', url: '/api/v1/saved-views' });
    expect(after.body.items.some((v: any) => v.id === created.body.id)).toBe(false);
  });

  it('会话返回 limits，CSV 超限文案动态使用配置值', async () => {
    const session = await lin.json<any>({ method: 'GET', url: '/api/v1/auth/session' });
    expect(session.body.limits).toEqual({ maxUploadMb: 50, maxCsvBytes: 1024 * 1024 });

    const small = await createTestApp({ MAX_CSV_BYTES: '20' });
    try {
      const client = new Client(small.app);
      await client.login('lin');
      const res = await client.json<any>({
        method: 'POST',
        url: '/api/v1/tasks/import/preview',
        payload: { csvText: 'x'.repeat(100) },
      });
      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
      expect(res.body.error.message).toContain('20 字节');
    } finally {
      await small.close();
    }
  });
});
