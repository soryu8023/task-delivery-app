import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../app.js';
import { requireAuth, authGuard } from '../http/auth.js';
import { loadProjectForActor, projectCapabilities, rolesOf } from '../domain/permissions.js';
import { todayFor } from '../domain/clock.js';
import { listTasks } from '../services/tasks.js';
import { projectRisk } from '../services/projects.js';
import { waitingFor, type BatchRow } from '../services/batches.js';
import { forbidden, validation } from '../http/errors.js';

export async function registerBootstrapRoutes(app: FastifyInstance, ctx: AppContext): Promise<void> {
  const { db, clock } = ctx;

  app.get('/api/v1/bootstrap', { preHandler: authGuard }, async (request) => {
    const auth = requireAuth(request);
    const timezone = (request.headers['x-timezone'] as string) || auth.actor.timezone;
    const today = todayFor(timezone, clock.now());
    const projectRows = await db.all<Record<string, any>>(
      db.client,
      'SELECT p.* FROM projects p WHERE EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=p.id AND pm.user_id=?) ORDER BY p.name',
      [auth.actor.id],
    );
    const projects = [];
    const visibleUserIds = new Set<string>([auth.actor.id]);
    for (const p of projectRows) {
      const access = await loadProjectForActor(db, db.client, p.id, auth.actor);
      const members = await db.all<{ user_id: string }>(db.client, 'SELECT user_id FROM project_members WHERE project_id=?', [p.id]);
      for (const m of members) visibleUserIds.add(m.user_id);
      projects.push({
        id: p.id,
        name: p.name,
        description: p.description,
        role: access.roles.includes('owner') ? 'owner' : 'member',
        roles: access.roles,
        capabilities: projectCapabilities(access),
      });
    }
    const listRows = await db.all<Record<string, any>>(
      db.client,
      `SELECT * FROM lists WHERE deleted_at IS NULL AND (
        (scope='personal' AND owner_id=?) OR
        (scope='project' AND EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=lists.project_id AND pm.user_id=?)))
       ORDER BY scope DESC, sort_order, created_at`,
      [auth.actor.id, auth.actor.id],
    );
    const saved = await db.all<Record<string, any>>(db.client, 'SELECT * FROM saved_views WHERE user_id=? ORDER BY name', [auth.actor.id]);
    const users = [];
    for (const id of visibleUserIds) {
      const u = await db.one<Record<string, any>>(db.client, 'SELECT id, username, display_name, system_role FROM users WHERE id=? AND status=\'active\'', [id]);
      if (!u) continue;
      users.push({ id: u.id, username: u.username, displayName: u.display_name, roles: u.system_role === 'admin' ? ['admin'] : [] });
    }
    return {
      serverTime: clock.nowIso(),
      today,
      timezone,
      demoMode: ctx.config.DEMO_MODE,
      user: {
        id: auth.actor.id,
        username: auth.actor.username,
        displayName: auth.actor.displayName,
        systemRole: auth.actor.systemRole,
        dailyCapacityHours: auth.actor.dailyCapacityHours,
        timezone: auth.actor.timezone,
        mustChangePassword: false,
      },
      projects,
      lists: listRows.map((l) => ({
        id: l.id,
        name: l.name,
        scope: l.scope,
        isInbox: l.is_inbox === 1,
        projectId: l.project_id,
        sortOrder: l.sort_order,
        deleted: false,
      })),
      savedViews: saved.map((v) => ({ id: v.id, name: v.name, query: safe(v.query_json, {}), sort: safe(v.query_json, {}).sort ?? 'default' })),
      users,
      capabilities: { createProject: true, admin: auth.actor.systemRole === 'admin' },
    };
  });

  app.get('/api/v1/home', { preHandler: authGuard }, async (request) => {
    const auth = requireAuth(request);
    const timezone = (request.headers['x-timezone'] as string) || auth.actor.timezone;
    const today = todayFor(timezone, clock.now());
    const todayTasks = await listTasks(db, auth.actor, { view: 'today', limit: 50 }, today);
    const projectRows = await db.all<Record<string, any>>(
      db.client,
      'SELECT p.* FROM projects p WHERE EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=p.id AND pm.user_id=?) ORDER BY p.name',
      [auth.actor.id],
    );
    const projectRisks = [];
    for (const p of projectRows) {
      const risk = await projectRisk(db, db.client, p.id, today);
      if (!risk.mayDelay) continue;
      const commitment = await db.one<Record<string, any>>(
        db.client,
        "SELECT * FROM commitment_dates WHERE project_id=? AND status='confirmed'",
        [p.id],
      );
      projectRisks.push({
        projectId: p.id,
        name: p.name,
        mayDelay: risk.mayDelay,
        reasons: risk.reasons,
        affectedTaskCount: risk.affectedTaskCount,
        affectedMilestoneCount: risk.affectedMilestoneCount,
        commitmentDate: commitment?.effective_date ?? null,
        projectedDate: null,
      });
    }
    const batchRows = await db.all<Record<string, any>>(
      db.client,
      `SELECT b.* FROM delivery_batches b WHERE EXISTS (SELECT 1 FROM project_members pm WHERE pm.project_id=b.project_id AND pm.user_id=?)
        AND b.status IN ('draft','approving','pending_confirmation','delivered') ORDER BY b.updated_at DESC LIMIT 100`,
      [auth.actor.id],
    );
    const deliveryTodos = [];
    for (const b of batchRows) {
      const waiting = await waitingFor(db, db.client, b as BatchRow, auth.actor, clock.nowIso());
      const project = await db.one<{ name: string }>(db.client, 'SELECT name FROM projects WHERE id=?', [b.project_id]);
      const report = await db.one<Record<string, any>>(
        db.client,
        "SELECT * FROM risk_reports WHERE batch_id=? ORDER BY CASE status WHEN 'valid' THEN 0 ELSE 1 END, generated_at DESC LIMIT 1",
        [b.id],
      );
      const reportState = !report ? 'none' : report.status;
      let actionForMe: 'approve' | 'confirm' | 'generate_report' | 'none' = 'none';
      if (waiting?.isMe && b.status === 'approving') actionForMe = 'approve';
      else if (waiting?.isMe && b.status === 'pending_confirmation') actionForMe = 'confirm';
      else if (reportState !== 'valid' && b.status !== 'draft') actionForMe = 'generate_report';
      if (actionForMe === 'none' && !waiting?.isMe) continue;
      deliveryTodos.push({
        batchId: b.id,
        projectId: b.project_id,
        projectName: project?.name ?? null,
        batchName: b.name,
        status: b.status,
        waitingRole: waiting?.role ?? null,
        waitingUserId: waiting?.userId ?? null,
        waitingSince: waiting?.since ?? null,
        waitedSeconds: waiting?.waitedSeconds ?? 0,
        reportState,
        actionForMe,
      });
    }
    return { today, todayTasks, projectRisks, deliveryTodos };
  });

  app.get('/api/v1/users', { preHandler: authGuard }, async (request) => {
    const auth = requireAuth(request);
    const query = request.query as { scope?: string; projectId?: string; q?: string };
    const scope = query.scope ?? 'directory';
    if (scope === 'project') {
      if (!query.projectId) throw validation({ projectId: '项目必填' });
      await loadProjectForActor(db, db.client, query.projectId, auth.actor);
      const rows = await db.all<Record<string, any>>(
        db.client,
        `SELECT pm.user_id, u.display_name, u.username FROM project_members pm JOIN users u ON u.id=pm.user_id
          WHERE pm.project_id=? AND u.status='active' ORDER BY u.display_name`,
        [query.projectId],
      );
      const items = [];
      for (const r of rows) items.push({ id: r.user_id, displayName: r.display_name, username: r.username, roles: await rolesOf(db, db.client, query.projectId, r.user_id) });
      return { items };
    }
    let allowed = auth.actor.systemRole === 'admin';
    if (!allowed) {
      const owner = await db.one(
        db.client,
        "SELECT 1 AS x FROM project_member_roles WHERE user_id=? AND role='owner' LIMIT 1",
        [auth.actor.id],
      );
      allowed = !!owner;
    }
    if (!allowed) throw forbidden('只有项目负责人或管理员可以检索用户目录');
    const q = query.q ? `%${query.q.toLowerCase()}%` : '%';
    const rows = await db.all<Record<string, any>>(
      db.client,
      "SELECT id, username, display_name FROM users WHERE status='active' AND (lower(display_name) LIKE ? OR lower(username) LIKE ?) ORDER BY display_name LIMIT 50",
      [q, q],
    );
    return { items: rows.map((u) => ({ id: u.id, username: u.username, displayName: u.display_name })) };
  });
}

function safe(value: string, fallback: any): any {
  try {
    return JSON.parse(value);
  } catch {
    return fallback;
  }
}
