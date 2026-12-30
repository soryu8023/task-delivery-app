import type { Database, DemoFlags, Session } from '../domain/types';
import { todayISO } from '../domain/date';
import { createSeed } from './seed';

export const DB_KEY = 'workplan:v1:db';
export const SESSION_KEY = 'workplan:v1:session';
export const SEED_VERSION = 1;

export const DEFAULT_DEMO_FLAGS: DemoFlags = {
  failNext: false,
  failAlways: false,
  responseLostNext: false,
  slowNetwork: false,
};

export const DEFAULT_SESSION: Session = {
  actorId: 'u-lin',
  demoFlags: { ...DEFAULT_DEMO_FLAGS },
};

export type LoadResult =
  | { kind: 'ok'; db: Database }
  | { kind: 'missing' }
  | { kind: 'invalid'; message: string }
  | { kind: 'version'; message: string };

function hasArray(value: unknown, key: string): boolean {
  return typeof value === 'object' && value !== null && Array.isArray((value as Record<string, unknown>)[key]);
}

export function isDatabaseLike(value: unknown): value is Database {
  if (typeof value !== 'object' || value === null) return false;
  const obj = value as Record<string, unknown>;
  if (typeof obj.meta !== 'object' || obj.meta === null) return false;
  const meta = obj.meta as Record<string, unknown>;
  if (typeof meta.schemaVersion !== 'number' || typeof meta.seedVersion !== 'number') return false;
  return ['users', 'projects', 'lists', 'tasks', 'dependencies', 'milestones', 'batches', 'candidates', 'evidence', 'approvals', 'reports', 'savedViews', 'idempotency'].every(
    (key) => hasArray(obj, key),
  );
}

export function loadDatabase(): LoadResult {
  let raw: string | null;
  try {
    raw = localStorage.getItem(DB_KEY);
  } catch {
    return { kind: 'invalid', message: '无法读取浏览器本地存储' };
  }
  if (!raw) return { kind: 'missing' };
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { kind: 'invalid', message: '本地演示数据无法解析（JSON 损坏）' };
  }
  if (!isDatabaseLike(parsed)) {
    return { kind: 'invalid', message: '本地演示数据结构不完整' };
  }
  if (parsed.meta.seedVersion !== SEED_VERSION) {
    return { kind: 'version', message: '演示数据版本已更新，需要重置后继续' };
  }
  if (parsed.tasks.some((t) => !t.id || !t.title || !t.listId)) {
    return { kind: 'invalid', message: '存在缺少关键字段的任务记录' };
  }
  return { kind: 'ok', db: parsed };
}

export function saveDatabase(db: Database): void {
  try {
    localStorage.setItem(DB_KEY, JSON.stringify(db));
  } catch (error) {
    throw new Error(`本地存储写入失败：${error instanceof Error ? error.message : '未知错误'}`);
  }
}

export function loadSession(): Session {
  try {
    const raw = localStorage.getItem(SESSION_KEY);
    if (!raw) return { ...DEFAULT_SESSION, demoFlags: { ...DEFAULT_DEMO_FLAGS } };
    const parsed = JSON.parse(raw) as Partial<Session>;
    return {
      actorId: typeof parsed.actorId === 'string' ? parsed.actorId : DEFAULT_SESSION.actorId,
      demoFlags: { ...DEFAULT_DEMO_FLAGS, ...(parsed.demoFlags ?? {}) },
    };
  } catch {
    return { ...DEFAULT_SESSION, demoFlags: { ...DEFAULT_DEMO_FLAGS } };
  }
}

export function saveSession(session: Session): void {
  try {
    localStorage.setItem(SESSION_KEY, JSON.stringify(session));
  } catch {
    // session 不是业务数据，写入失败不阻断主流程。
  }
}

export function seedDatabase(today: string = todayISO()): Database {
  return createSeed(today);
}

export function clearLocalData(): void {
  localStorage.removeItem(DB_KEY);
  localStorage.removeItem(SESSION_KEY);
}

export function cloneDatabase(db: Database): Database {
  if (typeof structuredClone === 'function') {
    try {
      return structuredClone(db);
    } catch {
      /* fallthrough */
    }
  }
  return JSON.parse(JSON.stringify(db)) as Database;
}
