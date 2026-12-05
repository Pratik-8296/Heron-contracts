import { PassThrough } from 'node:stream';
import { exec, one, pool, query } from '../db/pool.js';
import { userActor, type SessionUser } from '../http/auth.js';
import { buildWhere, LIST_SELECT, type ListFilters } from '../domain/contracts/repo.js';
import type { ListRow } from '../domain/contracts/dto.js';
import { getOrg } from '../domain/orgs.js';
import { todayInTimezone } from '../lib/dates.js';
import { emitToUser } from '../lib/realtime.js';
import { uploadStream } from '../lib/storage.js';

const COLUMNS: [string, (r: ListRow, defNotice: number) => unknown][] = [
  ['id', (r) => r.id],
  ['title', (r) => r.title],
  ['status', (r) => r.status],
  ['category', (r) => r.category],
  ['value', (r) => r.value],
  ['counterparty', (r) => r.counterparty_name],
  ['owner', (r) => r.owner_name],
  ['start_date', (r) => r.start_date],
  ['end_date', (r) => r.end_date],
  ['term_months', (r) => r.term_months],
  ['notice_period_months', (r, d) => r.notice_months ?? d],
  ['notice_deadline', (r) => r.notice_deadline],
  ['auto_renew', (r) => (r.auto_renew === null ? '' : r.auto_renew ? 'yes' : 'no')],
  ['renewal_term_months', (r) => r.renewal_term_months],
  ['signed_date', (r) => r.signed_date],
  ['external_ref', (r) => r.external_ref],
  ['updated_at', (r) => new Date(r.updated_at).toISOString()],
];

export function csvCell(v: unknown): string {
  if (v === null || v === undefined) return '';
  let s = String(v);
  // Neutralise spreadsheet formula injection.
  if (/^[=+\-@\t\r]/.test(s) && typeof v === 'string') s = `'${s}`;
  return /[",\n\r]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

const BATCH = 5000;
/** Byte-order mark so Excel opens the UTF-8 file correctly. */
const BOM = String.fromCharCode(0xfeff);

/** Streams every matching contract (keyset over id) into a CSV object in storage. */
export async function runCsvExport(exportId: number): Promise<void> {
  const exp = await one<{ id: number; org_id: number; user_id: number; filters: any; status: string }>(pool, 'SELECT * FROM exports WHERE id = ?', [exportId]);
  if (!exp || exp.status === 'done') return;
  const user = await one<SessionUser>(pool, 'SELECT id, org_id, email, name, role, timezone FROM users WHERE id = ?', [exp.user_id]);
  if (!user) throw new Error('Export owner no longer exists');
  await exec(pool, "UPDATE exports SET status = 'running' WHERE id = ?", [exportId]);
  emitToUser(user.id, 'export:updated', { id: exportId, status: 'running' });

  const org = await getOrg(pool, exp.org_id);
  const filters = (typeof exp.filters === 'string' ? JSON.parse(exp.filters) : exp.filters) as ListFilters;
  const where = buildWhere(userActor(user), filters, todayInTimezone(org.timezone));
  const key = `orgs/${exp.org_id}/exports/${exportId}-${Date.now()}.csv`;

  const out = new PassThrough();
  const upload = uploadStream(key, out, 'text/csv; charset=utf-8');
  let count = 0;
  try {
    out.write(`${BOM}${COLUMNS.map(([h]) => h).join(',')}\n`);
    let lastId = 0;
    for (;;) {
      const rows = await query<ListRow>(pool, `${LIST_SELECT} WHERE ${where.sql} AND c.id > ? ORDER BY c.id LIMIT ${BATCH}`, [...where.params, lastId]);
      if (!rows.length) break;
      const chunk = rows.map((r) => COLUMNS.map(([, get]) => csvCell(get(r, org.default_notice_months))).join(',')).join('\n') + '\n';
      if (!out.write(chunk)) await new Promise((r) => out.once('drain', r));
      count += rows.length;
      lastId = Number(rows[rows.length - 1]!.id);
      if (count % 50_000 < BATCH) emitToUser(user.id, 'export:updated', { id: exportId, status: 'running', rows: count });
    }
    out.end();
    await upload;
  } catch (err) {
    out.destroy(err as Error);
    await upload.catch(() => undefined);
    await exec(pool, "UPDATE exports SET status = 'failed', error = ?, finished_at = CURRENT_TIMESTAMP(3) WHERE id = ?", [(err as Error).message.slice(0, 900), exportId]);
    emitToUser(user.id, 'export:updated', { id: exportId, status: 'failed' });
    throw err;
  }
  await exec(pool, "UPDATE exports SET status = 'done', storage_key = ?, row_count = ?, finished_at = CURRENT_TIMESTAMP(3) WHERE id = ?", [key, count, exportId]);
  emitToUser(user.id, 'export:updated', { id: exportId, status: 'done', rows: count });
}
