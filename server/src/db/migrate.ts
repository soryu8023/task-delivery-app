import { createHash } from 'node:crypto';
import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { Db, Executor } from './client.js';

export interface MigrationResult {
  applied: string[];
  skipped: string[];
}

const migrationDir = new URL('../../migrations/', import.meta.url).pathname;

export async function migrate(db: Db, dir = migrationDir, exec: Executor = db.client): Promise<MigrationResult> {
  await db.run(exec, `CREATE TABLE IF NOT EXISTS schema_migrations (
    version TEXT PRIMARY KEY,
    checksum TEXT NOT NULL,
    applied_at TEXT NOT NULL
  )`);
  const files = (await readdir(dir)).filter((f) => f.endsWith('.sql')).sort();
  const applied: string[] = [];
  const skipped: string[] = [];
  for (const file of files) {
    const version = file.replace(/\.sql$/, '');
    const sql = await readFile(join(dir, file), 'utf8');
    const checksum = createHash('sha256').update(sql).digest('hex');
    const existing = await db.one<{ checksum: string }>(
      exec,
      'SELECT checksum FROM schema_migrations WHERE version = ?',
      [version],
    );
    if (existing) {
      if (existing.checksum !== checksum) {
        throw new Error(`迁移 ${version} 校验和不一致：数据库 ${existing.checksum.slice(0, 12)}，文件 ${checksum.slice(0, 12)}`);
      }
      skipped.push(version);
      continue;
    }
    // 设计 §9.1/§9.3：每个迁移文件一个事务，DDL 与版本记录同提交、失败整体回滚。
    // exec 为外部事务（resetDatabase 传入 tx）时复用外层事务，避免 libSQL 嵌套事务。
    const apply = async (runner: Executor) => {
      // DDL 文件包含触发器（含 BEGIN/END），executeMultiple 才能正确按语句拆分执行。
      await runner.executeMultiple(sql);
      await db.run(runner, 'INSERT INTO schema_migrations (version, checksum, applied_at) VALUES (?, ?, ?)', [
        version,
        checksum,
        new Date().toISOString(),
      ]);
    };
    if (exec === db.client) {
      await db.tx(apply);
    } else {
      await apply(exec);
    }
    applied.push(version);
  }
  return { applied, skipped };
}
