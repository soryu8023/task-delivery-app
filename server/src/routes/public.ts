import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../app.js';

/**
 * 公共运行时配置：登录页也需要判断是否处于演示环境。
 * 仅暴露一个布尔值，不返回账号、种子版本、数据库路径等敏感信息。
 */
export async function registerPublicRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get('/api/v1/public/config', async (_request, reply) => {
    reply.header('Cache-Control', 'no-store');
    return { demoMode: ctx.config.DEMO_MODE };
  });
}
