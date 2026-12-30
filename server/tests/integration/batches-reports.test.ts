import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client, createTestApp, type TestApp } from '../helpers/app.js';

let ctx: TestApp;
let lin: Client;
let zhao: Client;
let qian: Client;
let boot: any;
let projectId: string;
let zhaoId: string;
let qianId: string;

beforeEach(async () => {
  ctx = await createTestApp();
  lin = new Client(ctx.app);
  await lin.login('lin');
  zhao = new Client(ctx.app);
  await zhao.login('zhao');
  qian = new Client(ctx.app);
  await qian.login('qian');
  boot = (await lin.json({ method: 'GET', url: '/api/v1/bootstrap' })).body;
  const project = boot.projects.find((p: any) => p.name === '官网改版');
  projectId = project.id;
  const detail = (await lin.json({ method: 'GET', url: `/api/v1/projects/${projectId}` })).body;
  zhaoId = detail.members.find((m: any) => m.displayName === '赵可欣').userId;
  qianId = detail.members.find((m: any) => m.displayName === '钱博').userId;
});

afterEach(async () => {
  await ctx.close();
});

async function createBatch(name: string) {
  return lin.json<any>({
    method: 'POST',
    url: '/api/v1/batches',
    payload: { projectId, name, taskIds: [], productApproverId: zhaoId, testApproverId: qianId },
    idempotencyKey: `batch-create-${Math.random().toString(36).slice(2)}`,
  });
}

async function upload(client: Client, batchId: string, content: string, name = '接口文档', purpose = 'product', key = `upload-${Math.random()}`) {
  const res = await client.multipart({
    url: `/api/v1/batches/${batchId}/evidence`,
    fields: { purpose, name, note: '测试材料' },
    file: { filename: `${name}.txt`, contentType: 'text/plain', content: Buffer.from(content) },
    idempotencyKey: key,
  });
  return { status: res.statusCode, body: res.json() };
}

