#!/usr/bin/env node
/**
 * 本地 mock 前端构建入口。
 *
 * mock 制品只能输出到 dist-mock/，不得覆盖正式 dist/，也不得发布到公网。
 */

import { existsSync, rmSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const outDir = join(root, 'dist-mock');
const tscBin = join(root, 'node_modules', 'typescript', 'bin', 'tsc');
const viteBin = join(root, 'node_modules', 'vite', 'bin', 'vite.js');

function run(label, command, args, env) {
  console.log(`\n[build:mock] ${label}`);
  const result = spawnSync(command, args, {
    cwd: root,
    env,
    stdio: 'inherit',
    shell: false,
  });
  if (result.error) {
    console.error(`[build:mock] ${label} 无法启动：${result.error.message}`);
    process.exitCode = 2;
    return false;
  }
  if (result.status !== 0) {
    console.error(`[build:mock] ${label} 失败（退出码 ${result.status ?? 'null'}）。`);
    process.exitCode = 1;
    return false;
  }
  return true;
}

function main() {
  if (!existsSync(tscBin) || !existsSync(viteBin)) {
    console.error('[build:mock] 缺少本地构建依赖。请先执行 npm ci --include=dev。');
    process.exitCode = 2;
    return;
  }

  const env = {
    ...process.env,
    NODE_ENV: 'production',
    VITE_API_MODE: 'mock',
  };

  console.log(`[build:mock] 清理 ${outDir}`);
  rmSync(outDir, { recursive: true, force: true });

  if (!run('TypeScript 类型检查', process.execPath, [tscBin, '-b'], env)) return;
  if (!run('Vite mock 构建', process.execPath, [viteBin, 'build', '--mode', 'mock', '--outDir', 'dist-mock'], env)) return;
  console.log(`\n[build:mock] 完成：${outDir}（仅限本地开发/演示，禁止发布到公网）`);
}

main();
