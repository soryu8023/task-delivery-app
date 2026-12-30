import type { BatchPhase, DeliveryBatch } from './types';

export const BATCH_PHASE_LABEL: Record<BatchPhase, string> = {
  draft: '草稿',
  approving: '审批中',
  pending_confirmation: '待确认交付',
  delivered: '已交付',
  cancelled: '已取消',
};

/**
 * 统一批次阶段：服务端五态优先；mock/旧 DTO 只有 draft/pending/delivered，
 * 其中 pending 再按审批是否双方有效细分为审批中/待确认交付。
 */
export function batchPhase(batch: DeliveryBatch, bothApprovalsValid: boolean): BatchPhase {
  if (batch.serverStatus) return batch.serverStatus;
  if (batch.status === 'delivered') return 'delivered';
  if (batch.status === 'draft') return 'draft';
  return bothApprovalsValid ? 'pending_confirmation' : 'approving';
}

export function isBatchReadOnly(phase: BatchPhase): boolean {
  return phase === 'delivered' || phase === 'cancelled';
}

export function batchPhaseTone(phase: BatchPhase): 'primary' | 'success' | 'neutral' | 'warning' {
  if (phase === 'delivered') return 'success';
  if (phase === 'approving') return 'primary';
  if (phase === 'pending_confirmation') return 'warning';
  return 'neutral';
}
