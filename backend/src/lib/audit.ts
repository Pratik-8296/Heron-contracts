import { exec, type Db } from '../db/pool.js';
import { actorId, actorLabel, type Actor } from './actor.js';

export type AuditEntity = 'contract' | 'approval_rule' | 'api_key' | 'counterparty' | 'webhook' | 'organisation' | 'user';

export type Changes = Record<string, { from: unknown; to: unknown }>;

export async function audit(
  db: Db,
  actor: Actor,
  entityType: AuditEntity,
  entityId: number,
  action: string,
  changes?: Changes | Record<string, unknown> | null,
): Promise<void> {
  await exec(
    db,
    `INSERT INTO audit_log (org_id, entity_type, entity_id, action, actor_type, actor_id, actor_label, changes)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [
      actor.orgId,
      entityType,
      entityId,
      action,
      actor.type,
      actorId(actor),
      actorLabel(actor),
      changes && Object.keys(changes).length ? JSON.stringify(changes) : null,
    ],
  );
}

/** Field-level diff between two flat records, limited to the given keys. */
export function diff<T extends Record<string, unknown>>(before: T, after: Partial<T>, keys: (keyof T)[]): Changes {
  const out: Changes = {};
  for (const k of keys) {
    if (!(k in after)) continue;
    const a = normalise(before[k]);
    const b = normalise(after[k]);
    if (JSON.stringify(a) !== JSON.stringify(b)) out[k as string] = { from: a, to: b };
  }
  return out;
}

function normalise(v: unknown): unknown {
  if (v === undefined) return null;
  if (typeof v === 'boolean') return v;
  if (v instanceof Date) return v.toISOString();
  return v;
}
