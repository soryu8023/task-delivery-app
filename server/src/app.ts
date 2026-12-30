import Fastify, { type FastifyInstance, type FastifyReply, type FastifyRequest } from 'fastify';
import cookie from '@fastify/cookie';
import multipart from '@fastify/multipart';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import type { Config } from './config.js';
import { loadConfig } from './config.js';
import { assertFrontendArtifact, type FrontendArtifactStatus } from './frontend-artifact.js';
import { Db } from './db/client.js';
import { migrate } from './db/migrate.js';
import { createClock, type Clock } from './domain/clock.js';
import { requestId as makeRequestId } from './domain/ids.js';
import { authenticate, verifyCsrf, type AuthRequest } from './http/auth.js';
import { ApiError } from './http/errors.js';
import { FileStorage } from './storage/files.js';
import { registerAuthRoutes } from './routes/auth.js';
import { registerBootstrapRoutes } from './routes/bootstrap.js';
import { registerTaskRoutes } from './routes/tasks.js';
import { registerProjectRoutes } from './routes/projects.js';
import { registerBatchRoutes } from './routes/batches.js';
import { registerReportRoutes } from './routes/reports.js';
import { registerAdminRoutes } from './routes/admin.js';
import { registerDemoRoutes } from './routes/demo.js';
import { registerHealthRoutes } from './routes/health.js';
import { registerPublicRoutes } from './routes/public.js';
import { registerCompatRoutes } from './routes/compat.js';

function requestPathname(url: string): string {
  try {
    return new URL(url, 'http://localhost').pathname;
  } catch {
    return url.split('?')[0];
  }
}

/**
 * 带扩展名或 /assets/ 前缀的请求视为静态资源；缺失时返回 404，
 * 不能回退 index.html，否则浏览器会把 HTML 当 JS/CSS 解析。
 */
function looksLikeAssetRequest(pathname: string): boolean {
  if (pathname.startsWith('/assets/')) return true;
  const last = pathname.split('/').filter(Boolean).pop() ?? '';
  return last.includes('.');
}

export interface AppContext {
  db: Db;
  config: Config;
  clock: Clock;
  storage: FileStorage;
  frontendArtifact: FrontendArtifactStatus;
}

export interface BuildOptions {
  config?: Config;
  db?: Db;
  clock?: Clock;
  logger?: boolean;
  autoMigrate?: boolean;
  staticDir?: string;
  /** 由 main 在打开数据库前完成校验后传入，避免重复校验与重复日志。 */
  frontendArtifact?: FrontendArtifactStatus;
}

