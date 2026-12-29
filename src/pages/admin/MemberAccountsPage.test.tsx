import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { ServiceError } from '../../domain/errors';
import type { AdminUser } from '../../services/api';
import { MemberAccountsPage } from './MemberAccountsPage';

const apiMock = vi.hoisted(() => ({
  listAdminUsers: vi.fn(),
  createAdminUser: vi.fn(),
}));

vi.mock('../../services/api', () => apiMock);

const LIN: AdminUser = {
  id: 'usr_lin',
  username: 'lin',
  displayName: '林知远',
  systemRole: 'user',
  dailyCapacityHours: 8,
  timezone: 'Asia/Shanghai',
  status: 'active',
  createdAt: '2026-12-02T00:00:00.000Z',
};

const ALICE: AdminUser = {
  id: 'usr_alice',
  username: 'alice',
  displayName: 'Alice Chen',
  systemRole: 'user',
  dailyCapacityHours: 8,
  timezone: 'Asia/Shanghai',
  status: 'active',
  createdAt: '2026-12-04T00:00:00.000Z',
};

function fillValidForm() {
  fireEvent.change(screen.getByRole('textbox', { name: /用户名/ }), { target: { value: 'alice' } });
  fireEvent.change(screen.getByRole('textbox', { name: /显示名/ }), { target: { value: 'Alice Chen' } });
  fireEvent.change(screen.getByLabelText(/初始密码/), { target: { value: 'member-pass-123' } });
  fireEvent.change(screen.getByLabelText(/确认密码/), { target: { value: 'member-pass-123' } });
}

describe('管理员成员账号页', () => {
  beforeEach(() => {
    apiMock.listAdminUsers.mockReset();
    apiMock.createAdminUser.mockReset();
    apiMock.listAdminUsers.mockResolvedValue([LIN]);
  });

  it('加载只读账号列表并显示角色与状态', async () => {
    render(<MemberAccountsPage />);
    expect(await screen.findByText('lin')).toBeInTheDocument();
    expect(screen.getByText('林知远')).toBeInTheDocument();
    expect(screen.getAllByText('普通用户').length).toBeGreaterThan(0);
    expect(screen.getByText('启用')).toBeInTheDocument();
    expect(screen.queryByRole('combobox', { name: /角色/ })).toBeNull();
  });

  it('前端校验拦截空表单与密码不一致，不调用创建接口', async () => {
    render(<MemberAccountsPage />);
    await screen.findByText('lin');
    fireEvent.click(screen.getByRole('button', { name: '创建账号' }));
    expect(await screen.findByText('用户名必须为 3–32 位字母/数字/_.-')).toBeInTheDocument();
    expect(apiMock.createAdminUser).not.toHaveBeenCalled();

    fireEvent.change(screen.getByRole('textbox', { name: /用户名/ }), { target: { value: 'alice' } });
    fireEvent.change(screen.getByRole('textbox', { name: /显示名/ }), { target: { value: 'Alice' } });
    fireEvent.change(screen.getByLabelText(/初始密码/), { target: { value: 'member-pass-123' } });
    fireEvent.change(screen.getByLabelText(/确认密码/), { target: { value: 'different-pass' } });
    fireEvent.click(screen.getByRole('button', { name: '创建账号' }));
    expect(await screen.findByText('两次输入的密码不一致')).toBeInTheDocument();
    expect(apiMock.createAdminUser).not.toHaveBeenCalled();
  });

  it('提交体只含三个字段，成功后清空密码并刷新列表', async () => {
    apiMock.listAdminUsers.mockResolvedValueOnce([LIN]).mockResolvedValueOnce([LIN, ALICE]);
    apiMock.createAdminUser.mockResolvedValue({ id: ALICE.id, username: 'alice', displayName: 'Alice Chen' });
    render(<MemberAccountsPage />);
    await screen.findByText('lin');
    fillValidForm();
    fireEvent.click(screen.getByRole('button', { name: '创建账号' }));

    expect(await screen.findByText(/账号 alice 已创建（普通用户）/)).toBeInTheDocument();
    await screen.findByText('alice');
    const [payload, key] = apiMock.createAdminUser.mock.calls[0];
    expect(payload).toEqual({ username: 'alice', displayName: 'Alice Chen', password: 'member-pass-123' });
    expect(Object.keys(payload).sort()).toEqual(['displayName', 'password', 'username']);
    expect(typeof key).toBe('string');
    expect(key.length).toBeGreaterThan(0);
    expect(screen.getByLabelText(/初始密码/)).toHaveValue('');
    expect(screen.getByLabelText(/确认密码/)).toHaveValue('');
    expect(screen.getAllByText('普通用户').length).toBeGreaterThan(0);
  });

  it('服务端字段错误映射到用户名并保留已填内容，不显示成功', async () => {
    apiMock.createAdminUser.mockRejectedValue(
      new ServiceError('VALIDATION', '请求参数校验失败', {
        fieldErrors: { username: '用户名已存在' },
        status: 422,
      }),
    );
    render(<MemberAccountsPage />);
    await screen.findByText('lin');
    fillValidForm();
    fireEvent.click(screen.getByRole('button', { name: '创建账号' }));
    await waitFor(() => expect(screen.getAllByText('用户名已存在').length).toBeGreaterThan(0));
    expect(screen.getByRole('textbox', { name: /用户名/ })).toHaveValue('alice');
    expect(screen.queryByText(/已创建/)).toBeNull();
  });

  it('双击提交只发起一次创建请求', async () => {
    let resolveCreate: (value: { id: string; username: string; displayName: string }) => void = () => undefined;
    apiMock.createAdminUser.mockImplementation(
      () => new Promise((resolve) => { resolveCreate = resolve; }),
    );
    render(<MemberAccountsPage />);
    await screen.findByText('lin');
    fillValidForm();
    const submit = screen.getByRole('button', { name: '创建账号' });
    fireEvent.click(submit);
    fireEvent.click(submit);
    await waitFor(() => expect(apiMock.createAdminUser).toHaveBeenCalledTimes(1));
    resolveCreate({ id: ALICE.id, username: 'alice', displayName: 'Alice Chen' });
    await screen.findByText(/已创建/);
  });
});
