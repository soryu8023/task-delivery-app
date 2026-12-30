import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig, type Config } from '../../src/config.js';
import { assertFrontendArtifact, inspectFrontendArtifact } from '../../src/frontend-artifact.js';

const COMMIT = '1a0a9e1f4780bf8d6210635e44bd65437bdd122f';
const GOOD_JS = 'console.log("/api/v1");fetch("auth/session");fetch("public/config");\n';
const dirs: string[] = [];

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

const silentLogger = { info: () => undefined, warn: () => undefined };

function configFor(dir: string, check: 'off' | 'warn' | 'enforce', nodeEnv = 'test'): Config {
  return loadConfig({
    NODE_ENV: nodeEnv,
    STATIC_DIR: dir,
    FRONTEND_ARTIFACT_CHECK: check,
    DEMO_MODE: '0',
    DATA_DIR: dir,
    LOG_LEVEL: 'silent',
  });
}

async function fixture(options: { apiMode?: 'server' | 'mock'; meta?: boolean; js?: string; hash?: string } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'workplan-artifact-'));
  dirs.push(dir);
  await mkdir(join(dir, 'assets'), { recursive: true });
  const index = Buffer.from(
    '<!doctype html><html><body><div id="root"></div><script type="module" src="/assets/index-abc.js"></script></body></html>\n',
  );
  const js = Buffer.from(options.js ?? GOOD_JS);
  await writeFile(join(dir, 'index.html'), index);
  await writeFile(join(dir, 'assets', 'index-abc.js'), js);
  if (options.meta !== false) {
    const meta = {
      schemaVersion: 1,
      commit: COMMIT,
      dirty: false,
      apiMode: options.apiMode ?? 'server',
      viteMode: 'production',
      builtAt: '2026-12-07T10:00:00.000Z',
      toolchain: { node: '22.23.5', npm: '10.9.9', vite: '6.4.6' },
      index: { sha256: sha256(index), script: '/assets/index-abc.js' },
      assets: [
        { path: 'assets/index-abc.js', bytes: js.byteLength, sha256: options.hash ?? sha256(js) },
      ],
    };
    await writeFile(join(dir, '.build-meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
  }
  return dir;
}

afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe('frontend artifact 校验', () => {
  it('server 制品通过，并返回 JS 文件与 hash', async () => {
    const dir = await fixture();
    const status = inspectFrontendArtifact(dir);
    expect(status.ok).toBe(true);
    expect(status.apiMode).toBe('server');
    expect(status.jsFile).toBe('/assets/index-abc.js');
    expect(status.jsSha256).toMatch(/^[0-9a-f]{64}$/);
  });

  it('mock 制品被识别，enforce 拒绝启动', async () => {
    const dir = await fixture({ apiMode: 'mock' });
    const status = inspectFrontendArtifact(dir);
    expect(status.ok).toBe(false);
    expect(status.apiMode).toBe('mock');
    expect(() => assertFrontendArtifact(configFor(dir, 'enforce'), dir, silentLogger)).toThrow(/mock 构建/);
  });

  it('mock 制品在 warn 模式下返回失败状态但允许继续', async () => {
    const dir = await fixture({ apiMode: 'mock' });
    const status = assertFrontendArtifact(configFor(dir, 'warn'), dir, silentLogger);
    expect(status.ok).toBe(false);
    expect(status.apiMode).toBe('mock');
  });

  it('缺少 meta 时无法证明构建模式', async () => {
    const dir = await fixture({ meta: false });
    const status = inspectFrontendArtifact(dir);
    expect(status.ok).toBe(false);
    expect(status.apiMode).toBe('unknown');
    expect(status.reason).toContain('.build-meta.json');
  });

  it('JS hash 不一致时失败', async () => {
    const dir = await fixture({ hash: '0'.repeat(64) });
    const status = inspectFrontendArtifact(dir);
    expect(status.ok).toBe(false);
    expect(status.reason).toContain('SHA-256');
  });

  it('JS 缺少 API 正向标记时失败（防止伪造 meta）', async () => {
    const dir = await fixture({ js: 'console.log("mock only")\n' });
    const status = inspectFrontendArtifact(dir);
    expect(status.ok).toBe(false);
    expect(status.reason).toContain('/api/v1');
  });

  it('没有 index.html 视为 API-only not-served', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'workplan-artifact-empty-'));
    dirs.push(dir);
    const status = inspectFrontendArtifact(dir);
    expect(status.ok).toBe(true);
    expect(status.apiMode).toBe('not-served');
  });

  it('静态目录不存在返回 missing；显式 STATIC_DIR + enforce 拒绝启动', () => {
    const missing = join(tmpdir(), `workplan-artifact-missing-${Date.now()}`);
    const status = inspectFrontendArtifact(missing);
    expect(status.ok).toBe(false);
    expect(status.apiMode).toBe('missing');

    const explicit = configFor(missing, 'enforce', 'production');
    expect(explicit.staticDirExplicit).toBe(true);
    expect(() => assertFrontendArtifact(explicit, missing, silentLogger)).toThrow(/静态目录不存在/);

    const implicit = loadConfig({
      NODE_ENV: 'production',
      FRONTEND_ARTIFACT_CHECK: 'enforce',
      DEMO_MODE: '0',
      DATA_DIR: missing,
      LOG_LEVEL: 'silent',
    });
    expect(implicit.staticDirExplicit).toBe(false);
    expect(() => assertFrontendArtifact(implicit, missing, silentLogger)).not.toThrow();
  });

  it('off 模式跳过拒绝逻辑', async () => {
    const dir = await fixture({ apiMode: 'mock' });
    const status = assertFrontendArtifact(configFor(dir, 'off'), dir, silentLogger);
    expect(status.ok).toBe(false);
    expect(status.apiMode).toBe('mock');
  });
});
