import type { Database, DemoFlags, Session, VisibleData } from '../domain/types';
import { todayISO } from '../domain/date';
import { buildVisibleData } from '../services/projection';
import {
  DB_KEY,
  DEFAULT_DEMO_FLAGS,
  DEFAULT_SESSION,
  clearLocalData,
  cloneDatabase,
  loadDatabase,
  loadSession,
  saveDatabase,
  saveSession,
  seedDatabase,
} from '../services/storage';
import { clearFiles } from '../services/file-store';
import {
  registerServerRefresh,
  serverChangeActor,
  serverLogin,
  serverLogout,
  serverModeEnabled,
  serverPublicConfig,
  serverResetDemo,
  serverSnapshot,
  serverSession,
  setServerSnapshot,
  type ServerSession,
  type ServerSnapshot,
} from '../services/server-api';

export type AppStatus = 'loading' | 'ready' | 'reset-required' | 'login-required' | 'error';
export type DemoModeSource = 'mock' | 'public' | 'session' | 'fail-closed';

export interface AppState {
  status: AppStatus;
  visible: VisibleData | null;
  session: Session;
  today: string;
  revision: number;
  message?: string;
  /** 运行时演示能力；不是构建常量，也不持久化到 localStorage。 */
  demoMode: boolean;
  demoModeSource: DemoModeSource;
  /** 服务端会话返回的系统角色；mock 模式为 null。 */
  systemRole: 'user' | 'admin' | null;
  /** 服务端会话返回的上传/CSV 限制；mock 模式为 null（使用默认文案）。 */
  limits: { maxUploadMb: number; maxCsvBytes: number } | null;
}

export const isServerMode = serverModeEnabled();

let db: Database | null = null;
let state: AppState = {
  status: 'loading',
  visible: null,
  session: loadSessionSafe(),
  today: todayISO(),
  revision: 0,
  demoMode: !isServerMode,
  demoModeSource: isServerMode ? 'fail-closed' : 'mock',
  systemRole: null,
  limits: null,
};

const listeners = new Set<() => void>();
let initPromise: Promise<void> | null = null;
let listenersInstalled = false;
let publicConfigSeq = 0;

function loadSessionSafe(): Session {
  try {
    return loadSession();
  } catch {
    return { ...DEFAULT_SESSION, demoFlags: { ...DEFAULT_DEMO_FLAGS } };
  }
}

function notify(): void {
  for (const listener of listeners) listener();
}

function buildState(
  loaded: Database,
  session: Session,
  status: AppStatus = 'ready',
  message?: string,
  todayOverride?: string,
): AppState {
  const actorExists = loaded.users.some((u) => u.id === session.actorId);
  const effectiveSession = actorExists ? session : { ...session, actorId: loaded.users[0]?.id ?? 'u-lin' };
  const today = todayOverride ?? todayISO();
  return {
    status,
    visible: buildVisibleData(loaded, effectiveSession.actorId, today),
    session: effectiveSession,
    today,
    revision: loaded.meta.revision,
    message,
    demoMode: state.demoMode,
    demoModeSource: state.demoModeSource,
    systemRole: state.systemRole,
    limits: state.limits,
  };
}

function normalizeSnapshot(snapshot: ServerSnapshot): Database {
  return {
    ...snapshot,
    idempotency: [],
    meta: { ...snapshot.meta, schemaVersion: 1, seedVersion: 1 },
  } as Database;
}

function applySessionRuntime(session: ServerSession): void {
  const nextDemoMode = typeof session.demoMode === 'boolean' ? session.demoMode : false;
  const nextSystemRole =
    session.user?.systemRole === 'admin' ? 'admin' : session.user?.systemRole === 'user' ? 'user' : null;
  const demoFlags = { ...DEFAULT_DEMO_FLAGS, ...(session.demoFlags ?? {}) };
  state = {
    ...state,
    demoMode: nextDemoMode,
    demoModeSource: typeof session.demoMode === 'boolean' ? 'session' : 'fail-closed',
    systemRole: nextSystemRole,
    limits: session.limits ?? state.limits,
    session: {
      ...state.session,
      actorId: session.user?.id ?? state.session.actorId,
      demoFlags,
    },
  };
}

/**
 * 启动/登出后读取公开的运行时演示开关。失败或字段非法一律按非演示处理（fail-closed）。
 */
async function loadPublicDemoModeSafe(): Promise<void> {
  if (!isServerMode) return;
  const seq = ++publicConfigSeq;
  let demoMode = false;
  let source: DemoModeSource = 'fail-closed';
  try {
    const config = await serverPublicConfig();
    if (typeof config?.demoMode === 'boolean') {
      demoMode = config.demoMode;
      source = 'public';
    }
  } catch {
    // 无法判定时按正式环境处理，避免登录页/页面误显示演示入口。
  }
  if (seq !== publicConfigSeq) return;
  state = { ...state, demoMode, demoModeSource: source };
  notify();
}

