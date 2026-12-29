import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { __setDatabaseForTest, getRawDatabase } from '../../store/app-store';
import { createSeed } from '../../services/seed';
import { ToastProvider } from '../../components/ui';
import { __setCommandDelayForTest, setDemoFlag } from '../../services/api';
import { ImportPage } from './ImportPage';

const TODAY = '2026-12-02';
const CSV = [
  'title,list,due_date,priority,tags,assignee,estimate_hours,description',
  '评审临时任务,收件箱,2026-12-03,中,,林致远,1,CSV 后退确认测试',
].join('\n');

describe('CSV 预览离开守卫', () => {
  beforeAll(() => __setCommandDelayForTest(0));
  afterAll(() => __setCommandDelayForTest(null));

  it('存在未确认预览时浏览器后退弹出应用内确认，取消后预览保留', async () => {
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={['/import']}>
          <Routes>
            <Route path="/import" element={<ImportPage />} />
            <Route path="/tasks" element={<div>任务列表页</div>} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );

    const input = document.getElementById('csv-file') as HTMLInputElement;
    const file = new File([CSV], 'check.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: async () => CSV });
    fireEvent.change(input, { target: { files: [file] } });

    expect(await screen.findByText(/导入预览/)).toBeInTheDocument();
    await waitFor(() => expect(window.history.state?.__workplanImportGuard).toBe(true));

    fireEvent.popState(window);
    const dialog = await screen.findByRole('dialog', { name: 'CSV 预览尚未确认导入' });
    expect(dialog).toBeInTheDocument();

    fireEvent.click(screen.getByRole('button', { name: '取消' }));
    await waitFor(() => expect(screen.queryByRole('dialog', { name: 'CSV 预览尚未确认导入' })).toBeNull());
    expect(screen.getByText(/导入预览/)).toBeInTheDocument();
  });

  it('已写入但响应丢失后重试复用同一幂等键，任务数只增加一次', async () => {
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    const before = getRawDatabase().tasks.length;
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={['/import']}>
          <Routes>
            <Route path="/import" element={<ImportPage />} />
            <Route path="/tasks" element={<div>任务列表页</div>} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );

    const input = document.getElementById('csv-file') as HTMLInputElement;
    const file = new File([CSV], 'lost-response.csv', { type: 'text/csv' });
    Object.defineProperty(file, 'text', { value: async () => CSV });
    fireEvent.change(input, { target: { files: [file] } });
    expect(await screen.findByText(/导入预览/)).toBeInTheDocument();

    act(() => setDemoFlag('responseLostNext', true));
    const confirm = await screen.findByRole('button', { name: /确认导入（1 条）/ });
    fireEvent.click(confirm);

    expect(await screen.findByText(/保存结果未确认/)).toBeInTheDocument();
    expect(getRawDatabase().tasks.length).toBe(before + 1);
    expect(getRawDatabase().tasks.filter((t) => t.title === '评审临时任务')).toHaveLength(1);

    // 不刷新、不重新选文件，直接重试：必须复用同一幂等键，只返回首次结果。
    fireEvent.click(await screen.findByRole('button', { name: /确认导入（1 条）/ }));
    expect(await screen.findByText(/导入完成/)).toBeInTheDocument();
    expect(getRawDatabase().tasks.length).toBe(before + 1);
    expect(getRawDatabase().tasks.filter((t) => t.title === '评审临时任务')).toHaveLength(1);
  });
});
