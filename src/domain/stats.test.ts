import { createSeed } from '../services/seed';
import { completionStats } from './stats';

const TODAY = '2026-12-02';

describe('近七天完成统计', () => {
  it('窗口内完成的归档任务仍计入', () => {
    const db = createSeed(TODAY);
    const stats = completionStats(db.tasks, TODAY);
    expect(stats.reduce((sum, day) => sum + day.count, 0)).toBe(6);
    expect(stats.find((day) => day.date === '2026-11-26')?.count).toBe(1);
  });
});
