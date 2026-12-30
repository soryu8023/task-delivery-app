import { createHash } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../app.js';
import { requireAuth, authGuard } from '../http/auth.js';
import { applyReplay, withIdempotency } from '../http/idempotency.js';
import { addMinutes, todayFor } from '../domain/clock.js';
import { newId } from '../domain/ids.js';
import { ApiError, validation, conflict } from '../http/errors.js';
import {
  archiveTask,
  batchArchive,
  completeTask,
  completionStats,
  createList,
  createTask,
  deleteList,
  deleteTask,
  getTask,
  listLists,
  listTasks,
  moveTasks,
  postponeTask,
  renameList,
  reopenTask,
  unarchiveTask,
  updateTask,
} from '../services/tasks.js';
import { validateCsv } from '../domain/csv.js';
import { audit } from '../audit.js';
import { markScheduleChanged } from '../services/report-lifecycle.js';

function formatByteLimit(bytes: number): string {
  if (bytes >= 1024 * 1024 && bytes % (1024 * 1024) === 0) return `${bytes / (1024 * 1024)} MiB`;
  if (bytes >= 1024 && bytes % 1024 === 0) return `${bytes / 1024} KiB`;
  return `${bytes} 字节`;
}

async function assertViewNameAvailable(db: any, exec: any, userId: string, name: string, excludeId?: string): Promise<void> {
  const existing = (await db.one(
    exec,
    'SELECT id FROM saved_views WHERE user_id=? AND lower(name)=lower(?) AND id<>?',
    [userId, name, excludeId ?? ''],
  )) as { id?: string } | undefined;
  if (existing) {
    throw conflict('已存在同名保存视图', { reason: 'SAVED_VIEW_NAME_CONFLICT', field: 'name' });
  }
}

