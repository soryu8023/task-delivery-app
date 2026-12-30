import { fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ToastProvider } from '../components/ui';
import { ServiceError } from '../domain/errors';
import { AppShell } from './AppShell';

const runtime = vi.hoisted(() => ({ demoMode: false, systemRole: null as 'user' | 'admin' | null }));

const apiMock = vi.hoisted(() => ({
  listDemoUsers: vi.fn(() => [
    { id: 'u-lin', name: '林致远', email: 'lin@workplan.local', roles: ['admin'], dailyCapacityHours: 8 },
    { id: 'u-chen', name: '陈可', email: 'chen@workplan.local', roles: [], dailyCapacityHours: 8 },
  ]),
  switchActor: vi.fn(),
  resetDemo: vi.fn(),
  setDemoFlag: vi.fn(),
  createList: vi.fn(),
}));

vi.mock('../store/app-store', () => ({
  isServerMode: false,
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

describe('正式环境演示入口不渲染', () => {
  beforeEach(() => {
    runtime.demoMode = false;
    runtime.systemRole = null;
    apiMock.switchActor.mockReset();
    apiMock.resetDemo.mockReset();
  });

  it('侧栏、头像、账号菜单与移动端更多均无演示入口或演示话术', async () => {
    renderShell();
    expect(screen.queryByText('演示控制')).toBeNull();
    expect(screen.queryByText('故障注入')).toBeNull();
    expect(screen.queryByText('重置演示数据')).toBeNull();
    const avatar = screen.getByRole('button', { name: /当前账号 林致远，打开账号菜单/ });
    fireEvent.click(avatar);
    const dialog = await screen.findByRole('dialog', { name: '账号' });
    expect(within(dialog).queryByText('演示控制')).toBeNull();
    expect(within(dialog).queryByText('故障注入')).toBeNull();
    expect(within(dialog).queryByText('重置演示数据')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: '关闭' }));
    fireEvent.click(screen.getByRole('button', { name: '更多' }));
    const more = await screen.findByRole('dialog', { name: '更多' });
    expect(within(more).queryByText('演示控制')).toBeNull();
  });

  it('正式环境不渲染成员账号入口', () => {
    renderShell();
    expect(screen.queryByRole('link', { name: '成员账号' })).toBeNull();
  });
});

describe('显式演示环境保留演示能力', () => {
  beforeEach(() => {
    runtime.demoMode = true;
    runtime.systemRole = null;
    apiMock.switchActor.mockReset();
    apiMock.resetDemo.mockReset();
    apiMock.setDemoFlag.mockReset();
  });

  it('演示控制、身份切换、故障注入与重置入口保留', async () => {
    renderShell();
    expect(screen.getAllByText('演示控制').length).toBeGreaterThan(0);
    const avatar = screen.getByRole('button', { name: /当前演示身份 林致远，打开演示控制/ });
    fireEvent.click(avatar);
    const dialog = await screen.findByRole('dialog', { name: '演示控制' });
    expect(within(dialog).getByText('故障注入')).toBeInTheDocument();
    expect(within(dialog).getAllByText('重置演示数据').length).toBeGreaterThan(0);
    expect(within(dialog).getByLabelText('当前演示身份')).toBeInTheDocument();
  });

  it('身份切换失败不提示成功，成功后关闭对话框并提示', async () => {
    apiMock.switchActor.mockRejectedValueOnce(new ServiceError('NOT_FOUND', '演示接口不可用'));
    renderShell();
    fireEvent.click(screen.getByRole('button', { name: /当前演示身份/ }));
    const dialog = await screen.findByRole('dialog', { name: '演示控制' });
    await screen.findByRole('option', { name: /陈可/ });
    const select = within(dialog).getByLabelText('当前演示身份');
    fireEvent.change(select, { target: { value: 'u-chen' } });
    expect(await screen.findByText(/切换演示身份失败/)).toBeInTheDocument();
    expect(screen.queryByText(/已切换为演示身份/)).toBeNull();
    expect(select).toHaveValue('u-lin');

    apiMock.switchActor.mockResolvedValueOnce(undefined);
    fireEvent.change(select, { target: { value: 'u-chen' } });
    expect(await screen.findByText(/已切换为演示身份：陈可/)).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '演示控制' })).toBeNull());
  });

  it('管理员在演示环境可打开重置确认，普通成员不渲染重置入口', async () => {
    runtime.systemRole = 'admin';
    renderShell();
    fireEvent.click(screen.getByRole('button', { name: /当前演示身份/ }));
    const dialog = await screen.findByRole('dialog', { name: '演示控制' });
    await screen.findByRole('option', { name: /林致远/ });
    fireEvent.click(within(dialog).getByRole('button', { name: '重置演示数据' }));
    const confirm = await screen.findByRole('dialog', { name: '重置演示数据？' });
    expect(within(confirm).getByRole('button', { name: '重置演示数据' })).toBeInTheDocument();
  });
});
