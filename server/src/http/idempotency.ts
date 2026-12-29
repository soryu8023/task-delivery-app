import { createHash } from 'node:crypto';
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Db, Executor } from '../db/client.js';
import type { Config } from '../config.js';
import type { Clock } from '../domain/clock.js';
import { newId } from '../domain/ids.js';
import { addDays } from '../domain/clock.js';
import { ApiError, validation } from './errors.js';
import type { SessionInfo } from './auth.js';

export interface HandlerResult {
  status: number;
  body: unknown;
  objectId?: string;
}

export interface IdemContext {
  db: Db;
  config: Config;
  clock: Clock;
  auth: SessionInfo;
  request: FastifyRequest;
  reply: FastifyReply;
  operation: string;
  payload: unknown;
  fileSha256?: string;
}

export function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    if (typeof value === 'number' && Object.is(value, -0)) return '0';
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const obj = value as Record<string, unknown>;
  return `{${Object.keys(obj)
    .sort()
    .map((k) => `${JSON.stringify(k)}:${stableStringify(obj[k])}`)
    .join(',')}}`;
}

export function payloadHashOf(operation: string, routePath: string, params: unknown, query: unknown, body: unknown, fileSha256?: string): string {
  const canonical = stableStringify({ operation, path: routePath, params, query, body, fileSha256 });
  return createHash('sha256').update(canonical).digest('hex');
}

const EXEMPT_PATHS = new Set(['/api/v1/auth/login', '/api/v1/auth/logout']);

export function idempotencyKey(request: FastifyRequest, _config?: Config): string | null {
  const key = request.headers['idempotency-key'];
  if (typeof key === 'string' && key.length > 0) {
    if (key.length > 128 || !/^[\x21-\x7e]+$/.test(key)) {
      throw validation({ 'Idempotency-Key': '幂等键必须为 1–128 个可见 ASCII 字符' });
    }
    return key;
  }
  if (EXEMPT_PATHS.has(request.routeOptions.url ?? request.url.split('?')[0])) return null;
  if (request.method === 'GET' || request.method === 'HEAD') return null;
  throw new ApiError('VALIDATION', '业务写请求必须携带 Idempotency-Key', {
    details: { reason: 'IDEMPOTENCY_KEY_REQUIRED' },
  });
}

/**
 * 事务内幂等协议。handler 在写事务内执行；成功后才写幂等记录。
 * 同键不同载荷返回 IDEMPOTENCY_CONFLICT；超过 30 天活跃窗口返回 IDEMPOTENCY_EXPIRED。
 */
export async function withIdempotency(
  ctx: IdemContext,
  handler: (tx: Executor) => Promise<HandlerResult>,
): Promise<{ status: number; body: unknown; replay: boolean }> {
  const { db, config, auth, request } = ctx;
  const key = idempotencyKey(request, config);
  if (!key) {
    const result = await db.tx((tx) => handler(tx));
    return { status: result.status, body: result.body, replay: false };
  }
  const hash = payloadHashOf(
    ctx.operation,
    request.routeOptions.url ?? request.url.split('?')[0],
    request.params,
    request.query,
    ctx.payload,
    ctx.fileSha256,
  );
  return db.tx(async (tx) => {
    const existing = await db.one<Record<string, any>>(
      tx,
      'SELECT * FROM idempotency_records WHERE actor_id = ? AND operation = ? AND idempotency_key = ?',
      [auth.actor.id, ctx.operation, key],
    );
    if (existing) {
      const now = ctx.clock.nowIso();
      if (Date.parse(existing.expires_at as string) <= Date.parse(now)) {
        throw new ApiError('IDEMPOTENCY_EXPIRED', '该提交已超过可重试窗口，请刷新核对结果后作为新的保存提交');
      }
      if (existing.payload_hash !== hash) {
        throw new ApiError('IDEMPOTENCY_CONFLICT', '该提交键已被其他操作使用，请刷新后重试');
      }
      return {
        status: existing.response_status as number,
        body: JSON.parse(existing.response_json as string),
        replay: true,
      };
    }
    const result = await handler(tx);
    const now = ctx.clock.nowIso();
    const expiresAt = addDays(now.slice(0, 10), config.IDEMPOTENCY_TTL_DAYS) + now.slice(10);
    await db.run(
      tx,
      `INSERT INTO idempotency_records
        (id, actor_id, operation, idempotency_key, payload_hash, response_status, response_json, object_id, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        newId('idem'),
        auth.actor.id,
        ctx.operation,
        key,
        hash,
        result.status,
        JSON.stringify(result.body),
        result.objectId ?? null,
        now,
        expiresAt,
      ],
    );
    return { status: result.status, body: result.body, replay: false };
  });
}

export function applyReplay(reply: FastifyReply, result: { status: number; body: unknown; replay: boolean }): FastifyReply {
  if (result.replay) reply.header('Idempotent-Replay', 'true');
  return reply.code(result.status).send(result.body);
}