export async function buildApp(options: BuildOptions = {}): Promise<FastifyInstance> {
  const config = options.config ?? loadConfig();
  const staticDir = resolve(options.staticDir ?? config.staticDir);
  const frontendArtifact =
    options.frontendArtifact ?? assertFrontendArtifact(config, staticDir, options.logger === false ? undefined : console);
  const db = options.db ?? new Db(config.databaseUrl);
  await db.init();
  if (options.autoMigrate ?? config.AUTO_MIGRATE) await migrate(db);
  const clock = options.clock ?? createClock(config.FAKE_NOW);
  const storage = new FileStorage(join(config.DATA_DIR, 'files'));
  const ctx: AppContext = { db, config, clock, storage, frontendArtifact };

  const app = Fastify({
    logger:
      options.logger === false
        ? false
        : {
            level: config.LOG_LEVEL,
            redact: ['req.headers.cookie', 'req.headers.authorization', 'password', '*.password'],
          },
    bodyLimit: config.MAX_UPLOAD_MB * 1024 * 1024 + 1024 * 1024,
    trustProxy: config.TRUST_PROXY,
  });

  app.decorateRequest('auth', undefined);
  app.decorateRequest('reqId', '');
  await app.register(cookie);
  await app.register(multipart, {
    limits: { fileSize: config.MAX_UPLOAD_MB * 1024 * 1024, files: 1, fields: 10 },
  });

  app.addHook('onRequest', async (request: FastifyRequest, reply: FastifyReply) => {
    const req = request as AuthRequest;
    const incoming = request.headers['x-request-id'];
    req.reqId =
      typeof incoming === 'string' && incoming.length <= 64 && /^[\w.:-]+$/.test(incoming) ? incoming : makeRequestId();
    reply.header('X-Request-Id', req.reqId);
    reply.header('X-Content-Type-Options', 'nosniff');
    reply.header('X-Frame-Options', 'DENY');
    reply.header('Referrer-Policy', 'same-origin');
    reply.header(
      'Content-Security-Policy',
      "default-src 'self'; img-src 'self' data:; style-src 'self' 'unsafe-inline'; script-src 'self'; connect-src 'self'; font-src 'self'",
    );
    try {
      req.auth = await authenticate(db, req, config, clock);
      if (req.auth && !request.url.startsWith('/api/v1/auth/login')) {
        verifyCsrf(req, config);
      }
    } catch (error) {
      if (error instanceof ApiError) throw error;
      throw new ApiError('INTERNAL', '认证处理失败');
    }
  });

  app.addHook('onSend', async (request, reply, payload) => {
    const pathname = requestPathname(request.url);
    if (pathname.startsWith('/assets/') && reply.statusCode < 400) {
      reply.header('Cache-Control', 'public, max-age=31536000, immutable');
    } else if (String(reply.getHeader('content-type') ?? '').includes('text/html')) {
      reply.header('Cache-Control', 'no-cache');
    }
    return payload;
  });

  app.setErrorHandler((error, request, reply) => {
    const req = request as AuthRequest;
    if (error instanceof ApiError) {
      return reply.code(error.status).send(error.envelope(req.reqId));
    }
    const anyError = error as any;
    const errorCode = String(anyError?.code ?? '');
    const errorMessage = String(anyError?.message ?? '');
    if (errorCode === 'FST_REQ_FILE_TOO_LARGE' || errorCode === 'FST_ERR_CTP_BODY_TOO_LARGE') {
      return reply.code(413).send(
        new ApiError('PAYLOAD_TOO_LARGE', '请求体超过大小限制').envelope(req.reqId),
      );
    }
    // 请求体解析失败属于客户端校验错误，不能落成 500 INTERNAL（BAC-36 / 设计 §6.2）。
    if (errorCode === 'FST_ERR_CTP_INVALID_JSON_BODY' || errorCode === 'FST_ERR_CTP_EMPTY_JSON_BODY') {
      return reply.code(422).send(
        new ApiError('VALIDATION', '请求体不是合法的 JSON', {
          details: { reason: errorCode === 'FST_ERR_CTP_EMPTY_JSON_BODY' ? 'EMPTY_JSON_BODY' : 'INVALID_JSON_BODY' },
        }).envelope(req.reqId),
      );
    }
    if (errorCode === 'FST_ERR_CTP_INVALID_MEDIA_TYPE') {
      return reply
        .code(415)
        .send(new ApiError('UNSUPPORTED_MEDIA_TYPE', '不支持的 Content-Type').envelope(req.reqId));
    }
    if (anyError?.validation || (anyError?.statusCode === 400 && !errorCode.startsWith('FST_ERR_CTP_'))) {
      return reply.code(422).send(new ApiError('VALIDATION', anyError.message).envelope(req.reqId));
    }
    if (errorCode === 'SQLITE_CONSTRAINT' || errorMessage.includes('UNIQUE constraint failed')) {
      // 并发把同一任务加入两个批次时由 ux_task_batch_active 兜底；按业务码返回，
      // 与预检路径的 BATCH_TASK_LOCKED 保持一致（设计 §5.13）。
      if (errorMessage.includes('task_batch_links')) {
        return reply
          .code(409)
          .send(new ApiError('BATCH_TASK_LOCKED', '任务已关联其他活动批次').envelope(req.reqId));
      }
      return reply.code(409).send(new ApiError('CONFLICT', '数据冲突，请刷新后重试').envelope(req.reqId));
    }
    request.log.error({ err: error, requestId: req.reqId }, 'unhandled error');
    return reply.code(500).send(new ApiError('INTERNAL', '服务器内部错误').envelope(req.reqId));
  });

  app.setNotFoundHandler((request, reply) => {
    if (request.url.startsWith('/api/')) {
      return reply.code(404).send(new ApiError('NOT_FOUND', '页面不存在或你无权访问。').envelope((request as AuthRequest).reqId ?? ''));
    }
    const pathname = requestPathname(request.url);
    if (looksLikeAssetRequest(pathname)) {
      reply.header('Cache-Control', 'no-store');
      return reply
        .code(404)
        .send({ error: { code: 'NOT_FOUND', message: '资源不存在', requestId: (request as AuthRequest).reqId } });
    }
    const indexPath = join(staticDir, 'index.html');
    if (existsSync(indexPath)) {
      reply.header('Cache-Control', 'no-cache');
      return reply.type('text/html').sendFile('index.html', staticDir);
    }
    return reply.code(404).send({ error: { code: 'NOT_FOUND', message: '页面不存在', requestId: (request as AuthRequest).reqId } });
  });

  if (existsSync(staticDir)) {
    const staticPlugin = (await import('@fastify/static')).default;
    await app.register(staticPlugin, { root: staticDir, wildcard: false, prefix: '/' });
  }

  await registerHealthRoutes(app, ctx);
  await registerPublicRoutes(app, ctx);
  await registerAuthRoutes(app, ctx);
  await registerBootstrapRoutes(app, ctx);
  await registerTaskRoutes(app, ctx);
  await registerProjectRoutes(app, ctx);
  await registerBatchRoutes(app, ctx);
  await registerReportRoutes(app, ctx);
  await registerAdminRoutes(app, ctx);
  await registerDemoRoutes(app, ctx);
  await registerCompatRoutes(app, ctx);

  app.addHook('onClose', async () => {
    if (!options.db) await db.close();
  });

  return app;
}
