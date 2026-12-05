import { one, query, type Db } from '../../db/pool.js';
import { addDays } from '../../lib/dates.js';
import { forbidden, notFound } from '../../lib/errors.js';
import type { Actor } from '../../lib/actor.js';
import { STATUSES, type ContractRow, type ContractStatus } from '../types.js';
import type { ListRow } from './dto.js';
import { z } from 'zod';

const VISIBLE_TASK_STATUSES = "('pending','approved','rejected','negotiation')";

/** SQL restricting contracts to those the actor may see. Always includes the org. */
export function visibilityClause(actor: Actor): { sql: string; params: unknown[] } {
  if (actor.type === 'user' && actor.role === 'owner') {
    return { sql: 'c.org_id = ? AND c.owner_id = ?', params: [actor.orgId, actor.id] };
  }
  if (actor.type === 'user' && actor.role === 'reviewer') {
    return {
      sql: `c.org_id = ? AND EXISTS (SELECT 1 FROM approval_tasks vt WHERE vt.contract_id = c.id AND vt.user_id = ? AND vt.status IN ${VISIBLE_TASK_STATUSES})`,
      params: [actor.orgId, actor.id],
    };
  }
  return { sql: 'c.org_id = ?', params: [actor.orgId] };
}

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);
const csv = <T extends z.ZodTypeAny>(item: T) =>
  z
    .union([z.string(), z.array(z.string())])
    .transform((v) => (Array.isArray(v) ? v : v.split(',')).map((s) => s.trim()).filter(Boolean))
    .pipe(z.array(item));

export const listFiltersSchema = z.object({
  status: csv(z.enum(STATUSES)).optional(),
  owner: z.coerce.number().int().positive().optional(),
  reviewer: z.coerce.number().int().positive().optional(),
  counterparty: z.coerce.number().int().positive().optional(),
  deadline_from: isoDate.optional(),
  deadline_to: isoDate.optional(),
  deadline_soon: z
    .union([z.literal('true'), z.literal('false'), z.boolean()])
    .transform((v) => v === true || v === 'true')
    .optional(),
  waiting_for_me: z
    .union([z.literal('true'), z.literal('false'), z.boolean()])
    .transform((v) => v === true || v === 'true')
    .optional(),
  processing: z.enum(['pending', 'processing', 'done', 'failed']).optional(),
  category: z.string().optional(),
  q: z.string().trim().max(200).optional(),
});
export type ListFilters = z.infer<typeof listFiltersSchema>;

export const SORT_COLUMNS = {
  updated_at: 'c.updated_at',
  created_at: 'c.id',
  title: 'c.title',
  value: 'c.value',
  start_date: 'c.start_date',
  end_date: 'c.end_date',
  notice_deadline: 'c.notice_deadline',
  status: 'c.status',
} as const;
export type SortKey = keyof typeof SORT_COLUMNS;

export function buildWhere(actor: Actor, f: ListFilters, today: string): { sql: string; params: unknown[] } {
  const vis = visibilityClause(actor);
  const parts = [vis.sql];
  const params = [...vis.params];
  if (f.status?.length) {
    parts.push('c.status IN (?)');
    params.push(f.status);
  }
  if (f.owner) {
    parts.push('c.owner_id = ?');
    params.push(f.owner);
  }
  if (f.counterparty) {
    parts.push('c.counterparty_id = ?');
    params.push(f.counterparty);
  }
  if (f.reviewer) {
    parts.push(
      `EXISTS (SELECT 1 FROM approval_tasks rt WHERE rt.contract_id = c.id AND rt.user_id = ? AND rt.status IN ${VISIBLE_TASK_STATUSES})`,
    );
    params.push(f.reviewer);
  }
  if (f.waiting_for_me && actor.type === 'user') {
    parts.push(
      "EXISTS (SELECT 1 FROM approval_tasks wt WHERE wt.contract_id = c.id AND wt.user_id = ? AND wt.status = 'pending')",
    );
    params.push(actor.id);
  }
  if (f.deadline_from) {
    parts.push('c.notice_deadline >= ?');
    params.push(f.deadline_from);
  }
  if (f.deadline_to) {
    parts.push('c.notice_deadline <= ?');
    params.push(f.deadline_to);
  }
  if (f.deadline_soon) {
    parts.push("c.status = 'active' AND c.notice_deadline BETWEEN ? AND ?");
    params.push(today, addDays(today, 30));
  }
  if (f.processing) {
    parts.push('c.processing_status = ?');
    params.push(f.processing);
  }
  if (f.category) {
    parts.push('c.category = ?');
    params.push(f.category);
  }
  if (f.q) {
    parts.push('(c.title LIKE ? OR c.external_ref = ?)');
    params.push(`%${f.q.replace(/[%_\\]/g, '\\$&')}%`, f.q);
  }
  return { sql: parts.join(' AND '), params };
}

