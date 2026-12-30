import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter, Route, Routes } from 'react-router-dom';
import { __setDatabaseForTest } from '../../store/app-store';
import { createSeed } from '../../services/seed';
import { ToastProvider } from '../../components/ui';
import { __setCommandDelayForTest, addDependency, addEvidence, createBatch, generateRiskReport, removeDependency, submitBatch, switchActor, updateBatch } from '../../services/api';
import { BatchDetailPage } from './BatchDetailPage';

const TODAY = '2026-12-02';

describe('审批人改派后的审批状态', () => {
  beforeAll(() => __setCommandDelayForTest(0));
  afterAll(() => __setCommandDelayForTest(null));

  it('产品审批人改派后该侧显示待重新确认并保留改派审计记录', async () => {
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    await updateBatch('b-web-1', {
      name: '官网改版 1.0 交付',
      taskIds: ['t-web-page', 't-web-accept'],
      promiseDate: '2026-12-03',
      productApproverId: 'u-lin',
      testApproverId: 'u-zhao',
    }, 'key-ui-reassign');

    render(
      <ToastProvider>
        <MemoryRouter initialEntries={['/delivery/b-web-1']}>
          <Routes>
            <Route path="/delivery/:batchId" element={<BatchDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );

    expect(await screen.findByText('待重新确认')).toBeInTheDocument();
    expect(screen.getByText(/审批人改派记录（1）/)).toBeInTheDocument();
    expect(screen.getByText(/周雨 → 林致远/)).toBeInTheDocument();
  });
});

describe('已交付批次只读', () => {
  it('确认交付区显示已交付与只读，不渲染确认交付按钮', async () => {
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={['/delivery/b-portal-1']}>
          <Routes>
            <Route path="/delivery/:batchId" element={<BatchDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );

    expect(await screen.findByText('已于', { exact: false })).toBeInTheDocument();
    expect(screen.getByText('只读')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '确认交付' })).toBeNull();
    expect(screen.queryByText(/双审批均有效，可以确认交付/)).toBeNull();
  });
});

describe('风险报告生成入口', () => {
  it('已交付批次仍提供重新生成报告入口', async () => {
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={['/delivery/b-portal-1']}>
          <Routes>
            <Route path="/delivery/:batchId" element={<BatchDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );

    expect(await screen.findByRole('button', { name: '重新生成风险报告' })).toBeEnabled();
  });

  it('当前报告有效时仍提供重新生成入口', async () => {
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    await generateRiskReport('b-web-1', 'key-batch-current-report');
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={['/delivery/b-web-1']}>
          <Routes>
            <Route path="/delivery/:batchId" element={<BatchDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );

    expect(await screen.findByRole('button', { name: '重新生成风险报告' })).toBeEnabled();
    expect(screen.getByText(/也可随时主动再次生成/)).toBeInTheDocument();
  });
});

describe('审批中批次操作入口', () => {
  it('不提供撤回入口，显示审批中且不能编辑批次或确认交付', async () => {
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={['/delivery/b-web-1']}>
          <Routes>
            <Route path="/delivery/:batchId" element={<BatchDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );

    expect((await screen.findAllByText('审批中')).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: '撤回为草稿' })).toBeNull();
    expect(screen.queryByRole('button', { name: '编辑批次' })).toBeNull();
    expect(screen.getByRole('button', { name: '确认交付' })).toBeDisabled();
  });
});

