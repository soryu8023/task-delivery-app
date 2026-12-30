/**
 * 构建模式守卫。
 *
 * `VITE_API_MODE` 是 Vite 构建期变量：未注入 server 时，前端会被打包成
 * 读写 localStorage 的 mock 应用。生产构建必须 fail fast，不能静默产出
 * 可发布的 mock 制品；本地 mock 只能通过显式的 `build:mock` 生成。
 */

const PRODUCTION_MODES = new Set(['production', 'prod']);
const ALLOWED_API_MODES = new Set(['server', 'mock']);

/**
 * @param {{ mode?: string, env?: Record<string, string | undefined>, fileEnv?: Record<string, string | undefined> }} input
 * @returns {'server' | 'mock'}
 */
export function assertBuildApiMode(input = {}) {
  const mode = String(input.mode ?? 'production');
  const env = input.env ?? {};
  const fileEnv = input.fileEnv ?? {};
  const apiMode = env.VITE_API_MODE ?? fileEnv.VITE_API_MODE;

  if (apiMode != null && apiMode !== '' && !ALLOWED_API_MODES.has(apiMode)) {
    throw new Error(
      `VITE_API_MODE 取值非法：${JSON.stringify(apiMode)}。只允许 "server"（正式）或 "mock"（本地演示）。`,
    );
  }

  if (PRODUCTION_MODES.has(mode) && apiMode !== 'server') {
    throw new Error(
      [
        `生产构建必须注入 VITE_API_MODE=server（当前 mode=${mode}，VITE_API_MODE=${apiMode ?? '未设置'}）。`,
        '请使用 npm run build:prod；本地 mock 请使用 npm run build:mock。',
        '禁止把未注入 server 的制品发布到公网。',
      ].join(' '),
    );
  }

  return apiMode === 'server' ? 'server' : 'mock';
}
