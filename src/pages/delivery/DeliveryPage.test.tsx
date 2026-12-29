import { render, screen } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { MemoryRouter } from 'react-router-dom';
import { __setDatabaseForTest } from '../../store/app-store';
import { createSeed } from '../../services/seed';
import { ToastProvider } from '../../components/ui';
import { DeliveryPage } from './DeliveryPage';

const TODAY = '2026-12-02';

describe('新建交付批次审批人联动', () => {  it('产品审批人改为当前测试审批人时同步清空测试审批人', async () => {
    const user = userEvent.setup();
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    render(
      <ToastProvider>
        <MemoryRouter>
          <DeliveryPage />
        </MemoryRouter>
      </ToastProvider>,
    );

    await user.click(screen.getByRole('button', { name: '新建交付批次' }));
    const product = screen.getByLabelText('产品审批人') as HTMLSelectElement;
    const test = screen.getByLabelText('测试审批人') as HTMLSelectElement;

    await user.selectOptions(product, 'u-zhao');
    await user.selectOptions(test, 'u-zhou');
    expect(test.value).toBe('u-zhou');

    await user.selectOptions(product, 'u-zhou');
    expect(product.value).toBe('u-zhou');
    // 展示值与提交 state 必须一致：不能出现下拉显示“暂不指派”、实际仍带旧值。
    expect(test.value).toBe('');
    expect(test.selectedOptions[0]?.textContent).toBe('暂不指派');
  });
});

describe('已交付批次只读', () => {
  it('列表显示已交付/只读，不再显示可确认交付', () => {
    __setDatabaseForTest(createSeed(TODAY), 'u-lin');
    render(
      <ToastProvider>
        <MemoryRouter>
          <DeliveryPage />
        </MemoryRouter>
      </ToastProvider>,
    );

    expect(screen.getAllByText('已交付 / 只读').length).toBeGreaterThan(0);
    expect(screen.queryByText('可确认交付')).toBeNull();
  });
});
