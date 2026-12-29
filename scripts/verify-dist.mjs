#!/usr/bin/env node
/**
 * 前端制品校验器。
 *
 * 目标不是“构建脚本自己说自己通过”，而是独立读取 dist 磁盘内容，正向断言：
 * - index.html 恰好引用一个 module script；
 * - 该 JS 含 /api/v1、auth/session、public/config；
 * - .build-meta.json 的 apiMode/commit/dirty/index/assets 与磁盘一致。
 *
 * 退出码：0 通过；1 制品不合格；2 用法/环境错误。
 */

import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

export const SUPPORTED_SCHEMA_VERSION = 1;
const REQUIRED_JS_MARKERS = ['/api/v1', 'auth/session', 'public/config'];
const MAX_REPORTED_ERRORS = 20;

export function sha256(data) {
  return createHash('sha256').update(data).digest('hex');
}

function sha256File(path) {
  return sha256(readFileSync(path));
}

function listFiles(root, current = root) {
  const out = [];
  for (const name of readdirSync(current).sort()) {
    const full = join(current, name);
    const info = statSync(full);
    if (info.isDirectory()) {
      out.push(...listFiles(root, full));
    } else if (info.isFile()) {
      out.push(relative(root, full).split(sep).join('/'));
    }
  }
  return out;
}

