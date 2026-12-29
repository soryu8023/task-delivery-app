import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../app.js';
import { ApiError, validation } from '../http/errors.js';
import { createSession, requireAuth, authGuard, setSessionCookies, clearSessionCookies, revokeSession, verifyCsrf } from '../http/auth.js';
import { hashPassword, validatePassword, verifyDummy, verifyPassword } from '../domain/password.js';
import { isValidTimeZone, todayFor } from '../domain/clock.js';
import { audit } from '../audit.js';
import { newId } from '../domain/ids.js';
import { withIdempotency, applyReplay } from '../http/idempotency.js';

export function sessionPayload(ctx: AppContext, request: any, csrfToken?: string) {
  const auth = request.auth!;
  const today = todayFor(auth.actor.timezone, ctx.clock.now());
  return {
    serverTime: ctx.clock.nowIso(),
    today,
    timezone: auth.actor.timezone,
    demoMode: ctx.config.DEMO_MODE,
    demoFlags: auth.demoFlags ?? {},
    limits: {
      maxUploadMb: ctx.config.MAX_UPLOAD_MB,
      maxCsvBytes: ctx.config.MAX_CSV_BYTES,
    },
    csrfToken,
    user: {
      id: auth.actor.id,
      username: auth.actor.username,
      displayName: auth.actor.displayName,
      systemRole: auth.actor.systemRole,
      dailyCapacityHours: auth.actor.dailyCapacityHours,
      timezone: auth.actor.timezone,
      mustChangePassword: false,
    },
  };
}

