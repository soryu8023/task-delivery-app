import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { isAbsolute, join, relative, resolve } from 'node:path';
import type { Config } from './config.js';

export type FrontendApiMode = 'server' | 'mock' | 'missing' | 'not-served' | 'unknown';

export interface FrontendArtifactStatus {
  ok: boolean;
  apiMode: FrontendApiMode;
  reason?: string;
  jsFile?: string;
  jsSha256?: string;
}

export interface ArtifactLogger {
  info(message: string): void;
  warn(message: string): void;
}

const REQUIRED_JS_MARKERS = ['/api/v1', 'auth/session', 'public/config'];

function sha256(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

function extractModuleScript(html: string): string | null {
  const tags = [...html.matchAll(/<script\b[^>]*>/gi)].map((match) => match[0]);
  const modules = tags.filter((tag) => /\btype\s*=\s*["']module["']/i.test(tag));
  const sources = modules
    .map((tag) => tag.match(/\bsrc\s*=\s*["']([^"']+)["']/i)?.[1])
    .filter((src): src is string => typeof src === 'string');
  return sources.length === 1 ? sources[0] : null;
}

function safeAssetPath(root: string, rel: string): string | null {
  if (!rel || isAbsolute(rel)) return null;
  const full = resolve(root, rel);
  const back = relative(root, full);
  if (back === '' || back.startsWith('..') || isAbsolute(back)) return null;
  return full;
}

/**
 * 只读检查静态目录中的前端制品，不抛异常。供启动校验与 /readyz 复用。
 */
export function inspectFrontendArtifact(staticDir: string): FrontendArtifactStatus {
  if (!existsSync(staticDir) || !statSync(staticDir).isDirectory()) {
    return { ok: false, apiMode: 'missing', reason: `前端静态目录不存在：${staticDir}` };
  }

  const indexPath = join(staticDir, 'index.html');
  if (!existsSync(indexPath)) {
    return { ok: true, apiMode: 'not-served', reason: '静态目录没有 index.html（API-only 部署）' };
  }

  let indexHtml: Buffer;
  try {
    indexHtml = readFileSync(indexPath);
  } catch (error) {
    return { ok: false, apiMode: 'unknown', reason: `无法读取 index.html：${(error as Error).message}` };
  }

  const script = extractModuleScript(indexHtml.toString('utf8'));
  if (!script) {
    return { ok: false, apiMode: 'unknown', reason: 'index.html 未恰好引用一个 module script' };
  }

  const metaPath = join(staticDir, '.build-meta.json');
  if (!existsSync(metaPath)) {
    return { ok: false, apiMode: 'unknown', reason: '缺少 .build-meta.json，无法证明制品构建模式' };
  }

  let meta: any;
  try {
    meta = JSON.parse(readFileSync(metaPath, 'utf8'));
  } catch (error) {
    return { ok: false, apiMode: 'unknown', reason: `.build-meta.json 不是合法 JSON：${(error as Error).message}` };
  }

  if (meta?.schemaVersion !== 1) {
    return { ok: false, apiMode: 'unknown', reason: `.build-meta.json schemaVersion 不受支持：${meta?.schemaVersion}` };
  }
  if (meta.apiMode === 'mock') {
    return { ok: false, apiMode: 'mock', reason: '前端制品是 mock 构建（VITE_API_MODE 未注入 server）' };
  }
  if (meta.apiMode !== 'server') {
    return { ok: false, apiMode: 'unknown', reason: `.build-meta.json apiMode 非法：${JSON.stringify(meta.apiMode)}` };
  }
  if (meta.viteMode !== 'production') {
    return { ok: false, apiMode: 'unknown', reason: `.build-meta.json viteMode 不是 production：${JSON.stringify(meta.viteMode)}` };
  }
  if (meta.index?.script !== script) {
    return {
      ok: false,
      apiMode: 'unknown',
      reason: `.build-meta.json index.script 与 index.html 不一致（meta=${meta.index?.script} html=${script}）`,
    };
  }
  if (meta.index?.sha256 !== sha256(indexHtml)) {
    return { ok: false, apiMode: 'unknown', reason: '.build-meta.json index.sha256 与磁盘 index.html 不一致' };
  }

  const asset = Array.isArray(meta.assets)
    ? meta.assets.find((item: any) => item?.path === script.replace(/^\//, ''))
    : undefined;
  if (!asset) {
    return { ok: false, apiMode: 'unknown', reason: `assets 未记录 index.html 引用的脚本：${script}` };
  }
  const jsPath = safeAssetPath(staticDir, asset.path);
  if (!jsPath || !existsSync(jsPath) || !statSync(jsPath).isFile()) {
    return { ok: false, apiMode: 'unknown', reason: `index.html 引用的脚本不存在：${script}` };
  }

  let js: Buffer;
  try {
    js = readFileSync(jsPath);
  } catch (error) {
    return { ok: false, apiMode: 'unknown', reason: `无法读取前端脚本：${(error as Error).message}` };
  }
  const jsSha256 = sha256(js);
  if (asset.sha256 !== jsSha256) {
    return { ok: false, apiMode: 'unknown', reason: `前端脚本 SHA-256 与 meta 不一致：${script}` };
  }
  const text = js.toString('utf8');
  for (const marker of REQUIRED_JS_MARKERS) {
    if (!text.includes(marker)) {
      return { ok: false, apiMode: 'unknown', reason: `前端脚本缺少 server 模式标记 ${marker}，疑似 mock 制品` };
    }
  }

  return { ok: true, apiMode: 'server', jsFile: script, jsSha256 };
}

function actionableMessage(config: Config, staticDir: string, status: FrontendArtifactStatus): string {
  return [
    '前端制品校验失败，拒绝以正式模式启动。',
    `期望 VITE_API_MODE=server，实际：${status.apiMode}${status.reason ? `（${status.reason}）` : ''}。`,
    `静态目录：${staticDir}`,
    '修复：在构建机执行 npm run build:prod 与 npm run build:server，然后重启服务。',
    '回滚：仅可切回上一份 server 模式制品；不要回滚到 mock 制品。',
    `检查策略：FRONTEND_ARTIFACT_CHECK=${config.frontendArtifactCheck}。`,
  ].join('\n');
}

/**
 * 生产启动兜底：enforce 时拒绝 mock/无 meta 制品；warn 仅用于紧急回滚。
 */
export function assertFrontendArtifact(
  config: Config,
  staticDir: string,
  logger?: ArtifactLogger,
): FrontendArtifactStatus {
  const status = inspectFrontendArtifact(staticDir);
  if (config.frontendArtifactCheck === 'off') {
    return status;
  }

  if (status.ok && status.apiMode === 'server') {
    logger?.info(
      `frontend artifact verified: apiMode=server, file=${status.jsFile ?? 'unknown'}, sha256=${status.jsSha256 ?? 'unknown'}`,
    );
    return status;
  }

  if (status.apiMode === 'not-served') {
    logger?.info(`frontend artifact check: ${status.reason ?? 'not served'}`);
    return status;
  }

  if (status.apiMode === 'missing' && !config.staticDirExplicit) {
    // 默认 ./dist 不存在时允许 API-only 部署；显式 STATIC_DIR 缺失才是配置错误。
    logger?.warn(`frontend artifact check: ${status.reason ?? 'frontend dist missing'}；按 API-only 继续。`);
    return status;
  }

  const message = actionableMessage(config, staticDir, status);
  if (config.frontendArtifactCheck === 'enforce') {
    throw new Error(message);
  }
  logger?.warn(`${message}\n当前为 warn 模式，继续启动；请尽快修复，不得把该状态当作正式发布通过。`);
  return status;
}