export function extractModuleScripts(html) {
  const tags = [...html.matchAll(/<script\b[^>]*>/gi)].map((m) => m[0]);
  const modules = tags.filter((tag) => /\btype\s*=\s*["']module["']/i.test(tag));
  return modules
    .map((tag) => tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1])
    .filter((src) => typeof src === 'string');
}

export function readGitInfo(cwd = process.cwd()) {
  const base = { commit: null, dirty: null, error: null };
  try {
    const commit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
    const status = execFileSync('git', ['status', '--porcelain'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    return { commit, dirty: status.trim().length > 0, error: null };
  } catch (error) {
    return {
      ...base,
      error: error instanceof Error ? error.message.split('\n')[0] : String(error),
    };
  }
}

function safeRelativePath(root, rel) {
  if (typeof rel !== 'string' || rel === '' || isAbsolute(rel)) return null;
  const full = resolve(root, rel);
  const back = relative(root, full);
  if (back === '' || back.startsWith('..') || isAbsolute(back)) return null;
  return full;
}

function isString(value) {
  return typeof value === 'string' && value.length > 0;
}

/**
 * @param {{ distDir?: string, allowDirty?: boolean, gitInfo?: { commit: string | null, dirty: boolean | null, error: string | null } }} [options]
 */
export function verifyDist(options = {}) {
  const distDir = resolve(options.distDir ?? 'dist');
  const allowDirty = options.allowDirty === true;
  const gitInfo = options.gitInfo ?? readGitInfo(process.cwd());
  const errors = [];
  const warnings = [];
  const result = {
    ok: false,
    distDir,
    errors,
    warnings,
    meta: null,
    script: null,
    jsBytes: null,
    jsSha256: null,
  };

  const fail = (message) => errors.push(message);

  if (!existsSync(distDir) || !statSync(distDir).isDirectory()) {
    fail(`前端制品目录不存在：${distDir}。请先执行 npm run build:prod。`);
    return result;
  }

  const indexPath = join(distDir, 'index.html');
  if (!existsSync(indexPath)) {
    fail(`缺少 ${indexPath}。请先执行 npm run build:prod。`);
    return result;
  }

  const indexHtml = readFileSync(indexPath);
  const indexSha256 = sha256(indexHtml);
  const scripts = extractModuleScripts(indexHtml.toString('utf8'));
  if (scripts.length !== 1) {
    fail(`index.html 必须恰好包含 1 个 module script，实际为 ${scripts.length} 个。`);
  }
  const script = scripts[0] ?? null;
  result.script = script;
  if (script && !script.startsWith('/assets/')) {
    fail(`index.html 引用的脚本不在 /assets/ 下：${script}`);
  }

  let meta = null;
  const metaPath = join(distDir, '.build-meta.json');
  if (!existsSync(metaPath)) {
    fail('缺少 .build-meta.json：无法证明制品构建模式与来源。请用 npm run build:prod 重建。');
  } else {
    try {
      meta = JSON.parse(readFileSync(metaPath, 'utf8'));
      result.meta = meta;
    } catch (error) {
      fail(`.build-meta.json 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  if (script) {
    const scriptPath = safeRelativePath(distDir, script.replace(/^\//, ''));
    if (!scriptPath) {
      fail(`脚本路径非法或越出 dist：${script}`);
    } else if (!existsSync(scriptPath)) {
      fail(`index.html 引用的脚本不存在：${script}`);
    } else {
      const body = readFileSync(scriptPath);
      result.jsBytes = body.byteLength;
      result.jsSha256 = sha256(body);
      const text = body.toString('utf8');
      for (const marker of REQUIRED_JS_MARKERS) {
        if (!text.includes(marker)) fail(`JS 缺少 server 模式正向标记 ${marker}；该制品很可能是 mock 构建。`);
      }
    }
  }

  if (meta) {
    if (meta.schemaVersion !== SUPPORTED_SCHEMA_VERSION) {
      fail(`.build-meta.json schemaVersion 不受支持：${meta.schemaVersion}（期望 ${SUPPORTED_SCHEMA_VERSION}）。`);
    }
    if (meta.apiMode !== 'server') {
      fail(`.build-meta.json apiMode=${JSON.stringify(meta.apiMode)}，正式发布只接受 "server"。`);
    }
    if (meta.viteMode !== 'production') {
      fail(`.build-meta.json viteMode=${JSON.stringify(meta.viteMode)}，正式发布只接受 "production"。`);
    }
    if (!isString(meta.commit) || !/^[0-9a-f]{40}$/.test(meta.commit)) {
      fail(`.build-meta.json commit 不是 40 位 git SHA：${JSON.stringify(meta.commit)}。`);
    }
    if (typeof meta.dirty !== 'boolean') {
      fail('.build-meta.json dirty 必须是布尔值。');
    } else if (meta.dirty && !allowDirty) {
      fail('构建时工作区不干净（meta.dirty=true）；正式发布前请提交改动后重建，或仅在本地用 --allow-dirty。');
    } else if (meta.dirty) {
      warnings.push('已允许 dirty 构建（meta.dirty=true）；该制品不得作为正式发布证据。');
    }
    if (!isString(meta.builtAt) || Number.isNaN(Date.parse(meta.builtAt))) {
      fail('.build-meta.json builtAt 不是合法 ISO 时间。');
    }
    if (!meta.toolchain || typeof meta.toolchain !== 'object') {
      fail('.build-meta.json 缺少 toolchain（node/npm/vite）。');
    } else {
      for (const key of ['node', 'npm', 'vite']) {
        if (!isString(meta.toolchain[key])) fail(`.build-meta.json 缺少 toolchain.${key}。`);
      }
    }
    if (!meta.index || typeof meta.index !== 'object') {
      fail('.build-meta.json 缺少 index。');
    } else {
      if (meta.index.sha256 !== indexSha256) {
        fail(`.build-meta.json index.sha256 与磁盘不一致：meta=${meta.index.sha256} disk=${indexSha256}。`);
      }
      if (meta.index.script !== script) {
        fail(`.build-meta.json index.script 与 index.html 不一致：meta=${meta.index.script} html=${script}。`);
      }
    }
    if (!Array.isArray(meta.assets) || meta.assets.length === 0) {
      fail('.build-meta.json 缺少 assets 数组。');
    } else {
      const seen = new Set();
      for (const asset of meta.assets) {
        if (!asset || typeof asset !== 'object' || !isString(asset.path)) {
          fail('.build-meta.json assets 含无效条目。');
          continue;
        }
        if (seen.has(asset.path)) {
          fail(`.build-meta.json assets 路径重复：${asset.path}`);
          continue;
        }
        seen.add(asset.path);
        const full = safeRelativePath(distDir, asset.path);
        if (!full || !existsSync(full)) {
          fail(`meta 声明的资产不存在：${asset.path}`);
          continue;
        }
        const body = readFileSync(full);
        if (asset.bytes !== body.byteLength) {
          fail(`资产字节数不一致：${asset.path} meta=${asset.bytes} disk=${body.byteLength}`);
        }
        const digest = sha256(body);
        if (asset.sha256 !== digest) {
          fail(`资产 SHA-256 不一致：${asset.path} meta=${asset.sha256} disk=${digest}`);
        }
      }
      if (script && !seen.has(script.replace(/^\//, ''))) {
        fail(`assets 未包含 index.html 引用的脚本：${script}`);
      }
    }

    if (!gitInfo.commit) {
      fail(`无法读取 git commit，不能校验制品来源：${gitInfo.error ?? 'unknown'}`);
    } else if (meta.commit !== gitInfo.commit) {
      fail(`.build-meta.json commit 与当前 HEAD 不一致：meta=${meta.commit} HEAD=${gitInfo.commit}。`);
    }
    if (gitInfo.dirty === null) {
      fail(`无法读取 git 工作区状态：${gitInfo.error ?? 'unknown'}`);
    } else if (gitInfo.dirty && !allowDirty) {
      fail('当前 git 工作区不干净；请提交改动后重建，或仅在本地用 --allow-dirty。');
    } else if (gitInfo.dirty) {
      warnings.push('当前 git 工作区不干净；--allow-dirty 仅用于本地验证。');
    }
  }

  if (errors.length > MAX_REPORTED_ERRORS) {
    const overflow = errors.length - MAX_REPORTED_ERRORS;
    errors.splice(MAX_REPORTED_ERRORS, overflow, `……另有 ${overflow} 项错误未显示。`);
  }

  result.ok = errors.length === 0;
  return result;
}

export function formatVerifyResult(result) {
  const lines = [];
  if (result.ok) {
    lines.push(`制品校验通过：${result.distDir}`);
    lines.push(`  index script: ${result.script}`);
    if (result.jsBytes != null) lines.push(`  js: ${result.jsBytes} bytes, sha256=${result.jsSha256}`);
    if (result.meta) lines.push(`  build: ${result.meta.commit} apiMode=${result.meta.apiMode} at=${result.meta.builtAt}`);
    for (const warning of result.warnings) lines.push(`  [warn] ${warning}`);
  } else {
    lines.push(`制品校验失败：${result.distDir}`);
    for (const error of result.errors) lines.push(`  - ${error}`);
    lines.push('修复：提交代码后执行 npm run build:prod；不要发布未通过校验的 dist。');
  }
  return lines.join('\n');
}

function usage() {
  return [
    '用法：node scripts/verify-dist.mjs [--dir <dir>] [--allow-dirty]',
    '  默认校验 ./dist；--allow-dirty 仅用于本地验证 dirty 构建。',
    '退出码：0 通过；1 制品不合格；2 用法/环境错误。',
  ].join('\n');
}

function parseArgs(argv) {
  const options = { distDir: 'dist', allowDirty: false, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--allow-dirty') {
      options.allowDirty = true;
    } else if (arg === '--dir') {
      const value = argv[i + 1];
      if (!value) throw new Error('--dir 缺少参数');
      options.distDir = value;
      i += 1;
    } else if (arg.startsWith('--dir=')) {
      options.distDir = arg.slice('--dir='.length);
    } else if (arg === '--help' || arg === '-h') {
      options.help = true;
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  return options;
}

function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`${error instanceof Error ? error.message : String(error)}\n\n${usage()}`);
    process.exitCode = 2;
    return;
  }
  if (options.help) {
    console.log(usage());
    return;
  }
  const result = verifyDist({ distDir: options.distDir, allowDirty: options.allowDirty });
  const text = formatVerifyResult(result);
  if (result.ok) console.log(text);
  else console.error(text);
  process.exitCode = result.ok ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main();
}
