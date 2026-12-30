import type { Db, Executor } from './client.js';
import type { Config } from '../config.js';
import { hashPassword, validatePassword } from '../domain/password.js';
import { addDays, todayFor } from '../domain/clock.js';
import { newId } from '../domain/ids.js';
import type { FileStorage } from '../storage/files.js';
import { audit } from '../audit.js';

interface SeedUser {
  key: string;
  username: string;
  displayName: string;
  role: 'user' | 'admin';
  capacity?: number;
}

const USERS: SeedUser[] = [
  { key: 'lin', username: 'lin', displayName: '林知远', role: 'user' },
  { key: 'wang', username: 'wang', displayName: '王思齐', role: 'user' },
  { key: 'zhao', username: 'zhao', displayName: '赵可欣', role: 'user' },
  { key: 'qian', username: 'qian', displayName: '钱博', role: 'user' },
  { key: 'admin', username: 'admin', displayName: '系统管理员', role: 'admin' },
];

export function seedPassword(config: Config): string {
  if (config.NODE_ENV === 'production' && !config.SEED_PASSWORD) {
    throw new Error('生产环境执行种子必须显式设置 SEED_PASSWORD');
  }
  return config.SEED_PASSWORD ?? 'workplan-demo';
}

/** 幂等种子：已有同一 seed_version 则跳过。 */
export async function seedDemo(db: Db, config: Config, storage: FileStorage, exec: Executor = db.client): Promise<{ seeded: boolean; version: string }> {
  const version = config.SEED_VERSION;
  const existing = await db.one<{ value: string }>(exec, "SELECT value FROM system_settings WHERE key='seed_version'");
  const userCount = await db.one<{ c: number }>(exec, 'SELECT COUNT(*) AS c FROM users');
  if (existing?.value === version && Number(userCount?.c ?? 0) > 0) return { seeded: false, version };

  const base = config.FAKE_NOW ? new Date(config.FAKE_NOW) : new Date();
  const now = base.toISOString();
  const today = todayFor(config.DEFAULT_TIMEZONE, base);
  const password = hashPassword(seedPassword(config));
  const ids: Record<string, string> = {};
  for (const u of USERS) {
    const id = newId('usr');
    ids[u.key] = id;
    await db.run(
      exec,
      `INSERT INTO users (id, username, display_name, password_hash, system_role, daily_capacity_hours, timezone, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, u.username, u.displayName, password, u.role, u.capacity ?? 8, config.DEFAULT_TIMEZONE, now, now],
    );
    const inboxId = newId('lst');
    await db.run(
      exec,
      "INSERT INTO lists (id, name, scope, owner_id, is_inbox, sort_order, created_at, updated_at) VALUES (?, '收件箱', 'personal', ?, 1, 0, ?, ?)",
      [inboxId, id, now, now],
    );
    ids[`${u.key}_inbox`] = inboxId;
  }

  async function project(key: string, name: string, ownerKey: string, description: string) {
    const id = newId('prj');
    ids[key] = id;
    await db.run(
      exec,
      'INSERT INTO projects (id, name, description, owner_id, daily_hours_per_member, created_at, updated_at) VALUES (?, ?, ?, ?, 8, ?, ?)',
      [id, name, description, ids[ownerKey], now, now],
    );
    const listId = newId('lst');
    ids[`${key}_list`] = listId;
    await db.run(
      exec,
      "INSERT INTO lists (id, name, scope, owner_id, project_id, is_inbox, sort_order, created_at, updated_at) VALUES (?, '项目待办', 'project', ?, ?, 0, 0, ?, ?)",
      [listId, ids[ownerKey], id, now, now],
    );
    return id;
  }

  async function member(projectId: string, userKey: string, roles: string[]) {
    await db.run(exec, 'INSERT INTO project_members (project_id, user_id, joined_at) VALUES (?, ?, ?)', [projectId, ids[userKey], now]);
    for (const role of roles) {
      await db.run(exec, 'INSERT INTO project_member_roles (project_id, user_id, role) VALUES (?, ?, ?)', [projectId, ids[userKey], role]);
    }
  }

  const projectA = await project('prjA', '官网改版', 'lin', '面向官网的体验改版与发布');
  await member(projectA, 'lin', ['owner', 'member']);
  await member(projectA, 'wang', ['member']);
  await member(projectA, 'zhao', ['member', 'product_approver']);
  await member(projectA, 'qian', ['test_approver']);

  const projectB = await project('prjB', '移动端上线', 'wang', '移动端性能与稳定性专项');
  await member(projectB, 'wang', ['owner', 'member']);
  await member(projectB, 'lin', ['member']);

  async function task(opts: {
    key: string;
    title: string;
    projectKey?: string;
    listKey: string;
    assigneeKey: string;
    due: string | null;
    priority?: 'high' | 'medium' | 'low';
    status?: 'todo' | 'done' | 'archived';
    estimate?: number;
    recurrence?: 'none' | 'daily' | 'weekly';
    doneAt?: string | null;
    description?: string;
  }) {
    const id = newId('tsk');
    ids[opts.key] = id;
    const projectId = opts.projectKey ? ids[opts.projectKey] : null;
    const status = opts.status ?? 'todo';
    const completedAt = status === 'done' || status === 'archived' ? (opts.doneAt ?? now) : null;
    await db.run(
      exec,
      `INSERT INTO tasks (id, title, description, list_id, project_id, assignee_id, creator_id, due_date, priority,
        estimate_hours, status, completed_at, completed_by, archived_at, series_id, period_due_date, recurrence,
        list_name_snapshot, version, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
      [
        id,
        opts.title,
        opts.description ?? '',
        ids[opts.listKey],
        projectId,
        ids[opts.assigneeKey],
        ids[opts.projectKey === 'prjB' ? 'wang' : 'lin'],
        opts.due,
        opts.priority ?? 'medium',
        opts.estimate ?? null,
        status,
        completedAt,
        completedAt ? ids[opts.assigneeKey] : null,
        status === 'archived' ? completedAt : null,
        opts.recurrence && opts.recurrence !== 'none' ? id : null,
        opts.recurrence && opts.recurrence !== 'none' ? opts.due : null,
        opts.recurrence ?? 'none',
        status === 'archived' ? '项目待办' : null,
        now,
        now,
      ],
    );
    return id;
  }

  const t1 = await task({ key: 't1', title: '支付回调联调', projectKey: 'prjA', listKey: 'prjA_list', assigneeKey: 'wang', due: addDays(today, -3), priority: 'high', estimate: 3, description: '与支付网关联调失败重试与幂等' });
  const t2 = await task({ key: 't2', title: '回归测试用例评审', projectKey: 'prjA', listKey: 'prjA_list', assigneeKey: 'wang', due: today, priority: 'medium', estimate: 2 });
  await task({ key: 't3', title: '首页性能优化', projectKey: 'prjA', listKey: 'prjA_list', assigneeKey: 'lin', due: addDays(today, 3), priority: 'medium', estimate: 5 });
  await task({ key: 't4', title: '写周报', listKey: 'lin_inbox', assigneeKey: 'lin', due: today, priority: 'low', estimate: 1 });
  await task({ key: 't5', title: '接口文档归档', projectKey: 'prjB', listKey: 'prjB_list', assigneeKey: 'lin', due: addDays(today, 1), priority: 'low', estimate: 1 });
  await task({ key: 't6', title: '修复登录回归', projectKey: 'prjA', listKey: 'prjA_list', assigneeKey: 'wang', due: addDays(today, -1), status: 'done', doneAt: addDays(today, -1) + 'T10:00:00.000Z', estimate: 2 });
  await task({ key: 't7', title: '发布说明整理', projectKey: 'prjA', listKey: 'prjA_list', assigneeKey: 'lin', due: addDays(today, -2), status: 'archived', doneAt: addDays(today, -2) + 'T09:00:00.000Z', estimate: 1 });

  await db.run(exec, 'INSERT INTO milestones (id, project_id, name, date, description, status, created_at, updated_at) VALUES (?, ?, ?, ?, ?, \'pending\', ?, ?)', [
    newId('mil'),
    projectA,
    'UAT 验收',
    addDays(today, 2),
    '完成 UAT 并冻结候选',
    now,
    now,
  ]);
  await db.run(exec, 'INSERT INTO task_dependencies (id, predecessor_id, successor_id, created_by, created_at) VALUES (?, ?, ?, ?, ?)', [
    newId('dep'),
    t1,
    t2,
    ids.lin,
    now,
  ]);
  const commitmentId = newId('cmt');
  await db.run(exec, 'INSERT INTO commitment_dates (id, project_id, proposed_date, status, created_at) VALUES (?, ?, ?, \'proposed\', ?)', [
    commitmentId,
    projectA,
    addDays(today, 14),
    now,
  ]);

  // 演示批次：草稿 + 候选 + 产品材料 + 产品侧有效审批，等待测试审批
  const batchId = newId('bat');
  const candidateId = newId('cnd');
  const itemId = newId('evi');
  const fileId = newId('fil');
  const versionId = newId('evv');
  const stored = await storage.save(Buffer.from(`Workplan 演示接口文档\n生成日期：${today}\n`, 'utf8'), 'api-spec.md');
  await db.run(exec, 'INSERT INTO file_objects (id, storage_key, sha256, size, mime, original_name, uploaded_by, uploaded_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)', [
    fileId,
    stored.storageKey,
    stored.sha256,
    stored.size,
    'text/markdown',
    'api-spec.md',
    ids.lin,
    now,
  ]);
  await db.run(
    exec,
    `INSERT INTO delivery_batches (id, project_id, name, description, status, submitter_id, product_approver_id, test_approver_id,
      current_candidate_id, waiting_since, status_changed_at, approval_epoch, created_at, updated_at)
     VALUES (?, ?, '12 月官网发布', '官网改版 12 月发布批次', 'approving', ?, ?, ?, ?, ?, ?, 1, ?, ?)`,
    [batchId, projectA, ids.lin, ids.zhao, ids.qian, candidateId, now, now, now, now],
  );
  await db.run(exec, 'INSERT INTO candidates (id, batch_id, version_no, label, notes, created_by, created_at) VALUES (?, ?, 1, \'v1\', \'首个候选\', ?, ?)', [
    candidateId,
    batchId,
    ids.lin,
    now,
  ]);
  await db.run(exec, 'INSERT INTO task_batch_links (id, task_id, batch_id, linked_at, active) VALUES (?, ?, ?, ?, 1)', [
    newId('tbl'),
    t2,
    batchId,
    now,
  ]);
  await db.run(exec, 'UPDATE tasks SET active_batch_id=? WHERE id=?', [batchId, t2]);
  await db.run(exec, 'INSERT INTO evidence_items (id, batch_id, candidate_id, purpose, name, created_by, created_at) VALUES (?, ?, ?, \'product\', \'接口文档\', ?, ?)', [
    itemId,
    batchId,
    candidateId,
    ids.lin,
    now,
  ]);
  await db.run(
    exec,
    'INSERT INTO evidence_versions (id, item_id, version_no, file_id, file_name, size, sha256, note, uploaded_by, uploaded_at) VALUES (?, ?, 1, ?, ?, ?, ?, \'\', ?, ?)',
    [versionId, itemId, fileId, 'api-spec.md', stored.size, stored.sha256, ids.lin, now],
  );
  const setHash = (await import('node:crypto')).createHash('sha256').update(stored.sha256).digest('hex');
  await db.run(
    exec,
    `INSERT INTO approvals (id, batch_id, candidate_id, side, approver_id, assigned_approver_id, decision, comment,
      basis_json, set_hash, approval_epoch, status, created_at)
     VALUES (?, ?, ?, 'product', ?, ?, 'approved', '产品侧通过', ?, ?, 1, 'valid', ?)`,
    [newId('apr'), batchId, candidateId, ids.zhao, ids.zhao, JSON.stringify({ seed: true, evidence: stored.sha256 }), setHash, now],
  );

  await db.run(exec, "INSERT INTO system_settings (key, value, updated_at) VALUES ('seed_version', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at", [version, now]);
  await db.run(exec, "INSERT INTO system_settings (key, value, updated_at) VALUES ('seeded_at', ?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at", [now, now]);
  await audit(exec, { actorId: null, action: 'demo.seed', objectType: 'system', objectId: version, requestId: 'seed', after: { version }, at: now });
  return { seeded: true, version };
}


/** 生产/显式初始管理员种子：只创建管理员与个人收件箱，不写入任何演示业务数据；同一用户名幂等。 */
export async function seedProductionAdmin(
  db: Db,
  config: Config,
  exec: Executor = db.client,
): Promise<{ seeded: boolean; username: string; userId: string }> {
  const username = (config.SEED_ADMIN_USERNAME || 'admin').trim();
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
    throw new Error('SEED_ADMIN_USERNAME 必须为 3–32 位字母/数字/_.-');
  }
  const password = config.SEED_PASSWORD;
  if (!password) throw new Error('创建初始管理员必须显式设置 SEED_PASSWORD');
  const passwordError = validatePassword(password, username);
  if (passwordError) throw new Error(`SEED_PASSWORD 不符合要求：${passwordError}`);
  const existing = await db.one<Record<string, any>>(
    exec,
    'SELECT id, username FROM users WHERE username = ? COLLATE NOCASE',
    [username],
  );
  if (existing) {
    return { seeded: false, username: existing.username as string, userId: existing.id as string };
  }
  const base = config.FAKE_NOW ? new Date(config.FAKE_NOW) : new Date();
  const now = base.toISOString();
  const id = newId('usr');
  const displayName = (config.SEED_ADMIN_DISPLAY_NAME || '系统管理员').trim() || '系统管理员';
  await db.run(
    exec,
    `INSERT INTO users (id, username, display_name, password_hash, system_role, daily_capacity_hours, timezone, created_at, updated_at)
     VALUES (?, ?, ?, ?, 'admin', 8, ?, ?, ?)`,
    [id, username, displayName, hashPassword(password), config.DEFAULT_TIMEZONE, now, now],
  );
  await db.run(
    exec,
    "INSERT INTO lists (id, name, scope, owner_id, is_inbox, sort_order, created_at, updated_at) VALUES (?, '收件箱', 'personal', ?, 1, 0, ?, ?)",
    [newId('lst'), id, now, now],
  );
  await audit(exec, {
    actorId: null,
    action: 'user.seed_admin',
    objectType: 'user',
    objectId: id,
    after: { username, systemRole: 'admin' },
    requestId: 'seed-admin',
    at: now,
  });
  return { seeded: true, username, userId: id };
}

