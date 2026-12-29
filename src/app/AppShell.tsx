import { useEffect, useMemo, useState } from 'react';
import { Link, NavLink, Outlet, useLocation, useNavigate } from 'react-router-dom';
import { useAppState } from '../store/hooks';
import { isServerMode, logout } from '../store/app-store';
import { confirmNavigation } from './navigation';
import * as api from '../services/api';
import { Badge, Button, ConfirmDialog, Dialog, useToast } from '../components/ui';
import { CreateListDialog } from '../components/task/CreateListDialog';
import { todayISO } from '../domain/date';
import { messageOf } from '../domain/errors';
import type { DemoFlags, User } from '../domain/types';

const MAIN_NAV = [
  { to: '/tasks', label: '全部任务', short: '任务' },
  { to: '/tasks/today', label: '今天', short: '今天' },
  { to: '/tasks/overdue', label: '逾期', short: '逾期' },
  { to: '/inbox', label: '收件箱', short: '收件箱' },
  { to: '/projects', label: '项目', short: '项目' },
  { to: '/delivery', label: '交付', short: '交付' },
  { to: '/archive', label: '归档', short: '归档' },
  { to: '/import', label: '导入', short: '导入' },
];

const DEMO_FLAG_LABELS: Array<{ key: keyof DemoFlags; label: string }> = [
  { key: 'failNext', label: '下一次保存失败' },
  { key: 'failAlways', label: '持续保存失败' },
  { key: 'responseLostNext', label: '下一次「已写入但响应丢失」' },
  { key: 'slowNetwork', label: '慢网（1.5s）' },
];

