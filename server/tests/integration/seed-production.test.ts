import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../../src/config.js';
import { Db } from '../../src/db/client.js';
import { migrate } from '../../src/db/migrate.js';
import { resetDatabase, seedProductionAdmin } from '../../src/db/seed.js';
import { verifyPassword } from '../../src/domain/password.js';
import { FileStorage } from '../../src/storage/files.js';

let dir: string | null = null;

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = null;
});

describe('生产初始化与安全基线', () => {
  it('seed-admin 只创建显式管理员且幂等，不写入演示业务；生产禁止 reset', async () => {
    dir = await mkdtemp(join(tmpdir(), 'workplan-prod-seed-'));
    const db = new Db(`file:${join(dir, 'prod.db')}`);
    try {
      await db.init();
      await migrate(db);
      const config = loadConfig({
        NODE_ENV: 'production',
        DATA_DIR: dir,
        DATABASE_URL: `file:${join(dir, 'prod.db')}`,
        SEED_PASSWORD: 'Admin-Pass-123',
        SEED_ADMIN_USERNAME: 'rootadmin',
        SEED_ADMIN_DISPLAY_NAME: 'Root Admin',
      });
      expect(config.cookieSecure).toBe(true);
      expect((config as any).REPORT_TRACK_SCHEDULE).toBeUndefined();

      const first = await seedProductionAdmin(db, config);
      expect(first.seeded).toBe(true);
      const second = await seedProductionAdmin(db, config);
      expect(second.seeded).toBe(false);
      expect(second.userId).toBe(first.userId);

      const users = await db.all<Record<string, any>>(db.client, 'SELECT * FROM users');
      expect(users).toHaveLength(1);
      expect(users[0]).toMatchObject({
        username: 'rootadmin',
        display_name: 'Root Admin',
        system_role: 'admin',
        status: 'active',
      });
      expect(verifyPassword('Admin-Pass-123', users[0].password_hash)).toBe(true);
      const inbox = await db.one<{ c: number }>(
        db.client,
        'SELECT COUNT(*) AS c FROM lists WHERE owner_id=? AND is_inbox=1',
        [first.userId],
      );
      expect(Number(inbox?.c)).toBe(1);
      const demoData = await db.one<{ projects: number; tasks: number; batches: number }>(
        db.client,
        'SELECT (SELECT COUNT(*) FROM projects) AS projects, (SELECT COUNT(*) FROM tasks) AS tasks, (SELECT COUNT(*) FROM delivery_batches) AS batches',
      );
      expect(demoData).toEqual({ projects: 0, tasks: 0, batches: 0 });

      const missingPassword = loadConfig({
        NODE_ENV: 'production',
        DATA_DIR: dir,
        DATABASE_URL: `file:${join(dir, 'prod.db')}`,
      });
      await expect(seedProductionAdmin(db, missingPassword)).rejects.toThrow(/SEED_PASSWORD/);
      await expect(resetDatabase(db, config, new FileStorage(join(dir, 'files')))).rejects.toThrow(/生产环境禁止/);
    } finally {
      await db.close();
    }
  });

  it('生产环境开启 DEMO_MODE 或使用 FAKE_NOW 配置无效', () => {
    expect(() => loadConfig({ NODE_ENV: 'production', DEMO_MODE: '1' })).toThrow(/DEMO_MODE/);
    expect(() => loadConfig({ NODE_ENV: 'production', FAKE_NOW: '2026-12-02T00:00:00.000Z' })).toThrow(/FAKE_NOW/);
    expect(() => loadConfig({ NODE_ENV: 'production', REPORT_TRACK_SCHEDULE: '0' })).not.toThrow();
  });
});
