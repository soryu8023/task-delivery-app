import type {
  Approval,
  ApprovalSide,
  ApprovalView,
  BatchApprovals,
  Database,
  DeliveryBatch,
  Evidence,
} from './types';
import { sha256Hex } from './hash';

const SIDE_AUDIENCES: Record<ApprovalSide, Array<Evidence['audience']>> = {
  product: ['product', 'shared'],
  test: ['test', 'shared'],
};

/** 同一候选、同一用途只保留最新版本。 */
export function latestEvidenceByPurpose(evidence: Evidence[], candidateId: string): Evidence[] {
  const map = new Map<string, Evidence>();
  for (const e of evidence) {
    if (e.candidateId !== candidateId) continue;
    const prev = map.get(e.purpose);
    if (!prev || e.versionNo > prev.versionNo || (e.versionNo === prev.versionNo && e.createdAt > prev.createdAt)) {
      map.set(e.purpose, e);
    }
  }
  return [...map.values()];
}

export function evidenceForSide(db: Database, batch: DeliveryBatch, side: ApprovalSide): Evidence[] {
  const audiences = SIDE_AUDIENCES[side];
  return latestEvidenceByPurpose(db.evidence, batch.currentCandidateId)
    .filter((e) => audiences.includes(e.audience))
    .sort((a, b) => a.purpose.localeCompare(b.purpose));
}

export function setHashOf(evidence: Evidence[]): string {
  if (evidence.length === 0) return '';
  return sha256Hex(
    [...evidence]
      .sort((a, b) => a.purpose.localeCompare(b.purpose))
      .map((e) => e.contentHash)
      .join('|'),
  );
}

export function sideSetHash(db: Database, batch: DeliveryBatch, side: ApprovalSide): string {
  return setHashOf(evidenceForSide(db, batch, side));
}

export function currentApproval(
  db: Database,
  candidateId: string,
  side: ApprovalSide,
): Approval | undefined {
  const list = db.approvals.filter((a) => a.candidateId === candidateId && a.side === side);
  if (list.length === 0) return undefined;
  return [...list].sort((a, b) => {
    const t = a.createdAt.localeCompare(b.createdAt);
    return t !== 0 ? t : a.id.localeCompare(b.id);
  })[list.length - 1];
}

export function approvalHistory(db: Database, batch: DeliveryBatch, side: ApprovalSide): Approval[] {
  return db.approvals
    .filter((a) => a.batchId === batch.id && a.side === side)
    .sort((a, b) => b.createdAt.localeCompare(a.createdAt));
}

export interface EffectiveApproval extends ApprovalView {
  /** 批次层面是否可执行审批动作（状态 pending 等）不在此判断。 */
  effective: boolean;
}

export function effectiveApproval(
  db: Database,
  batch: DeliveryBatch,
  side: ApprovalSide,
): EffectiveApproval {
  const record = currentApproval(db, batch.currentCandidateId, side);
  const evidence = evidenceForSide(db, batch, side);
  const setHash = setHashOf(evidence);
  const assignedUserId = side === 'product' ? batch.productApproverId : batch.testApproverId;
  const base = { side, record, setHash, evidence, assignedUserId } as const;
  const reasons: string[] = [];
  if (evidence.length === 0) reasons.push('缺少对应验收材料');
  if (!record) {
    return {
      ...base,
      status: 'pending',
      reasons: [...reasons, batch.status === 'pending' ? '待审批人处理' : '尚未提交审批'],
      canApprove: false,
      canReject: false,
      effective: false,
    };
  }
  if (record.status === 'rejected') {
    return {
      ...base,
      status: 'rejected',
      reasons: [...reasons, record.comment ? `已拒绝：${record.comment}` : '已拒绝'],
      canApprove: false,
      canReject: false,
      effective: false,
    };
  }
  if (record.status === 'pending') {
    return {
      ...base,
      status: 'pending',
      reasons: [...reasons, '审批待处理'],
      canApprove: false,
      canReject: false,
      effective: false,
    };
  }
  if (record.candidateId !== batch.currentCandidateId) {
    reasons.push('候选版本已切换，需重新审批');
  }
  // 审批是审批人的责任签字：改派后原签字一律失效，必须由当前指派人重新确认。
  // 只按“本侧”的改派历史判断，避免单侧改派误伤另一侧；改派后又改回原审批人也不能复活旧签字。
  const reassignedAfterApproval = (batch.approverHistory ?? []).some(
    (reassignment) =>
      reassignment.side === side &&
      reassignment.previousApproverId !== reassignment.newApproverId &&
      (!record.actedAt || reassignment.changedAt > record.actedAt),
  );
  if (!assignedUserId) {
    if (record.actedBy) reasons.push('审批人已取消指派，原审批失效');
  } else if (record.actedBy && record.actedBy !== assignedUserId) {
    reasons.push('审批人已改派，原审批失效，需由当前审批人重新确认');
  } else if (record.actedBy && reassignedAfterApproval) {
    reasons.push('审批人已改派，原审批失效，需由当前审批人重新确认');
  }
  if (record.approvalEpoch !== batch.approvalEpoch) {
    reasons.push('审批轮次已变化，需重新确认');
  }
  if (record.setHash !== setHash) {
    reasons.push('材料已变化，需重新审批');
  }
  const effective = reasons.length === 0;
  return {
    ...base,
    status: effective ? 'approved' : 'invalidated',
    reasons: effective ? [] : reasons,
    canApprove: false,
    canReject: false,
    effective,
  };
}

/** 审批前置条件：有对应侧材料。 */
export function hasSideEvidence(db: Database, batch: DeliveryBatch, side: ApprovalSide): boolean {
  return evidenceForSide(db, batch, side).length > 0;
}

export function batchApprovals(db: Database, batch: DeliveryBatch): BatchApprovals {
  const product = effectiveApproval(db, batch, 'product');
  const test = effectiveApproval(db, batch, 'test');
  const bothValid = product.status === 'approved' && test.status === 'approved';
  let confirmBlockReason: string | undefined;
  if (batch.status === 'delivered') confirmBlockReason = '批次已交付，只读';
  else if (batch.status === 'draft') confirmBlockReason = '批次尚未提交审批';
  else if (!bothValid) {
    const parts: string[] = [];
    if (product.status !== 'approved') parts.push(`产品侧${approvalReasonText(product)}`);
    if (test.status !== 'approved') parts.push(`测试侧${approvalReasonText(test)}`);
    confirmBlockReason = parts.join('；');
  }
  return { product, test, bothValid, confirmBlockReason };
}

export function approvalReasonText(view: ApprovalView): string {
  if (view.status === 'approved') return '已通过';
  if (view.status === 'rejected') return '已拒绝';
  if (view.status === 'invalidated') return view.reasons[0] ?? '需重新审批';
  return view.reasons[0] ?? '未审批';
}

export function approvalStatusLabel(status: ApprovalView['status']): string {
  return status === 'approved'
    ? '已通过'
    : status === 'rejected'
      ? '已拒绝'
      : status === 'invalidated'
        ? '待重新确认'
        : '待审批';
}

export function approvalStatusTone(status: ApprovalView['status']): 'success' | 'danger' | 'warning' | 'neutral' {
  return status === 'approved' ? 'success' : status === 'rejected' ? 'danger' : status === 'invalidated' ? 'warning' : 'neutral';
}
