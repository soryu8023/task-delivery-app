import type {
  Approval,
  Database,
  DeliveryBatch,
  Evidence,
  Priority,
  Project,
  Task,
  TaskList,
  User,
} from '../domain/types';
import { addDays, isoAtLocal, todayISO } from '../domain/date';
import { hashLink, hashText } from '../domain/hash';
import { sha256Hex } from '../domain/hash';
import { buildRiskReport } from '../domain/risk';
import { setHashOf, evidenceForSide } from '../domain/approval';

const SEED_VERSION = 1 as const;

interface TaskSeed {
  id: string;
  title: string;
  listId: string;
  description?: string;
  assigneeId?: string;
  dueDate?: string;
  commitmentDate?: string;
  priority?: Priority;
  tags?: string[];
  estimateHours?: number;
  status?: Task['status'];
  completedAt?: string;
  archivedAt?: string;
  preArchiveStatus?: 'todo' | 'done';
  recurrence?: Task['recurrence'];
  milestoneId?: string;
}

export function createSeed(today: string = todayISO()): Database {
  const now = isoAtLocal(today, 9);
  const at = (offset: number, hour = 10) => isoAtLocal(addDays(today, offset), hour);

  const users: User[] = [
    { id: 'u-lin', name: '林致远', email: 'lin@workplan.demo', roles: ['admin', 'owner', 'member'], dailyCapacityHours: 8 },
    { id: 'u-chen', name: '陈可', email: 'chen@workplan.demo', roles: ['member'], dailyCapacityHours: 8 },
    { id: 'u-zhou', name: '周雨', email: 'zhou@workplan.demo', roles: ['productApprover', 'member'], dailyCapacityHours: 8 },
    { id: 'u-zhao', name: '赵启', email: 'zhao@workplan.demo', roles: ['testApprover', 'member'], dailyCapacityHours: 8 },
    { id: 'u-wang', name: '王敏', email: 'wang@workplan.demo', roles: ['member'], dailyCapacityHours: 8 },
  ];

  const projects: Project[] = [
    {
      id: 'p-web',
      name: '官网改版',
      description: '公司官网信息架构与视觉改版，7 月上线。',
      ownerId: 'u-lin',
      memberIds: ['u-lin', 'u-chen', 'u-zhou', 'u-zhao'],
      startDate: addDays(today, -14),
      endDate: addDays(today, 21),
      dailyHoursPerMember: 4,
      createdAt: at(-14),
      updatedAt: at(-1),
    },
    {
      id: 'p-portal',
      name: '客户门户',
      description: '客户自助门户的接口对接与首页改版。',
      ownerId: 'u-lin',
      memberIds: ['u-lin', 'u-chen'],
      startDate: addDays(today, -7),
      endDate: addDays(today, 14),
      dailyHoursPerMember: 4,
      createdAt: at(-7),
      updatedAt: at(-1),
    },
    {
      id: 'p-app',
      name: '移动端 App',
      description: '移动端登录重构与埋点接入。',
      ownerId: 'u-lin',
      memberIds: ['u-lin', 'u-wang'],
      startDate: addDays(today, -5),
      endDate: addDays(today, 18),
      dailyHoursPerMember: 4,
      createdAt: at(-5),
      updatedAt: at(-1),
    },
  ];

  const lists: TaskList[] = [
    ...users.map((u) => ({
      id: `list-inbox-${u.id}`,
      name: '收件箱',
      scope: 'personal' as const,
      ownerId: u.id,
      createdAt: at(-30),
    })),
    { id: 'list-lin-focus', name: '本周重点', scope: 'personal', ownerId: 'u-lin', createdAt: at(-20) },
    { id: 'list-chen-growth', name: '个人成长', scope: 'personal', ownerId: 'u-chen', createdAt: at(-18) },
    { id: 'list-web', name: '官网改版任务', scope: 'project', ownerId: 'u-lin', projectId: 'p-web', createdAt: at(-14) },
    { id: 'list-portal', name: '客户门户任务', scope: 'project', ownerId: 'u-lin', projectId: 'p-portal', createdAt: at(-7) },
    { id: 'list-app', name: '移动端任务', scope: 'project', ownerId: 'u-lin', projectId: 'p-app', createdAt: at(-5) },
  ];

  const projectOfList = (listId: string): string | undefined => lists.find((l) => l.id === listId)?.projectId;

  const task = (seed: TaskSeed): Task => {
    const projectId = projectOfList(seed.listId);
    return {
      id: seed.id,
      title: seed.title,
      description: seed.description ?? '',
      listId: seed.listId,
      projectId,
      milestoneId: seed.milestoneId,
      assigneeId: seed.assigneeId,
      creatorId: 'u-lin',
      dueDate: seed.dueDate,
      commitmentDate: seed.commitmentDate,
      priority: seed.priority ?? 'medium',
      tags: seed.tags ?? [],
      estimateHours: seed.estimateHours,
      status: seed.status ?? 'todo',
      completedAt: seed.completedAt,
      archivedAt: seed.archivedAt,
      preArchiveStatus: seed.preArchiveStatus,
      recurrence: seed.recurrence ?? 'none',
      seriesId: seed.recurrence && seed.recurrence !== 'none' ? seed.id : undefined,
      recurrenceGenerated: false,
      createdAt: at(-12, 9),
      updatedAt: seed.archivedAt ?? seed.completedAt ?? at(-2),
    };
  };

  const tasks: Task[] = [
    // 收件箱与个人清单
    task({ id: 't-inbox-email', title: '回复客户邮件', listId: 'list-inbox-u-lin', dueDate: addDays(today, -1), priority: 'high', estimateHours: 1, tags: ['客户'], description: '回复华东客户关于交付时间的询问。' }),
    task({ id: 't-inbox-minutes', title: '整理本周会议纪要', listId: 'list-inbox-u-lin', dueDate: today, priority: 'medium', estimateHours: 1, tags: ['会议'] }),
    task({ id: 't-inbox-report', title: '阅读竞品报告', listId: 'list-inbox-u-lin', priority: 'low', estimateHours: 2, tags: ['调研'] }),
    task({ id: 't-inbox-expense', title: '提交报销', listId: 'list-inbox-u-lin', dueDate: addDays(today, -1), priority: 'medium', estimateHours: 0.5, status: 'done', completedAt: at(-1, 16) }),
    task({ id: 't-inbox-chen', title: '客户回访记录', listId: 'list-inbox-u-chen', assigneeId: 'u-chen', dueDate: addDays(today, -3), priority: 'high', estimateHours: 1.5, tags: ['客户'] }),
    task({ id: 't-inbox-zhou', title: '审批规范草案', listId: 'list-inbox-u-zhou', assigneeId: 'u-zhou', dueDate: addDays(today, 5), priority: 'medium', estimateHours: 1 }),
    task({ id: 't-inbox-zhao', title: '测试用例模板整理', listId: 'list-inbox-u-zhao', assigneeId: 'u-zhao', dueDate: addDays(today, 1), priority: 'medium', estimateHours: 1 }),
    task({ id: 't-inbox-wang', title: '移动端周报', listId: 'list-inbox-u-wang', assigneeId: 'u-wang', dueDate: today, priority: 'low', estimateHours: 0.5 }),
    task({ id: 't-personal-okr', title: '整理季度 OKR', listId: 'list-lin-focus', assigneeId: 'u-lin', dueDate: addDays(today, 2), priority: 'medium', estimateHours: 2, tags: ['规划'] }),
    task({ id: 't-personal-reading', title: '阅读《高效能团队》', listId: 'list-lin-focus', assigneeId: 'u-lin', dueDate: addDays(today, 3), priority: 'low', estimateHours: 1, tags: ['学习'] }),

    // 官网改版
    task({ id: 't-web-api', title: '接口联调', listId: 'list-web', assigneeId: 'u-chen', dueDate: addDays(today, -2), priority: 'high', estimateHours: 2, tags: ['后端', '联调'], milestoneId: 'm-web-test', description: '完成官网接口与网关联调，阻塞页面集成。' }),
    task({ id: 't-web-page', title: '页面集成', listId: 'list-web', assigneeId: 'u-chen', dueDate: today, priority: 'high', estimateHours: 3, tags: ['前端'], milestoneId: 'm-web-test' }),
    task({ id: 't-web-accept', title: '验收清单', listId: 'list-web', assigneeId: 'u-chen', dueDate: today, priority: 'high', estimateHours: 2, tags: ['验收'] }),
    task({ id: 't-web-visual', title: '视觉走查', listId: 'list-web', assigneeId: 'u-chen', dueDate: addDays(today, 2), priority: 'medium', estimateHours: 1.5, tags: ['视觉'] }),
    task({ id: 't-web-standup', title: '每日站会纪要', listId: 'list-web', assigneeId: 'u-lin', dueDate: today, priority: 'low', estimateHours: 0.5, recurrence: 'daily', tags: ['例会'] }),
    task({ id: 't-web-weekly', title: '周报汇总', listId: 'list-web', assigneeId: 'u-lin', dueDate: addDays(today, -10), priority: 'medium', estimateHours: 1, recurrence: 'weekly', tags: ['汇报'] }),
    task({ id: 't-web-regression', title: '回归测试', listId: 'list-web', assigneeId: 'u-zhao', dueDate: addDays(today, 1), priority: 'high', estimateHours: 3, tags: ['测试'], milestoneId: 'm-web-launch' }),
    task({ id: 't-web-copy', title: '文案校对', listId: 'list-web', assigneeId: 'u-zhou', dueDate: addDays(today, 4), priority: 'low', estimateHours: 1, tags: ['文案'] }),
    task({ id: 't-web-perf', title: '性能压测', listId: 'list-web', assigneeId: 'u-chen', dueDate: addDays(today, 6), priority: 'medium', estimateHours: 2, tags: ['性能'] }),
    task({ id: 't-web-a11y', title: '无障碍检查', listId: 'list-web', assigneeId: 'u-zhou', priority: 'medium', estimateHours: 1.5, tags: ['无障碍'] }),
    task({ id: 't-web-doc', title: '发布说明', listId: 'list-web', assigneeId: 'u-lin', dueDate: addDays(today, 3), priority: 'medium', estimateHours: 1, milestoneId: 'm-web-launch' }),
    task({ id: 't-web-design-review', title: '设计评审', listId: 'list-web', assigneeId: 'u-chen', dueDate: addDays(today, -1), priority: 'medium', estimateHours: 1, status: 'done', completedAt: at(-1, 11) }),
    task({ id: 't-web-old-visual', title: '旧版视觉走查', listId: 'list-web', assigneeId: 'u-chen', dueDate: addDays(today, -8), priority: 'medium', estimateHours: 1.5, status: 'archived', completedAt: at(-6, 15), archivedAt: at(-5, 10), preArchiveStatus: 'done', tags: ['视觉'] }),
    task({ id: 't-web-banner', title: '首页横幅改版', listId: 'list-web', assigneeId: 'u-chen', dueDate: addDays(today, 5), priority: 'low', estimateHours: 1 }),
    task({ id: 't-web-hotfix', title: '支付页文案修复', listId: 'list-web', assigneeId: 'u-lin', dueDate: addDays(today, -4), priority: 'high', estimateHours: 0.5, tags: ['线上'] }),
    task({ id: 't-web-ga', title: '埋点方案评审', listId: 'list-web', dueDate: addDays(today, 8), priority: 'medium', estimateHours: 2, tags: ['数据'] }),

    // 客户门户
    task({ id: 't-portal-api', title: '客户门户接口对接', listId: 'list-portal', assigneeId: 'u-chen', dueDate: today, priority: 'high', estimateHours: 4, tags: ['接口'], milestoneId: 'm-portal-accept' }),
    task({ id: 't-portal-visual', title: '门户首页视觉', listId: 'list-portal', assigneeId: 'u-chen', dueDate: addDays(today, 3), priority: 'medium', estimateHours: 2, tags: ['视觉'] }),
    task({ id: 't-portal-accept-a', title: '门户验收任务 A', listId: 'list-portal', assigneeId: 'u-chen', dueDate: addDays(today, -2), priority: 'medium', estimateHours: 2, status: 'done', completedAt: at(-2, 16), milestoneId: 'm-portal-accept' }),
    task({ id: 't-portal-accept-b', title: '门户验收任务 B', listId: 'list-portal', assigneeId: 'u-lin', dueDate: addDays(today, -2), priority: 'medium', estimateHours: 1, status: 'done', completedAt: at(-2, 17), milestoneId: 'm-portal-accept' }),
    task({ id: 't-portal-doc', title: '门户接入文档', listId: 'list-portal', assigneeId: 'u-lin', dueDate: addDays(today, 6), priority: 'medium', estimateHours: 1 }),
    task({ id: 't-portal-i18n', title: '门户文案英化', listId: 'list-portal', assigneeId: 'u-chen', dueDate: addDays(today, 9), priority: 'low', estimateHours: 1 }),
    task({ id: 't-portal-perf', title: '门户性能优化', listId: 'list-portal', assigneeId: 'u-chen', dueDate: addDays(today, 10), priority: 'medium', estimateHours: 2 }),

    // 移动端 App
    task({ id: 't-app-login', title: '移动端登录重构', listId: 'list-app', assigneeId: 'u-wang', dueDate: addDays(today, 1), priority: 'high', estimateHours: 3, milestoneId: 'm-app-login', tags: ['登录'] }),
    task({ id: 't-app-track', title: '移动端埋点', listId: 'list-app', assigneeId: 'u-wang', dueDate: addDays(today, -1), priority: 'high', estimateHours: 2, tags: ['埋点'] }),
    task({ id: 't-app-push', title: '推送方案', listId: 'list-app', assigneeId: 'u-wang', priority: 'medium', estimateHours: 2 }),
    task({ id: 't-app-crash', title: '崩溃日志接入', listId: 'list-app', assigneeId: 'u-wang', dueDate: addDays(today, 4), priority: 'high', estimateHours: 2 }),
    task({ id: 't-app-review', title: '登录页评审', listId: 'list-app', assigneeId: 'u-wang', dueDate: today, priority: 'medium', estimateHours: 1, status: 'done', completedAt: at(0, 8) }),
    task({ id: 't-app-release', title: '发版检查', listId: 'list-app', assigneeId: 'u-wang', dueDate: addDays(today, 7), priority: 'medium', estimateHours: 1 }),

    // 其他归档
    task({ id: 't-archived-requirement', title: '旧需求归档', listId: 'list-inbox-u-lin', dueDate: addDays(today, -20), priority: 'low', estimateHours: 1, status: 'archived', completedAt: at(-15, 14), archivedAt: at(-15, 14), preArchiveStatus: 'done' }),
  ];

  const milestones = [
    { id: 'm-web-test', projectId: 'p-web', name: '提测', date: addDays(today, 1), description: '官网改版提测节点', taskIds: ['t-web-api', 't-web-page'], createdAt: at(-14), updatedAt: at(-2) },
    { id: 'm-web-launch', projectId: 'p-web', name: '上线', date: addDays(today, 14), description: '官网正式上线', taskIds: ['t-web-regression', 't-web-doc'], createdAt: at(-14), updatedAt: at(-2) },
    { id: 'm-portal-accept', projectId: 'p-portal', name: '门户验收', date: addDays(today, 7), description: '客户门户验收', taskIds: ['t-portal-api', 't-portal-accept-a', 't-portal-accept-b'], createdAt: at(-7), updatedAt: at(-2) },
    { id: 'm-app-login', projectId: 'p-app', name: '登录重构', date: addDays(today, 3), description: '移动端登录重构上线', taskIds: ['t-app-login'], createdAt: at(-5), updatedAt: at(-1) },
  ];

  const dependencies = [
    { id: 'dep-web-api-page', predecessorId: 't-web-api', successorId: 't-web-page', createdBy: 'u-lin', createdAt: at(-10) },
    { id: 'dep-web-page-regression', predecessorId: 't-web-page', successorId: 't-web-regression', createdBy: 'u-lin', createdAt: at(-9) },
    { id: 'dep-app-track-portal', predecessorId: 't-app-track', successorId: 't-portal-api', createdBy: 'u-lin', createdAt: at(-5) },
    { id: 'dep-portal-api-visual', predecessorId: 't-portal-api', successorId: 't-portal-visual', createdBy: 'u-lin', createdAt: at(-4) },
  ];

  const batches: DeliveryBatch[] = [
    {
      id: 'b-web-1',
      projectId: 'p-web',
      name: '官网改版 1.0 交付',
      taskIds: ['t-web-page', 't-web-accept'],
      currentCandidateId: 'c-web-v2',
      approvalEpoch: 2,
      promiseDate: addDays(today, 1),
      status: 'pending',
      productApproverId: 'u-zhou',
      testApproverId: 'u-zhao',
      createdBy: 'u-lin',
      createdAt: at(-6),
      updatedAt: at(-1, 15),
    },
    {
      id: 'b-portal-1',
      projectId: 'p-portal',
      name: '客户门户 1.0 交付',
      taskIds: ['t-portal-accept-a', 't-portal-accept-b'],
      currentCandidateId: 'c-portal-v1',
      approvalEpoch: 1,
      promiseDate: addDays(today, -1),
      status: 'delivered',
      productApproverId: 'u-zhou',
      testApproverId: 'u-zhao',
      createdBy: 'u-lin',
      deliveredAt: at(-1, 17),
      deliveredBy: 'u-lin',
      createdAt: at(-6),
      updatedAt: at(-1, 17),
    },
  ];

  const candidates = [
    { id: 'c-web-v1', batchId: 'b-web-1', versionNo: 1, label: 'v1 · 内测版', notes: '内部联调候选版本', createdBy: 'u-lin', createdAt: at(-6) },
    { id: 'c-web-v2', batchId: 'b-web-1', versionNo: 2, label: 'v2 · 候选版', notes: '提测候选版本', createdBy: 'u-lin', createdAt: at(-2) },
    { id: 'c-portal-v1', batchId: 'b-portal-1', versionNo: 1, label: 'v1 · 正式版', notes: '客户门户正式版本', createdBy: 'u-lin', createdAt: at(-5) },
  ];

  const releaseText = '发布说明：修复已知问题，更新官网首页与导航；本候选版本用于 1.0 交付验收。';
  const evidence: Evidence[] = [
    {
      id: 'ev-web-product-1',
      batchId: 'b-web-1',
      candidateId: 'c-web-v2',
      purpose: 'product:acceptance-notes',
      audience: 'product',
      kind: 'note',
      title: '产品验收清单',
      text: '首页、导航、内容页验收项共 18 条，全部核对完成。',
      contentHash: hashText('首页、导航、内容页验收项共 18 条，全部核对完成。'),
      versionNo: 1,
      identicalReupload: false,
      createdBy: 'u-chen',
      createdAt: at(-2, 10),
      updatedAt: at(-2, 10),
    },
    {
      id: 'ev-web-test-1',
      batchId: 'b-web-1',
      candidateId: 'c-web-v2',
      purpose: 'test:test-report',
      audience: 'test',
      kind: 'link',
      title: '测试报告（链接）',
      url: 'https://example.com/workplan/test-report-v2',
      contentHash: hashLink('https://example.com/workplan/test-report-v2'),
      versionNo: 1,
      identicalReupload: false,
      createdBy: 'u-chen',
      createdAt: at(-2, 11),
      updatedAt: at(-2, 11),
    },
    {
      id: 'ev-web-shared-v1',
      batchId: 'b-web-1',
      candidateId: 'c-web-v2',
      purpose: 'shared:release-notes',
      audience: 'shared',
      kind: 'note',
      title: '发布说明',
      text: releaseText,
      contentHash: hashText(releaseText),
      versionNo: 1,
      identicalReupload: false,
      createdBy: 'u-lin',
      createdAt: at(-2, 9),
      updatedAt: at(-2, 9),
    },
    {
      id: 'ev-web-build-1',
      batchId: 'b-web-1',
      candidateId: 'c-web-v2',
      purpose: 'shared:build-info',
      audience: 'shared',
      kind: 'note',
      title: '候选构建信息',
      text: 'build-20261202-1 · commit a770a05 · 由 CI 生成',
      contentHash: hashText('build-20261202-1 · commit a770a05 · 由 CI 生成'),
      versionNo: 1,
      identicalReupload: false,
      createdBy: 'u-lin',
      createdAt: at(-2, 9),
      updatedAt: at(-2, 9),
    },
    {
      id: 'ev-web-shared-v2',
      batchId: 'b-web-1',
      candidateId: 'c-web-v2',
      purpose: 'shared:release-notes',
      audience: 'shared',
      kind: 'note',
      title: '发布说明',
      text: releaseText,
      contentHash: hashText(releaseText),
      versionNo: 2,
      previousVersionId: 'ev-web-shared-v1',
      identicalReupload: true,
      createdBy: 'u-lin',
      createdAt: at(-1, 15),
      updatedAt: at(-1, 15),
    },
    {
      id: 'ev-web-v1-shared',
      batchId: 'b-web-1',
      candidateId: 'c-web-v1',
      purpose: 'shared:release-notes',
      audience: 'shared',
      kind: 'note',
      title: '发布说明',
      text: releaseText,
      contentHash: hashText(releaseText),
      versionNo: 1,
      identicalReupload: false,
      createdBy: 'u-lin',
      createdAt: at(-6, 9),
      updatedAt: at(-6, 9),
    },
    {
      id: 'ev-portal-product',
      batchId: 'b-portal-1',
      candidateId: 'c-portal-v1',
      purpose: 'product:acceptance-notes',
      audience: 'product',
      kind: 'note',
      title: '门户产品验收记录',
      text: '客户门户首页、登录、订单页验收完成。',
      contentHash: hashText('客户门户首页、登录、订单页验收完成。'),
      versionNo: 1,
      identicalReupload: false,
      createdBy: 'u-chen',
      createdAt: at(-3, 10),
      updatedAt: at(-3, 10),
    },
    {
      id: 'ev-portal-test',
      batchId: 'b-portal-1',
      candidateId: 'c-portal-v1',
      purpose: 'test:test-report',
      audience: 'test',
      kind: 'link',
      title: '门户测试报告',
      url: 'https://example.com/workplan/portal-test-report',
      contentHash: hashLink('https://example.com/workplan/portal-test-report'),
      versionNo: 1,
      identicalReupload: false,
      createdBy: 'u-chen',
      createdAt: at(-3, 11),
      updatedAt: at(-3, 11),
    },
    {
      id: 'ev-portal-shared',
      batchId: 'b-portal-1',
      candidateId: 'c-portal-v1',
      purpose: 'shared:release-notes',
      audience: 'shared',
      kind: 'note',
      title: '门户发布说明',
      text: '客户门户 1.0 发布说明。',
      contentHash: hashText('客户门户 1.0 发布说明。'),
      versionNo: 1,
      identicalReupload: false,
      createdBy: 'u-lin',
      createdAt: at(-3, 9),
      updatedAt: at(-3, 9),
    },
  ];

  // 先构造审批 setHash：需要当前候选的材料集合。
  const setHashFor = (batch: DeliveryBatch, side: 'product' | 'test') => {
    const tempDb = { evidence, batches, candidates } as unknown as Database;
    return setHashOf(evidenceForSide(tempDb, batch, side));
  };

  const webBatch = batches[0];
  const portalBatch = batches[1];

  const approvals: Approval[] = [
    {
      id: 'ap-web-product-v1',
      batchId: 'b-web-1',
      candidateId: 'c-web-v1',
      side: 'product',
      status: 'approved',
      setHash: sha256Hex('v1-product-set'),
      approvalEpoch: 1,
      actedBy: 'u-zhou',
      actedAt: at(-5, 11),
      comment: 'v1 内测版验收通过',
      createdAt: at(-5, 11),
    },
    {
      id: 'ap-web-test-v1',
      batchId: 'b-web-1',
      candidateId: 'c-web-v1',
      side: 'test',
      status: 'approved',
      setHash: sha256Hex('v1-test-set'),
      approvalEpoch: 1,
      actedBy: 'u-zhao',
      actedAt: at(-5, 14),
      comment: 'v1 测试通过',
      createdAt: at(-5, 14),
    },
    {
      id: 'ap-web-product',
      batchId: 'b-web-1',
      candidateId: 'c-web-v2',
      side: 'product',
      status: 'approved',
      setHash: setHashFor(webBatch, 'product'),
      approvalEpoch: 2,
      actedBy: 'u-zhou',
      actedAt: at(-1, 12),
      comment: '产品验收通过',
      createdAt: at(-1, 12),
    },
    {
      id: 'ap-web-test',
      batchId: 'b-web-1',
      candidateId: 'c-web-v2',
      side: 'test',
      status: 'pending',
      setHash: setHashFor(webBatch, 'test'),
      approvalEpoch: 2,
      createdAt: at(-1, 12),
    },
    {
      id: 'ap-portal-product',
      batchId: 'b-portal-1',
      candidateId: 'c-portal-v1',
      side: 'product',
      status: 'approved',
      setHash: setHashFor(portalBatch, 'product'),
      approvalEpoch: 1,
      actedBy: 'u-zhou',
      actedAt: at(-2, 11),
      comment: '门户验收通过',
      createdAt: at(-2, 11),
    },
    {
      id: 'ap-portal-test',
      batchId: 'b-portal-1',
      candidateId: 'c-portal-v1',
      side: 'test',
      status: 'approved',
      setHash: setHashFor(portalBatch, 'test'),
      approvalEpoch: 1,
      actedBy: 'u-zhao',
      actedAt: at(-2, 14),
      comment: '门户测试通过',
      createdAt: at(-2, 14),
    },
  ];

  const db: Database = {
    meta: { schemaVersion: 1, seedVersion: SEED_VERSION, revision: 1, createdAt: now, updatedAt: now },
    users,
    projects,
    lists,
    tasks,
    dependencies,
    milestones,
    batches,
    candidates,
    evidence,
    approvals,
    reports: [],
    savedViews: [
      {
        id: 'sv-lin-web-p1',
        userId: 'u-lin',
        name: '官网高优先级',
        filters: { status: 'todo', projectId: 'p-web', priorities: ['high'] },
        sort: 'due-asc',
        createdAt: at(-3),
        updatedAt: at(-3),
      },
      {
        id: 'sv-chen-overdue',
        userId: 'u-chen',
        name: '我的逾期',
        filters: { status: 'todo', assigneeId: 'u-chen', due: 'overdue' },
        sort: 'priority-desc',
        createdAt: at(-3),
        updatedAt: at(-3),
      },
    ],
    idempotency: [],
  };

  // B1：预置一份基于共同材料 v1 的过期报告（v2 为同内容原样重传）。
  const simulated: Database = {
    ...db,
    evidence: db.evidence.filter((e) => e.id !== 'ev-web-shared-v2'),
    reports: [],
  };
  const staleReport = buildRiskReport(
    simulated,
    simulated.batches[0],
    users[0],
    new Set(projects.map((p) => p.id)),
    // 报告生成于昨天，逾期/影响天数按昨天的 as-of 计算。
    addDays(today, -1),
    'r-web-stale',
    at(-1, 18),
  );
  db.reports.push(staleReport);

  // B2：已交付批次，按当前数据生成 current 报告；生成时刻即今天，避免刚打开种子就跨天过期。
  const portalReport = buildRiskReport(
    db,
    db.batches[1],
    users[0],
    new Set(projects.map((p) => p.id)),
    today,
    'r-portal-current',
    at(0, 8),
  );
  db.reports.push(portalReport);

  return db;
}
