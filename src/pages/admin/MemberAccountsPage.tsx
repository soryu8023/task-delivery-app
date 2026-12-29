import { useCallback, useEffect, useState, type ReactNode } from 'react';
import { useAppState } from '../../store/hooks';
import { isServerMode } from '../../store/app-store';
import * as api from '../../services/api';
import { fieldErrorsOf, formMessageOf, isServiceError, messageOf, type ServiceError } from '../../domain/errors';
import { formatDateTime } from '../../domain/date';
import { useSubmitIntent } from '../../services/useSubmitIntent';
import { Button, Field, PageHeader, Section } from '../../components/ui';
import { ForbiddenPage } from '../errors/ForbiddenPage';

/** 前端可见性守卫；服务端 requireAdmin() 仍是唯一授权权威。 */
export function AdminRoute({ children }: { children: ReactNode }) {
  const { systemRole } = useAppState();
  if (!isServerMode || systemRole !== 'admin') return <ForbiddenPage />;
  return <>{children}</>;
}

interface MemberForm {
  username: string;
  displayName: string;
  password: string;
  confirmPassword: string;
}

const EMPTY_FORM: MemberForm = { username: '', displayName: '', password: '', confirmPassword: '' };
const FIELD_ORDER = ['username', 'displayName', 'password', 'confirmPassword'] as const;

function validate(form: MemberForm): Record<string, string> {
  const errors: Record<string, string> = {};
  const username = form.username.trim();
  if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) {
    errors.username = '用户名必须为 3–32 位字母/数字/_.-';
  }
  const displayName = form.displayName.trim();
  if (!displayName || displayName.length > 60) {
    errors.displayName = '显示名必填，且不超过 60 个字符';
  }
  if (form.password.length < 8) {
    errors.password = '密码至少 8 个字符';
  } else if (form.password.length > 128) {
    errors.password = '密码最多 128 个字符';
  } else if (username && form.password.toLowerCase() === username.toLowerCase()) {
    errors.password = '密码不能与用户名相同';
  }
  if (form.confirmPassword !== form.password) {
    errors.confirmPassword = '两次输入的密码不一致';
  }
  return errors;
}

