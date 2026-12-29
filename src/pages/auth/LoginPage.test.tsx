import { render, screen } from '@testing-library/react';
import { beforeEach, describe, expect, it } from 'vitest';
import { ToastProvider } from '../../components/ui';
import { __setRuntimeForTest } from '../../store/app-store';
import { LoginPage } from './LoginPage';

function renderLogin() {
  return render(
    <ToastProvider>
      <LoginPage />
    </ToastProvider>,
  );
}

describe('登录页种子账号提示按运行时演示开关显示', () => {
  beforeEach(() => {
    __setRuntimeForTest({ demoMode: false, demoModeSource: 'fail-closed' });
  });

  it('正式环境不显示种子账号提示', () => {
    renderLogin();
    expect(screen.getByText(/使用服务端账号登录/)).toBeInTheDocument();
    expect(screen.queryByText(/种子账号/)).toBeNull();
    expect(screen.queryByText(/密码见部署说明/)).toBeNull();
  });

  it('显式演示环境保留种子账号提示', () => {
    __setRuntimeForTest({ demoMode: true, demoModeSource: 'public' });
    renderLogin();
    expect(screen.getByText(/种子账号/)).toBeInTheDocument();
    expect(screen.getByText(/密码见部署说明/)).toBeInTheDocument();
  });
});
