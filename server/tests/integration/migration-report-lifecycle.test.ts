import { copyFile, mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { Db } from '../../src/db/client.js';
import { migrate } from '../../src/db/migrate.js';

let dir: string | null = null;

afterEach(async () => {
  if (dir) await rm(dir, { recursive: true, force: true });
  dir = null;
});

describe('002 迁移：任务承诺列与报告替代/唯一当前有效', () => {
  it('历史同批次多份 valid 报告保留最新并标记旧报告过期/替代，唯一索引与不可变触发器生效', async () => {
    dir = await mkdtemp(join(tmpdir(), 'workplan-mig002-'));
    const migrations = join(dir, 'migrations');
    await mkdir(migrations, { recursive: true });
    const source = new URL('../../migrations/', import.meta.url);
    await copyFile(new URL('001_init.sql', source), join(migrations, '001_init.sql'));

    const db = new Db(`file:${join(dir, 'history.db')}`);
    try {
      await db.init();
      const firstRun = await migrate(db, migrations);
      expect(firstRun.applied).toEqual(['001_init']);

      const now = '2026-12-01T00:00:00.000Z';
      await db.run(
        db.client,
        `INSERT INTO users (id, username, display_name, password_hash, system_role, daily_capacity_hours, timezone, created_at, updated_at)
         VALUES ('usr_1', 'owner', 'Owner', 'x', 'admin', 8, 'Asia/Shanghai', ?, ?)`,
        [now, now],
      );
      await db.run(
        db.client,
        `INSERT INTO projects (id, name, description, owner_id, daily_hours_per_member, created_at, updated_at)
         VALUES ('prj_1', '历史项目', '', 'usr_1', 8, ?, ?)`,
        [now, now],
      );
      await db.run(
        db.client,
        `INSERT INTO delivery_batches (id, project_id, name, description, status, submitter_id, approval_epoch, schedule_revision, created_at, updated_at)
         VALUES ('bat_1', 'prj_1', '历史批次', '', 'draft', 'usr_1', 0, 0, ?, ?)`,
        [now, now],
      );
      const insertReport = (id: string, generatedAt: string) =>
        db.run(
          db.client,
          `INSERT INTO risk_reports (id, batch_id, project_id, generated_by, generated_at, as_of_date, status, conclusion, blocked_count, attention_count, basis_json)
           VALUES (?, 'bat_1', 'prj_1', 'usr_1', ?, '2026-12-01', 'valid', '旧结论', 0, 0, '{}')`,
          [id, generatedAt],
        );
      await insertReport('rpt_old_1', '2026-12-01T01:00:00.000Z');
      await insertReport('rpt_old_2', '2026-12-01T02:00:00.000Z');
      await insertReport('rpt_latest', '2026-12-01T03:00:00.000Z');

      await copyFile(new URL('002_task_commitment_report_lifecycle.sql', source), join(migrations, '002_task_commitment_report_lifecycle.sql'));
      const secondRun = await migrate(db, migrations);
      expect(secondRun.applied).toEqual(['002_task_commitment_report_lifecycle']);
      expect(secondRun.skipped).toEqual(['001_init']);

      const reports = await db.all<Record<string, any>>(
        db.client,
        'SELECT id, status, expired_reason, superseded_by_report_id FROM risk_reports ORDER BY generated_at',
      );
      expect(reports.find((r) => r.id === 'rpt_latest')).toMatchObject({
        status: 'valid',
        expired_reason: null,
        superseded_by_report_id: null,
      });
      for (const oldId of ['rpt_old_1', 'rpt_old_2']) {
        expect(reports.find((r) => r.id === oldId)).toMatchObject({
          status: 'expired',
          expired_reason: 'SUPERSEDED_BY_NEW_REPORT',
          superseded_by_report_id: 'rpt_latest',
        });
      }
      const duplicates = await db.all(
        db.client,
        "SELECT batch_id, COUNT(*) AS c FROM risk_reports WHERE status='valid' GROUP BY batch_id HAVING c > 1",
      );
      expect(duplicates).toHaveLength(0);
      const events = await db.all<Record<string, any>>(
        db.client,
        "SELECT * FROM report_expiration_events WHERE trigger_type='SUPERSEDED_BY_NEW_REPORT' ORDER BY report_id",
      );
      expect(events.map((e) => e.report_id)).toEqual(['rpt_old_1', 'rpt_old_2']);
      expect(events.every((e) => e.trigger_object_id === 'rpt_latest')).toBe(true);

      // 唯一当前有效索引阻止同一批次出现第二份 valid
      await expect(insertReport('rpt_conflict', '2026-12-01T04:00:00.000Z')).rejects.toThrow();

      // 替代关系写入后不可篡改
      await expect(
        db.run(db.client, "UPDATE risk_reports SET superseded_by_report_id=NULL WHERE id='rpt_old_1'"),
      ).rejects.toThrow(/immutable/);

      // 任务承诺列可读写
      await db.run(
        db.client,
        `INSERT INTO lists (id, name, scope, owner_id, is_inbox, sort_order, created_at, updated_at)
         VALUES ('lst_1', '收件箱', 'personal', 'usr_1', 1, 0, ?, ?)`,
        [now, now],
      );
      await db.run(
        db.client,
        `INSERT INTO tasks (id, title, description, list_id, creator_id, priority, status, recurrence, version, created_at, updated_at, commitment_date)
         VALUES ('tsk_1', '承诺任务', '', 'lst_1', 'usr_1', 'medium', 'todo', 'none', 1, ?, ?, '2026-12-15')`,
        [now, now],
      );
      const task = await db.one<{ commitment_date: string }>(db.client, "SELECT commitment_date FROM tasks WHERE id='tsk_1'");
      expect(task?.commitment_date).toBe('2026-12-15');

      const versions = await db.all<{ version: string; checksum: string }>(
        db.client,
        'SELECT version, checksum FROM schema_migrations ORDER BY version',
      );
      expect(versions.map((v) => v.version)).toEqual(['001_init', '002_task_commitment_report_lifecycle']);
      expect(versions.every((v) => /^[a-f0-9]{64}$/.test(v.checksum))).toBe(true);
    } finally {
      await db.close();
    }
  });
});
