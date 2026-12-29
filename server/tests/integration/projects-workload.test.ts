import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client, createTestApp, type TestApp } from '../helpers/app.js';

let ctx: TestApp;
let lin: Client;
let boot: any;

beforeEach(async () => {
  ctx = await createTestApp();
  lin = new Client(ctx.app);
  await lin.login('lin');
  boot = (await lin.json({ method: 'GET', url: '/api/v1/bootstrap' })).body;
});

afterEach(async () => {
  await ctx.close();
});

async function createTask(input: Record<string, unknown>, key: string) {
  const res = await lin.json<any>({ method: 'POST', url: '/api/v1/tasks', payload: input, idempotencyKey: key });
  expect(res.status).toBe(201);
  return res.body;
}

describe('项目、依赖、里程碑与工时', () => {
  it('项目创建者成为负责人，成员角色保存，负责人转移后旧负责人降为成员', async () => {
    const created = await lin.json<any>({
      method: 'POST',
      url: '/api/v1/projects',
      payload: { name: '新项目', description: '测试项目', dailyHoursPerMember: 4 },
      idempotencyKey: 'project-create-1',
    });
    expect(created.status).toBe(201);
    const projectId = created.body.id;
    let detail = await lin.json<any>({ method: 'GET', url: `/api/v1/projects/${projectId}` });
    expect(detail.body.roles).toContain('owner');
    expect(detail.body.dailyHoursPerMember).toBe(4);

    const wang = boot.users.find((u: any) => u.username === 'wang');
    const added = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/members`,
      payload: { userId: wang.id, roles: ['member'] },
      idempotencyKey: 'project-member-1',
    });
    expect(added.status).toBe(201);
    expect(added.body.roles).toEqual(['member']);

    const transferred = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/projects/${projectId}/transfer-owner`,
      payload: { userId: wang.id },
      idempotencyKey: 'project-transfer-1',
    });
    expect(transferred.status).toBe(200);
    detail = await lin.json<any>({ method: 'GET', url: `/api/v1/projects/${projectId}` });
    expect(detail.body.ownerId).toBe(wang.id);
    const linMember = detail.body.members.find((m: any) => m.userId === boot.user.id);
    expect(linMember.roles).toContain('member');
    expect(linMember.roles).not.toContain('owner');
  });

  it('依赖环被拒绝，延期按路径累计，里程碑自身逾期与路径取最大', async () => {
    const project = boot.projects.find((p: any) => p.name === '官网改版');
    const listId = boot.lists.find((l: any) => l.scope === 'project' && l.projectId === project.id).id;
    const tA = await createTask({ title: '前置任务', listId, dueDate: '2026-12-01', estimateHours: 2 }, 'dep-task-a');
    const tB = await createTask({ title: '后继任务', listId, dueDate: '2026-12-05', estimateHours: 2 }, 'dep-task-b');

    const dep = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/dependencies`,
      payload: { predecessorId: tA.id, successorId: tB.id },
      idempotencyKey: 'dep-add-1',
    });
    expect(dep.status).toBe(201);

    const cycle = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/dependencies`,
      payload: { predecessorId: tB.id, successorId: tA.id },
      idempotencyKey: 'dep-cycle-1',
    });
    expect(cycle.status).toBe(409);
    expect(cycle.body.error.code).toBe('CYCLE');
    expect(cycle.body.error.details.path.length).toBeGreaterThanOrEqual(2);

    const milestone = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/milestones`,
      payload: { name: '路径里程碑', date: '2026-12-06', taskIds: [tB.id] },
      idempotencyKey: 'milestone-1',
    });
    expect(milestone.status).toBe(201);

    const impact = await lin.json<any>({
      method: 'GET',
      url: `/api/v1/projects/${project.id}/delay-impact`,
    });
    const nodeB = impact.body.nodes.find((n: any) => n.id === tB.id);
    expect(nodeB.delayDays).toBe(1);
    expect(nodeB.projectedDate).toBe('2026-12-06');
    const detail = await lin.json<any>({ method: 'GET', url: `/api/v1/projects/${project.id}` });
    const m = detail.body.milestones.find((x: any) => x.id === milestone.body.id);
    expect(m.delayDays).toBe(1);
    expect(m.projectedDate).toBe('2026-12-07');
    expect(detail.body.risk.mayDelay).toBe(true);
  });

  it('里程碑自身逾期与路径延期取最大，不相加', async () => {
    const project = boot.projects.find((p: any) => p.name === '官网改版');
    const listId = boot.lists.find((l: any) => l.scope === 'project' && l.projectId === project.id).id;
    const task = await createTask({ title: '超期任务', listId, dueDate: '2026-11-28', estimateHours: 1 }, 'own-task');
    const milestone = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/milestones`,
      payload: { name: '自身逾期里程碑', date: '2026-11-30', taskIds: [task.id] },
      idempotencyKey: 'milestone-own',
    });
    const detail = await lin.json<any>({ method: 'GET', url: `/api/v1/projects/${project.id}` });
    const m = detail.body.milestones.find((x: any) => x.id === milestone.body.id);
    // 自身逾期 2 天，路径延期 4 天，取最大 4 而不是 6
    expect(m.ownDelayDays).toBe(2);
    expect(m.delayDays).toBe(4);
    expect(m.projectedDate).toBe('2026-12-04');
  });

  it('个人工时与项目工时两类超额独立返回，改容量后下次读取生效', async () => {
    const project = boot.projects.find((p: any) => p.name === '官网改版');
    const wang = boot.users.find((u: any) => u.username === 'wang');
    const listA = boot.lists.find((l: any) => l.scope === 'project' && l.projectId === project.id).id;

    await lin.json({
      method: 'PATCH',
      url: `/api/v1/projects/${project.id}`,
      payload: { dailyHoursPerMember: 4 },
      idempotencyKey: 'capacity-update-1',
    });
    await createTask({ title: 'A 项目 4h', listId: listA, assigneeId: wang.id, dueDate: '2026-12-02', estimateHours: 4 }, 'wl-a');
    await createTask({ title: 'A 项目追加 5h', listId: listA, assigneeId: wang.id, dueDate: '2026-12-02', estimateHours: 5 }, 'wl-b');

    const workload = await lin.json<any>({
      method: 'GET',
      url: `/api/v1/projects/${project.id}/workload?assigneeId=${wang.id}&date=2026-12-02`,
    });
    expect(workload.status).toBe(200);
    expect(workload.body.personalOver).toBe(true);
    expect(workload.body.personalHours).toBeGreaterThanOrEqual(9);
    expect(workload.body.projectOver).toBe(true);
    expect(workload.body.projectCapacity).toBe(4);
    expect(workload.body.projectHours).toBeGreaterThanOrEqual(4);
  });

  it('承诺日期拟议不生效；确认后旧值保留历史并使同项目有效报告过期', async () => {
    const project = boot.projects.find((p: any) => p.name === '官网改版');
    const proposed = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/commitments`,
      payload: { proposedDate: '2026-12-20' },
      idempotencyKey: 'commit-1',
    });
    expect(proposed.status).toBe(201);
    let detail = await lin.json<any>({ method: 'GET', url: `/api/v1/projects/${project.id}` });
    expect(detail.body.commitment.current).toBeNull();
    expect(detail.body.commitments.find((c: any) => c.id === proposed.body.id).proposedDate).toBe('2026-12-20');

    const batch = (await lin.json<any>({ method: 'GET', url: '/api/v1/batches' })).body.items[0];
    const report = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batch.id}/reports`,
      payload: {},
      idempotencyKey: 'report-before-commit',
    });
    expect(report.status).toBe(201);

    const confirmed = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/projects/${project.id}/commitments/${proposed.body.id}/confirm`,
      payload: {},
      idempotencyKey: 'commit-confirm-1',
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.effectiveDate).toBe('2026-12-20');

    const expired = await lin.json<any>({ method: 'GET', url: `/api/v1/reports/${report.body.reportId}` });
    expect(expired.body.status).toBe('expired');
    expect(expired.body.expiredReason).toBe('COMMITMENT_CHANGED');
    expect(expired.body.basis.commitment).toBeNull();

    detail = await lin.json<any>({ method: 'GET', url: `/api/v1/projects/${project.id}` });
    expect(detail.body.commitment.current.effectiveDate).toBe('2026-12-20');
    expect(detail.body.commitments.some((c: any) => c.status === 'confirmed')).toBe(true);
  });
});
