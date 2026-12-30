import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { createSeed } from '../../services/seed';
import { __setDatabaseForTest, getRawDatabase } from '../../store/app-store';
import { __setCommandDelayForTest } from '../../services/api';
import { CreateListDialog } from './CreateListDialog';

const TODAY = '2026-12-02';

describe('新建清单入口', () => {
  beforeAll(() => __setCommandDelayForTest(0));
  afterAll(() => __setCommandDelayForTest(null));

  it('可以创建个人清单并回调新清单 ID', async () => {
    __setDatabaseForTest(createSeed(TODAY), 'u-chen');
    const onCreated = vi.fn();
    const user = userEvent.setup();
    render(<CreateListDialog open onClose={() => undefined} onCreated={onCreated} />);

    const input = screen.getByLabelText(/清单名称/);
    await waitFor(() => expect(document.activeElement).toBe(input));
    await user.type(input, '我的新清单');
    await user.click(screen.getByRole('button', { name: '创建清单' }));

    await waitFor(() => expect(onCreated).toHaveBeenCalledTimes(1));
    const listId = onCreated.mock.calls[0][0] as string;
    const list = getRawDatabase().lists.find((l) => l.id === listId);
    expect(list).toMatchObject({ name: '我的新清单', scope: 'personal', ownerId: 'u-chen' });
  });
});