/**
 * 进入未登录态。可重入：401 事件、初始化 401、用户登出可能并发触发。
 */
export async function enterLoginRequired(): Promise<void> {
  const alreadyLoginRequired = state.status === 'login-required';
  db = null;
  initPromise = null;
  state = {
    ...state,
    status: 'login-required',
    visible: null,
    session: loadSessionSafe(),
    today: todayISO(),
    revision: 0,
    systemRole: null,
    limits: null,
    message: undefined,
  };
  notify();
  if (!alreadyLoginRequired) await loadPublicDemoModeSafe();
}

export function getState(): AppState {
  return state;
}

export function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function getRawDatabase(): Database {
  if (!db) throw new Error('数据尚未初始化');
  return db;
}

export function getCurrentActorId(): string {
  return state.session.actorId;
}

export function getSession(): Session {
  return state.session;
}

export function getRevision(): number {
  return state.revision;
}

export function initApp(): Promise<void> {
  if (initPromise) return initPromise;
  initPromise = (async () => {
    installWindowListeners();
    if (isServerMode) {
      await loadPublicDemoModeSafe();
      await initServer();
      return;
    }
    const today = todayISO();
    const session = loadSessionSafe();
    const result = loadDatabase();
    if (result.kind === 'ok') {
      db = result.db;
      state = buildState(result.db, session);
      notify();
      return;
    }
    if (result.kind === 'missing') {
      const seeded = seedDatabase(today);
      saveDatabase(seeded);
      db = seeded;
      state = buildState(seeded, session);
      notify();
      return;
    }
    state = {
      ...state,
      status: result.kind === 'version' ? 'reset-required' : 'error',
      visible: null,
      session,
      today,
      revision: 0,
      message: result.message,
    };
    notify();
  })();
  return initPromise;
}

/** 服务端恢复页“重试连接”：清掉旧的初始化结果，重新走完整启动流程。 */
export async function retryInitApp(): Promise<void> {
  initPromise = null;
  state = { ...state, status: 'loading', visible: null, message: undefined };
  notify();
  await initApp();
}

async function initServer(sessionOverride?: ServerSession): Promise<void> {
  registerServerRefresh(refreshServerData);
  try {
    const session = sessionOverride ?? (await serverSession());
    if (!session) {
      await enterLoginRequired();
      return;
    }
    applySessionRuntime(session);
    await refreshServerData();
  } catch (error) {
    state = {
      ...state,
      status: 'error',
      visible: null,
      today: todayISO(),
      revision: 0,
      systemRole: null,
      message: error instanceof Error ? error.message : '无法连接服务端',
    };
    notify();
  }
}

export async function login(username: string, password: string): Promise<void> {
  if (!isServerMode) return;
  const session = await serverLogin(username, password);
  initPromise = null;
  initPromise = initServer(session);
  await initPromise;
}

export async function logout(): Promise<void> {
  if (!isServerMode) {
    clearLocalData();
    initPromise = null;
    state = {
      ...state,
      status: 'login-required',
      visible: null,
      session: loadSessionSafe(),
      today: todayISO(),
      revision: 0,
      systemRole: null,
      limits: null,
    };
    notify();
    return;
  }
  try {
    await serverLogout();
  } finally {
    db = null;
    initPromise = null;
    state = {
      ...state,
      status: 'login-required',
      visible: null,
      session: loadSessionSafe(),
      today: todayISO(),
      revision: 0,
      systemRole: null,
      limits: null,
      message: undefined,
    };
    notify();
    // 登出后服务端开关可能已变化；异步刷新只影响登录页种子提示，不阻塞 UI。
    void loadPublicDemoModeSafe();
  }
}

export async function refreshServerData(options: { revalidateRuntime?: boolean } = {}): Promise<void> {
  if (isServerMode && options.revalidateRuntime) {
    const session = await serverSession();
    if (!session) {
      await enterLoginRequired();
      return;
    }
    applySessionRuntime(session);
  }
  const snapshot = await serverSnapshot();
  setServerSnapshot(snapshot);
  db = normalizeSnapshot(snapshot);
  const session: Session = {
    ...state.session,
    actorId: snapshot.serverActorId ?? state.session.actorId,
  };
  state = buildState(db, session, 'ready', undefined, snapshot.today);
  notify();
}

