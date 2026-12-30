import { createSeed } from '../services/seed';
import { buildVisibleData } from '../services/projection';
import {
  canApproveSide,
  canConfirmDelivery,
  canEditTask,
  canGenerateReport,
  canUploadEvidence,
  canViewProject,
} from './permissions';

const TODAY = '2026-12-02';
const db = createSeed(TODAY);
const chen = db.users.find((u) => u.id === 'u-chen')!;
const zhou = db.users.find((u) => u.id === 'u-zhou')!;
const zhao = db.users.find((u) => u.id === 'u-zhao')!;
const lin = db.users.find((u) => u.id === 'u-lin')!;
const web = db.projects.find((p) => p.id === 'p-web')!;
const app = db.projects.find((p) => p.id === 'p-app')!;
const batch = db.batches.find((b) => b.id === 'b-web-1')!;

describe('权限与投影脱敏', () => {
  it('陈可看不到移动端 App 项目及其任务', () => {
    expect(canViewProject(db, chen, app)).toBe(false);
    const visible = buildVisibleData(db, chen.id, TODAY);
    expect(visible.projects.map((p) => p.id)).toEqual(['p-web', 'p-portal']);
    expect(visible.tasks.some((t) => t.projectId === 'p-app')).toBe(false);
    expect(JSON.stringify(visible)).not.toContain('移动端登录重构');
  });

  it('陈可看到跨项目依赖占位，不含前置标题与负责人', () => {
    const visible = buildVisibleData(db, chen.id, TODAY);
    const dep = visible.dependencies.find((d) => d.successorId === 't-portal-api');
    expect(dep?.hidden).toBe(true);
    expect(dep?.delayed).toBe(true);
    expect(dep?.predecessorId).toBeUndefined();
    expect(JSON.stringify(dep)).not.toContain('移动端埋点');
  });

  it('审批资格：仅被指派且具备角色', () => {
    expect(canApproveSide(db, zhou, batch, 'product')).toBe(true);
    expect(canApproveSide(db, zhou, batch, 'test')).toBe(false);
    expect(canApproveSide(db, zhao, batch, 'test')).toBe(true);
    expect(canApproveSide(db, chen, batch, 'product')).toBe(false);
    expect(canApproveSide(db, lin, batch, 'product')).toBe(false);
  });

  it('职责分离：审批人不能改材料、不能确认交付', () => {
    expect(canUploadEvidence(db, zhou, batch, web)).toBe(false);
    expect(canUploadEvidence(db, chen, batch, web)).toBe(true);
    expect(canConfirmDelivery(db, lin, batch)).toBe(true);
    expect(canConfirmDelivery(db, zhou, batch)).toBe(false);
    expect(canConfirmDelivery(db, zhao, batch)).toBe(false);
  });

  it('R-BE-12 权限投影与服务端一致：普通成员仅编辑本人任务，审批人可生成报告', () => {
    const zhouTask = db.tasks.find((t) => t.id === 't-web-copy')!;
    expect(zhouTask.assigneeId).toBe('u-zhou');
    expect(canEditTask(db, chen, zhouTask)).toBe(false);
    expect(canEditTask(db, lin, zhouTask)).toBe(true);
    expect(canEditTask(db, zhou, zhouTask)).toBe(true);

    // 被指派审批人也是项目成员，服务端 BE-RSK-01 允许生成报告。
    expect(canGenerateReport(db, zhou, batch)).toBe(true);
    const zhouView = buildVisibleData(db, zhou.id, TODAY);
    expect(zhouView.batchCaps[batch.id].generateReport).toBe(true);
  });
});
