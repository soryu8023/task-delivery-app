import { createSeed } from '../services/seed';
import {
  approvalStatusLabel,
  batchApprovals,
  effectiveApproval,
  evidenceForSide,
  setHashOf,
  sideSetHash,
} from './approval';
import { hashText } from './hash';
import type { Evidence } from './types';

const TODAY = '2026-12-02';
const NOW = '2026-12-02T10:00:00.000Z';

function seed() {
  return createSeed(TODAY);
}

function approveTest(db: ReturnType<typeof seed>) {
  const approval = db.approvals.find((a) => a.id === 'ap-web-test');
  if (!approval) throw new Error('missing seed approval');
  approval.status = 'approved';
  approval.actedBy = 'u-zhao';
  approval.actedAt = NOW;
  return approval;
}

function addEvidence(db: ReturnType<typeof seed>, audience: Evidence['audience'], purpose: string, text: string): Evidence {
  const batch = db.batches.find((b) => b.id === 'b-web-1')!;
  const existing = db.evidence.filter((e) => e.candidateId === batch.currentCandidateId && e.purpose === purpose);
  const versionNo = Math.max(0, ...existing.map((e) => e.versionNo)) + 1;
  const evidence: Evidence = {
    id: `ev-test-${purpose}-${versionNo}`,
    batchId: batch.id,
    candidateId: batch.currentCandidateId,
    purpose,
    audience,
    kind: 'note',
    title: purpose,
    text,
    contentHash: hashText(text),
    versionNo,
    previousVersionId: existing[0]?.id,
    identicalReupload: existing.some((e) => e.contentHash === hashText(text)),
    createdBy: 'u-lin',
    createdAt: NOW,
    updatedAt: NOW,
  };
  db.evidence.push(evidence);
  return evidence;
}

describe('双审批有效性与材料变化矩阵', () => {
  it('种子：产品审批有效，测试待审批，确认交付被阻止', () => {
    const db = seed();
    const batch = db.batches.find((b) => b.id === 'b-web-1')!;
    expect(effectiveApproval(db, batch, 'product').status).toBe('approved');
    expect(effectiveApproval(db, batch, 'test').status).toBe('pending');
    const approvals = batchApprovals(db, batch);
    expect(approvals.bothValid).toBe(false);
    expect(approvals.confirmBlockReason).toContain('测试侧');
  });

  it('产品侧材料变化只使产品审批失效，测试仍有效', () => {
    const db = seed();
    approveTest(db);
    const batch = db.batches.find((b) => b.id === 'b-web-1')!;
    expect(batchApprovals(db, batch).bothValid).toBe(true);
    addEvidence(db, 'product', 'product:extra', '新的产品验收材料');
    expect(effectiveApproval(db, batch, 'product').status).toBe('invalidated');
    expect(effectiveApproval(db, batch, 'test').status).toBe('approved');
  });

  it('共同材料变化使两侧同时失效', () => {
    const db = seed();
    approveTest(db);
    const batch = db.batches.find((b) => b.id === 'b-web-1')!;
    addEvidence(db, 'shared', 'shared:release-notes', '不同内容的发布说明');
    expect(effectiveApproval(db, batch, 'product').status).toBe('invalidated');
    expect(effectiveApproval(db, batch, 'test').status).toBe('invalidated');
  });

  it('同用途同内容原样重传不改变集合指纹，两侧审批保持有效', () => {
    const db = seed();
    approveTest(db);
    const batch = db.batches.find((b) => b.id === 'b-web-1')!;
    const beforeProduct = sideSetHash(db, batch, 'product');
    const beforeTest = sideSetHash(db, batch, 'test');
    const latestShared = db.evidence
      .filter((e) => e.candidateId === batch.currentCandidateId && e.purpose === 'shared:release-notes')
      .sort((a, b) => b.versionNo - a.versionNo)[0];
    const identical: Evidence = {
      ...latestShared,
      id: 'ev-identical-copy',
      versionNo: latestShared.versionNo + 1,
      previousVersionId: latestShared.id,
      identicalReupload: true,
      createdAt: NOW,
      updatedAt: NOW,
    };
    db.evidence.push(identical);
    expect(sideSetHash(db, batch, 'product')).toBe(beforeProduct);
    expect(sideSetHash(db, batch, 'test')).toBe(beforeTest);
    expect(effectiveApproval(db, batch, 'product').status).toBe('approved');
    expect(effectiveApproval(db, batch, 'test').status).toBe('approved');
  });

  it('候选切换后旧审批失效（epoch 与候选均变化）', () => {
    const db = seed();
    approveTest(db);
    const batch = db.batches.find((b) => b.id === 'b-web-1')!;
    batch.currentCandidateId = 'c-web-v1';
    batch.approvalEpoch += 1;
    expect(effectiveApproval(db, batch, 'product').status).toBe('invalidated');
    expect(effectiveApproval(db, batch, 'test').status).toBe('invalidated');
    expect(effectiveApproval(db, batch, 'product').reasons.length).toBeGreaterThan(0);
  });

  it('改派后的失效审批显示“待重新确认”并说明原因', () => {
    const db = seed();
    const batch = db.batches.find((b) => b.id === 'b-web-1')!;
    batch.productApproverId = 'u-lin';
    batch.approvalEpoch += 1;
    const view = effectiveApproval(db, batch, 'product');
    expect(view.status).toBe('invalidated');
    expect(approvalStatusLabel(view.status)).toBe('待重新确认');
    expect(view.reasons.join(' ')).toContain('改派');
    expect(batchApprovals(db, batch).bothValid).toBe(false);
  });

  it('集合指纹按 purpose 排序稳定', () => {
    const db = seed();
    const batch = db.batches.find((b) => b.id === 'b-web-1')!;
    const evidence = evidenceForSide(db, batch, 'product');
    expect(setHashOf(evidence)).toBe(setHashOf([...evidence].reverse()));
    expect(evidence.map((e) => e.purpose)).toEqual([...evidence.map((e) => e.purpose)].sort());
  });
});
