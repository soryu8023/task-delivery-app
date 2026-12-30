import { useEffect, useState } from 'react';
import { Navigate, Route, Routes, useLocation, useNavigate } from 'react-router-dom';
import { AppShell } from './app/AppShell';
import { useAppState } from './store/hooks';
import { enterLoginRequired, initApp, isServerMode, retryInitApp } from './store/app-store';
import * as api from './services/api';
import { Button, Skeleton, useToast } from './components/ui';
import { TasksPage } from './pages/tasks/TasksPage';
import { TodayPage } from './pages/tasks/TodayPage';
import { OverduePage } from './pages/tasks/OverduePage';
import { ListPage } from './pages/tasks/ListPage';
import { TaskEditorPage } from './pages/tasks/TaskEditorPage';
import { ArchivePage } from './pages/archive/ArchivePage';
import { ImportPage } from './pages/import/ImportPage';
import { ProjectsPage } from './pages/projects/ProjectsPage';
import { ProjectDetailPage } from './pages/projects/ProjectDetailPage';
import { DeliveryPage } from './pages/delivery/DeliveryPage';
import { BatchDetailPage } from './pages/delivery/BatchDetailPage';
import { ReportPage } from './pages/report/ReportPage';
import { ForbiddenPage } from './pages/errors/ForbiddenPage';
import { NotFoundPage } from './pages/errors/NotFoundPage';
import { LoginPage } from './pages/auth/LoginPage';
import { AdminRoute, MemberAccountsPage } from './pages/admin/MemberAccountsPage';

export default function App() {
  const state = useAppState();
  const location = useLocation();

  useEffect(() => {
    void initApp();
  }, []);

  if (state.status === 'loading') {
    return (
      <div className="app-loading">
        <h1>Workplan</h1>
        <Skeleton rows={6} label="正在加载数据" />
      </div>
    );
  }

  if (state.status === 'login-required') {
    return <LoginPage />;
  }

  if (state.status === 'reset-required') {
    return <LocalRecoveryScreen message={state.message ?? '本地数据不可用'} />;
  }

  if (state.status === 'error') {
    return isServerMode
      ? <ServerRecoveryScreen message={state.message ?? '无法连接服务端'} />
      : <LocalRecoveryScreen message={state.message ?? '本地数据不可用'} />;
  }

  if (!state.visible) {
    return isServerMode
      ? <ServerRecoveryScreen message="无法加载当前身份的数据视图" />
      : <LocalRecoveryScreen message="无法构建当前身份的数据视图" />;
  }

  const background = (location.state as { background?: Location } | null)?.background;

  return (
    <>
      <Routes location={background ?? location}>
        <Route element={<AppShell />}>
          <Route index element={<Navigate to="/tasks" replace />} />
          <Route path="/tasks" element={<TasksPage />} />
          <Route path="/tasks/today" element={<TodayPage />} />
          <Route path="/tasks/overdue" element={<OverduePage />} />
          <Route path="/inbox" element={<ListPage mode="inbox" />} />
          <Route path="/lists/:listId" element={<ListPage mode="custom" />} />
          <Route path="/tasks/new" element={<TaskEditorPage />} />
          <Route path="/tasks/:taskId" element={<TaskEditorPage />} />
          <Route path="/projects" element={<ProjectsPage />} />
          <Route path="/projects/:projectId" element={<ProjectDetailPage />} />
          <Route path="/delivery" element={<DeliveryPage />} />
          <Route path="/delivery/:batchId" element={<BatchDetailPage />} />
          <Route path="/delivery/:batchId/reports/:reportId" element={<ReportPage />} />
          <Route path="/archive" element={<ArchivePage />} />
          <Route path="/import" element={<ImportPage />} />
          <Route
            path="/admin/users"
            element={
              <AdminRoute>
                <MemberAccountsPage />
              </AdminRoute>
            }
          />
          <Route path="/403" element={<ForbiddenPage />} />
          <Route path="*" element={<NotFoundPage />} />
        </Route>
      </Routes>
      {background ? (
        <Routes>
          <Route path="/tasks/new" element={<TaskEditorPage />} />
          <Route path="/tasks/:taskId" element={<TaskEditorPage />} />
        </Routes>
      ) : null}
    </>
  );
}

function ServerRecoveryScreen({ message }: { message: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const retry = async () => {
    setPending(true);
    setError('');
    try {
      await retryInitApp();
    } catch (err) {
      setError(err instanceof Error ? err.message : '重试失败');
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="app-recovery">
      <h1>无法连接服务端</h1>
      <p>{message}</p>
      <p className="muted">请检查网络或服务端状态后重试；也可以返回登录页重新登录。</p>
      {error ? <p className="field-error" role="alert">{error}</p> : null}
      <div className="inline-list">
        <Button variant="primary" pending={pending} onClick={() => void retry()}>重试连接</Button>
        <Button onClick={() => window.location.reload()}>刷新页面</Button>
        <Button onClick={() => void enterLoginRequired()}>返回登录</Button>
      </div>
    </div>
  );
}

function LocalRecoveryScreen({ message }: { message: string }) {
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const { push } = useToast();
  const navigate = useNavigate();
  const reset = async () => {
    setPending(true);
    setError('');
    try {
      await api.resetDemo();
      push('演示数据已重置', 'success');
      navigate('/tasks');
    } catch (err) {
      setError(err instanceof Error ? err.message : '重置失败');
    } finally {
      setPending(false);
    }
  };
  return (
    <div className="app-recovery">
      <h1>需要重置演示数据</h1>
      <p>{message}</p>
      <p className="muted">演示数据版本变化或本地数据损坏时，需要清空当前浏览器数据并重新写入种子。</p>
      {error ? <p className="field-error" role="alert">{error}</p> : null}
      <Button variant="primary" pending={pending} onClick={() => void reset()}>重置演示数据</Button>
    </div>
  );
}