export async function registerTaskRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const { db, config, clock } = ctx;

  const todayOf = (request: any) => {
    const auth = requireAuth(request);
    const timezone = (request.headers['x-timezone'] as string) || auth.actor.timezone;
    return { auth, today: todayFor(timezone, clock.now()) };
  };

  app.get('/api/v1/tasks', { preHandler: authGuard }, async (request) => {
    const { auth, today } = todayOf(request);
    const q = request.query as Record<string, any>;
    const tags = q.tags ? (Array.isArray(q.tags) ? q.tags : String(q.tags).split(',')).filter(Boolean) : [];
    let limit: number | undefined;
    if (q.limit !== undefined) {
      if (typeof q.limit !== 'string' || !/^-?\d+$/.test(q.limit)) {
        throw validation({ limit: 'limit 必须为 1–200 的整数' });
      }
      limit = Number(q.limit);
    }
    return listTasks(
      db,
      auth.actor,
      {
        q: q.q,
        view: q.view,
        status: q.status,
        listId: q.listId,
        projectId: q.projectId,
        assigneeId: q.assigneeId,
        priority: q.priority,
        tags,
        dueFrom: q.dueFrom,
        dueTo: q.dueTo,
        hasBatch: q.hasBatch === undefined ? undefined : q.hasBatch === '1' || q.hasBatch === true,
        sort: q.sort,
        cursor: q.cursor,
        limit,
        withTotal: q.withTotal !== '0',
      },
      today,
    );
  });

  app.post('/api/v1/tasks', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = todayOf(request);
    const body = (request.body ?? {}) as any;
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'task.create', payload: body },
      async (tx) => {
        const task = await createTask(db, tx, auth.actor, body, request.reqId, request.ip, clock.nowIso());
        return { status: 201, body: task, objectId: task.id };
      },
    );
    reply.header('Location', `/api/v1/tasks/${(result.body as any)?.id ?? ''}`);
    return applyReplay(reply, result);
  });

  app.get('/api/v1/tasks/stats/completion', { preHandler: authGuard }, async (request) => {
    const { auth, today } = todayOf(request);
    const q = request.query as { projectId?: string; assigneeId?: string };
    return completionStats(db, auth.actor, today, auth.actor.timezone, q);
  });

  app.post('/api/v1/tasks/batch-archive', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = todayOf(request);
    const body = (request.body ?? {}) as { taskIds?: string[] };
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'task.batch_archive', payload: body },
      async (tx) => ({ status: 200, body: await batchArchive(db, tx, auth.actor, body.taskIds ?? [], request.reqId, request.ip, clock.nowIso()) }),
    );
    return applyReplay(reply, result);
  });

  app.post('/api/v1/tasks/move', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = todayOf(request);
    const body = (request.body ?? {}) as { taskIds?: string[]; targetListId?: string };
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'task.move', payload: body },
      async (tx) => ({
        status: 200,
        body: await moveTasks(db, tx, auth.actor, { taskIds: body.taskIds ?? [], targetListId: body.targetListId ?? '' }, request.reqId, request.ip, clock.nowIso()),
      }),
    );
    return applyReplay(reply, result);
  });

  app.post('/api/v1/tasks/import/preview', { preHandler: authGuard }, async (request) => {
    const auth = requireAuth(request);
    let csvText = '';
    if (request.isMultipart()) {
      const file = await request.file();
      if (!file) throw validation({ file: 'CSV 文件必填' });
      const buffer = await file.toBuffer();
      if (buffer.length > config.MAX_CSV_BYTES) throw new (await import('../http/errors.js')).ApiError('PAYLOAD_TOO_LARGE', `CSV 文件不能超过 ${formatByteLimit(config.MAX_CSV_BYTES)}`);
      csvText = buffer.toString('utf8');
    } else {
      const body = (request.body ?? {}) as { csvText?: string };
      csvText = body.csvText ?? '';
    }
    if (Buffer.byteLength(csvText, 'utf8') > config.MAX_CSV_BYTES) {
      throw new (await import('../http/errors.js')).ApiError('PAYLOAD_TOO_LARGE', `CSV 文件不能超过 ${formatByteLimit(config.MAX_CSV_BYTES)}`);
    }
    const result = await validateCsv(db, db.client, auth.actor, csvText);
    const importToken = newId('csv');
    const now = clock.nowIso();
    const expiresAt = addMinutes(now, 30);
    await db.run(
      db.client,
      'INSERT INTO csv_import_sessions (id, actor_id, payload_hash, status, preview_json, created_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?)',
      [importToken, auth.actor.id, createHash('sha256').update(csvText).digest('hex'), 'previewed', JSON.stringify({ csvText }), now, expiresAt],
    );
    return { importToken, ...result, expiresAt };
  });

  app.post('/api/v1/tasks/import/confirm', { preHandler: authGuard }, async (request, reply) => {
    const auth = requireAuth(request);
    const body = (request.body ?? {}) as { importToken?: string };
    if (!body.importToken) throw validation({ importToken: '预览令牌必填' });
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'task.import', payload: body },
      async (tx) => {
        const session = await db.one<Record<string, any>>(tx, 'SELECT * FROM csv_import_sessions WHERE id=? AND actor_id=?', [body.importToken!, auth.actor.id]);
        if (!session) throw conflict('预览会话不存在，请重新预览', { reason: 'IMPORT_PREVIEW_NOT_FOUND' });
        if (session.status !== 'previewed') throw conflict('预览会话已使用或已取消', { reason: 'IMPORT_PREVIEW_USED' });
        if (Date.parse(session.expires_at as string) <= Date.parse(clock.nowIso())) {
          throw conflict('预览已过期，请重新预览', { reason: 'IMPORT_PREVIEW_EXPIRED' });
        }
        const { csvText } = JSON.parse(session.preview_json as string) as { csvText: string };
        const revalidated = await validateCsv(db, tx, auth.actor, csvText);
        if (revalidated.fatalError) throw validation({ csvText: revalidated.fatalError });
        const failures: Array<{ line: number; errors: string[] }> = [];
        let imported = 0;
        let firstListId: string | null = null;
        const affectedProjectIds = new Set<string>();
        const affectedAssigneeIds = new Set<string>();
        for (const row of revalidated.rows) {
          if (!row.valid || !row.input) {
            failures.push({ line: row.line, errors: row.errors });
            continue;
          }
          if (!row.input.listId) {
            failures.push({ line: row.line, errors: ['清单无法唯一确定，请重新预览'] });
            continue;
          }
          const list = await db.one<Record<string, any>>(tx, 'SELECT * FROM lists WHERE id = ? AND deleted_at IS NULL', [
            row.input.listId,
          ]);
          if (!list) {
            failures.push({ line: row.line, errors: ['清单不存在或已删除'] });
            continue;
          }
          let assigneeId: string | null = null;
          if (row.input.assigneeName) {
            const user = await db.one<Record<string, any>>(tx, "SELECT id FROM users WHERE status='active' AND (display_name=? OR username=?) LIMIT 1", [
              row.input.assigneeName,
              row.input.assigneeName,
            ]);
            assigneeId = user?.id ?? null;
          }
          try {
            await createTask(
              db,
              tx,
              auth.actor,
              {
                title: row.input.title,
                description: row.input.description,
                listId: list.id,
                assigneeId,
                dueDate: row.input.dueDate,
                priority: row.input.priority,
                tags: row.input.tags,
                estimateHours: row.input.estimateHours,
              },
              request.reqId,
              request.ip,
              clock.nowIso(),
              { skipScheduleInvalidation: true },
            );
            if (list.project_id) affectedProjectIds.add(list.project_id as string);
            if (assigneeId) affectedAssigneeIds.add(assigneeId);
          } catch (error) {
            // 预览后权限/数据发生变化：按行跳过并返回原因，不让单行失败回滚整批有效行。
            if (error instanceof ApiError) {
              failures.push({ line: row.line, errors: [error.message] });
              continue;
            }
            throw error;
          }
          imported += 1;
          firstListId = list.id;
        }
        await tx.execute("UPDATE csv_import_sessions SET status='confirmed' WHERE id=?", [body.importToken!]);
        if (imported > 0) {
          await markScheduleChanged(db, tx, {
            projectIds: [...affectedProjectIds],
            assigneeIds: [...affectedAssigneeIds],
            reason: 'TASK_SCHEDULE_CHANGED',
            now: clock.nowIso(),
            actorId: auth.actor.id,
            requestId: request.reqId,
            ip: request.ip,
            comparison: { action: 'csv_import', importToken: body.importToken, imported },
          });
        }
        await audit(tx, {
          actorId: auth.actor.id,
          action: 'task.import',
          objectType: 'csv_import',
          objectId: body.importToken,
          after: { imported, skipped: failures.length },
          requestId: request.reqId,
          ip: request.ip,
          at: clock.nowIso(),
        });
        return { status: 200, body: { imported, skipped: failures.length, failures, firstListId }, objectId: body.importToken };
      },
    );
    return applyReplay(reply, result);
  });

  app.get('/api/v1/tasks/:id', { preHandler: authGuard }, async (request) => {
    const { auth, today } = todayOf(request);
    return getTask(db, auth.actor, (request.params as { id: string }).id, today);
  });

  app.patch('/api/v1/tasks/:id', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = todayOf(request);
    const body = (request.body ?? {}) as any;
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'task.update', payload: body },
      async (tx) => {
        const task = await updateTask(db, tx, auth.actor, (request.params as { id: string }).id, body, request.reqId, request.ip, clock.nowIso());
        return { status: 200, body: task, objectId: task.id };
      },
    );
    return applyReplay(reply, result);
  });

  app.delete('/api/v1/tasks/:id', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = todayOf(request);
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'task.delete', payload: {} },
      async (tx) => ({ status: 200, body: await deleteTask(db, tx, auth.actor, (request.params as { id: string }).id, request.reqId, request.ip, clock.nowIso()) }),
    );
    return applyReplay(reply, result);
  });

  for (const action of ['complete', 'reopen'] as const) {
    app.post(`/api/v1/tasks/:id/${action}`, { preHandler: authGuard }, async (request, reply) => {
      const { auth } = todayOf(request);
      const result = await withIdempotency(
        { db, config, clock, auth, request: request as any, reply, operation: `task.${action}`, payload: {} },
        async (tx) => ({
          status: 200,
          body:
            action === 'complete'
              ? await completeTask(db, tx, auth.actor, (request.params as { id: string }).id, request.reqId, request.ip, clock.nowIso())
              : await reopenTask(db, tx, auth.actor, (request.params as { id: string }).id, request.reqId, request.ip, clock.nowIso()),
        }),
      );
      return applyReplay(reply, result);
    });
  }

  app.post('/api/v1/tasks/:id/postpone', { preHandler: authGuard }, async (request, reply) => {
    const { auth, today } = todayOf(request);
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'task.postpone', payload: {} },
      async (tx) => ({
        status: 200,
        body: await postponeTask(db, tx, auth.actor, (request.params as { id: string }).id, today, request.reqId, request.ip, clock.nowIso()),
      }),
    );
    return applyReplay(reply, result);
  });

  app.post('/api/v1/tasks/:id/archive', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = todayOf(request);
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'task.archive', payload: {} },
      async (tx) => ({ status: 200, body: await archiveTask(db, tx, auth.actor, (request.params as { id: string }).id, request.reqId, request.ip, clock.nowIso()) }),
    );
    return applyReplay(reply, result);
  });

  app.post('/api/v1/tasks/:id/unarchive', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = todayOf(request);
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'task.unarchive', payload: {} },
      async (tx) => ({ status: 200, body: await unarchiveTask(db, tx, auth.actor, (request.params as { id: string }).id, request.reqId, request.ip, clock.nowIso()) }),
    );
    return applyReplay(reply, result);
  });

  app.get('/api/v1/lists', { preHandler: authGuard }, async (request) => {
    const auth = requireAuth(request);
    return listLists(db, auth.actor);
  });

  app.post('/api/v1/lists', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = todayOf(request);
    const body = (request.body ?? {}) as any;
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'list.create', payload: body },
      async (tx) => {
        const list = await createList(db, tx, auth.actor, body, request.reqId, request.ip, clock.nowIso());
        return { status: 201, body: list, objectId: list.id as string };
      },
    );
    return applyReplay(reply, result);
  });

  app.patch('/api/v1/lists/:id', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = todayOf(request);
    const body = (request.body ?? {}) as { name?: string };
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'list.rename', payload: body },
      async (tx) => ({ status: 200, body: await renameList(db, tx, auth.actor, (request.params as { id: string }).id, body.name ?? '', request.reqId, request.ip, clock.nowIso()) }),
    );
    return applyReplay(reply, result);
  });

  app.delete('/api/v1/lists/:id', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = todayOf(request);
    const query = request.query as { migrateTo?: string };
    const body = (request.body ?? {}) as { migrateTo?: string };
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'list.delete', payload: { ...body, ...query } },
      async (tx) => ({ status: 200, body: await deleteList(db, tx, auth.actor, (request.params as { id: string }).id, body.migrateTo ?? query.migrateTo, request.reqId, request.ip, clock.nowIso()) }),
    );
    return applyReplay(reply, result);
  });

  // 保存视图
  app.get('/api/v1/saved-views', { preHandler: authGuard }, async (request) => {
    const auth = requireAuth(request);
    const rows = await db.all<Record<string, any>>(db.client, 'SELECT * FROM saved_views WHERE user_id=? ORDER BY name', [auth.actor.id]);
    return { items: rows.map((r) => ({ id: r.id, name: r.name, query: JSON.parse(r.query_json), createdAt: r.created_at, updatedAt: r.updated_at })) };
  });

  app.post('/api/v1/saved-views', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = todayOf(request);
    const body = (request.body ?? {}) as { name?: string; query?: unknown; sort?: string };
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'saved_view.create', payload: body },
      async (tx) => {
        const name = (body.name ?? '').trim();
        if (!name || name.length > 60) throw validation({ name: '视图名称必填，且不超过 60 个字符' });
        await assertViewNameAvailable(db, tx, auth.actor.id, name);
        const id = newId('svw');
        const now = clock.nowIso();
        await tx.execute('INSERT INTO saved_views (id, user_id, name, query_json, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?)', [
          id,
          auth.actor.id,
          name,
          JSON.stringify({ ...(body.query ?? {}), sort: body.sort ?? 'default' }),
          now,
          now,
        ]);
        await audit(tx, { actorId: auth.actor.id, action: 'saved_view.create', objectType: 'saved_view', objectId: id, after: { name }, requestId: request.reqId, ip: request.ip, at: now });
        return { status: 201, body: { id, name }, objectId: id };
      },
    );
    return applyReplay(reply, result);
  });

  app.patch('/api/v1/saved-views/:id', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = todayOf(request);
    const body = (request.body ?? {}) as { name?: string; query?: unknown; sort?: string };
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'saved_view.update', payload: body },
      async (tx) => {
        const row = await db.one<Record<string, any>>(tx, 'SELECT * FROM saved_views WHERE id=? AND user_id=?', [(request.params as { id: string }).id, auth.actor.id]);
        if (!row) throw validation({ id: '视图不存在' });
        const nextName = body.name?.trim() || row.name;
        if (body.name != null) {
          if (!nextName || nextName.length > 60) throw validation({ name: '视图名称必填，且不超过 60 个字符' });
          await assertViewNameAvailable(db, tx, auth.actor.id, nextName, row.id as string);
        }
        await tx.execute('UPDATE saved_views SET name=?, query_json=?, updated_at=? WHERE id=?', [
          nextName,
          JSON.stringify({ ...(body.query ?? JSON.parse(row.query_json)), sort: body.sort ?? JSON.parse(row.query_json).sort ?? 'default' }),
          clock.nowIso(),
          row.id,
        ]);
        return { status: 200, body: { id: row.id } };
      },
    );
    return applyReplay(reply, result);
  });

  app.delete('/api/v1/saved-views/:id', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = todayOf(request);
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'saved_view.delete', payload: {} },
      async (tx) => {
        const row = await db.one<Record<string, any>>(tx, 'SELECT * FROM saved_views WHERE id=? AND user_id=?', [(request.params as { id: string }).id, auth.actor.id]);
        if (!row) throw validation({ id: '视图不存在' });
        await tx.execute('DELETE FROM saved_views WHERE id=?', [row.id]);
        return { status: 200, body: { deleted: true } };
      },
    );
    return applyReplay(reply, result);
  });
}