function installWindowListeners(): void {
  if (listenersInstalled || typeof window === 'undefined') return;
  listenersInstalled = true;
  if (isServerMode) {
    const handleFocus = () => {
      void refreshServerData({ revalidateRuntime: true }).catch(() => {
        /* 会话过期由 401 事件/下一次请求提示；这里不伪造成功 */
      });
    };
    window.addEventListener('focus', handleFocus);
    window.addEventListener('pageshow', handleFocus);
    return;
  }
  window.addEventListener('storage', (event) => {
    if (event.key === DB_KEY || event.key === null) void refreshFromStorage();
  });
  const handleFocus = () => {
    refreshToday();
    void refreshFromStorage();
  };
  window.addEventListener('focus', handleFocus);
  window.addEventListener('pageshow', handleFocus);
  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState === 'visible') handleFocus();
  });
}

export function refreshToday(): void {
  if (isServerMode) return;
  const today = todayISO();
  if (!db || today === state.today) return;
  state = { ...buildState(db, state.session, state.status, state.message), today };
  notify();
}

export async function refreshFromStorage(): Promise<void> {
  if (isServerMode) return;
  if (!db) return;
  const result = loadDatabase();
  if (result.kind === 'ok') {
    db = result.db;
    state = buildState(result.db, state.session, 'ready');
    notify();
  }
}

export function commitDatabase(next: Database): AppState {
  if (isServerMode) {
    // 服务端模式下本地不持有业务权威；写入必须已经通过 HTTP 成功。
    state = buildState(db ?? next, state.session, 'ready');
    notify();
    return state;
  }
  saveDatabase(next);
  db = next;
  state = buildState(next, state.session, 'ready');
  notify();
  return state;
}

export function commitClone(mutator: (draft: Database) => void): Database {
  if (isServerMode) throw new Error('服务端模式下不能直接修改本地数据库');
  const current = getRawDatabase();
  const draft = cloneDatabase(current);
  mutator(draft);
  draft.meta.revision = current.meta.revision + 1;
  draft.meta.updatedAt = new Date().toISOString();
  commitDatabase(draft);
  return draft;
}

export async function changeActor(actorId: string): Promise<void> {
  if (isServerMode) {
    // 先等待服务端切换成功，再应用新会话；失败不改变当前身份。
    const session = await serverChangeActor(actorId);
    applySessionRuntime(session);
    try {
      await refreshServerData();
    } catch (error) {
      state = {
        ...state,
        status: 'error',
        visible: null,
        message: error instanceof Error ? error.message : '演示身份已切换，但数据刷新失败，请重试',
      };
      notify();
      throw error;
    }
    return;
  }
  const current = getRawDatabase();
  if (!current.users.some((u) => u.id === actorId)) return;
  const session: Session = { ...state.session, actorId };
  saveSession(session);
  db = current;
  state = buildState(current, session);
  notify();
}

/**
 * 更新本地展示的演示开关。服务端模式由调用方在 POST 成功后传入服务端返回的 flags，
 * 避免在请求失败时先翻转开关。
 */
export function updateDemoFlags(flags: Partial<DemoFlags>): void {
  const session: Session = { ...state.session, demoFlags: { ...state.session.demoFlags, ...flags } };
  if (!isServerMode) saveSession(session);
  state = { ...state, session };
  notify();
}

export async function resetDemo(): Promise<void> {
  if (isServerMode) {
    await serverResetDemo();
    await enterLoginRequired();
    return;
  }
  clearLocalData();
  try {
    await clearFiles();
  } catch (error) {
    state = {
      ...state,
      status: 'error',
      message: `演示数据重置失败：文件存储无法清空。${error instanceof Error ? error.message : ''}`,
    };
    notify();
    throw error;
  }
  const today = todayISO();
  const seeded = seedDatabase(today);
  saveDatabase(seeded);
  const session: Session = { ...DEFAULT_SESSION, demoFlags: { ...DEFAULT_DEMO_FLAGS } };
  saveSession(session);
  db = seeded;
  initPromise = Promise.resolve();
  state = buildState(seeded, session);
  notify();
}

/** 测试辅助：直接注入数据库，避免依赖 localStorage。 */
export function __setDatabaseForTest(injected: Database, actorId = injected.users[0]?.id ?? 'u-lin'): void {
  db = injected;
  state = buildState(injected, { ...DEFAULT_SESSION, actorId });
  notify();
}

/** 测试辅助：覆盖运行时能力字段，验证演示/管理员门禁。 */
export function __setRuntimeForTest(runtime: {
  demoMode?: boolean;
  demoModeSource?: DemoModeSource;
  systemRole?: 'user' | 'admin' | null;
}): void {
  state = { ...state, ...runtime };
  notify();
}

// 服务端会话过期（401）时统一回到登录态，避免页面停留在无权数据上。
if (typeof window !== 'undefined') {
  window.addEventListener('workplan:unauthenticated', () => {
    if (state.status === 'login-required') return;
    void enterLoginRequired();
  });
}