export const LIST_SELECT = `
  SELECT c.*, u.name AS owner_name, u.email AS owner_email, cp.name AS counterparty_name, r.priority AS review_priority
  FROM contracts c
  JOIN users u ON u.id = c.owner_id
  LEFT JOIN counterparties cp ON cp.id = c.counterparty_id
  LEFT JOIN contract_reviews r ON r.id = c.current_review_id AND r.status = 'open'`;

export async function listContracts(
  db: Db,
  actor: Actor,
  filters: ListFilters,
  opts: { sort: SortKey; dir: 'asc' | 'desc'; page: number; pageSize: number; today: string },
): Promise<{ rows: ListRow[]; total: number }> {
  const where = buildWhere(actor, filters, opts.today);
  const col = SORT_COLUMNS[opts.sort];
  const dir = opts.dir === 'asc' ? 'ASC' : 'DESC';
  const offset = (opts.page - 1) * opts.pageSize;
  const [rows, countRow] = await Promise.all([
    query<ListRow>(
      db,
      `${LIST_SELECT} WHERE ${where.sql} ORDER BY ${col} ${dir}, c.id ${dir} LIMIT ? OFFSET ?`,
      [...where.params, opts.pageSize, offset],
    ),
    one<{ n: number }>(db, `SELECT COUNT(*) AS n FROM contracts c WHERE ${where.sql}`, where.params),
  ]);
  return { rows, total: Number(countRow?.n ?? 0) };
}

export async function lockContract(db: Db, orgId: number, id: number): Promise<ContractRow> {
  const row = await one<ContractRow>(db, 'SELECT * FROM contracts WHERE id = ? AND org_id = ? FOR UPDATE', [id, orgId]);
  if (!row) throw notFound('Contract');
  return row;
}

export async function loadContractView(db: Db, orgId: number, id: number): Promise<ListRow & { owner_email: string }> {
  const row = await one<ListRow & { owner_email: string }>(db, `${LIST_SELECT} WHERE c.id = ? AND c.org_id = ?`, [id, orgId]);
  if (!row) throw notFound('Contract');
  return row;
}

export async function canView(db: Db, actor: Actor, contract: Pick<ContractRow, 'id' | 'org_id' | 'owner_id'>): Promise<boolean> {
  if (contract.org_id !== actor.orgId) return false;
  if (actor.type !== 'user' || actor.role === 'admin') return true;
  if (actor.role === 'owner') return contract.owner_id === actor.id;
  const t = await one(
    db,
    `SELECT 1 AS ok FROM approval_tasks WHERE contract_id = ? AND user_id = ? AND status IN ${VISIBLE_TASK_STATUSES} LIMIT 1`,
    [contract.id, actor.id],
  );
  return !!t;
}

/** Loads a contract the actor may view, or 404s (never reveals existence to others). */
export async function viewableContract(db: Db, actor: Actor, id: number) {
  const row = await loadContractView(db, actor.orgId, id);
  if (!(await canView(db, actor, row))) throw notFound('Contract');
  return row;
}

/** Owners act on their own contracts; Admins on every contract in the org. */
export function assertCanManage(actor: Actor, contract: Pick<ContractRow, 'owner_id'>): void {
  if (actor.type === 'user' && (actor.role === 'admin' || (actor.role === 'owner' && contract.owner_id === actor.id))) return;
  throw forbidden('Only the contract owner or an Admin can do this.');
}

export type { ContractStatus };
