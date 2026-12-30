import { render, screen } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { describe, expect, it, vi } from 'vitest';
import { AdminRoute } from './MemberAccountsPage';

const runtime = vi.hoisted(() => ({ systemRole: 'user' as 'user' | 'admin' | null }));

vi.mock('../../store/app-store', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../../store/app-store')>()),
  isServerMode: true,
}));

vi.mock('../../store/hooks', () => ({
  useAppState: () => runtime,
}));

function renderRoute() {
  return render(
    <MemoryRouter initialEntries={['/admin/users']}>
      <AdminRoute>
        <div>创建成员账号表单</div>
      </AdminRoute>
    </MemoryRouter>,
  );
}

describe('管理员路由守卫', () => {
  it('普通用户直接访问不渲染创建表单', () => {
    runtime.systemRole = 'user';
    renderRoute();
    expect(screen.getByText('无权访问')).toBeInTheDocument();
    expect(screen.queryByText('创建成员账号表单')).toBeNull();
  });

  it('未知角色按非管理员处理', () => {
    runtime.systemRole = null;
    renderRoute();
    expect(screen.queryByText('创建成员账号表单')).toBeNull();
    expect(screen.getByText('访问被拒绝')).toBeInTheDocument();
  });

  it('系统管理员渲染创建页面', () => {
    runtime.systemRole = 'admin';
    renderRoute();
    expect(screen.getByText('创建成员账号表单')).toBeInTheDocument();
  });
});
