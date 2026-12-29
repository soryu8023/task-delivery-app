import { createHash, randomBytes } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db } from '../db/client.js';
import { addHours, addMinutes, isAfter, type Clock } from '../domain/clock.js';
import type { Actor } from '../domain/permissions.js';
import type { Config } from '../config.js';
import { ApiError, forbidden, notFound } from './errors.js';

export interface SessionInfo {
  sessionId: string;
  actor: Actor;
  csrfHash: string;
  demoFlags: Record<string, boolean>;
}

declare module 'fastify' {
  interface FastifyRequest {
    auth?: SessionInfo;
    reqId: string;
  }
}

export type AuthRequest = FastifyRequest;

const SESSION_COOKIE = 'wp_session';
const CSRF_COOKIE = 'wp_csrf';

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export async function createSession(
  db: Db,
  config: Config,
  userId: string,
  ip: string,
  userAgent: string,
  nowIso?: string,
): Promise<{ token: string; csrf: string; sessionId: string; expiresAt: string }> {
  const token = randomBytes(32).toString('base64url');
  const csrf = randomBytes(32).toString('base64url');
  const now = nowIso ?? new Date().toISOString();
  const expiresAt = addHours(now, config.SESSION_ABSOLUTE_HOURS);
  const id = `ses_${randomBytes(12).toString('hex')}`;
  await db.run(
    db.client,
    `INSERT INTO sessions (id, user_id, token_hash, csrf_hash, created_at, last_seen_at, expires_at, ip, user_agent)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, userId, sha256(token), sha256(csrf), now, now, expiresAt, ip, userAgent.slice(0, 300)],
  );
  return { token, csrf, sessionId: id, expiresAt };
}

export function setSessionCookies(reply: FastifyReply, config: Config, token: string, csrf: string, maxAgeSeconds: number): void {
  reply.setCookie(SESSION_COOKIE, token, {
    path: '/',
    httpOnly: true,
    sameSite: 'lax',
    secure: config.cookieSecure,
    maxAge: maxAgeSeconds,
  });
  reply.setCookie(CSRF_COOKIE, csrf, {
    path: '/',
    httpOnly: false,
    sameSite: 'lax',
    secure: config.cookieSecure,
    maxAge: maxAgeSeconds,
  });
}

export function clearSessionCookies(reply: FastifyReply): void {
  reply.clearCookie(SESSION_COOKIE, { path: '/' });
  reply.clearCookie(CSRF_COOKIE, { path: '/' });
}

export function toActor(row: Record<string, any>): Actor {
  return {
    id: (row.u_id ?? row.id) as string,
    username: row.username as string,
    displayName: row.display_name as string,
    systemRole: row.system_role as 'user' | 'admin',
    dailyCapacityHours: row.daily_capacity_hours as number,
    timezone: row.timezone as string,
    status: row.status as 'active' | 'disabled',
  };
}

export async function authenticate(db: Db, request: FastifyRequest, config?: Config, clock?: Clock): Promise<SessionInfo | undefined> {
  const token = request.cookies?.[SESSION_COOKIE];
  if (!token) return undefined;
  const row = await db.one<Record<string, any>>(
    db.client,
    `SELECT s.*, u.id AS u_id, u.username, u.display_name, u.system_role, u.daily_capacity_hours,
            u.timezone, u.status, u.must_change_password
       FROM sessions s JOIN users u ON u.id = s.user_id
      WHERE s.token_hash = ?`,
    [sha256(token)],
  );
  if (!row) return undefined;
  if (row.revoked_at) return undefined;
  const now = clock?.nowIso() ?? new Date().toISOString();
  if (isAfter(now, row.expires_at as string)) return undefined;
  if (isAfter(now, addHours(row.last_seen_at as string, config?.SESSION_IDLE_HOURS ?? 12))) return undefined;
  if (row.status !== 'active') return undefined;
  if (isAfter(now, addMinutes(row.last_seen_at as string, 5))) {
    await db.run(db.client, 'UPDATE sessions SET last_seen_at = ? WHERE id = ?', [now, row.id]);
  }
  const flagsRow = await db.one<{ flags_json: string }>(db.client, 'SELECT flags_json FROM demo_flags WHERE session_id = ?', [
    row.id,
  ]);
  let demoFlags: Record<string, boolean> = {};
  try {
    demoFlags = flagsRow ? JSON.parse(flagsRow.flags_json) : {};
  } catch {
    demoFlags = {};
  }
  return {
    sessionId: row.id as string,
    actor: toActor(row),
    csrfHash: row.csrf_hash as string,
    demoFlags,
  };
}

export function requireAuth(request: FastifyRequest): SessionInfo {
  if (!request.auth) throw new ApiError('UNAUTHENTICATED', '请先登录');
  return request.auth;
}

/** preHandler 版本：只做认证校验，不把返回值暴露给 Fastify。 */
export async function authGuard(request: FastifyRequest): Promise<void> {
  requireAuth(request);
}

export function verifyCsrf(request: FastifyRequest, config: Config): void {
  const method = request.method.toUpperCase();
  if (method === 'GET' || method === 'HEAD' || method === 'OPTIONS') return;
  const origin = request.headers.origin;
  if (origin) {
    const host = request.headers.host;
    try {
      if (!host || new URL(origin).host !== host) {
        throw forbidden('CSRF 校验失败');
      }
    } catch {
      throw forbidden('CSRF 校验失败');
    }
  } else if (config.NODE_ENV === 'production') {
    throw forbidden('CSRF 校验失败');
  }
  const headerToken = request.headers['x-csrf-token'];
  const cookieToken = request.cookies?.[CSRF_COOKIE];
  if (!headerToken || !cookieToken || headerToken !== cookieToken) {
    throw forbidden('CSRF 校验失败');
  }
  const hash = sha256(String(headerToken));
  if (hash !== request.auth?.csrfHash) throw forbidden('CSRF 校验失败');
}

export async function revokeSession(
  db: Db,
  sessionId: string,
  exec: import('../db/client.js').Executor = db.client,
  nowIso?: string,
): Promise<void> {
  await db.run(exec, 'UPDATE sessions SET revoked_at = ? WHERE id = ? AND revoked_at IS NULL', [
    nowIso ?? new Date().toISOString(),
    sessionId,
  ]);
}

export async function revokeUserSessions(
  db: Db,
  userId: string,
  exec: import('../db/client.js').Executor = db.client,
  nowIso?: string,
): Promise<void> {
  await db.run(exec, 'UPDATE sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL', [
    nowIso ?? new Date().toISOString(),
    userId,
  ]);
}

export async function findActor(db: Db, id: string): Promise<Actor | undefined> {
  const row = await db.one<Record<string, any>>(db.client, 'SELECT * FROM users WHERE id = ?', [id]);
  return row ? toActor(row) : undefined;
}

export async function requireActor(db: Db, id: string): Promise<Actor> {
  const actor = await findActor(db, id);
  if (!actor) throw notFound('用户不存在');
  return actor;
}