export function MemberAccountsPage() {
  const [form, setForm] = useState<MemberForm>(EMPTY_FORM);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [formError, setFormError] = useState('');
  const [success, setSuccess] = useState('');
  const [pending, setPending] = useState(false);
  const [accounts, setAccounts] = useState<api.AdminUser[]>([]);
  const [listLoading, setListLoading] = useState(true);
  const [listError, setListError] = useState('');
  const [lastCreatedId, setLastCreatedId] = useState<string | null>(null);
  const [forbidden, setForbidden] = useState(false);
  const submitIntent = useSubmitIntent();

  const loadAccounts = useCallback(async () => {
    setListLoading(true);
    setListError('');
    try {
      const items = await api.listAdminUsers();
      setAccounts(items);
    } catch (error) {
      if (isServiceError(error) && (error as ServiceError).status === 403) {
        setForbidden(true);
        return;
      }
      setListError(messageOf(error));
    } finally {
      setListLoading(false);
    }
  }, []);

  useEffect(() => {
    void loadAccounts();
  }, [loadAccounts]);

  const update = (field: keyof MemberForm, value: string) => {
    setForm((prev) => ({ ...prev, [field]: value }));
    setErrors((prev) => {
      if (!prev[field]) return prev;
      const next = { ...prev };
      delete next[field];
      return next;
    });
  };

  const focusFirstError = (nextErrors: Record<string, string>) => {
    const first = FIELD_ORDER.find((field) => nextErrors[field]);
    if (!first) return;
    window.setTimeout(() => document.getElementById(`member-${first}`)?.focus(), 0);
  };

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    if (pending) return;
    setFormError('');
    setSuccess('');
    const nextErrors = validate(form);
    if (Object.keys(nextErrors).length > 0) {
      setErrors(nextErrors);
      focusFirstError(nextErrors);
      return;
    }
    setErrors({});
    setPending(true);
    // 请求体只包含三个字段：不提交 systemRole、timezone、dailyCapacityHours。
    const payload = {
      username: form.username.trim(),
      displayName: form.displayName.trim(),
      password: form.password,
    };
    const intentKey = submitIntent.keyFor(payload);
    try {
      const created = await api.createAdminUser(payload, intentKey);
      submitIntent.reset();
      setLastCreatedId(created.id);
      setSuccess(`账号 ${created.username} 已创建（普通用户）`);
      setForm((prev) => ({ ...prev, password: '', confirmPassword: '' }));
      await loadAccounts();
    } catch (error) {
      if (isServiceError(error) && (error as ServiceError).status === 403) {
        setForbidden(true);
        return;
      }
      const fieldErrors = fieldErrorsOf(error);
      const known: Record<string, string> = {};
      for (const field of ['username', 'displayName', 'password'] as const) {
        if (fieldErrors[field]) known[field] = fieldErrors[field];
      }
      setErrors(known);
      const code = isServiceError(error) ? (error as ServiceError).code : '';
      if (code === 'NETWORK' || code === 'OFFLINE') {
        setFormError('网络中断，未确认是否创建成功；请重试（会复用同一提交键），或刷新列表核对后再操作。');
      } else if (code === 'IDEMPOTENCY_CONFLICT' || code === 'CONFLICT') {
        setFormError('该提交与之前的请求不一致，请刷新账号列表确认是否已创建，再决定是否重新提交。');
      } else {
        setFormError(formMessageOf(error));
      }
      focusFirstError(known);
    } finally {
      setPending(false);
    }
  };

  const resetForm = () => {
    setForm(EMPTY_FORM);
    setErrors({});
    setFormError('');
    setSuccess('');
    submitIntent.reset();
  };

  if (forbidden) return <ForbiddenPage />;

  return (
    <div>
      <PageHeader
        title="成员账号"
        description="创建普通成员登录账号；新账号默认普通用户，不自动加入项目。"
        meta={<span>{accounts.length} 个工作区账号</span>}
        actions={<Button onClick={() => void loadAccounts()} disabled={listLoading}>刷新列表</Button>}
      />

      <div className="admin-grid">
        <Section title="创建成员账号" description="初始密码由管理员线下告知；页面不提供角色选择。">
          {success ? <p className="notice notice-success" role="status" aria-live="polite">{success}</p> : null}
          {formError ? <div className="error-panel" role="alert">{formError}</div> : null}
          <form className="form-stack" onSubmit={(event) => void submit(event)} noValidate>
            <Field
              label="用户名"
              htmlFor="member-username"
              required
              help="3–32 位字母/数字/_.-；大小写不敏感唯一。"
              error={errors.username}
            >
              <input
                id="member-username"
                value={form.username}
                onChange={(event) => update('username', event.target.value)}
                autoComplete="off"
                disabled={pending}
              />
            </Field>
            <Field
              label="显示名"
              htmlFor="member-displayName"
              required
              help="不超过 60 个字符。"
              error={errors.displayName}
            >
              <input
                id="member-displayName"
                value={form.displayName}
                onChange={(event) => update('displayName', event.target.value)}
                autoComplete="off"
                disabled={pending}
              />
            </Field>
            <Field
              label="初始密码"
              htmlFor="member-password"
              required
              help="8–128 个字符，不能与用户名相同。"
              error={errors.password}
            >
              <input
                id="member-password"
                type="password"
                autoComplete="new-password"
                value={form.password}
                onChange={(event) => update('password', event.target.value)}
                disabled={pending}
              />
            </Field>
            <Field
              label="确认密码"
              htmlFor="member-confirmPassword"
              required
              error={errors.confirmPassword}
            >
              <input
                id="member-confirmPassword"
                type="password"
                autoComplete="new-password"
                value={form.confirmPassword}
                onChange={(event) => update('confirmPassword', event.target.value)}
                disabled={pending}
              />
            </Field>
            <p className="muted small">新账号默认普通用户；如需项目权限，请创建后在项目成员中单独添加。</p>
            <div className="inline-list">
              <Button type="submit" variant="primary" pending={pending}>创建账号</Button>
              <Button onClick={resetForm} disabled={pending}>重置表单</Button>
            </div>
          </form>
        </Section>

        <Section
          title="账号列表"
          description="只读展示；停用、重置密码与容量调整不在本页范围。"
          actions={<Button onClick={() => void loadAccounts()} disabled={listLoading}>刷新</Button>}
        >
          {listError ? (
            <div className="error-panel" role="alert">
              <strong>账号列表加载失败</strong>
              <p>{listError}</p>
              <Button onClick={() => void loadAccounts()}>重试</Button>
            </div>
          ) : listLoading && accounts.length === 0 ? (
            <p className="muted" role="status">正在加载账号列表…</p>
          ) : accounts.length === 0 ? (
            <p className="muted">暂无账号。</p>
          ) : (
            <div className="table-wrap">
              <table className="data-table">
                <caption>工作区账号（只读）</caption>
                <thead>
                  <tr>
                    <th scope="col">用户名</th>
                    <th scope="col">显示名</th>
                    <th scope="col">系统角色</th>
                    <th scope="col">状态</th>
                    <th scope="col">创建时间</th>
                  </tr>
                </thead>
                <tbody>
                  {accounts.map((account) => (
                    <tr key={account.id} className={account.id === lastCreatedId ? 'is-new' : undefined}>
                      <td>{account.username}</td>
                      <td>{account.displayName}</td>
                      <td>{account.systemRole === 'admin' ? '系统管理员' : '普通用户'}</td>
                      <td>{account.status === 'active' ? '启用' : '停用'}</td>
                      <td>{formatDateTime(account.createdAt)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </Section>
      </div>
    </div>
  );
}
