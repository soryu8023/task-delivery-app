import type { Executor } from './db/client.js';
import { newId } from './domain/ids.js';

export interface AuditInput {
  actorId: string | null;
  action: string;
  objectType: string;
  objectId?: string | null;
  result?: 'success' | 'failure';
  before?: unknown;
  after?: unknown;
  requestId: string;
  ip?: string | null;
  at: string;
}

export async function audit(tx: Executor, input: AuditInput): Promise<void> {
  await tx.execute({
    sql: `INSERT INTO audit_logs
      (id, actor_id, action, object_type, object_id, result, before_json, after_json, request_id, ip, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    args: [
      newId('aud'),
      input.actorId,
      input.action,
      input.objectType,
      input.objectId ?? null,
      input.result ?? 'success',
      input.before === undefined ? null : JSON.stringify(input.before),
      input.after === undefined ? null : JSON.stringify(input.after),
      input.requestId,
      input.ip ?? null,
      input.at,
    ],
  });
}
