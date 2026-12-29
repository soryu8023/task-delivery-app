import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../app.js';
import { requireAuth, authGuard } from '../http/auth.js';
import { applyReplay, withIdempotency } from '../http/idempotency.js';
import { todayFor } from '../domain/clock.js';
import { ApiError, validation } from '../http/errors.js';
import {
  batchDetail,
  cancelBatch,
  confirmDelivery,
  createBatch,
  createCandidate,
  listBatches,
  loadBatchForActor,
  setCurrentCandidate,
  submitApproval,
  updateBatch,
  uploadEvidence,
} from '../services/batches.js';
import { assertAllowedFile, extensionOf, magicMatches } from '../storage/files.js';
import { riskSummary } from '../services/reports.js';
import { runStaleExpiry } from '../services/report-lifecycle.js';

export async function registerBatchRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const { db, config, clock, storage } = ctx;
  const ctxOf = (request: any) => {
    const auth = requireAuth(request);
    const timezone = (request.headers['x-timezone'] as string) || auth.actor.timezone || config.DEFAULT_TIMEZONE;
    return { auth, today: todayFor(timezone, clock.now()), timezone };
  };

  app.get('/api/v1/batches', { preHandler: authGuard }, async (request) => {
    const { auth, timezone } = ctxOf(request);
    const q = request.query as { projectId?: string; status?: string; limit?: string };
    return listBatches(
      db,
      auth.actor,
      { projectId: q.projectId, status: q.status, limit: q.limit ? Number(q.limit) : undefined },
      clock.nowIso(),
      { timezone, requestId: request.reqId, ip: request.ip },
    );
  });

  app.post('/api/v1/batches', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const body = (request.body ?? {}) as any;
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'batch.create', payload: body },
      async (tx) => {
        const batch = await createBatch(db, tx, auth.actor, body, request.reqId, request.ip, clock.nowIso());
        return { status: 201, body: batch, objectId: batch.id as string };
      },
    );
    return applyReplay(reply, result);
  });

  app.get('/api/v1/batches/:id', { preHandler: authGuard }, async (request) => {
    const { auth, today, timezone } = ctxOf(request);
    const { batch, access } = await loadBatchForActor(db, db.client, auth.actor, (request.params as { id: string }).id);
    await runStaleExpiry(db, {
      batchId: batch.id,
      timezone,
      nowIso: clock.nowIso(),
      actorId: auth.actor.id,
      requestId: request.reqId,
      ip: request.ip,
    });
    return batchDetail(db, db.client, auth.actor, batch, access, today, clock.nowIso());
  });

  app.patch('/api/v1/batches/:id', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const body = (request.body ?? {}) as any;
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'batch.update', payload: body },
      async (tx) => ({ status: 200, body: await updateBatch(db, tx, auth.actor, (request.params as { id: string }).id, body, request.reqId, request.ip, clock.nowIso()) }),
    );
    return applyReplay(reply, result);
  });

  app.post('/api/v1/batches/:id/cancel', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'batch.cancel', payload: {} },
      async (tx) => ({ status: 200, body: await cancelBatch(db, tx, auth.actor, (request.params as { id: string }).id, request.reqId, request.ip, clock.nowIso()) }),
    );
    return applyReplay(reply, result);
  });

  app.post('/api/v1/batches/:id/candidates', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const body = (request.body ?? {}) as any;
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'batch.candidate_create', payload: body },
      async (tx) => ({ status: 201, body: await createCandidate(db, tx, auth.actor, (request.params as { id: string }).id, body, request.reqId, request.ip, clock.nowIso()) }),
    );
    return applyReplay(reply, result);
  });

  app.post('/api/v1/batches/:id/current-candidate', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const body = (request.body ?? {}) as { candidateId?: string };
    if (!body.candidateId) throw validation({ candidateId: '候选版本必填' });
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'batch.candidate_switch', payload: body },
      async (tx) => ({
        status: 200,
        body: await setCurrentCandidate(db, tx, auth.actor, (request.params as { id: string }).id, body.candidateId!, request.reqId, request.ip, clock.nowIso()),
      }),
    );
    return applyReplay(reply, result);
  });

  app.post('/api/v1/batches/:id/evidence', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    if (!request.isMultipart()) throw validation({ file: '必须使用 multipart/form-data 上传文件' });
    let buffer: Buffer | null = null;
    let originalName = '';
    let mime = '';
    const fields: Record<string, string> = {};
    const parts = request.parts();
    for await (const part of parts) {
      if (part.type === 'file') {
        originalName = part.filename;
        mime = part.mimetype;
        buffer = await part.toBuffer();
        if (part.file.truncated) throw new ApiError('PAYLOAD_TOO_LARGE', `文件不能超过 ${config.MAX_UPLOAD_MB} MiB`);
      } else {
        fields[part.fieldname] = String(part.value);
      }
    }
    if (!buffer || !originalName) throw validation({ file: '文件必填' });
    try {
      assertAllowedFile(originalName, mime);
    } catch (e) {
      throw new ApiError('UNSUPPORTED_MEDIA_TYPE', (e as Error).message.replace('UNSUPPORTED_MEDIA_TYPE:', ''));
    }
    const ext = extensionOf(originalName);
    if (!magicMatches(buffer, ext)) throw new ApiError('UNSUPPORTED_MEDIA_TYPE', '文件内容与扩展名不匹配');
    const fileSha256 = createHash('sha256').update(buffer).digest('hex');
    const payload = {
      purpose: fields.purpose,
      name: fields.name,
      note: fields.note ?? '',
      fileName: originalName,
      size: buffer.length,
      sha256Hint: fileSha256,
    };
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'evidence.upload', payload, fileSha256 },
      async (tx) => {
        const body = await uploadEvidence(
          db,
          tx,
          auth.actor,
          (request.params as { id: string }).id,
          { buffer: buffer!, originalName, mime, purpose: (fields.purpose as any) ?? 'product', name: fields.name ?? '', note: fields.note },
          storage,
          request.reqId,
          request.ip,
          clock.nowIso(),
        );
        return { status: 201, body, objectId: body.versionId as string };
      },
    );
    return applyReplay(reply, result);
  });

  app.get('/api/v1/batches/:id/approvals', { preHandler: authGuard }, async (request) => {
    const { auth, today } = ctxOf(request);
    const { batch, access } = await loadBatchForActor(db, db.client, auth.actor, (request.params as { id: string }).id);
    const detail = await batchDetail(db, db.client, auth.actor, batch, access, today, clock.nowIso());
    return { approvals: detail.approvals, history: detail.approvalHistory };
  });

  app.post('/api/v1/batches/:id/approvals', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const body = (request.body ?? {}) as any;
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'approval.submit', payload: body },
      async (tx) => ({
        status: 201,
        body: await submitApproval(db, tx, auth.actor, (request.params as { id: string }).id, body, request.reqId, request.ip, clock.nowIso()),
      }),
    );
    return applyReplay(reply, result);
  });

  app.post('/api/v1/batches/:id/confirm', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'batch.confirm', payload: {} },
      async (tx) => ({ status: 200, body: await confirmDelivery(db, tx, auth.actor, (request.params as { id: string }).id, request.reqId, request.ip, clock.nowIso()) }),
    );
    return applyReplay(reply, result);
  });

  app.get('/api/v1/batches/:id/risk-summary', { preHandler: authGuard }, async (request) => {
    const { auth, today, timezone } = ctxOf(request);
    return riskSummary(db, auth.actor, (request.params as { id: string }).id, today, timezone);
  });

  // 兼容前端旧调用：提交审批 = 设置当前候选（无独立 submitBatch）
  app.post('/api/v1/batches/:id/submit', { preHandler: authGuard }, async (_request, reply) => {
    return reply.code(409).send(
      new ApiError('INVALID_STATE', '不存在独立“提交审批”动作，请先设置当前候选版本', {
        details: { reason: 'USE_CURRENT_CANDIDATE' },
      }).envelope((_request as any).reqId),
    );
  });
}
