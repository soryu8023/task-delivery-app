#!/usr/bin/env node
/**
 * 正式前端构建入口。
 *
 * 默认 `npm run build` 也走这里：显式注入 VITE_API_MODE=server，清理旧 dist，
 * 类型检查后构建，并立即执行独立制品校验。任何一步失败都不会留下可发布 dist。
 */

import { existsSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const distDir = join(root, 'dist');
const tscBin = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
const viteBin = join(root, 'node_modules', 'vite', 'bin', 'vite.js');

function run(label, command, args, env) {
  console.log(`\n[build:prod] ${label}`);
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    stdio: 'inherit',
    shell: false,
  });
  if (result.error) {
    console.error(`[build:prod] ${label} 无法启动：${result.error.message}`);
    process.exitCode = 2;
    return false;
  }
  if (result.status !== 0) {
    console.error(`[build:prod] ${label} 失败（退出码 ${result.status ?? 'null'}）。`);
    process.exitCode = 1;
    return false;
  }
  return true;
}

function main() {
  if (!existsSync(tscBin) || !existsSync(viteBin)) {
    console.error('[build:prod] 缺少本地构建依赖。请先执行 npm ci --include=dev。');
    process.exitCode = 2;
    return;
  }

  const env = {
    ...process.env,
    NODE_ENV: 'production',
    VITE_API_MODE: 'server',
  };

  console.log(`[build:prod] 清理 ${distDir}`);
  rmSync(distDir, { recursive: true, force: true });

  if (!run('TypeScript 类型检查', process.execPath, [tscBin, '-b'], env)) return;
  if (!run('Vite 生产构建', process.execPath, [viteBin, 'build', '--mode', 'production'], env)) return;

  const verifyArgs = [join(root, 'scripts', 'verify-dist.mjs')];
  if (process.env.VERIFY_DIST_ALLOW_DIRTY === '1') {
    console.warn('[build:prod] 已启用 VERIFY_DIST_ALLOW_DIRTY=1；该构建不得作为正式发布证据。');
    verifyArgs.push('--allow-dirty');
  }
  run('制品校验', process.execPath, verifyArgs, env);
}

main();