export function AppShell() {
  const { visible, session, today, demoMode, systemRole } = useAppState();
  const location = useLocation();
  const navigate = useNavigate();
  const { push } = useToast();
  const [moreOpen, setMoreOpen] = useState(false);
  const [accountOpen, setAccountOpen] = useState(false);
  const [resetOpen, setResetOpen] = useState(false);
  const [resetPending, setResetPending] = useState(false);
  const [switchPending, setSwitchPending] = useState(false);
  const [flagPending, setFlagPending] = useState<keyof DemoFlags | null>(null);
  const [demoError, setDemoError] = useState('');
  const [demoUsers, setDemoUsers] = useState<User[]>([]);
  const [demoUsersState, setDemoUsersState] = useState<'idle' | 'loading' | 'ready' | 'error'>('idle');
  const [createListOpen, setCreateListOpen] = useState(false);
  const [online, setOnline] = useState(typeof navigator === 'undefined' ? true : navigator.onLine);
  const [query, setQuery] = useState('');

  const canAdmin = isServerMode && systemRole === 'admin';
  // mock 模式没有服务端角色，仍保留既有演示重置；服务端演示环境仅管理员可见。
  const canResetDemo = demoMode && (!isServerMode || systemRole === 'admin');

  useEffect(() => {
    const onOnline = () => setOnline(true);
    const onOffline = () => setOnline(false);
    window.addEventListener('online', onOnline);
    window.addEventListener('offline', onOffline);
    return () => {
      window.removeEventListener('online', onOnline);
      window.removeEventListener('offline', onOffline);
    };
  }, []);

  useEffect(() => {
    setMoreOpen(false);
    setAccountOpen(false);
  }, [location.pathname, location.search]);

  useEffect(() => {
    if (!demoMode) {
      setResetOpen(false);
      setDemoError('');
    }
  }, [demoMode]);

  // 演示账号目录只在演示环境、打开账号/演示对话框时加载；服务端使用全量 active 账号接口。
  useEffect(() => {
    if (!accountOpen || !demoMode) return;
    if (!isServerMode) {
      setDemoUsers(api.listDemoUsers());
      setDemoUsersState('ready');
      return;
    }
    let cancelled = false;
    setDemoUsersState('loading');
    setDemoError('');
    void api
      .listServerDemoUsers()
      .then((users) => {
        if (cancelled) return;
        setDemoUsers(users);
        setDemoUsersState('ready');
      })
      .catch((error: unknown) => {
        if (cancelled) return;
        setDemoUsers([]);
        setDemoUsersState('error');
        setDemoError(`无法加载演示账号：${messageOf(error)}`);
      });
    return () => {
      cancelled = true;
    };
  }, [accountOpen, demoMode]);

  const counts = useMemo(() => {
    const tasks = visible?.tasks ?? [];
    return {
      today: tasks.filter((t) => t.status === 'todo' && t.dueDate === today).length,
      overdue: tasks.filter((t) => t.status === 'todo' && !!t.dueDate && t.dueDate < today).length,
    };
  }, [visible, today]);

  if (!visible) return null;

  const personalLists = visible.lists.filter(
    (l) => !l.deleted && l.scope === 'personal' && l.ownerId === visible.actor.id && l.name !== '收件箱',
  );
  const inbox = visible.lists.find(
    (l) => !l.deleted && l.scope === 'personal' && l.ownerId === visible.actor.id && l.name === '收件箱',
  );
  const projectLists = visible.lists.filter((l) => !l.deleted && l.scope === 'project');

  const go = (to: string) => {
    if (!confirmNavigation()) return;
    setMoreOpen(false);
    setAccountOpen(false);
    navigate(to);
  };

  const openNewTask = () => {
    if (!confirmNavigation()) return;
    navigate('/tasks/new', { state: { background: location } });
  };

  const switchActor = async (actorId: string) => {
    if (!demoMode || switchPending) return;
    setSwitchPending(true);
    setDemoError('');
    try {
      await api.switchActor(actorId);
      setAccountOpen(false);
      setMoreOpen(false);
      push(`已切换为演示身份：${demoUsers.find((u) => u.id === actorId)?.name ?? actorId}`, 'info');
      navigate('/tasks');
    } catch (error) {
      // 服务端未成功时不提示“已切换”，下拉保持原身份。
      setDemoError(`切换演示身份失败：${messageOf(error)}`);
    } finally {
      setSwitchPending(false);
    }
  };

  const doLogout = async () => {
    try {
      await logout();
      setAccountOpen(false);
    } catch {
      push('退出登录失败，请稍后重试', 'error');
    }
  };

  const setDemoFlag = async (flag: keyof DemoFlags, value: boolean) => {
    if (!demoMode || flagPending) return;
    setFlagPending(flag);
    setDemoError('');
    try {
      await api.setDemoFlag(flag, value);
    } catch (error) {
      setDemoError(`演示开关保存失败：${messageOf(error)}`);
    } finally {
      setFlagPending(null);
    }
  };

  const doReset = async () => {
    if (!canResetDemo) return;
    setResetPending(true);
    try {
      await api.resetDemo();
      setResetOpen(false);
      setAccountOpen(false);
      push(isServerMode ? '演示数据已重置，请重新登录' : '演示数据已重置', 'success');
      if (!isServerMode) navigate('/tasks');
    } catch (error) {
      push(`演示数据重置失败：${messageOf(error)}`, 'error');
    } finally {
      setResetPending(false);
    }
  };

  const closeAccount = () => setAccountOpen(false);

  return (
    <div className="app-shell">
      <a className="skip-link" href="#main-content">跳到主内容</a>

      <aside className="sidebar" aria-label="主导航">
        <div className="brand">
          <span className="brand-mark" aria-hidden="true">W</span>
          <span>
            <strong>Workplan</strong>
            <small>团队待办与交付</small>
          </span>
        </div>
        <nav className="side-nav">
          {MAIN_NAV.map((item) => (
            <NavLink
              key={item.to}
              to={item.to}
              end={item.to === '/tasks'}
              className={({ isActive }) => `nav-link ${isActive ? 'is-active' : ''}`}
              onClick={(event) => {
                if (!confirmNavigation()) event.preventDefault();
              }}
            >
              <span>{item.label}</span>
              {item.to === '/tasks/today' && counts.today > 0 ? <Badge tone="primary">{counts.today}</Badge> : null}
              {item.to === '/tasks/overdue' && counts.overdue > 0 ? <Badge tone="danger">{counts.overdue}</Badge> : null}
            </NavLink>
          ))}
        </nav>
        {canAdmin ? (
          <div className="side-group">
            <h2>系统</h2>
            <NavLink
              to="/admin/users"
              className={({ isActive }) => `nav-link ${isActive ? 'is-active' : ''}`}
              onClick={(event) => {
                if (!confirmNavigation()) event.preventDefault();
              }}
            >
              <span>成员账号</span>
            </NavLink>
          </div>
        ) : null}
        <div className="side-group">
          <div className="side-group-head">
            <h2>我的清单</h2>
            <button type="button" className="side-add" onClick={() => setCreateListOpen(true)} aria-label="新建清单">＋ 新建</button>
          </div>
          {inbox ? (
            <NavLink to="/inbox" className={({ isActive }) => `nav-link ${isActive ? 'is-active' : ''}`} onClick={(e) => { if (!confirmNavigation()) e.preventDefault(); }}>
              <span>收件箱</span>
            </NavLink>
          ) : null}
          {personalLists.map((list) => (
            <NavLink key={list.id} to={`/lists/${list.id}`} className={({ isActive }) => `nav-link ${isActive ? 'is-active' : ''}`} onClick={(e) => { if (!confirmNavigation()) e.preventDefault(); }}>
              <span>{list.name}</span>
            </NavLink>
          ))}
        </div>
        <div className="side-group">
          <h2>项目清单</h2>
          {projectLists.map((list) => (
            <NavLink key={list.id} to={`/lists/${list.id}`} className={({ isActive }) => `nav-link ${isActive ? 'is-active' : ''}`} onClick={(e) => { if (!confirmNavigation()) e.preventDefault(); }}>
              <span>{list.name}</span>
            </NavLink>
          ))}
        </div>
        {demoMode ? (
          <div className="side-foot">
            <button type="button" className="nav-link demo-trigger" onClick={() => setAccountOpen(true)}>
              <span>演示控制</span>
              <Badge tone="warning">演示</Badge>
            </button>
          </div>
        ) : null}
      </aside>

      <div className="app-main">
        <header className="topbar">
          <button type="button" className="icon-btn mobile-only" aria-label="打开导航" onClick={() => setMoreOpen(true)}>
            <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><path d="M3 5h14M3 10h14M3 15h14" stroke="currentColor" strokeWidth="1.6" fill="none" /></svg>
          </button>
          <Link
            to="/tasks"
            className="topbar-brand"
            onClick={(event) => { if (!confirmNavigation()) event.preventDefault(); }}
          >
            Workplan
          </Link>
          <form
            className="global-search"
            role="search"
            onSubmit={(event) => {
              event.preventDefault();
              if (!confirmNavigation()) return;
              navigate(query.trim() ? `/tasks?q=${encodeURIComponent(query.trim())}` : '/tasks');
            }}
          >
            <label className="sr-only" htmlFor="global-search">全局搜索任务</label>
            <input
              id="global-search"
              type="search"
              placeholder="搜索任务、描述、标签"
              value={query}
              onChange={(event) => setQuery(event.target.value)}
            />
            <Button type="submit" size="sm" variant="ghost">搜索</Button>
          </form>
          <div className="topbar-actions">
            <Button size="sm" className="topbar-new-task" onClick={openNewTask}>新建任务</Button>
            <button
              type="button"
              className="identity-btn"
              onClick={() => setAccountOpen(true)}
              aria-label={demoMode
                ? `当前演示身份 ${visible.actor.name}，打开演示控制`
                : `当前账号 ${visible.actor.name}，打开账号菜单`}
            >
              <span className="avatar" aria-hidden="true">{visible.actor.name.slice(0, 1)}</span>
              <span className="identity-name">{visible.actor.name}</span>
            </button>
            {isServerMode ? <Button size="sm" variant="ghost" onClick={() => void doLogout()}>退出</Button> : null}
            <button type="button" className="icon-btn mobile-only" aria-label="搜索" onClick={() => go('/tasks?focus=search')}>
              <svg width="20" height="20" viewBox="0 0 20 20" aria-hidden="true"><circle cx="9" cy="9" r="5.5" stroke="currentColor" strokeWidth="1.6" fill="none" /><path d="M13 13l4 4" stroke="currentColor" strokeWidth="1.6" /></svg>
            </button>
          </div>
        </header>

        {!online ? (
          <div className="offline-banner" role="status">
            网络不可用，保存将失败。已填写的表单会保留，恢复网络后可手动重试。
          </div>
        ) : null}

        <main id="main-content" className="content">
          <Outlet />
        </main>
      </div>

      <nav className="bottom-nav" aria-label="移动端主导航">
        <MobileLink to="/tasks" label="任务" active={location.pathname === '/tasks'} onNavigate={go} />
        <MobileLink to="/tasks/today" label="今天" active={location.pathname === '/tasks/today'} onNavigate={go} badge={counts.today} />
        <button type="button" className="mobile-nav-item mobile-nav-create" aria-label="新建任务" onClick={openNewTask}>
          <span aria-hidden="true">＋</span>
          <span>新建</span>
        </button>
        <MobileLink to="/projects" label="项目" active={location.pathname.startsWith('/projects')} onNavigate={go} />
        <MobileLink to="/delivery" label="交付" active={location.pathname.startsWith('/delivery')} onNavigate={go} />
        <button type="button" className={`mobile-nav-item ${moreOpen ? 'is-active' : ''}`} onClick={() => setMoreOpen(true)} aria-expanded={moreOpen}>
          更多
        </button>
      </nav>

      <Dialog
        open={moreOpen}
        onClose={() => setMoreOpen(false)}
        title="更多"
        footer={<Button onClick={() => setMoreOpen(false)}>关闭</Button>}
      >
        <nav className="drawer-nav" aria-label="更多导航">
          {MAIN_NAV.map((item) => (
            <button key={item.to} type="button" className="drawer-link" onClick={() => go(item.to)}>
              <span>{item.label}</span>
              {item.to === '/tasks/overdue' && counts.overdue > 0 ? <Badge tone="danger">{counts.overdue}</Badge> : null}
            </button>
          ))}
          {canAdmin ? (
            <button type="button" className="drawer-link" onClick={() => go('/admin/users')}>
              <span>成员账号</span>
            </button>
          ) : null}
          {demoMode ? (
            <button type="button" className="drawer-link" onClick={() => { setMoreOpen(false); setAccountOpen(true); }}>
              <span>演示控制</span><Badge tone="warning">演示</Badge>
            </button>
          ) : null}
        </nav>
        <div className="drawer-lists">
          <div className="side-group-head">
            <h2>我的清单</h2>
            <button type="button" className="side-add" onClick={() => { setMoreOpen(false); setCreateListOpen(true); }} aria-label="新建清单">＋ 新建</button>
          </div>
          {personalLists.map((list) => (
            <button key={list.id} type="button" className="drawer-link" onClick={() => go(`/lists/${list.id}`)}>{list.name}</button>
          ))}
          <h2>项目清单</h2>
          {projectLists.map((list) => (
            <button key={list.id} type="button" className="drawer-link" onClick={() => go(`/lists/${list.id}`)}>{list.name}</button>
          ))}
        </div>
      </Dialog>

      <Dialog
        open={accountOpen}
        onClose={closeAccount}
        title={demoMode ? '演示控制' : '账号'}
        description={demoMode
          ? (isServerMode
              ? '服务端演示环境：可切换验收身份；退出登录会清除当前会话。'
              : '演示功能，不是生产登录；身份切换无密码，数据只保存在当前浏览器。')
          : '当前登录账号与账号操作。'}
        footer={<><Button onClick={closeAccount}>关闭</Button>{isServerMode ? <Button variant="danger" onClick={() => void doLogout()}>退出登录</Button> : null}</>}
      >
        <div className="account-summary">
          <div>
            <span className="muted">{demoMode ? '当前演示身份' : '当前账号'}</span>
            <strong>{visible.actor.name}</strong>
          </div>
          {canAdmin ? (
            <Link
              className="btn btn-secondary"
              to="/admin/users"
              onClick={(event) => {
                if (!confirmNavigation()) {
                  event.preventDefault();
                  return;
                }
                setAccountOpen(false);
              }}
            >
              成员账号
            </Link>
          ) : null}
        </div>

        {demoMode ? (
          <>
            <div className="field">
              <label htmlFor="demo-actor">当前演示身份</label>
              <select
                id="demo-actor"
                value={session.actorId}
                onChange={(event) => void switchActor(event.target.value)}
                disabled={switchPending || demoUsersState === 'loading'}
              >
                {demoUsers.map((user) => (
                  <option key={user.id} value={user.id}>{user.name}（{user.roles.join(' / ') || '普通成员'}）</option>
                ))}
                {!demoUsers.some((user) => user.id === session.actorId) ? (
                  <option value={session.actorId} disabled>
                    {demoUsersState === 'loading' ? '正在加载演示账号…' : '当前账号不可用'}
                  </option>
                ) : null}
              </select>
              {demoUsersState === 'error' ? null : (
                <p className="field-help">切换身份后会回到全部任务页，避免停留在无权页面。</p>
              )}
            </div>
            <fieldset className="demo-flags">
              <legend>故障注入</legend>
              {DEMO_FLAG_LABELS.map((flag) => (
                <label key={flag.key}>
                  <input
                    type="checkbox"
                    checked={session.demoFlags[flag.key]}
                    disabled={flagPending !== null}
                    onChange={(event) => void setDemoFlag(flag.key, event.target.checked)}
                  />{' '}
                  {flag.label}
                </label>
              ))}
            </fieldset>
            {canResetDemo ? (
              <div className="demo-reset">
                <div>
                  <strong>重置演示数据</strong>
                  <p className="muted">
                    {isServerMode
                      ? '重新写入服务端演示种子并撤销当前会话；重置后需要重新登录。'
                      : `清空 localStorage、IndexedDB 文件与保存视图，重新写入相对 ${todayISO()} 的种子数据。`}
                  </p>
                </div>
                <Button variant="danger" onClick={() => setResetOpen(true)}>重置演示数据</Button>
              </div>
            ) : null}
          </>
        ) : null}

        {demoError ? <p className="field-error" role="alert">{demoError}</p> : null}
      </Dialog>

      <CreateListDialog
        open={createListOpen}
        onClose={() => setCreateListOpen(false)}
        onCreated={(listId) => {
          push('清单已创建', 'success');
          navigate(`/lists/${listId}`);
        }}
      />

      <ConfirmDialog
        open={demoMode && resetOpen}
        title="重置演示数据？"
        description={isServerMode
          ? '将重新写入服务端演示种子并撤销当前会话。此操作不可撤销。'
          : '将清空当前浏览器内的任务、项目、批次、材料文件、审批、报告与保存视图，并重新写入演示种子。此操作不可撤销。'}
        confirmLabel="重置演示数据"
        danger
        pending={resetPending}
        onCancel={() => setResetOpen(false)}
        onConfirm={() => void doReset()}
      />
    </div>
  );
}

function MobileLink({ to, label, active, onNavigate, badge }: { to: string; label: string; active: boolean; onNavigate: (to: string) => void; badge?: number }) {
  return (
    <button type="button" className={`mobile-nav-item ${active ? 'is-active' : ''}`} onClick={() => onNavigate(to)} aria-current={active ? 'page' : undefined}>
      <span>{label}</span>
      {badge ? <span className="mobile-badge">{badge}</span> : null}
    </button>
  );
}
