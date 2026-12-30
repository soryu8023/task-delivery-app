import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { getRawDatabase, __setDatabaseForTest } from '../../store/app-store';
import { __setCommandDelayForTest } from '../../services/api';
import { createSeed } from '../../services/seed';
import { ToastProvider } from '../../components/ui';
import { TaskEditorPage } from './TaskEditorPage';

const TODAY = '2026-12-02';

function renderEditor(taskId: string, actor = 'u-lin') {
  __setDatabaseForTest(createSeed(TODAY), actor);
  return render(
    <ToastProvider>
      <MemoryRouter initialEntries={[`/tasks/${taskId}`]}>
        <Routes>
          <Route path="/tasks/:taskId" element={<TaskEditorPage />} />
          <Route path="/tasks" element={<div>任务列表页</div>} />
        </Routes>
      </MemoryRouter>
    </ToastProvider>,
  );
}

describe('任务编辑页完成/归档状态操作', () => {
  beforeAll(() => __setCommandDelayForTest(0));
  afterAll(() => __setCommandDelayForTest(null));

  it('已完成任务提供“恢复为未完成”入口并真正回退状态与统计依据', async () => {
    const user = userEvent.setup();
    renderEditor('t-web-design-review');

    const reopen = await screen.findByRole('button', { name: '恢复为未完成' });
    await user.click(reopen);

    await waitFor(() => {
      const task = getRawDatabase().tasks.find((t) => t.id === 't-web-design-review');
      expect(task?.status).toBe('todo');
      expect(task?.completedAt).toBeUndefined();
    });
    expect(await screen.findByText('任务列表页')).toBeInTheDocument();
  });

  it('深链打开任务编辑器时背景 AppShell 被 inert 隔离', async () => {
    const shell = document.createElement('div');
    shell.className = 'app-shell';
    shell.innerHTML = '<button>背景导航</button>';
    document.body.appendChild(shell);
    try {
      renderEditor('t-web-design-review');
      await waitFor(() => expect(shell).toHaveAttribute('inert'));
      expect(shell).toHaveAttribute('aria-hidden', 'true');
    } finally {
      shell.remove();
    }
  });

  it('嵌套删除确认打开时 Esc 只关闭栈顶确认，再按 Esc 才提示放弃修改', async () => {
    const user = userEvent.setup();
    renderEditor('t-web-page');

    const title = document.querySelector('#task-title') as HTMLInputElement;
    await user.clear(title);
    await user.type(title, '页面集成（改名）');

    await user.click(screen.getByRole('button', { name: '删除' }));
    expect(await screen.findByRole('dialog', { name: '删除任务？' })).toBeInTheDocument();

    await user.keyboard('{Escape}');
    await waitFor(() => expect(screen.queryByRole('dialog', { name: '删除任务？' })).toBeNull());
    expect(screen.queryByRole('dialog', { name: '放弃未保存的修改？' })).toBeNull();
    expect(document.querySelector('.task-editor')).not.toBeNull();

    await user.keyboard('{Escape}');
    expect(await screen.findByRole('dialog', { name: '放弃未保存的修改？' })).toBeInTheDocument();
  });

  it('归档任务只读：不渲染添加/解除依赖控件', async () => {
    renderEditor('t-web-old-visual', 'u-chen');

    expect(await screen.findByText('归档任务只读；可恢复或删除。')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '添加前置' })).toBeNull();
    expect(screen.queryByRole('button', { name: '解除' })).toBeNull();
    expect(document.querySelector('#dep-select')).toBeNull();
  });

  it('任务承诺日期可保存为任务级字段，优先级仅提供高/中/低三档', async () => {
    const user = userEvent.setup();
    renderEditor('t-web-page');
    const commitment = document.querySelector('#task-commitment') as HTMLInputElement;
    expect(commitment).toBeTruthy();
    await user.clear(commitment);
    await user.type(commitment, '2026-12-09');
    const priority = document.querySelector('#task-priority') as HTMLSelectElement;
    expect([...priority.options].map((o) => o.value)).toEqual(['high', 'medium', 'low']);
    await user.click(screen.getByRole('button', { name: '保存修改' }));
    await waitFor(() => {
      const task = getRawDatabase().tasks.find((t) => t.id === 't-web-page');
      expect(task?.commitmentDate).toBe('2026-12-09');
    });
  });
});