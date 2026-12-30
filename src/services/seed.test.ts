import { createSeed } from './seed';
import { personalHours, projectHours } from '../domain/workload';
import { reportStatus } from '../domain/risk';
import { batchApprovals } from '../domain/approval';

const TODAY = '2026-12-02';
const db = createSeed(TODAY);
const visibleProjects = new Set(db.projects.map((p) => p.id));

describe('演示种子', () => {
  it('5 用户、3 项目、30+ 任务，覆盖今天/逾期/未来/无截止/完成/归档/重复', () => {
    expect(db.users).toHaveLength(5);
    expect(db.projects).toHaveLength(3);
    expect(db.tasks.length).toBeGreaterThanOrEqual(30);
    expect(db.tasks.some((t) => t.dueDate === TODAY && t.status === 'todo')).toBe(true);
    expect(db.tasks.some((t) => !!t.dueDate && t.dueDate < TODAY && t.status === 'todo')).toBe(true);
    expect(db.tasks.some((t) => !!t.dueDate && t.dueDate > TODAY)).toBe(true);
    expect(db.tasks.some((t) => !t.dueDate)).toBe(true);
    expect(db.tasks.some((t) => t.status === 'done')).toBe(true);
    expect(db.tasks.some((t) => t.status === 'archived')).toBe(true);
    expect(db.tasks.some((t) => t.recurrence === 'daily')).toBe(true);
    expect(db.tasks.some((t) => t.recurrence === 'weekly')).toBe(true);
  });

  it('必保工时数字：陈可今天 5/4/9', () => {
    expect(projectHours(db, 'p-web', 'u-chen', TODAY)).toBe(5);
    expect(projectHours(db, 'p-portal', 'u-chen', TODAY)).toBe(4);
    expect(personalHours(db, 'u-chen', TODAY, visibleProjects)).toBe(9);
    expect(db.projects.find((p) => p.id === 'p-web')?.dailyHoursPerMember).toBe(4);
    expect(db.users.find((u) => u.id === 'u-chen')?.dailyCapacityHours).toBe(8);
  });

  it('B1 待审批、产品通过、测试待处理', () => {
    const batch = db.batches.find((b) => b.id === 'b-web-1')!;
    expect(batch.status).toBe('pending');
    expect(batch.currentCandidateId).toBe('c-web-v2');
    expect(batch.approvalEpoch).toBe(2);
    const approvals = batchApprovals(db, batch);
    expect(approvals.product.status).toBe('approved');
    expect(approvals.test.status).toBe('pending');
    expect(approvals.bothValid).toBe(false);
  });

  it('B2 已交付，报告当前有效；B1 报告过期', () => {
    const portal = db.batches.find((b) => b.id === 'b-portal-1')!;
    expect(portal.status).toBe('delivered');
    expect(portal.productApproverId).toBe('u-zhou');
    expect(portal.testApproverId).toBe('u-zhao');
    const approvals = batchApprovals(db, portal);
    expect(approvals.product.status).toBe('approved');
    expect(approvals.test.status).toBe('approved');
    expect(approvals.bothValid).toBe(true);
    expect(reportStatus(db, db.reports.find((r) => r.id === 'r-web-stale')!, TODAY).stale).toBe(true);
    expect(reportStatus(db, db.reports.find((r) => r.id === 'r-portal-current')!, TODAY).stale).toBe(false);
  });

  it('跨项目依赖与权限数据存在', () => {
    expect(db.dependencies.some((d) => d.predecessorId === 't-app-track' && d.successorId === 't-portal-api')).toBe(true);
    expect(db.projects.find((p) => p.id === 'p-app')?.memberIds).toEqual(['u-lin', 'u-wang']);
    expect(db.tasks.find((t) => t.id === 't-app-track')?.projectId).toBe('p-app');
  });
});
