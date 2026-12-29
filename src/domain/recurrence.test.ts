import { buildNextRecurrence, computeNextDue } from './recurrence';
import type { Task } from './types';

const base: Task = {
  id: 't1',
  title: '每日站会',
  description: '',
  listId: 'l1',
  projectId: 'p1',
  milestoneId: 'm1',
  assigneeId: 'u1',
  creatorId: 'u1',
  dueDate: '2026-12-02',
  commitmentDate: '2026-12-04',
  priority: 'medium',
  tags: ['例会'],
  estimateHours: 0.5,
  status: 'todo',
  recurrence: 'daily',
  seriesId: 'series-1',
  recurrenceGenerated: false,
  createdAt: '2026-11-01T00:00:00.000Z',
  updatedAt: '2026-11-01T00:00:00.000Z',
};

describe('重复任务下一期', () => {
  it('每日任务次日生成，严格晚于今天', () => {
    expect(computeNextDue('2026-12-02', 'daily', '2026-12-02')).toBe('2026-12-03');
    expect(computeNextDue('2026-11-28', 'daily', '2026-12-02')).toBe('2026-12-03');
  });

  it('每周逾期 10 天步进到严格晚于今天', () => {
    expect(computeNextDue('2026-11-22', 'weekly', '2026-12-02')).toBe('2026-12-06');
  });

  it('承诺日期保持与截止日期的偏移', () => {
    const next = buildNextRecurrence(base, '2026-12-02', '2026-12-02T09:00:00.000Z', 't2');
    expect(next?.dueDate).toBe('2026-12-03');
    expect(next?.commitmentDate).toBe('2026-12-05');
    expect(next?.status).toBe('todo');
    expect(next?.seriesId).toBe('series-1');
    expect(next?.milestoneId).toBe('m1');
    expect(next?.recurrenceGenerated).toBe(false);
  });

  it('无截止日期或已生成过时返回 null', () => {
    expect(buildNextRecurrence({ ...base, dueDate: undefined }, '2026-12-02', 'now', 't2')).toBeNull();
    expect(buildNextRecurrence({ ...base, recurrenceGenerated: true }, '2026-12-02', 'now', 't2')).toBeNull();
    expect(buildNextRecurrence({ ...base, recurrence: 'none' }, '2026-12-02', 'now', 't2')).toBeNull();
  });
});
