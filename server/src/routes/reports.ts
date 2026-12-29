import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../app.js';
import { requireAuth, authGuard } from '../http/auth.js';
import { applyReplay, withIdempotency } from '../http/idempotency.js';
import { todayFor } from '../domain/clock.js';
import { loadProjectForActor } from '../domain/permissions.js';
import { ApiError, notFound } from '../http/errors.js';
import { generateReport, getReport, listBatchReports } from '../services/reports.js';
import { loadBatchForActor } from '../services/batches.js';
import { runStaleExpiry } from '../services/report-lifecycle.js';

export async function registerReportRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const { db, config, clock } = ctx;

  const timezoneOf = (request: any, auth: { actor: { timezone: string } }) =>
    (request.headers['x-timezone'] as string) || auth.actor.timezone || config.DEFAULT_TIMEZONE;

  app.get('/api/v1/batches/:id/reports', { preHandler: authGuard }, async (request) => {
    const auth = requireAuth(request);
    const batchId = (request.params as { id: string }).id;
    await loadBatchForActor(db, db.client, auth.actor, batchId);
    await runStaleExpiry(db, {
      batchId,
      timezone: timezoneOf(request, auth),
      nowIso: clock.nowIso(),
      actorId: auth.actor.id,
      requestId: request.reqId,
      ip: request.ip,
    });
    return listBatchReports(db, auth.actor, batchId);
  });

  app.post('/api/v1/batches/:id/reports', { preHandler: authGuard }, async (request, reply) => {
    const auth = requireAuth(request);
    const timezone = timezoneOf(request, auth);
    const today = todayFor(timezone, clock.now());
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'report.generate', payload: {} },
      async (tx) => {
        const report = await generateReport(
          db,
          tx,
          auth.actor,
          (request.params as { id: string }).id,
          today,
          timezone,
          request.reqId,
          request.ip,
          clock.nowIso(),
        );
        return { status: 201, body: report, objectId: report.reportId as string };
      },
    );
    return applyReplay(reply, result);
  });

  app.get('/api/v1/reports/:id', { preHandler: authGuard }, async (request) => {
    const auth = requireAuth(request);
    const reportId = (request.params as { id: string }).id;
    const existing = await db.one<Record<string, any>>(db.client, 'SELECT * FROM risk_reports WHERE id=?', [reportId]);
    if (!existing) throw notFound();
    await loadProjectForActor(db, db.client, existing.project_id as string, auth.actor);
    await runStaleExpiry(db, {
      reportId,
      timezone: timezoneOf(request, auth),
      nowIso: clock.nowIso(),
      actorId: auth.actor.id,
      requestId: request.reqId,
      ip: request.ip,
    });
    return getReport(db, auth.actor, reportId);
  });

  app.get('/api/v1/files/:fileId', { preHandler: authGuard }, async (request, reply) => {
    const auth = requireAuth(request);
    const fileId = (request.params as { fileId: string }).fileId;
    const file = await db.one<Record<string, any>>(db.client, 'SELECT * FROM file_objects WHERE id=?', [fileId]);
    if (!file) throw notFound();
    const version = await db.one<Record<string, any>>(db.client, 'SELECT * FROM evidence_versions WHERE file_id=? LIMIT 1', [fileId]);
    if (!version) throw notFound();
    const item = await db.one<Record<string, any>>(db.client, 'SELECT * FROM evidence_items WHERE id=?', [version.item_id]);
    if (!item) throw notFound();
    const batch = await db.one<Record<string, any>>(db.client, 'SELECT * FROM delivery_batches WHERE id=?', [item.batch_id]);
    if (!batch) throw notFound();
    await loadProjectForActor(db, db.client, batch.project_id as string, auth.actor);
    let buffer: Buffer;
    try {
      buffer = await ctx.storage.read(file.storage_key as string);
    } catch {
      throw new ApiError('FILE_STORAGE', '文件内容不可用', { retryable: true });
    }
    const asciiName = String(file.original_name).replace(/[^\x20-\x7e]/g, '_').replace(/"/g, '');
    reply.header('Content-Type', file.mime as string);
    reply.header('Content-Length', String(buffer.length));
    reply.header('ETag', `"${file.sha256}"`);
    reply.header('Cache-Control', 'private, no-store');
    reply.header('Content-Disposition', `attachment; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(String(file.original_name))}`);
    return reply.send(buffer);
  });
}