export async function registerAuthRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const { db, config, clock } = ctx;

  app.post('/api/v1/auth/login', async (request, reply) => {
    const body = (request.body ?? {}) as { username?: string; password?: string };
    const username = (body.username ?? '').trim();
    const password = body.password ?? '';
    if (!username || !password) throw validation({ username: !username ? '用户名必填' : '', password: !password ? '密码必填' : '' });
    const ip = request.ip;
    const now = clock.nowIso();
    const windowStart = new Date(Date.parse(now) - 15 * 60_000).toISOString();
    const fails = await db.all<{ username: string; ip: string }>(
      db.client,
      'SELECT username, ip FROM login_attempts WHERE success=0 AND attempted_at > ? AND (username=? OR ip=?)',
      [windowStart, username, ip],
    );
    const byUser = fails.filter((f) => f.username.toLowerCase() === username.toLowerCase() && f.ip === ip).length;
    const byIp = fails.filter((f) => f.ip === ip).length;
    if (byUser >= 10 || byIp >= 30) {
      reply.header('Retry-After', '900');
      throw new ApiError('RATE_LIMITED', '登录失败次数过多，请稍后重试');
    }
    const user = await db.one<Record<string, any>>(db.client, 'SELECT * FROM users WHERE username = ? COLLATE NOCASE', [username]);
    let ok = false;
    if (!user) {
      verifyDummy(password);
    } else {
      ok = verifyPassword(password, user.password_hash as string);
    }
    const usable = !!user && ok && user.status === 'active';
    await db.run(db.client, 'INSERT INTO login_attempts (id, username, ip, attempted_at, success) VALUES (?, ?, ?, ?, ?)', [
      newId('lat'),
      username,
      ip,
      now,
      usable ? 1 : 0,
    ]);
    if (!usable) {
      await audit(db.client, {
        actorId: null,
        action: 'auth.login_failed',
        objectType: 'user',
        objectId: user?.id ?? null,
        result: 'failure',
        after: { username, status: user?.status ?? 'missing' },
        requestId: request.reqId,
        ip,
        at: now,
      });
      throw new ApiError('UNAUTHENTICATED', '用户名或密码不正确');
    }
    const session = await createSession(db, config, user!.id as string, ip, request.headers['user-agent'] ?? '', now);
    setSessionCookies(reply, config, session.token, session.csrf, config.SESSION_ABSOLUTE_HOURS * 3600);
    await audit(db.client, {
      actorId: user!.id as string,
      action: 'auth.login',
      objectType: 'user',
      objectId: user!.id as string,
      requestId: request.reqId,
      ip,
      at: now,
    });
    const info = {
      sessionId: session.sessionId,
      actor: {
        id: user!.id,
        username: user!.username,
        displayName: user!.display_name,
        systemRole: user!.system_role,
        dailyCapacityHours: user!.daily_capacity_hours,
        timezone: user!.timezone,
        status: user!.status,
      },
      csrfHash: '',
      demoFlags: {},
    };
    (request as any).auth = info;
    return reply.code(200).send(sessionPayload(ctx, request, session.csrf));
  });

  app.post('/api/v1/auth/logout', { preHandler: authGuard }, async (request, reply) => {
    const auth = requireAuth(request);
    verifyCsrf(request, config);
    await revokeSession(db, auth.sessionId, db.client, clock.nowIso());
    await audit(db.client, {
      actorId: auth.actor.id,
      action: 'auth.logout',
      objectType: 'user',
      objectId: auth.actor.id,
      requestId: request.reqId,
      ip: request.ip,
      at: clock.nowIso(),
    });
    clearSessionCookies(reply);
    return reply.code(204).send();
  });

  app.get('/api/v1/auth/session', { preHandler: authGuard }, async (request) => {
    return sessionPayload(ctx, request);
  });

  app.patch('/api/v1/auth/me', { preHandler: authGuard }, async (request, reply) => {
    const auth = requireAuth(request);
    verifyCsrf(request, config);
    const body = (request.body ?? {}) as { displayName?: string; timezone?: string; dailyCapacityHours?: number };
    const errors: Record<string, string> = {};
    if (body.displayName != null && (!body.displayName.trim() || body.displayName.length > 60)) errors.displayName = '显示名必填，且不超过 60 个字符';
    if (body.timezone != null && !isValidTimeZone(body.timezone)) errors.timezone = '时区必须为合法 IANA 名称';
    if (body.dailyCapacityHours != null && !(body.dailyCapacityHours > 0)) errors.dailyCapacityHours = '日容量必须大于 0';
    if (Object.keys(errors).length) throw validation(errors);
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'auth.me', payload: body },
      async (tx) => {
        await tx.execute({ sql: 'UPDATE users SET display_name=COALESCE(?, display_name), timezone=COALESCE(?, timezone), daily_capacity_hours=COALESCE(?, daily_capacity_hours), updated_at=? WHERE id=?', args: [
          body.displayName ?? null,
          body.timezone ?? null,
          body.dailyCapacityHours ?? null,
          clock.nowIso(),
          auth.actor.id,
        ] });
        await audit(tx, {
          actorId: auth.actor.id,
          action: 'capacity.update',
          objectType: 'user',
          objectId: auth.actor.id,
          before: { displayName: auth.actor.displayName, timezone: auth.actor.timezone, dailyCapacityHours: auth.actor.dailyCapacityHours },
          after: body,
          requestId: request.reqId,
          ip: request.ip,
          at: clock.nowIso(),
        });
        const row = await db.one<Record<string, any>>(tx, 'SELECT * FROM users WHERE id=?', [auth.actor.id]);
        return {
          status: 200,
          body: {
            id: row!.id,
            displayName: row!.display_name,
            timezone: row!.timezone,
            dailyCapacityHours: row!.daily_capacity_hours,
          },
        };
      },
    );
    return applyReplay(reply, result);
  });

  app.post('/api/v1/auth/change-password', { preHandler: authGuard }, async (request, reply) => {
    const auth = requireAuth(request);
    verifyCsrf(request, config);
    const body = (request.body ?? {}) as { currentPassword?: string; newPassword?: string };
    const user = await db.one<Record<string, any>>(db.client, 'SELECT * FROM users WHERE id=?', [auth.actor.id]);
    if (!user || !verifyPassword(body.currentPassword ?? '', user.password_hash as string)) {
      throw new ApiError('UNAUTHENTICATED', '当前密码不正确');
    }
    const err = validatePassword(body.newPassword ?? '', auth.actor.username);
    if (err) throw validation({ newPassword: err });
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'auth.change_password', payload: { currentPassword: '[redacted]', newPassword: '[redacted]' } },
      async (tx) => {
        await tx.execute('UPDATE users SET password_hash=?, must_change_password=0, updated_at=? WHERE id=?', [
          hashPassword(body.newPassword!),
          clock.nowIso(),
          auth.actor.id,
        ]);
        await tx.execute('UPDATE sessions SET revoked_at=? WHERE user_id=? AND id<>? AND revoked_at IS NULL', [
          clock.nowIso(),
          auth.actor.id,
          auth.sessionId,
        ]);
        await audit(tx, {
          actorId: auth.actor.id,
          action: 'auth.change_password',
          objectType: 'user',
          objectId: auth.actor.id,
          requestId: request.reqId,
          ip: request.ip,
          at: clock.nowIso(),
        });
        return { status: 200, body: { changed: true } };
      },
    );
    return applyReplay(reply, result);
  });
}
