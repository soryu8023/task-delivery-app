import type { FastifyInstance, FastifyRequest } from 'fastify';
import type { AppContext } from '../app.js';
import { requireAuth, authGuard, revokeUserSessions } from '../http/auth.js';
import { applyReplay, withIdempotency } from '../http/idempotency.js';
import { forbidden, notFound, validation } from '../http/errors.js';
import { hashPassword, validatePassword } from '../domain/password.js';
import { isValidTimeZone } from '../domain/clock.js';
import { newId } from '../domain/ids.js';
import { audit } from '../audit.js';

function requireAdmin(request: FastifyRequest) {
  const auth = requireAuth(request);
  if (auth.actor.systemRole !== 'admin') throw forbidden('仅系统管理员可访问');
  return auth;
}

export async function registerAdminRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const { db, config, clock } = ctx;

  app.get('/api/v1/admin/users', { preHandler: authGuard }, async (request) => {
    requireAdmin(request);
    const rows = await db.all<Record<string, any>>(
      db.client,
      'SELECT id, username, display_name, system_role, daily_capacity_hours, timezone, status, created_at, updated_at FROM users ORDER BY created_at',
    );
    return {
      items: rows.map((u) => ({
        id: u.id,
        username: u.username,
        displayName: u.display_name,
        systemRole: u.system_role,
        dailyCapacityHours: u.daily_capacity_hours,
        timezone: u.timezone,
        status: u.status,
        createdAt: u.created_at,
      })),
    };
  });

  app.post('/api/v1/admin/users', { preHandler: authGuard }, async (request, reply) => {
    const auth = requireAdmin(request);
    const body = (request.body ?? {}) as any;
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'admin.user_create', payload: body },
      async (tx) => {
        const errors: Record<string, string> = {};
        const username = String(body.username ?? '').trim();
        if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) errors.username = '用户名必须为 3–32 位字母/数字/_.-';
        const displayName = String(body.displayName ?? '').trim();
        if (!displayName || displayName.length > 60) errors.displayName = '显示名必填，且不超过 60 个字符';
        const password = String(body.password ?? '');
        const passwordError = validatePassword(password, username);
        if (passwordError) errors.password = passwordError;
        if (Object.keys(errors).length) throw validation(errors);
        const existing = await db.one(tx, 'SELECT 1 AS x FROM users WHERE username=? COLLATE NOCASE', [username]);
        if (existing) throw validation({ username: '用户名已存在' });
        const id = newId('usr');
        const now = clock.nowIso();
        await tx.execute(
          `INSERT INTO users (id, username, display_name, password_hash, system_role, daily_capacity_hours, timezone, created_at, updated_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          [id, username, displayName, hashPassword(password), 'user', 8, config.DEFAULT_TIMEZONE, now, now],
        );
        await tx.execute(
          "INSERT INTO lists (id, name, scope, owner_id, is_inbox, sort_order, created_at, updated_at) VALUES (?, '收件箱', 'personal', ?, 1, 0, ?, ?)",
          [newId('lst'), id, now, now],
        );
        await audit(tx, { actorId: auth.actor.id, action: 'user.create', objectType: 'user', objectId: id, after: { username, displayName }, requestId: request.reqId, ip: request.ip, at: now });
        return { status: 201, body: { id, username, displayName }, objectId: id };
      },
    );
    return applyReplay(reply, result);
  });

  app.patch('/api/v1/admin/users/:id', { preHandler: authGuard }, async (request, reply) => {
    const auth = requireAdmin(request);
    const body = (request.body ?? {}) as any;
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'admin.user_update', payload: body },
      async (tx) => {
        const user = await db.one<Record<string, any>>(tx, 'SELECT * FROM users WHERE id=?', [(request.params as { id: string }).id]);
        if (!user) throw notFound('账号不存在');
        if (body.status != null && body.status !== 'active' && body.status !== 'disabled') throw validation({ status: '状态非法' });
        if (body.dailyCapacityHours != null && !(body.dailyCapacityHours > 0)) throw validation({ dailyCapacityHours: '日容量必须大于 0' });
        if (body.timezone != null && !isValidTimeZone(body.timezone)) throw validation({ timezone: '时区非法' });
        const now = clock.nowIso();
        const status = body.status ?? user.status;
        await tx.execute('UPDATE users SET display_name=?, daily_capacity_hours=?, timezone=?, status=?, disabled_at=?, updated_at=? WHERE id=?', [
          body.displayName ?? user.display_name,
          body.dailyCapacityHours ?? user.daily_capacity_hours,
          body.timezone ?? user.timezone,
          status,
          status === 'disabled' ? now : null,
          now,
          user.id,
        ]);
        if (status === 'disabled') await revokeUserSessions(db, user.id as string, tx);
        await audit(tx, {
          actorId: auth.actor.id,
          action: status === 'disabled' && user.status !== 'disabled' ? 'user.disable' : 'user.enable',
          objectType: 'user',
          objectId: user.id,
          before: { status: user.status },
          after: { status },
          requestId: request.reqId,
          ip: request.ip,
          at: now,
        });
        return { status: 200, body: { id: user.id, status } };
      },
    );
    return applyReplay(reply, result);
  });

  app.post('/api/v1/admin/users/:id/reset-password', { preHandler: authGuard }, async (request, reply) => {
    const auth = requireAdmin(request);
    const body = (request.body ?? {}) as { newPassword?: string };
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'admin.reset_password', payload: { userId: (request.params as { id: string }).id } },
      async (tx) => {
        const user = await db.one<Record<string, any>>(tx, 'SELECT * FROM users WHERE id=?', [(request.params as { id: string }).id]);
        if (!user) throw notFound('账号不存在');
        const password = body.newPassword ?? `Wp-${newId('tmp').slice(4, 14)}`;
        const err = validatePassword(password, user.username as string);
        if (err) throw validation({ newPassword: err });
        await tx.execute('UPDATE users SET password_hash=?, must_change_password=1, updated_at=? WHERE id=?', [hashPassword(password), clock.nowIso(), user.id]);
        await revokeUserSessions(db, user.id as string, tx);
        await audit(tx, { actorId: auth.actor.id, action: 'user.reset_password', objectType: 'user', objectId: user.id, requestId: request.reqId, ip: request.ip, at: clock.nowIso() });
        return { status: 200, body: { id: user.id, temporaryPassword: password } };
      },
    );
    return applyReplay(reply, result);
  });

  app.get('/api/v1/admin/audit', { preHandler: authGuard }, async (request) => {
    requireAdmin(request);
    const q = request.query as { objectType?: string; objectId?: string; limit?: string };
    const where: string[] = [];
    const args: Array<string | number> = [];
    if (q.objectType) {
      where.push('object_type=?');
      args.push(q.objectType);
    }
    if (q.objectId) {
      where.push('object_id=?');
      args.push(q.objectId);
    }
    const rows = await db.all<Record<string, any>>(
      db.client,
      `SELECT * FROM audit_logs ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY created_at DESC LIMIT ?`,
      [...args, Math.min(Number(q.limit ?? 50), 200)],
    );
    return {
      items: rows.map((r) => ({
        id: r.id,
        actorId: r.actor_id,
        action: r.action,
        objectType: r.object_type,
        objectId: r.object_id,
        result: r.result,
        before: r.before_json ? JSON.parse(r.before_json) : null,
        after: r.after_json ? JSON.parse(r.after_json) : null,
        requestId: r.request_id,
        ip: r.ip ?? null,
        createdAt: r.created_at,
      })),
    };
  });
}