const resetLocks = new WeakMap<Db, Promise<void>>();

/** 演示重置：删除全部业务表并由迁移/种子重建（仅 DEMO_MODE 使用）。 */
export async function resetDatabase(db: Db, config: Config, storage: FileStorage): Promise<void> {
  if (config.NODE_ENV === 'production') {
    throw new Error('生产环境禁止重置数据库');
  }
  // 同一 Db 上的并发重置串行化，避免两个事务交叉删除/重建。
  const previous = resetLocks.get(db) ?? Promise.resolve();
  const run = previous.catch(() => undefined).then(() => resetDatabaseOnce(db, config, storage));
  resetLocks.set(db, run);
  try {
    await run;
  } finally {
    if (resetLocks.get(db) === run) resetLocks.delete(db);
  }
}

async function resetDatabaseOnce(db: Db, config: Config, storage: FileStorage): Promise<void> {
  await db.client.execute('PRAGMA foreign_keys = OFF');
  try {
    // 删除表、迁移与种子必须在同一写事务内完成：任一步失败回滚到重置前基线，
    // 不留下空库或半套数据（BE-PLT-07 / BS-12 / BAC-01/02）。
    await db.tx(async (tx) => {
      const triggers = await db.all<{ name: string }>(tx, "SELECT name FROM sqlite_master WHERE type='trigger'");
      for (const t of triggers) await tx.execute(`DROP TRIGGER IF EXISTS "${t.name}"`);
      const names = await db.all<{ name: string }>(tx, "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE 'sqlite_%'");
      for (const t of names) await tx.execute(`DROP TABLE IF EXISTS "${t.name}"`);
      const { migrate } = await import('./migrate.js');
      await migrate(db, undefined, tx);
      await seedDemo(db, config, storage, tx);
    });
  } finally {
    await db.client.execute('PRAGMA foreign_keys = ON');
  }
}
