import { render, screen, within } from '@testing-library/react';
import { MemoryRouter } from 'react-router-dom';
import { getState, __setDatabaseForTest } from '../../store/app-store';
import { createSeed } from '../../services/seed';
import { TaskTable } from './TaskTable';

const TODAY = '2026-12-02';

describe('项目任务表规划列', () => {
  it('展示承诺日期和依赖数，并提示承诺晚于截止', () => {
    const db = createSeed(TODAY);
    const task = db.tasks.find((t) => t.id === 't-web-page')!;
    task.commitmentDate = '2026-12-10';
    __setDatabaseForTest(db, 'u-lin');
    const visible = getState().visible!;

    render(
      <MemoryRouter>
        <TaskTable visible={visible} today={TODAY} tasks={[task]} showPlanning />
      </MemoryRouter>,
    );

    expect(screen.getByRole('columnheader', { name: '承诺日期' })).toBeInTheDocument();
    expect(screen.getByRole('columnheader', { name: '依赖数' })).toBeInTheDocument();
    const row = screen.getByRole('row', { name: /页面集成/ });
    expect(within(row).getByText('2026-12-10')).toBeInTheDocument();
    expect(within(row).getByText('晚于截止')).toBeInTheDocument();
    expect(within(row).getByText('1')).toBeInTheDocument();
  });

  it('对当天工时超额的任务显示可点击徽标，并链接到项目工时明细', () => {
    const db = createSeed(TODAY);
    const task = db.tasks.find((t) => t.id === 't-web-page')!;
    __setDatabaseForTest(db, 'u-lin');
    const visible = getState().visible!;

    render(
      <MemoryRouter>
        <TaskTable visible={visible} today={TODAY} tasks={[task]} />
      </MemoryRouter>,
    );

    const badges = screen.getAllByRole('link', { name: '工时超额，点击查看工时明细' });
    expect(badges.length).toBeGreaterThan(0);
    const badge = badges[0];
    expect(badge).toHaveAttribute('href', '/projects/p-web?tab=workload');
    expect(badge.getAttribute('title')).toContain('单项目 5.0h / 4.0h');
    expect(badge.getAttribute('title')).toContain('个人总计 9.0h / 8.0h');
  });
});
