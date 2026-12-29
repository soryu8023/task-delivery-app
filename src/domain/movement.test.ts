import { createSeed } from '../services/seed';
import { assertMove, batchProjectIds, validateMove } from './movement';
import { ServiceError } from './errors';

const TODAY = '2026-12-02';
const db = createSeed(TODAY);
const admin = db.users.find((u) => u.id === 'u-lin')!;

describe('批量移动与带批次任务约束', () => {
  it('带批次任务不能移到个人清单', () => {
    const result = validateMove(db, admin, ['t-web-page'], 'list-inbox-u-lin');
    expect(result.ok).toBe(false);
    expect(result.violations[0].reason).toContain('个人清单');
  });

  it('带批次任务不能移到其他项目清单', () => {
    const result = validateMove(db, admin, ['t-web-page'], 'list-portal');
    expect(result.ok).toBe(false);
    expect(result.violations[0].reason).toContain('其他项目交付批次');
  });

  it('带批次任务可以移到同项目清单', () => {
    const result = validateMove(db, admin, ['t-web-page'], 'list-web');
    expect(result.ok).toBe(true);
  });

  it('任一违规整批拒绝并抛出原子错误', () => {
    expect(() => assertMove(db, admin, ['t-portal-visual', 't-web-page'], 'list-inbox-u-lin')).toThrow(ServiceError);
    try {
      assertMove(db, admin, ['t-portal-visual', 't-web-page'], 'list-inbox-u-lin');
    } catch (error) {
      expect((error as ServiceError).details).toBeTruthy();
    }
  });

  it('普通任务可跨项目移动；目标项目负责人必须是成员', () => {
    // 陈可是官网与门户成员，可以移到官网清单。
    expect(validateMove(db, admin, ['t-portal-visual'], 'list-web').ok).toBe(true);
    // 陈可不在移动端项目，移入移动端清单被拒绝。
    const result = validateMove(db, admin, ['t-portal-visual'], 'list-app');
    expect(result.ok).toBe(false);
    expect(result.violations[0].reason).toContain('负责人不是目标项目成员');
  });

  it('批次归属基于所有批次（含已交付）', () => {
    expect(batchProjectIds(db, 't-web-page')).toEqual(['p-web']);
    expect(batchProjectIds(db, 't-portal-accept-a')).toEqual(['p-portal']);
    expect(batchProjectIds(db, 't-portal-visual')).toEqual([]);
  });
});
