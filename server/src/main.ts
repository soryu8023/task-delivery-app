import { mkdir } from 'node:fs/promises';
import { buildApp } from './app.js';
import { loadConfig } from './config.js';
import { assertFrontendArtifact } from './frontend-artifact.js';
import { Db } from './db/client.js';
import { migrate } from './db/migrate.js';
import { seedDemo, seedProductionAdmin, resetDatabase } from './db/seed.js';
import { FileStorage } from './storage/files.js';

async function openDb(config: ReturnType<typeof loadConfig>): Promise<Db> {
  await mkdir(config.DATA_DIR, { recursive: true });
  const db = new Db(config.databaseUrl);
  await db.init();
  return db;
}

async function main(): Promise<void> {
  const config = loadConfig(process.env);
  const command = process.argv[2];
  // 先校验前端制品，再打开数据库/执行种子；避免启动失败时产生数据副作用。
  const frontendArtifact = command ? undefined : assertFrontendArtifact(config, config.staticDir, console);
  await mkdir(config.DATA_DIR, { recursive: true });
  const db = await openDb(config);
  const storage = new FileStorage(`${config.DATA_DIR}/files`);
  try {
    if (command === 'migrate') {
      const result = await migrate(db);
      console.log(JSON.stringify({ ok: true, ...result }));
      return;
    }
    if (command === 'seed') {
      const result = await migrate(db);
      const seeded =
        config.NODE_ENV === 'production' ? await seedProductionAdmin(db, config) : await seedDemo(db, config, storage);
      console.log(JSON.stringify({ ok: true, migrations: result, ...seeded }));
      return;
    }
    if (command === 'seed-admin') {
      const result = await migrate(db);
      const seeded = await seedProductionAdmin(db, config);
      console.log(JSON.stringify({ ok: true, migrations: result, ...seeded }));
      return;
    }
    if (command === 'reset') {
      if (config.NODE_ENV === 'production') {
        console.error('生产环境禁止重置数据库');
        process.exitCode = 2;
        return;
      }
      if (!process.argv.includes('--yes')) {
        console.error('重置会清空演示数据，请追加 --yes 确认');
        process.exitCode = 2;
        return;
      }
      await resetDatabase(db, config, storage);
      console.log(JSON.stringify({ ok: true, reset: true, seedVersion: config.SEED_VERSION }));
      return;
    }
    if (config.AUTO_MIGRATE) await migrate(db);
    const userCount = await db.one<{ c: number }>(db.client, 'SELECT COUNT(*) AS c FROM users');
    if (Number(userCount?.c ?? 0) === 0) {
      if (config.NODE_ENV === 'production') {
        console.warn('生产环境空库启动：未自动写入演示数据，请显式执行 seed-admin 创建初始管理员');
      } else {
        await seedDemo(db, config, storage);
      }
    }
    const app = await buildApp({ config, db, logger: true, frontendArtifact });
    await app.listen({ port: config.PORT, host: config.HOST });
    console.log(`Workplan API listening on http://${config.HOST}:${config.PORT} (database: ${config.databaseUrl})`);
  } finally {
    if (command) await db.close();
  }
}

main().catch((error) => {
  console.error(error);
  process.exitCode = 1;
});
