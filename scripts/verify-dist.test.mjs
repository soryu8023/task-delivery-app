import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, rm, unlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { verifyDist } from './verify-dist.mjs';

const COMMIT = '1a0a9e1f4780bf8d6210635e44bd65437bdd122f';
const GOOD_JS = 'console.log("/api/v1");fetch("auth/session");fetch("public/config");\n';

function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

async function fixture({ apiMode = 'server', dirty = false, js = GOOD_JS } = {}) {
  const dir = await mkdtemp(join(tmpdir(), 'workplan-verify-'));
  await mkdir(join(dir, 'assets'), { recursive: true });
  const indexHtml = `<!doctype html><html><body><div id="root"></div><script type="module" crossorigin src="/assets/index-abc.js"></script></body></html>\n`;
  const index = Buffer.from(indexHtml);
  const jsBody = Buffer.from(js);
  await writeFile(join(dir, 'index.html'), index);
  await writeFile(join(dir, 'assets', 'index-abc.js'), jsBody);
  const meta = {
    schemaVersion: 1,
    commit: COMMIT,
    dirty,
    apiMode,
    viteMode: 'production',
    builtAt: '2026-12-07T10:00:00.000Z',
    toolchain: { node: '22.23.5', npm: '10.9.9', vite: '6.4.6' },
    index: { sha256: sha256(index), script: '/assets/index-abc.js' },
    assets: [
      { path: 'index.html', bytes: index.byteLength, sha256: sha256(index) },
      { path: 'assets/index-abc.js', bytes: jsBody.byteLength, sha256: sha256(jsBody) },
    ],
  };
  await writeFile(join(dir, '.build-meta.json'), `${JSON.stringify(meta, null, 2)}\n`);
  return { dir, meta };
}

async function cleanup(dir) {
  await rm(dir, { recursive: true, force: true });
}

const gitClean = { commit: COMMIT, dirty: false, error: null };

test('server 制品通过校验，并允许存在历史 hashed assets', async () => {
  const { dir } = await fixture();
  try {
    await writeFile(join(dir, 'assets', 'index-old.js'), 'old');
    const result = verifyDist({ distDir: dir, gitInfo: gitClean });
    assert.equal(result.ok, true, result.errors.join('\n'));
    assert.equal(result.meta.apiMode, 'server');
    assert.equal(result.script, '/assets/index-abc.js');
  } finally {
    await cleanup(dir);
  }
});

test('mock 制品被拒绝', async () => {
  const { dir } = await fixture({ apiMode: 'mock' });
  try {
    const result = verifyDist({ distDir: dir, gitInfo: gitClean });
    assert.equal(result.ok, false);
    assert.match(result.errors.join('\n'), /apiMode="mock"/);
  } finally {
    await cleanup(dir);
  }
});

test('缺少 .build-meta.json 被拒绝', async () => {
  const { dir } = await fixture();
  try {
    await unlink(join(dir, '.build-meta.json'));
    const result = verifyDist({ distDir: dir, gitInfo: gitClean });
    assert.equal(result.ok, false);
    assert.match(result.errors.join('\n'), /缺少 \.build-meta\.json/);
  } finally {
    await cleanup(dir);
  }
});

test('JS 哈希与 meta 不一致被拒绝', async () => {
  const { dir } = await fixture();
  try {
    await writeFile(join(dir, 'assets', 'index-abc.js'), `${GOOD_JS}// tampered\n`);
    const result = verifyDist({ distDir: dir, gitInfo: gitClean });
    assert.equal(result.ok, false);
    assert.match(result.errors.join('\n'), /SHA-256 不一致/);
  } finally {
    await cleanup(dir);
  }
});

test('dirty 构建默认被拒绝，--allow-dirty 通过但记录警告', async () => {
  const { dir } = await fixture({ dirty: true });
  try {
    const rejected = verifyDist({ distDir: dir, gitInfo: { ...gitClean, dirty: true } });
    assert.equal(rejected.ok, false);
    assert.match(rejected.errors.join('\n'), /meta\.dirty=true/);

    const allowed = verifyDist({ distDir: dir, gitInfo: { ...gitClean, dirty: true }, allowDirty: true });
    assert.equal(allowed.ok, true, allowed.errors.join('\n'));
    assert.match(allowed.warnings.join('\n'), /不得作为正式发布证据/);
  } finally {
    await cleanup(dir);
  }
});

test('commit 与当前 HEAD 不一致被拒绝', async () => {
  const { dir } = await fixture();
  try {
    const result = verifyDist({ distDir: dir, gitInfo: { ...gitClean, commit: 'f'.repeat(40) } });
    assert.equal(result.ok, false);
    assert.match(result.errors.join('\n'), /commit 与当前 HEAD 不一致/);
  } finally {
    await cleanup(dir);
  }
});

test('index.html 缺少 module script 被拒绝', async () => {
  const { dir } = await fixture();
  try {
    const index = Buffer.from('<!doctype html><html><body>no script</body></html>');
    await writeFile(join(dir, 'index.html'), index);
    const result = verifyDist({ distDir: dir, gitInfo: gitClean });
    assert.equal(result.ok, false);
    assert.match(result.errors.join('\n'), /恰好包含 1 个 module script/);
  } finally {
    await cleanup(dir);
  }
});

test('JS 缺少 server 模式正向标记被拒绝', async () => {
  const { dir } = await fixture({ js: 'console.log("mock only")\n' });
  try {
    const result = verifyDist({ distDir: dir, gitInfo: gitClean });
    assert.equal(result.ok, false);
    assert.match(result.errors.join('\n'), /缺少 server 模式正向标记/);
  } finally {
    await cleanup(dir);
  }
});
