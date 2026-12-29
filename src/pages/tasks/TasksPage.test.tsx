import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { __setDatabaseForTest, getRawDatabase } from '../../store/app-store';
import { createSeed } from '../../services/seed';
import { __setCommandDelayForTest, setDemoFlag } from '../../services/api';
import { ToastProvider } from '../../components/ui';
import { TasksPage } from './TasksPage';

const TODAY = '2026-12-02';

describe('保存视图的幂等重试', () => {
  beforeAll(() => __setCommandDelayForTest(0));
  afterAll(() => __setCommandDelayForTest(null));

  it('响应丢失后不修改名称重试，返回首次结果且只产生一条视图', async () => {
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    const before = getRawDatabase().savedViews.length;

    render(
      <ToastProvider>
        <MemoryRouter initialEntries={['/tasks']}>
          <TasksPage />
        </MemoryRouter>
      </ToastProvider>,
    );

    fireEvent.click(screen.getByRole('button', { name: /^保存视图/ }));
    const nameInput = await screen.findByLabelText('为新视图命名');
    fireEvent.change(nameInput, { target: { value: '响应丢失视图R7' } });

    setDemoFlag('responseLostNext', true);
    const saveButton = screen.getByRole('button', { name: '保存当前筛选' });
    fireEvent.click(saveButton);
    expect(await screen.findByText(/保存结果未确认/)).toBeInTheDocument();
    expect(getRawDatabase().savedViews.length).toBe(before + 1);

    fireEvent.click(screen.getByRole('button', { name: '保存当前筛选' }));
    expect(await screen.findByText('视图已保存')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('button', { name: '保存当前筛选' })).toBeDisabled());

    const after = getRawDatabase().savedViews;
    expect(after.length).toBe(before + 1);
    expect(after.filter((v) => v.name === '响应丢失视图R7')).toHaveLength(1);
    await waitFor(() => expect(screen.queryByText(/视图名称不能重复/)).toBeNull());
  }, 30000);
});
