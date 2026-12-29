import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../app.js';
import { requireAuth, authGuard } from '../http/auth.js';
import { applyReplay, withIdempotency } from '../http/idempotency.js';
import { todayFor } from '../domain/clock.js';
import { canManage, loadProjectForActor } from '../domain/permissions.js';
import { forbidden, validation } from '../http/errors.js';
import {
  addDependency,
  addMember,
  achieveMilestone,
  confirmCommitment,
  createMilestone,
  createProject,
  deleteMilestone,
  getProject,
  listProjects,
  patchMember,
  projectSchedule,
  proposeCommitment,
  removeDependency,
  removeMember,
  transferOwner,
  updateMilestone,
  updateProject,
  workloadFor,
} from '../services/projects.js';

export async function registerProjectRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const { db, config, clock } = ctx;
  const ctxOf = (request: any) => {
    const auth = requireAuth(request);
    const timezone = (request.headers['x-timezone'] as string) || auth.actor.timezone;
    return { auth, today: todayFor(timezone, clock.now()) };
  };

  app.get('/api/v1/projects', { preHandler: authGuard }, async (request) => {
    const { auth, today } = ctxOf(request);
    return listProjects(db, auth.actor, today);
  });

  app.post('/api/v1/projects', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const body = (request.body ?? {}) as any;
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'project.create', payload: body },
      async (tx) => {
        const project = await createProject(db, tx, auth.actor, body, request.reqId, request.ip, clock.nowIso());
        return { status: 201, body: project, objectId: project.id as string };
      },
    );
    return applyReplay(reply, result);
  });

  app.get('/api/v1/projects/:id', { preHandler: authGuard }, async (request) => {
    const { auth, today } = ctxOf(request);
    return getProject(db, auth.actor, (request.params as { id: string }).id, today);
  });

  app.patch('/api/v1/projects/:id', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const body = (request.body ?? {}) as any;
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'project.update', payload: body },
      async (tx) => ({ status: 200, body: await updateProject(db, tx, auth.actor, (request.params as { id: string }).id, body, request.reqId, request.ip, clock.nowIso()) }),
    );
    return applyReplay(reply, result);
  });

  app.post('/api/v1/projects/:id/members', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const body = (request.body ?? {}) as any;
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'project.member_add', payload: body },
      async (tx) => ({ status: 201, body: await addMember(db, tx, auth.actor, (request.params as { id: string }).id, body, request.reqId, request.ip, clock.nowIso()) }),
    );
    return applyReplay(reply, result);
  });

  app.patch('/api/v1/projects/:id/members/:userId', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const body = (request.body ?? {}) as { roles?: string[] };
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'project.member_roles', payload: body },
      async (tx) => ({
        status: 200,
        body: await patchMember(db, tx, auth.actor, (request.params as { id: string }).id, (request.params as { userId: string }).userId, body.roles ?? [], request.reqId, request.ip, clock.nowIso()),
      }),
    );
    return applyReplay(reply, result);
  });

  app.delete('/api/v1/projects/:id/members/:userId', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'project.member_remove', payload: {} },
      async (tx) => ({
        status: 200,
        body: await removeMember(db, tx, auth.actor, (request.params as { id: string }).id, (request.params as { userId: string }).userId, request.reqId, request.ip, clock.nowIso()),
      }),
    );
    return applyReplay(reply, result);
  });

  app.post('/api/v1/projects/:id/transfer-owner', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const body = (request.body ?? {}) as { userId?: string };
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'project.owner_transfer', payload: body },
      async (tx) => ({
        status: 200,
        body: await transferOwner(db, tx, auth.actor, (request.params as { id: string }).id, body.userId ?? '', request.reqId, request.ip, clock.nowIso()),
      }),
    );
    return applyReplay(reply, result);
  });

  app.get('/api/v1/projects/:id/commitments', { preHandler: authGuard }, async (request) => {
    const auth = requireAuth(request);
    await loadProjectForActor(db, db.client, (request.params as { id: string }).id, auth.actor);
    const rows = await db.all<Record<string, any>>(db.client, 'SELECT * FROM commitment_dates WHERE project_id=? ORDER BY created_at DESC', [(request.params as { id: string }).id]);
    return {
      items: rows.map((r) => ({
        id: r.id,
        proposedDate: r.proposed_date,
        effectiveDate: r.effective_date,
        status: r.status,
        confirmedBy: r.confirmed_by,
        confirmedAt: r.confirmed_at,
        createdAt: r.created_at,
      })),
    };
  });

  app.post('/api/v1/projects/:id/commitments', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const body = (request.body ?? {}) as { proposedDate?: string };
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'commitment.propose', payload: body },
      async (tx) => ({ status: 201, body: await proposeCommitment(db, tx, auth.actor, (request.params as { id: string }).id, body.proposedDate ?? '', request.reqId, request.ip, clock.nowIso()) }),
    );
    return applyReplay(reply, result);
  });

  app.post('/api/v1/projects/:id/commitments/:commitmentId/confirm', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'commitment.confirm', payload: {} },
      async (tx) => ({
        status: 200,
        body: await confirmCommitment(db, tx, auth.actor, (request.params as { id: string }).id, (request.params as { commitmentId: string }).commitmentId, request.reqId, request.ip, clock.nowIso()),
      }),
    );
    return applyReplay(reply, result);
  });

  app.get('/api/v1/projects/:id/delay-impact', { preHandler: authGuard }, async (request) => {
    const { auth, today } = ctxOf(request);
    const projectId = (request.params as { id: string }).id;
    await loadProjectForActor(db, db.client, projectId, auth.actor);
    const schedule = await projectSchedule(db, db.client, projectId, today);
    const milestones = await db.all<Record<string, any>>(db.client, 'SELECT * FROM milestones WHERE project_id=?', [projectId]);
    // 只返回本项目节点；跨项目节点仅参与内部延期计算，不能把隐藏任务 ID/标题带给调用方。
    const visibleNodes = [...schedule.nodes.values()].filter((n) => n.projectId === projectId);
    const visibleTaskIds = new Set(visibleNodes.map((n) => n.id));
    const visiblePaths = schedule.paths.filter(
      (p) => visibleTaskIds.has(p.sourceTaskId) && p.edges.every((e) => visibleTaskIds.has(e.from) && visibleTaskIds.has(e.to)),
    );
    return {
      today,
      mayDelay: schedule.mayDelay,
      reasons: schedule.reasons,
      // predecessorId 若指向隐藏项目任务也必须置空，避免通过路径字段泄露来源 ID。
      nodes: visibleNodes.map((n) => ({
        ...n,
        predecessorId: n.predecessorId && visibleTaskIds.has(n.predecessorId) ? n.predecessorId : null,
      })),
      paths: visiblePaths,
      milestones: milestones.map((m) => ({ id: m.id, name: m.name, date: m.date, status: m.status })),
    };
  });

  app.get('/api/v1/projects/:id/workload', { preHandler: authGuard }, async (request) => {
    const { auth, today } = ctxOf(request);
    const projectId = (request.params as { id: string }).id;
    const q = request.query as { assigneeId?: string; date?: string };
    const access = await loadProjectForActor(db, db.client, projectId, auth.actor);
    const assigneeId = q.assigneeId ?? auth.actor.id;
    if (!canManage(access) && assigneeId !== auth.actor.id) throw forbidden('只有项目负责人可以查看成员工时');
    return workloadFor(db, auth.actor, { projectId, assigneeId, date: q.date }, today);
  });

  app.post('/api/v1/projects/:id/milestones', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const body = (request.body ?? {}) as any;
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'milestone.create', payload: body },
      async (tx) => ({ status: 201, body: await createMilestone(db, tx, auth.actor, (request.params as { id: string }).id, body, request.reqId, request.ip, clock.nowIso()) }),
    );
    return applyReplay(reply, result);
  });

  app.patch('/api/v1/milestones/:id', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const body = (request.body ?? {}) as any;
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'milestone.update', payload: body },
      async (tx) => ({ status: 200, body: await updateMilestone(db, tx, auth.actor, (request.params as { id: string }).id, body, request.reqId, request.ip, clock.nowIso()) }),
    );
    return applyReplay(reply, result);
  });

  app.delete('/api/v1/milestones/:id', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'milestone.delete', payload: {} },
      async (tx) => ({ status: 200, body: await deleteMilestone(db, tx, auth.actor, (request.params as { id: string }).id, request.reqId, request.ip, clock.nowIso()) }),
    );
    return applyReplay(reply, result);
  });

  app.post('/api/v1/milestones/:id/achieve', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const body = (request.body ?? {}) as { achieved?: boolean };
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'milestone.achieve', payload: body },
      async (tx) => ({
        status: 200,
        body: await achieveMilestone(db, tx, auth.actor, (request.params as { id: string }).id, body.achieved !== false, request.reqId, request.ip, clock.nowIso()),
      }),
    );
    return applyReplay(reply, result);
  });

  app.post('/api/v1/projects/:id/dependencies', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const body = (request.body ?? {}) as { predecessorId?: string; successorId?: string };
    if (!body.predecessorId || !body.successorId) throw validation({ predecessorId: '前置任务必填', successorId: '后继任务必填' });
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'dependency.add', payload: body },
      async (tx) => ({
        status: 201,
        body: await addDependency(db, tx, auth.actor, (request.params as { id: string }).id, body.predecessorId!, body.successorId!, request.reqId, request.ip, clock.nowIso()),
      }),
    );
    return applyReplay(reply, result);
  });

  app.delete('/api/v1/dependencies/:id', { preHandler: authGuard }, async (request, reply) => {
    const { auth } = ctxOf(request);
    const result = await withIdempotency(
      { db, config, clock, auth, request: request as any, reply, operation: 'dependency.remove', payload: {} },
      async (tx) => ({ status: 200, body: await removeDependency(db, tx, auth.actor, (request.params as { id: string }).id, request.reqId, request.ip, clock.nowIso()) }),
    );
    return applyReplay(reply, result);
  });

  app.get('/api/v1/workload/preview', { preHandler: authGuard }, async (request) => {
    const { auth, today } = ctxOf(request);
    const q = request.query as { assigneeId?: string; date?: string; projectId?: string; estimateHours?: string; excludeTaskId?: string };
    return workloadFor(
      db,
      auth.actor,
      {
        assigneeId: q.assigneeId,
        date: q.date,
        projectId: q.projectId,
        estimateHours: q.estimateHours ? Number(q.estimateHours) : undefined,
        excludeTaskId: q.excludeTaskId,
      },
      today,
    );
  });
}
