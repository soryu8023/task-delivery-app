import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Db } from '../../src/db/client.js';
import { migrate } from '../../src/db/migrate.js';
import { Client, createTestApp, type TestApp } from '../helpers/app.js';

let ctx: TestApp;
let lin: Client;

beforeEach(async () => {
  ctx = await createTestApp();
  lin = new Client(ctx.app);
  await lin.login('lin');
});

afterEach(async () => {
  await ctx.close();
});

describe('测试验证返工：T-BE-02 迁移文件单事务', () => {
  it('迁移失败时回滚本文件全部 DDL 与版本记录，修复后可重跑', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'workplan-migrate-'));
    const db = new Db(`file:${join(dir, 'atomic.db')}`);
    try {
      await db.init();
      const migrations = join(dir, 'migrations');
      await mkdir(migrations, { recursive: true });
      await writeFile(join(migrations, '001_ok.sql'), 'CREATE TABLE atomic_ok (id TEXT PRIMARY KEY);\n');
      await writeFile(
        join(migrations, '002_bad.sql'),
        [
          'CREATE TABLE atomic_half (id TEXT PRIMARY KEY);',
          'CREATE TABLE atomic_half_2 (id TEXT PRIMARY KEY);',
          'INSERT INTO not_a_table (id) VALUES (\'x\');',
        ].join('\n'),
      );

      await expect(migrate(db, migrations)).rejects.toThrow(/not_a_table/);

      const tables = await db.all<{ name: string }>(
        db.client,
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'atomic%' ORDER BY name",
      );
      expect(tables.map((t) => t.name)).toEqual(['atomic_ok']);
      const versions = await db.all<{ version: string }>(db.client, 'SELECT version FROM schema_migrations ORDER BY version');
      expect(versions.map((v) => v.version)).toEqual(['001_ok']);

      await writeFile(
        join(migrations, '002_bad.sql'),
        'CREATE TABLE atomic_half (id TEXT PRIMARY KEY);\nCREATE TABLE atomic_half_2 (id TEXT PRIMARY KEY);\n',
      );
      const retry = await migrate(db, migrations);
      expect(retry.applied).toEqual(['002_bad']);
      expect(retry.skipped).toEqual(['001_ok']);
      const after = await db.all<{ name: string }>(
        db.client,
        "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE 'atomic%' ORDER BY name",
      );
      expect(after.map((t) => t.name)).toEqual(['atomic_half', 'atomic_half_2', 'atomic_ok']);
    } finally {
      await db.close();
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('测试验证返工：T-BE-03 非法 JSON 错误语义', () => {
  it('非法 JSON 与空 JSON body 返回 422 VALIDATION，而不是 500 INTERNAL', async () => {
    const baseHeaders = {
      cookie: lin.cookieHeader(),
      'x-csrf-token': lin.csrf,
      'content-type': 'application/json',
    };
    const malformed = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tasks',
      headers: { ...baseHeaders, 'idempotency-key': 'bad-json-1' },
      payload: '{"title":',
    });
    expect(malformed.statusCode).toBe(422);
    const malformedBody = malformed.json() as any;
    expect(malformedBody.error.code).toBe('VALIDATION');
    expect(malformedBody.error.mayHaveSucceeded).toBe(false);
    expect(malformedBody.error.details.reason).toBe('INVALID_JSON_BODY');

    const empty = await ctx.app.inject({
      method: 'POST',
      url: '/api/v1/tasks',
      headers: { ...baseHeaders, 'idempotency-key': 'empty-json-1' },
      payload: '',
    });
    expect(empty.statusCode).toBe(422);
    const emptyBody = empty.json() as any;
    expect(emptyBody.error.code).toBe('VALIDATION');
    expect(emptyBody.error.mayHaveSucceeded).toBe(false);
    expect(emptyBody.error.details.reason).toBe('EMPTY_JSON_BODY');
  });
});

describe('测试验证返工：T-BE-05 并发加批次返回 BATCH_TASK_LOCKED', () => {
  it('同一任务并发加入两个批次时，失败请求返回 409 BATCH_TASK_LOCKED 且只落一个批次', async () => {
    const boot = (await lin.json<any>({ method: 'GET', url: '/api/v1/bootstrap' })).body;
    const project = boot.projects.find((p: any) => p.name === '官网改版');
    const list = boot.lists.find((l: any) => l.projectId === project.id);
    const task = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/tasks',
      payload: { title: '并发批次锁任务', listId: list.id, priority: 'medium' },
      idempotencyKey: 'conc-batch-task-create',
    });
    expect(task.status).toBe(201);

    const create = (name: string, key: string) =>
      lin.request({
        method: 'POST',
        url: '/api/v1/batches',
        payload: { projectId: project.id, name, taskIds: [task.body.id] },
        idempotencyKey: key,
      });
    const responses = await Promise.all([create('并发批次 A', 'conc-batch-a'), create('并发批次 B', 'conc-batch-b')]);
    const statuses = responses.map((r) => r.statusCode).sort();
    expect(statuses).toEqual([201, 409]);
    const failed = responses.find((r) => r.statusCode === 409)!;
    expect((failed.json() as any).error.code).toBe('BATCH_TASK_LOCKED');

    const links = await ctx.db.all<{ c: number }>(
      ctx.db.client,
      'SELECT COUNT(*) AS c FROM task_batch_links WHERE task_id=? AND active=1',
      [task.body.id],
    );
    expect(Number(links[0].c)).toBe(1);
  });
});

describe('报告生命周期：新报告替代旧报告', () => {
  it('新幂等键生成新报告后旧报告标记过期/被替代且历史可读', async () => {
    const batches = await lin.json<any>({ method: 'GET', url: '/api/v1/batches' });
    const batchId = batches.body.items[0].id;
    const first = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/reports`,
      payload: {},
      idempotencyKey: 'valid-report-first',
    });
    expect(first.status).toBe(201);
    const second = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/reports`,
      payload: {},
      idempotencyKey: 'valid-report-second',
    });
    expect(second.status).toBe(201);
    expect(second.body.reportId).not.toBe(first.body.reportId);

    const oldReport = await lin.json<any>({ method: 'GET', url: `/api/v1/reports/${first.body.reportId}` });
    expect(oldReport.status).toBe(200);
    expect(oldReport.body.status).toBe('expired');
    expect(oldReport.body.disposition).toBe('superseded');
    expect(oldReport.body.supersededBy).toBe(second.body.reportId);
    expect(oldReport.body.expiredReason).toBe('SUPERSEDED_BY_NEW_REPORT');
    expect(oldReport.body.expiredReasonText).toBeTruthy();
    expect(oldReport.body.expirationEvents.some((e: any) => e.triggerType === 'SUPERSEDED_BY_NEW_REPORT')).toBe(true);

    const validRows = await ctx.db.all<{ batch_id: string; c: number }>(
      ctx.db.client,
      "SELECT batch_id, COUNT(*) AS c FROM risk_reports WHERE batch_id=? AND status='valid' GROUP BY batch_id",
      [batchId],
    );
    expect(validRows).toHaveLength(1);
    expect(Number(validRows[0].c)).toBe(1);
  });
});
