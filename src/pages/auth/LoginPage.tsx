import { useState } from 'react';
import { Button, useToast } from '../../components/ui';
import { login } from '../../store/app-store';
import { useAppState } from '../../store/hooks';
import { messageOf } from '../../domain/errors';

export function LoginPage() {
  const { demoMode } = useAppState();
  const [username, setUsername] = useState('');
  const [password, setPassword] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const { push } = useToast();

  const submit = async (event: React.FormEvent) => {
    event.preventDefault();
    setPending(true);
    setError('');
    try {
      await login(username.trim(), password);
      push('登录成功', 'success');
    } catch (err) {
      setError(messageOf(err));
    } finally {
      setPending(false);
    }
  };

  return (
    <main className="app-recovery" aria-labelledby="login-title">
      <h1 id="login-title">登录 Workplan</h1>
      <p className="muted">
        使用服务端账号登录。
        {demoMode ? '演示环境可使用种子账号（密码见部署说明）。' : null}
      </p>
      <form className="form-stack" onSubmit={(event) => void submit(event)}>
        <label className="field">
          <span>用户名</span>
          <input
            autoComplete="username"
            value={username}
            onChange={(event) => setUsername(event.target.value)}
            required
          />
        </label>
        <label className="field">
          <span>密码</span>
          <input
            type="password"
            autoComplete="current-password"
            value={password}
            onChange={(event) => setPassword(event.target.value)}
            required
          />
        </label>
        {error ? <p className="field-error" role="alert">{error}</p> : null}
        <Button type="submit" variant="primary" pending={pending}>登录</Button>
      </form>
    </main>
  );
}
