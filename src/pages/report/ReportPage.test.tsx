import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { __setDatabaseForTest, getRawDatabase } from '../../store/app-store';
import { createSeed } from '../../services/seed';
import { __setCommandDelayForTest, addDependency, createBatch, generateRiskReport, removeDependency, switchActor } from '../../services/api';
import { ToastProvider } from '../../components/ui';
import { ReportPage } from './ReportPage';

const TODAY = '2026-12-02';

describe('风险报告原始记录', () => {
  afterAll(() => __setCommandDelayForTest(null));

  it('可见来源同时展示类型、记录 ID 与更新时间', () => {
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    const report = getRawDatabase().reports.find((r) => r.id === 'r-web-stale')!;
    const visibleSources = report.content.sources.filter((source) => !source.hidden);

    render(
      <ToastProvider>
        <MemoryRouter initialEntries={['/delivery/b-web-1/reports/r-web-stale']}>
          <Routes>
            <Route path="/delivery/:batchId/reports/:reportId" element={<ReportPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );

    expect(screen.getByRole('heading', { name: '原始记录' })).toBeInTheDocument();
    for (const source of visibleSources) {
      expect(screen.getByText(source.id, { selector: 'code' })).toBeInTheDocument();
    }
    expect(screen.getAllByText(/更新于/).length).toBeGreaterThanOrEqual(visibleSources.length);
  });

  it('当前报告仍可主动再次生成', async () => {
    __setCommandDelayForTest(0);
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    const { reportId } = await generateRiskReport('b-web-1', 'key-ui-report-current');

    render(
      <ToastProvider>
        <MemoryRouter initialEntries={[`/delivery/b-web-1/reports/${reportId}`]}>
          <Routes>
            <Route path="/delivery/:batchId/reports/:reportId" element={<ReportPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );

    expect(screen.getByText('当前有效')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新生成' })).toBeEnabled();
    expect(screen.getByText(/可主动再次生成/)).toBeInTheDocument();
  });

  it('存在 current 报告时，历史过期报告仍提供重新生成', async () => {
    __setCommandDelayForTest(0);
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    await generateRiskReport('b-web-1', 'key-ui-current-for-history');

    render(
      <ToastProvider>
        <MemoryRouter initialEntries={['/delivery/b-web-1/reports/r-web-stale']}>
          <Routes>
            <Route path="/delivery/:batchId/reports/:reportId" element={<ReportPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );

    expect(screen.getByText('已过期')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新生成' })).toBeEnabled();
    expect(screen.queryByText('只读')).toBeNull();
  });

  it('过期报告提供重新生成入口，生成新版本后旧报告仍保留为过期', async () => {
    const user = userEvent.setup();
    __setCommandDelayForTest(0);
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    const before = getRawDatabase().reports.filter((r) => r.batchId === 'b-web-1').length;

    render(
      <ToastProvider>
        <MemoryRouter initialEntries={['/delivery/b-web-1/reports/r-web-stale']}>
          <Routes>
            <Route path="/delivery/:batchId/reports/:reportId" element={<ReportPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );

    expect(screen.getByText('已过期')).toBeInTheDocument();
    const regenerate = screen.getByRole('button', { name: '重新生成' });
    expect(regenerate).toBeEnabled();
    await user.click(regenerate);

    await waitFor(() => {
      const reports = getRawDatabase().reports.filter((r) => r.batchId === 'b-web-1');
      expect(reports).toHaveLength(before + 1);
      expect(screen.getByText('当前有效')).toBeInTheDocument();
    });
    // 旧报告保留为过期，状态与正文不改写；新报告成为 current，仍可继续生成。
    expect(getRawDatabase().reports.find((r) => r.id === 'r-web-stale')).toBeTruthy();
    expect(getRawDatabase().reports.find((r) => r.id === 'r-web-stale')?.supersededBy).toBeUndefined();
    expect(screen.getByRole('button', { name: '重新生成' })).toBeEnabled();
  });
});

describe('跨项目隐藏依赖的报告页（P1-3）', () => {
  afterAll(() => __setCommandDelayForTest(null));

  async function hiddenDependencyReport() {
    __setCommandDelayForTest(0);
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    const { batchId } = await createBatch({
      name: '门户报告页隐藏依赖批次',
      projectId: 'p-portal',
      taskIds: ['t-portal-api'],
      promiseDate: '2026-12-10',
    }, 'key-ui-hidden-batch');
    const { reportId } = await generateRiskReport(batchId, 'key-ui-hidden-report');
    switchActor('u-chen');
    return { batchId, reportId };
  }

  it('成员查看有效报告时仍可重新生成，且不泄露隐藏依赖', async () => {
    const { batchId, reportId } = await hiddenDependencyReport();

    render(
      <ToastProvider>
        <MemoryRouter initialEntries={[`/delivery/${batchId}/reports/${reportId}`]}>
          <Routes>
            <Route path="/delivery/:batchId/reports/:reportId" element={<ReportPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );

    expect(await screen.findByText('当前有效')).toBeInTheDocument();
    expect(screen.getByText('当前报告')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新生成' })).toBeEnabled();
    expect(screen.queryByText(/移动端埋点/)).toBeNull();
    expect(screen.queryByText(/t-app-track/)).toBeNull();
  });

  it('隐藏前置另有可见后继时仍可重新生成，且不泄露隐藏桥接', async () => {
    __setCommandDelayForTest(0);
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    await addDependency('t-app-track', 't-web-page', 'key-ui-hidden-bridge');
    const { reportId } = await generateRiskReport('b-web-1', 'key-ui-hidden-bridge-report');
    switchActor('u-chen');

    render(
      <ToastProvider>
        <MemoryRouter initialEntries={[`/delivery/b-web-1/reports/${reportId}`]}>
          <Routes>
            <Route path="/delivery/:batchId/reports/:reportId" element={<ReportPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );

    expect(await screen.findByText('当前有效')).toBeInTheDocument();
    expect(screen.getByText('当前报告')).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '重新生成' })).toBeEnabled();
    expect(screen.queryByText(/t-app-track/)).toBeNull();
    expect(screen.queryByText(/移动端埋点/)).toBeNull();
  });

  it('可见依赖变化后显示重新生成，点击后服务层允许并生成当前报告', async () => {
    const user = userEvent.setup();
    const { batchId, reportId } = await hiddenDependencyReport();
    await removeDependency('dep-portal-api-visual', 'key-ui-visible-dep-change');
    const before = getRawDatabase().reports.filter((r) => r.batchId === batchId).length;

    render(
      <ToastProvider>
        <MemoryRouter initialEntries={[`/delivery/${batchId}/reports/${reportId}`]}>
          <Routes>
            <Route path="/delivery/:batchId/reports/:reportId" element={<ReportPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );

    expect(await screen.findByText('已过期')).toBeInTheDocument();
    const regenerate = screen.getByRole('button', { name: '重新生成' });
    await user.click(regenerate);

    await waitFor(() => {
      expect(getRawDatabase().reports.filter((r) => r.batchId === batchId)).toHaveLength(before + 1);
      expect(screen.getByText('当前有效')).toBeInTheDocument();
    });
    expect(screen.getByRole('button', { name: '重新生成' })).toBeEnabled();
  });
});
