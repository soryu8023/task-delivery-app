import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { buildApp } from '../../src/app.js';
import { loadConfig } from '../../src/config.js';
import { Db } from '../../src/db/client.js';
import { migrate } from '../../src/db/migrate.js';
import { createTestApp, type TestApp } from '../helpers/app.js';

const GOOD_JS = 'console.log("/api/v1");fetch("auth/session");fetch("public/config");\n';
const dirs: string[] = [];
let ctx: TestApp | null = null;

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

async function artifactFixture(apiMode: 'server' | 'mock'): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'workplan-static-'));
  dirs.push(dir);
  await mkdir(join(dir, 'assets'), { recursive: true });
  const index = Buffer.from(
    '<!doctype html><html><body><div id="root"></div><script type="module" src="/assets/index-abc.js"></script></body></html>\n',
  );
  const js = Buffer.from(GOOD_JS);
  await writeFile(join(dir, 'index.html'), index);
  await writeFile(join(dir, 'assets', 'index-abc.js'), js);
  const meta = {
    schemaVersion: 1,
    commit: '1a0a9e1f4780bf8d6210635e44bd65437bdd122f',
    dirty: false,
    apiMode,
    viteMode: 'production',
    builtAt: '2026-12-07T10:00:00.000Z',
    toolchain: { node: '22.23.5', npm: '10.9.9', vite: '6.4.6' },
    index: { sha256: sha256(index), script: '/assets/index-abc.js' },
    assets: [{ path: 'assets/index-abc.js', bytes: js.byteLength, sha256: sha256(js) }],
  };
  await writeFile(join(dir, '.build-meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
  return dir;
}

afterEach(async () => {
  if (ctx) await ctx.close();
  ctx = null;
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('静态服务与前端制品状态', () => {
  it('server 制品：/readyz 暴露 frontend.ok=true，index 不缓存，assets immutable', async () => {
    const staticDir = await artifactFixture('server');
    ctx = await createTestApp({ FRONTEND_ARTIFACT_CHECK: 'warn' }, true, undefined, { staticDir });

    const ready = await ctx.app.inject({ method: 'GET', url: '/readyz' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json().frontend).toEqual({ ok: true, apiMode: 'server' });

    const root = await ctx.app.inject({ method: 'GET', url: '/' });
    expect(root.statusCode).toBe(200);
    expect(root.headers['content-type']).toContain('text/html');
    expect(root.headers['cache-control']).toBe('no-cache');

    const deepLink = await ctx.app.inject({ method: 'GET', url: '/tasks' });
    expect(deepLink.statusCode).toBe(200);
    expect(deepLink.headers['cache-control']).toBe('no-cache');

    const asset = await ctx.app.inject({ method: 'GET', url: '/assets/index-abc.js' });
    expect(asset.statusCode).toBe(200);
    expect(asset.headers['cache-control']).toBe('public, max-age=31536000, immutable');
  });

  it('缺失的 /assets/* 与带扩展名资源返回 404，不回退 HTML', async () => {
    const staticDir = await artifactFixture('server');
    ctx = await createTestApp({ FRONTEND_ARTIFACT_CHECK: 'warn' }, true, undefined, { staticDir });

    const missingJs = await ctx.app.inject({ method: 'GET', url: '/assets/missing.js' });
    expect(missingJs.statusCode).toBe(404);
    expect(missingJs.headers['content-type']).not.toContain('text/html');

    const missingIcon = await ctx.app.inject({ method: 'GET', url: '/favicon.ico' });
    expect(missingIcon.statusCode).toBe(404);
    expect(missingIcon.headers['content-type']).not.toContain('text/html');
  });

  it('mock 制品在 warn 模式下可启动，但 /readyz 暴露 ok=false', async () => {
    const staticDir = await artifactFixture('mock');
    ctx = await createTestApp({ FRONTEND_ARTIFACT_CHECK: 'warn' }, true, undefined, { staticDir });

    const ready = await ctx.app.inject({ method: 'GET', url: '/readyz' });
    expect(ready.statusCode).toBe(200);
    expect(ready.json().frontend).toEqual({ ok: false, apiMode: 'mock' });
  });

  it('enforce 下 mock 制品启动失败，不进入 listen', async () => {
    const staticDir = await artifactFixture('mock');
    const dir = await mkdtemp(join(tmpdir(), 'workplan-enforce-'));
    dirs.push(dir);
    const config = loadConfig({
      NODE_ENV: 'test',
      DATABASE_URL: `file:${join(dir, 'test.db')}`,
      DATA_DIR: dir,
      DEMO_MODE: '0',
      STATIC_DIR: staticDir,
      FRONTEND_ARTIFACT_CHECK: 'enforce',
      LOG_LEVEL: 'silent',
    });
    const db = new Db(config.databaseUrl);
    await db.init();
    await migrate(db);
    try {
      await expect(buildApp({ config, db, logger: false })).rejects.toThrow(/拒绝以正式模式启动/);
    } finally {
      await db.close();
    }
  });
});
