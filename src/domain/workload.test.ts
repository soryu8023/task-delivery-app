import { createSeed } from '../services/seed';
import { personalHours, projectHours, workloadFor } from './workload';

const TODAY = '2026-12-02';
const db = createSeed(TODAY);
const visibleProjects = new Set(db.projects.map((p) => p.id));

describe('双工时超额', () => {
  it('陈可今天个人总工时 9h > 8h', () => {
    const hours = personalHours(db, 'u-chen', TODAY, visibleProjects);
    expect(hours).toBe(9);
    const status = workloadFor(db, 'u-chen', TODAY, 'p-web', visibleProjects);
    expect(status?.personalHours).toBe(9);
    expect(status?.personalCapacity).toBe(8);
    expect(status?.personalOver).toBe(true);
  });

  it('官网改版项目 5h > 4h，客户门户 4h 不超额', () => {
    expect(projectHours(db, 'p-web', 'u-chen', TODAY)).toBe(5);
    expect(projectHours(db, 'p-portal', 'u-chen', TODAY)).toBe(4);
    expect(workloadFor(db, 'u-chen', TODAY, 'p-web', visibleProjects)?.projectOver).toBe(true);
    expect(workloadFor(db, 'u-chen', TODAY, 'p-portal', visibleProjects)?.projectOver).toBe(false);
  });

  it('严格大于容量才算超额；空估算按 0；done/archived 排除', () => {
    const equal = structuredClone(db);
    equal.users.find((u) => u.id === 'u-chen')!.dailyCapacityHours = 9;
    expect(workloadFor(equal, 'u-chen', TODAY, 'p-web', visibleProjects)?.personalOver).toBe(false);
    const filtered = structuredClone(db);
    for (const task of filtered.tasks) {
      if (task.assigneeId === 'u-chen' && task.dueDate === TODAY) task.status = 'done';
    }
    expect(personalHours(filtered, 'u-chen', TODAY, visibleProjects)).toBe(0);
  });
});
