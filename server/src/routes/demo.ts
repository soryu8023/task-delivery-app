import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../app.js';
import { requireAuth, authGuard } from '../http/auth.js';
import { sessionPayload } from './auth.js';
import { notFound, validation } from '../http/errors.js';
import { resetDatabase } from '../db/seed.js';
import { audit } from '../audit.js';

export async function registerDemoRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const { db, config, clock } = ctx;

  const ensureDemo = () => {
    if (!config.DEMO_MODE) throw notFound();
  };
  // 生产关闭演示时先返回 404，不暴露演示端点存在性；演示环境仍要求登录。
  const demoGuard = async () => {
    ensureDemo();
  };

  app.get('/api/v1/demo/users', { preHandler: [demoGuard, authGuard] }, async () => {
    ensureDemo();
    const rows = await db.all<Record<string, any>>(db.client, "SELECT id, username, display_name, system_role FROM users WHERE status='active' ORDER BY created_at");
    return { items: rows.map((u) => ({ id: u.id, username: u.username, displayName: u.display_name, systemRole: u.system_role })) };
  });

  app.post('/api/v1/demo/actor', { preHandler: [demoGuard, authGuard] }, async (request, reply) => {
    ensureDemo();
    const auth = requireAuth(request);
    const body = (request.body ?? {}) as { actorId?: string; userId?: string };
    const targetId = body.actorId ?? body.userId;
    if (!targetId) throw validation({ actorId: '演示身份必填' });
    const user = await db.one<Record<string, any>>(db.client, "SELECT * FROM users WHERE id=? AND status='active'", [targetId]);
    if (!user) throw validation({ actorId: '演示账号不存在或已停用' });
    await db.run(db.client, 'UPDATE sessions SET user_id=? WHERE id=?', [targetId, auth.sessionId]);
    const updated = await db.one<Record<string, any>>(
      db.client,
      `SELECT s.*, u.username, u.display_name, u.system_role, u.daily_capacity_hours, u.timezone, u.status
        FROM sessions s JOIN users u ON u.id=s.user_id WHERE s.id=?`,
      [auth.sessionId],
    );
    (request as any).auth = {
      sessionId: auth.sessionId,
      csrfHash: updated!.csrf_hash,
      demoFlags: auth.demoFlags,
      actor: {
        id: updated!.user_id,
        username: updated!.username,
        displayName: updated!.display_name,
        systemRole: updated!.system_role,
        dailyCapacityHours: updated!.daily_capacity_hours,
        timezone: updated!.timezone,
        status: updated!.status,
      },
    };
    return reply.send(sessionPayload(ctx, request));
  });

  app.post('/api/v1/demo/flags', { preHandler: [demoGuard, authGuard] }, async (request) => {
    ensureDemo();
    const auth = requireAuth(request);
    const body = (request.body ?? {}) as Record<string, boolean>;
    const merged = { ...auth.demoFlags, ...body };
    await db.run(
      db.client,
      `INSERT INTO demo_flags (session_id, flags_json, updated_at) VALUES (?, ?, ?)
       ON CONFLICT(session_id) DO UPDATE SET flags_json=excluded.flags_json, updated_at=excluded.updated_at`,
      [auth.sessionId, JSON.stringify(merged), clock.nowIso()],
    );
    return { flags: merged };
  });

  app.post('/api/v1/demo/reset', { preHandler: [demoGuard, authGuard] }, async (request) => {
    ensureDemo();
    const auth = requireAuth(request);
    if (auth.actor.systemRole !== 'admin') {
      throw notFound();
    }
    await resetDatabase(db, config, ctx.storage);
    await audit(db.client, {
      actorId: null,
      action: 'demo.reset',
      objectType: 'system',
      objectId: config.SEED_VERSION,
      requestId: request.reqId,
      ip: request.ip,
      at: clock.nowIso(),
    });
    return { reset: true, seedVersion: config.SEED_VERSION };
  });
}
