import { createSeed } from '../services/seed';
import {
  computeDependencyImpact,
  milestoneStatus,
  wouldCreateCycle,
} from './dependency';

const TODAY = '2026-12-02';
const db = createSeed(TODAY);

describe('依赖与延期影响', () => {
  it('逾期接口联调沿链影响页面集成与回归测试', () => {
    const impact = computeDependencyImpact(db, TODAY);
    expect(impact.get('t-web-page')?.delayDays).toBe(2);
    expect(impact.get('t-web-regression')?.delayDays).toBe(2);
  });

  it('跨项目埋点影响门户接口与首页视觉', () => {
    const impact = computeDependencyImpact(db, TODAY);
    expect(impact.get('t-portal-api')?.delayDays).toBe(1);
    expect(impact.get('t-portal-visual')?.delayDays).toBe(1);
  });

  it('已完成任务阻断传播', () => {
    const done = structuredClone(db);
    done.tasks.find((t) => t.id === 't-web-page')!.status = 'done';
    const impact = computeDependencyImpact(done, TODAY);
    expect(impact.has('t-web-page')).toBe(false);
    expect(impact.has('t-web-regression')).toBe(false);
  });

  it('检测自依赖与环', () => {
    expect(wouldCreateCycle(db, 't-web-page', 't-web-page')).toBe(true);
    expect(wouldCreateCycle(db, 't-web-regression', 't-web-api')).toBe(true);
    expect(wouldCreateCycle(db, 't-web-copy', 't-web-doc')).toBe(false);
  });

  it('里程碑状态派生：有风险/已完成/计划中', () => {
    expect(milestoneStatus(db, db.milestones.find((m) => m.id === 'm-web-test')!, TODAY)).toBe('risk');
    const done = structuredClone(db);
    for (const id of done.milestones.find((m) => m.id === 'm-web-launch')!.taskIds) {
      done.tasks.find((t) => t.id === id)!.status = 'done';
    }
    expect(milestoneStatus(done, done.milestones.find((m) => m.id === 'm-web-launch')!, TODAY)).toBe('done');
    expect(milestoneStatus(db, { ...db.milestones[0], taskIds: [] }, TODAY)).toBe('planned');
  });
});
