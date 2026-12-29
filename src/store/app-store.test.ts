import { beforeEach, describe, expect, it, vi } from 'vitest';
import { createSeed } from '../services/seed';

const mocks = vi.hoisted(() => ({
  publicConfig: vi.fn(),
  session: vi.fn(),
  snapshot: vi.fn(),
  login: vi.fn(),
  logout: vi.fn(async () => undefined),
  changeActor: vi.fn(),
  resetDemo: vi.fn(),
  registerRefresh: vi.fn(),
  setSnapshot: vi.fn(),
}));

vi.mock('../services/server-api', () => ({
  serverModeEnabled: () => true,
  serverPublicConfig: mocks.publicConfig,
  serverSession: mocks.session,
  serverSnapshot: mocks.snapshot,
  serverLogin: mocks.login,
  serverLogout: mocks.logout,
  serverChangeActor: mocks.changeActor,
  serverResetDemo: mocks.resetDemo,
  registerServerRefresh: mocks.registerRefresh,
  setServerSnapshot: mocks.setSnapshot,
}));

const { enterLoginRequired, getState, initApp, logout, retryInitApp } = await import('./app-store');

const TODAY = '2026-12-02';
const session = {
  serverTime: '2026-12-02T03:00:00.000Z',
  today: TODAY,
  timezone: 'Asia/Shanghai',
  demoMode: true,
  demoFlags: { slowNetwork: true },
  user: {
    id: 'u-lin',
    username: 'lin',
    displayName: '林知远',
    systemRole: 'admin' as const,
    dailyCapacityHours: 8,
    timezone: 'Asia/Shanghai',
    mustChangePassword: false,
  },
};

function snapshot() {
  return { ...createSeed(TODAY), today: TODAY, serverActorId: 'u-lin' };
}

describe('服务端运行时演示开关', () => {
  beforeEach(() => {
    mocks.publicConfig.mockReset();
    mocks.session.mockReset();
    mocks.snapshot.mockReset();
    mocks.logout.mockReset();
    mocks.logout.mockResolvedValue(undefined);
  });

  it('公共配置失败时 fail-closed，会话成功后可恢复演示能力与管理员角色', async () => {
    mocks.publicConfig.mockRejectedValue(new Error('public config down'));
    mocks.session.mockRejectedValue(new Error('服务端不可达'));
    await initApp();
    expect(getState().status).toBe('error');
    expect(getState().demoMode).toBe(false);
    expect(getState().demoModeSource).toBe('fail-closed');

    mocks.publicConfig.mockRejectedValue(new Error('public config down'));
    mocks.session.mockResolvedValue(session);
    mocks.snapshot.mockResolvedValue(snapshot());
    await retryInitApp();
    expect(getState().status).toBe('ready');
    expect(getState().demoMode).toBe(true);
    expect(getState().demoModeSource).toBe('session');
    expect(getState().systemRole).toBe('admin');
    expect(getState().session.demoFlags.slowNetwork).toBe(true);
  });

  it('登出后重新读取公共配置；字段非法仍按非演示处理', async () => {
    mocks.publicConfig.mockResolvedValue({ demoMode: true });
    mocks.session.mockResolvedValue(null);
    await retryInitApp();
    expect(getState().status).toBe('login-required');
    expect(getState().demoMode).toBe(true);
    expect(getState().demoModeSource).toBe('public');

    await logout();
    mocks.publicConfig.mockResolvedValue({ demoMode: 'yes' });
    mocks.session.mockResolvedValue(null);
    await retryInitApp();
    expect(getState().status).toBe('login-required');
    expect(getState().demoMode).toBe(false);
    expect(getState().demoModeSource).toBe('fail-closed');

    // enterLoginRequired 可重入，不因再次调用覆盖当前状态。
    await enterLoginRequired();
    expect(getState().status).toBe('login-required');
  });
});