describe('草稿批次进入审批', () => {
  it('草稿提供编辑与设置当前候选入口，不提供撤回入口', async () => {
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    const { batchId } = await createBatch({
      name: '草稿批次入口验证',
      projectId: 'p-web',
      taskIds: ['t-web-page'],
      promiseDate: '2026-12-10',
    }, 'key-draft-entry');

    render(
      <ToastProvider>
        <MemoryRouter initialEntries={[`/delivery/${batchId}`]}>
          <Routes>
            <Route path="/delivery/:batchId" element={<BatchDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );

    expect((await screen.findAllByText('草稿')).length).toBeGreaterThan(0);
    expect(screen.getByRole('button', { name: '编辑批次' })).toBeInTheDocument();
    expect(screen.getByRole('button', { name: '设置当前候选并进入审批' })).toBeEnabled();
    expect(screen.queryByRole('button', { name: '撤回为草稿' })).toBeNull();
  });
});

describe('服务端五态批次', () => {
  it('已取消批次显示已取消并只读，不提供取消批次或生成报告入口', async () => {
    const db = createSeed(TODAY);
    const batch = db.batches.find((item) => item.id === 'b-web-1');
    if (!batch) throw new Error('seed batch missing');
    batch.status = 'draft';
    batch.serverStatus = 'cancelled';
    __setDatabaseForTest(db, 'u-lin');

    render(
      <ToastProvider>
        <MemoryRouter initialEntries={['/delivery/b-web-1']}>
          <Routes>
            <Route path="/delivery/:batchId" element={<BatchDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );

    expect((await screen.findAllByText('已取消')).length).toBeGreaterThan(0);
    expect(screen.queryByRole('button', { name: '取消批次' })).toBeNull();
    expect(screen.queryByRole('button', { name: /生成风险报告|重新生成风险报告/ })).toBeNull();
  });
});

describe('跨项目隐藏依赖的批次详情（P1-3）', () => {
  afterAll(() => __setCommandDelayForTest(null));

  async function hiddenDependencyBatch() {
    __setCommandDelayForTest(0);
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    const { batchId } = await createBatch({
      name: '门户批次详情隐藏依赖批次',
      projectId: 'p-portal',
      taskIds: ['t-portal-api'],
      promiseDate: '2026-12-10',
      productApproverId: 'u-zhou',
      testApproverId: 'u-zhao',
    }, 'key-batch-detail-hidden');
    await addEvidence(batchId, { purpose: 'product:notes', audience: 'product', kind: 'note', title: '验收说明', text: '说明' }, 'key-batch-detail-hidden-evidence');
    await submitBatch(batchId, 'key-batch-detail-hidden-submit');
    const { reportId } = await generateRiskReport(batchId, 'key-batch-detail-hidden-report');
    switchActor('u-chen');
    return { batchId, reportId };
  }

  it('成员看到当前报告有效时仍可主动重新生成', async () => {
    const { batchId } = await hiddenDependencyBatch();

    render(
      <ToastProvider>
        <MemoryRouter initialEntries={[`/delivery/${batchId}`]}>
          <Routes>
            <Route path="/delivery/:batchId" element={<BatchDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );

    expect(await screen.findByRole('button', { name: '重新生成风险报告' })).toBeEnabled();
  });

  it('隐藏前置另有可见后继时成员仍可重新生成，且不泄露隐藏桥接', async () => {
    __setCommandDelayForTest(0);
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    await addDependency('t-app-track', 't-web-page', 'key-batch-detail-hidden-bridge');
    await generateRiskReport('b-web-1', 'key-batch-detail-hidden-bridge-report');
    switchActor('u-chen');

    render(
      <ToastProvider>
        <MemoryRouter initialEntries={['/delivery/b-web-1']}>
          <Routes>
            <Route path="/delivery/:batchId" element={<BatchDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );

    expect(await screen.findByRole('button', { name: '重新生成风险报告' })).toBeEnabled();
    expect(screen.queryByText(/t-app-track/)).toBeNull();
  });

  it('可见依赖变化后显示重新生成入口，点击后服务层允许', async () => {
    const user = userEvent.setup();
    const { batchId } = await hiddenDependencyBatch();
    await removeDependency('dep-portal-api-visual', 'key-batch-detail-visible-dep');

    render(
      <ToastProvider>
        <MemoryRouter initialEntries={[`/delivery/${batchId}`]}>
          <Routes>
            <Route path="/delivery/:batchId" element={<BatchDetailPage />} />
            <Route path="/delivery/:batchId/reports/:reportId" element={<div>报告详情</div>} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );

    const regenerate = await screen.findByRole('button', { name: '重新生成风险报告' });
    await user.click(regenerate);

    await waitFor(() => {
      expect(screen.queryByRole('button', { name: /生成风险报告|重新生成/ })).toBeNull();
    });
  });

  it('上传材料仅提供系统内文件上传，不暴露链接/文本入口', async () => {
    const user = userEvent.setup();
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    render(
      <ToastProvider>
        <MemoryRouter initialEntries={['/delivery/b-web-1']}>
          <Routes>
            <Route path="/delivery/:batchId" element={<BatchDetailPage />} />
          </Routes>
        </MemoryRouter>
      </ToastProvider>,
    );
    const uploadButtons = await screen.findAllByRole('button', { name: /上传.*材料/ });
    await user.click(uploadButtons[0]);
    expect(await screen.findByRole('dialog', { name: '上传验收材料' })).toBeInTheDocument();
    expect(screen.queryByLabelText('类型')).toBeNull();
    expect(screen.getByLabelText(/文件/)).toBeInTheDocument();
    expect(screen.queryByText(/仅支持 http/)).toBeNull();
  });
});