import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../app.js';

const VERSION = '1.0.0';

export async function registerHealthRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  app.get('/healthz', async () => ({ status: 'ok', version: VERSION, time: ctx.clock.nowIso() }));
  app.get('/readyz', async (_request, reply) => {
    try {
      await ctx.db.one(ctx.db.client, 'SELECT 1 AS x');
      const migrations = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM schema_migrations');
      if (Number(migrations?.c ?? 0) < 1) throw new Error('no migration');
      return {
        status: 'ready',
        version: VERSION,
        migrations: Number(migrations?.c ?? 0),
        time: ctx.clock.nowIso(),
        frontend: { ok: ctx.frontendArtifact.ok, apiMode: ctx.frontendArtifact.apiMode },
      };
    } catch (error) {
      return reply.code(503).send({
        status: 'not-ready',
        version: VERSION,
        error: (error as Error).message,
        frontend: { ok: ctx.frontendArtifact.ok, apiMode: ctx.frontendArtifact.apiMode },
      });
    }
  });
}
