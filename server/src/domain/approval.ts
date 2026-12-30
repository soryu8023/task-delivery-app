import { createHash } from 'node:crypto';
import type { Db, Executor } from '../db/client.js';

export type Side = 'product' | 'test';
export type SideStatus = 'pending' | 'valid' | 'rejected' | 'invalidated';

export function sidePurposes(side: Side): Array<'product' | 'test' | 'shared'> {
  return side === 'product' ? ['product', 'shared'] : ['test', 'shared'];
}

export interface CurrentEvidence {
  itemId: string;
  versionId: string;
  fileId: string;
  versionNo: number;
  sha256: string;
  name: string;
  purpose: 'product' | 'test' | 'shared';
  fileName: string;
  size: number;
  uploadedAt: string;
}

export async function currentEvidence(
  db: Db,
  exec: Executor,
  batchId: string,
  candidateId: string,
): Promise<CurrentEvidence[]> {
  const items = await db.all<Record<string, any>>(
    exec,
    'SELECT * FROM evidence_items WHERE batch_id=? AND candidate_id=?',
    [batchId, candidateId],
  );
  const out: CurrentEvidence[] = [];
  for (const item of items) {
    const v = await db.one<Record<string, any>>(
      exec,
      'SELECT * FROM evidence_versions WHERE item_id=? ORDER BY version_no DESC LIMIT 1',
      [item.id],
    );
    if (!v) continue;
    out.push({
      itemId: item.id,
      versionId: v.id,
      fileId: v.file_id,
      versionNo: v.version_no,
      sha256: v.sha256,
      name: item.name,
      purpose: item.purpose,
      fileName: v.file_name,
      size: v.size,
      uploadedAt: v.uploaded_at,
    });
  }
  return out;
}

export function evidenceForSide(all: CurrentEvidence[], side: Side): CurrentEvidence[] {
  const purposes = sidePurposes(side);
  return all.filter((e) => purposes.includes(e.purpose));
}

export function setHashOf(items: CurrentEvidence[]): string {
  const hashes = [...new Set(items.map((i) => i.sha256))].sort();
  return createHash('sha256').update(hashes.join('\n')).digest('hex');
}

export async function currentSetHash(
  db: Db,
  exec: Executor,
  batchId: string,
  candidateId: string,
  side: Side,
): Promise<string> {
  return setHashOf(evidenceForSide(await currentEvidence(db, exec, batchId, candidateId), side));
}

export interface SideState {
  status: SideStatus;
  approvalId: string | null;
  decision: 'approved' | 'rejected' | null;
  approverId: string | null;
  actedAt: string | null;
  comment: string | null;
  invalidatedAt: string | null;
  invalidatedReason: string | null;
  setHash: string | null;
}

export async function sideStatus(
  db: Db,
  exec: Executor,
  batchId: string,
  candidateId: string,
  side: Side,
): Promise<SideState> {
  const row = await db.one<Record<string, any>>(
    exec,
    `SELECT * FROM approvals WHERE batch_id=? AND candidate_id=? AND side=? ORDER BY created_at DESC, id DESC LIMIT 1`,
    [batchId, candidateId, side],
  );
  if (!row) {
    return {
      status: 'pending',
      approvalId: null,
      decision: null,
      approverId: null,
      actedAt: null,
      comment: null,
      invalidatedAt: null,
      invalidatedReason: null,
      setHash: null,
    };
  }
  let status: SideStatus;
  if (row.decision === 'rejected') status = 'rejected';
  else if (row.status === 'invalidated') status = 'invalidated';
  else {
    const current = await currentSetHash(db, exec, batchId, candidateId, side);
    status = current === row.set_hash ? 'valid' : 'invalidated';
  }
  return {
    status,
    approvalId: row.id,
    decision: row.decision,
    approverId: row.approver_id,
    actedAt: row.created_at,
    comment: row.comment,
    invalidatedAt: row.invalidated_at ?? null,
    invalidatedReason: row.invalidated_reason ?? null,
    setHash: row.set_hash,
  };
}

export async function bothValid(
  db: Db,
  exec: Executor,
  batchId: string,
  candidateId: string,
): Promise<boolean> {
  const product = await sideStatus(db, exec, batchId, candidateId, 'product');
  const test = await sideStatus(db, exec, batchId, candidateId, 'test');
  return product.status === 'valid' && test.status === 'valid';
}

export async function invalidateSideApprovals(
  db: Db,
  exec: Executor,
  batchId: string,
  candidateId: string,
  side: Side,
  reason: string,
  detail: Record<string, unknown>,
  invalidatedAt: string,
  idFactory: (prefix: string) => string,
): Promise<string[]> {
  const rows = await db.all<{ id: string }>(
    exec,
    "SELECT id FROM approvals WHERE batch_id=? AND candidate_id=? AND side=? AND status='valid'",
    [batchId, candidateId, side],
  );
  for (const row of rows) {
    await exec.execute({
      sql: "UPDATE approvals SET status='invalidated', invalidated_at=?, invalidated_reason=? WHERE id=?",
      args: [invalidatedAt, reason, row.id],
    });
    await exec.execute({
      sql: 'INSERT INTO approval_invalidations (id, approval_id, reason, detail_json, invalidated_at) VALUES (?, ?, ?, ?, ?)',
      args: [idFactory('ain'), row.id, reason, JSON.stringify(detail), invalidatedAt],
    });
  }
  return rows.map((r) => r.id);
}