describe('交付批次、候选、材料、审批与报告', () => {
  it('批次创建为草稿且无候选；草稿不能生成正式报告，实时摘要不落库', async () => {
    const created = await createBatch('草稿批次');
    expect(created.status).toBe(201);
    expect(created.body.status).toBe('draft');
    expect(created.body.currentCandidate).toBeNull();

    const report = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${created.body.id}/reports`,
      payload: {},
      idempotencyKey: 'draft-report-1',
    });
    expect(report.status).toBe(409);
    expect(report.body.error.code).toBe('INVALID_STATE');
    const reports = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM risk_reports WHERE batch_id=?', [created.body.id]);
    expect(Number(reports!.c)).toBe(0);

    const summary = await lin.json<any>({
      method: 'GET',
      url: `/api/v1/batches/${created.body.id}/risk-summary`,
    });
    expect(summary.status).toBe(200);
    expect(summary.body.persisted).toBe(false);
    expect(summary.body.risks.some((r: any) => r.category === 'candidate_missing')).toBe(true);
    const still = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM risk_reports WHERE batch_id=?', [created.body.id]);
    expect(Number(still!.c)).toBe(0);
  });

  it('完整流转：设置候选→材料→双审批→待确认→确认交付→锁定→已交付可再生成报告', async () => {
    const created = await createBatch('完整流转');
    const batchId = created.body.id;
    const candidate = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/candidates`,
      payload: { label: 'v1', notes: '首个候选' },
      idempotencyKey: 'candidate-1',
    });
    expect(candidate.status).toBe(201);
    expect(candidate.body.isCurrent).toBe(false);

    const switched = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/current-candidate`,
      payload: { candidateId: candidate.body.id },
      idempotencyKey: 'switch-1',
    });
    expect(switched.status).toBe(200);
    expect(switched.body.status).toBe('approving');

    const uploadRes = await upload(lin, batchId, 'spec version 1', '接口文档', 'product', 'upload-1');
    expect(uploadRes.status).toBe(201);
    expect(uploadRes.body.versionNo).toBe(1);
    expect(uploadRes.body.invalidatedSides).toEqual(['product']);

    const productApprove = await zhao.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/approvals`,
      payload: { side: 'product', decision: 'approved', comment: '产品通过' },
      idempotencyKey: 'approve-product-1',
    });
    expect(productApprove.status).toBe(201);
    expect(productApprove.body.batchStatus).toBe('approving');

    const testApprove = await qian.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/approvals`,
      payload: { side: 'test', decision: 'approved', comment: '测试通过' },
      idempotencyKey: 'approve-test-1',
    });
    expect(testApprove.status).toBe(201);
    expect(testApprove.body.batchStatus).toBe('pending_confirmation');

    const report = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/reports`,
      payload: {},
      idempotencyKey: 'report-1',
    });
    expect(report.status).toBe(201);
    expect(report.body.reportId).toBeTruthy();
    expect(report.body.blockedCount).toBeGreaterThanOrEqual(0);

    const confirmed = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/confirm`,
      payload: {},
      idempotencyKey: 'confirm-1',
    });
    expect(confirmed.status).toBe(200);
    expect(confirmed.body.status).toBe('delivered');

    const detail = await lin.json<any>({ method: 'GET', url: `/api/v1/batches/${batchId}` });
    expect(detail.body.status).toBe('delivered');
    expect(detail.body.confirmation).toBeTruthy();
    expect(detail.body.confirmation.candidateId).toBe(candidate.body.id);
    expect(detail.body.latestReport.status).toBe('expired');
    expect(detail.body.latestReport.expiredReason).toBe('BATCH_STATUS_CHANGED');

    const lockedCandidate = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/candidates`,
      payload: { label: 'v2' },
      idempotencyKey: 'candidate-after-delivered',
    });
    expect(lockedCandidate.status).toBe(409);
    expect(lockedCandidate.body.error.code).toBe('DELIVERED_LOCKED');

    const lockedEvidence = await upload(lin, batchId, 'new', '新文档', 'test', 'upload-after-delivered');
    expect(lockedEvidence.status).toBe(409);
    expect(lockedEvidence.body.error.code).toBe('DELIVERED_LOCKED');

    const lockedCancel = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/cancel`,
      payload: {},
      idempotencyKey: 'cancel-after-delivered',
    });
    expect(lockedCancel.status).toBe(409);
    expect(lockedCancel.body.error.code).toBe('DELIVERED_LOCKED');

    const regenerate = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/reports`,
      payload: {},
      idempotencyKey: 'report-after-delivered',
    });
    expect(regenerate.status).toBe(201);
    expect(regenerate.body.reportId).not.toBe(report.body.reportId);
  });

  it('候选切换使双方审批失效且切回不恢复；新增候选不失效', async () => {
    const created = await createBatch('候选切换');
    const batchId = created.body.id;
    const v1 = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/candidates`,
      payload: { label: 'v1' },
      idempotencyKey: 'cs-v1',
    });
    await lin.json({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/current-candidate`,
      payload: { candidateId: v1.body.id },
      idempotencyKey: 'cs-switch-v1',
    });
    await upload(lin, batchId, 'v1 product', '产品文档', 'product', 'cs-upload-v1');
    await upload(lin, batchId, 'v1 test', '测试报告', 'test', 'cs-upload-test');
    const pa = await zhao.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/approvals`,
      payload: { side: 'product', decision: 'approved' },
      idempotencyKey: 'cs-approve-p',
    });
    const ta = await qian.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/approvals`,
      payload: { side: 'test', decision: 'approved' },
      idempotencyKey: 'cs-approve-t',
    });
    expect(pa.status).toBe(201);
    expect(ta.status).toBe(201);

    const v3 = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/candidates`,
      payload: { label: 'v3' },
      idempotencyKey: 'cs-v3',
    });
    const beforeSwitch = await lin.json<any>({ method: 'GET', url: `/api/v1/batches/${batchId}/approvals` });
    expect(beforeSwitch.body.approvals.product.status).toBe('valid');
    expect(beforeSwitch.body.approvals.test.status).toBe('valid');

    const v2 = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/candidates`,
      payload: { label: 'v2' },
      idempotencyKey: 'cs-v2',
    });
    const switched = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/current-candidate`,
      payload: { candidateId: v2.body.id },
      idempotencyKey: 'cs-switch-v2',
    });
    expect(switched.body.status).toBe('approving');
    expect(switched.body.invalidatedApprovalIds).toHaveLength(2);

    const afterSwitch = await lin.json<any>({ method: 'GET', url: `/api/v1/batches/${batchId}/approvals` });
    // 新候选没有审批记录，当前侧状态为 pending；历史审批必须被标记失效
    expect(afterSwitch.body.approvals.product.status).toBe('pending');
    const invalidated = afterSwitch.body.history.filter((a: any) => a.status === 'invalidated');
    expect(invalidated).toHaveLength(2);
    expect(invalidated[0].invalidatedReason).toBe('CANDIDATE_SWITCHED');

    const back = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/current-candidate`,
      payload: { candidateId: v1.body.id },
      idempotencyKey: 'cs-switch-back',
    });
    expect(back.body.status).toBe('approving');
    const afterBack = await lin.json<any>({ method: 'GET', url: `/api/v1/batches/${batchId}/approvals` });
    expect(afterBack.body.approvals.product.status).toBe('invalidated');
    expect(afterBack.body.approvals.test.status).toBe('invalidated');

    expect(v3.body.isCurrent).toBe(false);
  });

  it('原样重传保留审批并使报告过期；内容变化按关注侧失效；跨用途同内容不误伤', async () => {
    const created = await createBatch('材料失效');
    const batchId = created.body.id;
    const v1 = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/candidates`,
      payload: { label: 'v1' },
      idempotencyKey: 'ev-v1',
    });
    await lin.json({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/current-candidate`,
      payload: { candidateId: v1.body.id },
      idempotencyKey: 'ev-switch',
    });
    const first = await upload(lin, batchId, 'same content', '产品文档', 'product', 'ev-upload-1');
    expect(first.status).toBe(201);
    await zhao.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/approvals`,
      payload: { side: 'product', decision: 'approved' },
      idempotencyKey: 'ev-approve-p',
    });
    const report = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/reports`,
      payload: {},
      idempotencyKey: 'ev-report-1',
    });
    expect(report.status).toBe(201);

    // 同用途同内容重传：新增版本、审批保持、报告过期
    const identical = await upload(lin, batchId, 'same content', '产品文档', 'product', 'ev-upload-2');
    expect(identical.status).toBe(201);
    expect(identical.body.identicalReupload).toBe(true);
    expect(identical.body.invalidatedSides).toEqual([]);
    expect(identical.body.reportIdsExpired).toContain(report.body.reportId);
    const approvals = await lin.json<any>({ method: 'GET', url: `/api/v1/batches/${batchId}/approvals` });
    expect(approvals.body.approvals.product.status).toBe('valid');

    // 跨用途同内容：测试侧集合变化，产品侧不误伤
    const crossPurpose = await upload(lin, batchId, 'same content', '产品文档副本', 'test', 'ev-upload-3');
    expect(crossPurpose.status).toBe(201);
    expect(crossPurpose.body.invalidatedSides).toEqual(['test']);
    const afterCross = await lin.json<any>({ method: 'GET', url: `/api/v1/batches/${batchId}/approvals` });
    expect(afterCross.body.approvals.product.status).toBe('valid');

    // 产品内容变化：产品侧审批失效
    const changed = await upload(lin, batchId, 'changed content', '产品文档', 'product', 'ev-upload-4');
    expect(changed.status).toBe(201);
    expect(changed.body.invalidatedSides).toEqual(['product']);
    const afterChanged = await lin.json<any>({ method: 'GET', url: `/api/v1/batches/${batchId}/approvals` });
    expect(afterChanged.body.approvals.product.status).toBe('invalidated');
    expect(afterChanged.body.approvals.product.invalidatedReason).toBe('EVIDENCE_CONTENT_CHANGED');

    const versions = await ctx.db.all<{ c: number }>(
      ctx.db.client,
      'SELECT COUNT(*) AS c FROM evidence_versions WHERE item_id=?',
      [first.body.itemId],
    );
    expect(Number(versions[0].c)).toBe(3);
  });

  it('驳回必须填写意见；非指派审批人 403；重复审批 409', async () => {
    const created = await createBatch('审批校验');
    const batchId = created.body.id;
    const v1 = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/candidates`,
      payload: { label: 'v1' },
      idempotencyKey: 'ap-v1',
    });
    await lin.json({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/current-candidate`,
      payload: { candidateId: v1.body.id },
      idempotencyKey: 'ap-switch',
    });
    const missingComment = await zhao.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/approvals`,
      payload: { side: 'product', decision: 'rejected' },
      idempotencyKey: 'ap-reject-empty',
    });
    expect(missingComment.status).toBe(422);
    expect(missingComment.body.error.fieldErrors.comment).toBeTruthy();

    const notAssigned = await qian.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/approvals`,
      payload: { side: 'product', decision: 'approved' },
      idempotencyKey: 'ap-wrong-side',
    });
    expect(notAssigned.status).toBe(403);

    await zhao.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/approvals`,
      payload: { side: 'product', decision: 'approved' },
      idempotencyKey: 'ap-approve-1',
    });
    const duplicate = await zhao.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/approvals`,
      payload: { side: 'product', decision: 'approved' },
      idempotencyKey: 'ap-approve-2',
    });
    expect(duplicate.status).toBe(409);
    expect(duplicate.body.error.details.reason).toBe('ALREADY_APPROVED');
  });

  it('文件上传幂等键绑定文件哈希：同键不同文件内容 409', async () => {
    const created = await createBatch('文件幂等');
    const batchId = created.body.id;
    const v1 = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/candidates`,
      payload: { label: 'v1' },
      idempotencyKey: 'fi-v1',
    });
    await lin.json({
      method: 'POST',
      url: `/api/v1/batches/${batchId}/current-candidate`,
      payload: { candidateId: v1.body.id },
      idempotencyKey: 'fi-switch',
    });
    const first = await upload(lin, batchId, 'content-a', '文件 A', 'product', 'fi-upload-1');
    expect(first.status).toBe(201);
    const conflict = await upload(lin, batchId, 'content-b', '文件 A', 'product', 'fi-upload-1');
    expect(conflict.status).toBe(409);
    expect(conflict.body.error.code).toBe('IDEMPOTENCY_CONFLICT');
    const versions = await ctx.db.one<{ c: number }>(ctx.db.client, 'SELECT COUNT(*) AS c FROM evidence_versions WHERE item_id=?', [first.body.itemId]);
    expect(Number(versions!.c)).toBe(1);
  });

  it('非成员读取批次与报告返回 404，不泄露名称', async () => {
    const admin = new Client(ctx.app);
    await admin.login('admin');
    const created = await createBatch('脱敏批次');
    const denied = await admin.json({ method: 'GET', url: `/api/v1/batches/${created.body.id}` });
    expect(denied.status).toBe(404);
    expect(JSON.stringify(denied.body)).not.toContain('脱敏批次');

    const report = await lin.json<any>({
      method: 'POST',
      url: `/api/v1/batches/${created.body.id}/reports`,
      payload: {},
      idempotencyKey: 'masked-report-draft',
    });
    expect(report.status).toBe(409);
  });
});
