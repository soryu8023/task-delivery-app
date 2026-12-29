import { fireEvent, render, screen, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui';
import { AppShell } from './AppShell';

const runtime = vi.hoisted(() => ({
  demoMode: false,
  systemRole: 'admin' as 'user' | 'admin' | null,
}));

const apiMock = vi.hoisted(() => ({
  listDemoUsers: vi.fn(() => []),
  listServerDemoUsers: vi.fn(async () => [
    { id: 'u-lin', name: '林致远', email: 'lin@workplan.local', roles: ['admin'], dailyCapacityHours: 8 },
    { id: 'u-chen', name: '陈可', email: 'chen@workplan.local', roles: [], dailyCapacityHours: 8 },
  ]),
  switchActor: vi.fn(async () => undefined),
  resetDemo: vi.fn(async () => undefined),
  setDemoFlag: vi.fn(),
  createList: vi.fn(),
}));

vi.mock('../store/app-store', () => ({
  isServerMode: true,
  logout: vi.fn(async () => undefined),
}));

vi.mock('../store/hooks', () => ({
  useAppState: () => ({
    visible: {
      actor: { id: 'u-lin', name: '林致远', email: 'lin@workplan.local', roles: ['admin'], dailyCapacityHours: 8 },
      tasks: [],
      lists: [],
      projects: [],
    },
    session: {
      actorId: 'u-lin',
      demoFlags: { failNext: false, failAlways: false, responseLostNext: false, slowNetwork: false },
    },
    today: '2026-12-02',
    demoMode: runtime.demoMode,
    systemRole: runtime.systemRole,
  }),
}));

vi.mock('../services/api', () => apiMock);

function renderShell() {
  return render(
    <ToastProvider>
      <MemoryRouter initialEntries={['/tasks']}>
        <Routes>
          <Route path="/tasks" element={<AppShell />}>
            <Route index element={<div>任务内容</div>} />
          </Route>
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
  );
}

describe('服务端管理员入口', () => {
  beforeEach(() => {
    runtime.demoMode = false;
    runtime.systemRole = 'admin';
  });

  it('管理员在侧栏、头像菜单和移动端更多都能到达成员账号', async () => {
    renderShell();
    expect(screen.getByRole('link', { name: '成员账号' })).toHaveAttribute('href', '/admin/users');
    fireEvent.click(screen.getByRole('button', { name: /当前账号 林致远/ }));
    const dialog = await screen.findByRole('dialog', { name: '账号' });
    expect(within(dialog).getByRole('link', { name: '成员账号' })).toHaveAttribute('href', '/admin/users');
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    fireEvent.click(screen.getByRole('button', { name: '更多' }));
    const more = await screen.findByRole('dialog', { name: '更多' });
    expect(within(more).getByRole('button', { name: '成员账号' })).toBeInTheDocument();
  });

  it('普通成员看不到成员账号入口', () => {
    runtime.systemRole = 'user';
    renderShell();
    expect(screen.queryByRole('link', { name: '成员账号' })).toBeNull();
  });

  it('普通成员在演示环境看不到重置演示数据', async () => {
    runtime.demoMode = true;
    runtime.systemRole = 'user';
    renderShell();
    fireEvent.click(screen.getByRole('button', { name: /当前演示身份/ }));
    const dialog = await screen.findByRole('dialog', { name: '演示控制' });
    await screen.findByRole('option', { name: /陈可/ });
    expect(within(dialog).getByText('故障注入')).toBeInTheDocument();
    expect(within(dialog).queryByRole('button', { name: '重置演示数据' })).toBeNull();
  });

  it('管理员在演示环境可以看到重置演示数据', async () => {
    runtime.demoMode = true;
    runtime.systemRole = 'admin';
    renderShell();
    fireEvent.click(screen.getByRole('button', { name: /当前演示身份/ }));
    const dialog = await screen.findByRole('dialog', { name: '演示控制' });
    await within(dialog).findByRole('option', { name: /陈可/ });
    expect(within(dialog).getByRole('button', { name: '重置演示数据' })).toBeInTheDocument();
  });
});
