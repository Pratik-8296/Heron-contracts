import { Router } from 'express';
import { z } from 'zod';
import { exec, one, pool, query } from '../../db/pool.js';
import { listFiltersSchema } from '../../domain/contracts/repo.js';
import { getOrg } from '../../domain/orgs.js';
import { addDays, addMonths, compareDates, startOfMonth, todayInTimezone } from '../../lib/dates.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { enqueue } from '../../lib/queue.js';
import { getObjectStream } from '../../lib/storage.js';
import { actorOf, requireRole, requireUser, userOf } from '../auth.js';
import { idParam, isoDate, parse } from '../validate.js';

export const reportsRouter = Router();
reportsRouter.use(requireUser);

const range = z.object({ from: isoDate.optional(), to: isoDate.optional() });

function checkRange(from: string, to: string) {
  if (compareDates(from, to) > 0) throw badRequest('The start of the range must be before its end.');
}

/** Number and total value of Active contracts by the month their notice deadline falls in. */
reportsRouter.get('/notice-deadlines', requireRole('admin'), async (req, res) => {
  const actor = actorOf(req);
  const org = await getOrg(pool, actor.orgId);
  const q = parse(range, req.query);
  const today = todayInTimezone(org.timezone);
  const from = q.from ?? today;
  const to = q.to ?? addDays(addMonths(startOfMonth(from), 12), -1);
  checkRange(from, to);
  const rows = await query<{ month: string; n: number; total: number | null }>(
    pool,
    `SELECT DATE_FORMAT(notice_deadline, '%Y-%m') AS month, COUNT(*) AS n, SUM(value) AS total
     FROM contracts WHERE org_id = ? AND status = 'active' AND notice_deadline BETWEEN ? AND ?
     GROUP BY month ORDER BY month`,
    [actor.orgId, from, to],
  );
  const byMonth = new Map(rows.map((r) => [r.month, r]));
  const months: { month: string; count: number; total_value: number }[] = [];
  for (let m = startOfMonth(from); compareDates(m, to) <= 0 && months.length < 36; m = addMonths(m, 1)) {
    const key = m.slice(0, 7);
    const r = byMonth.get(key);
    months.push({ month: key, count: Number(r?.n ?? 0), total_value: Number(r?.total ?? 0) });
  }
  res.json({ from, to, months, today });
});

/** Total value of Active contracts by category; with a range, only contracts in force during it. */
reportsRouter.get('/value-by-category', requireRole('admin'), async (req, res) => {
  const actor = actorOf(req);
  const q = parse(range, req.query);
  if (q.from && q.to) checkRange(q.from, q.to);
  const where = ["org_id = ?", "status = 'active'"];
  const params: unknown[] = [actor.orgId];
  if (q.to) where.push('start_date <= ?'), params.push(q.to);
  if (q.from) where.push('end_date >= ?'), params.push(q.from);
  const rows = await query<{ category: string | null; n: number; total: number | null }>(
    pool,
    `SELECT category, COUNT(*) AS n, SUM(value) AS total FROM contracts WHERE ${where.join(' AND ')} GROUP BY category ORDER BY total DESC`,
    params,
  );
  res.json({
    from: q.from ?? null,
    to: q.to ?? null,
    categories: rows.map((r) => ({ category: r.category ?? 'uncategorised', count: Number(r.n), total_value: Number(r.total ?? 0) })),
  });
});

/** Average days from first submission to Ready to sign, for contracts that became Ready to sign in the range. */
reportsRouter.get('/approval-time', requireRole('admin'), async (req, res) => {
  const actor = actorOf(req);
  const org = await getOrg(pool, actor.orgId);
  const q = parse(range, req.query);
  const today = todayInTimezone(org.timezone);
  const to = q.to ?? today;
  const from = q.from ?? addDays(addMonths(to, -12), 1);
  checkRange(from, to);
  const params = [actor.orgId, `${from} 00:00:00`, `${addDays(to, 1)} 00:00:00`];
  const where = 'org_id = ? AND first_submitted_at IS NOT NULL AND ready_to_sign_at >= ? AND ready_to_sign_at < ?';
  const days = 'TIMESTAMPDIFF(SECOND, first_submitted_at, ready_to_sign_at) / 86400';
  const [overall, monthly] = await Promise.all([
    one<{ n: number; avg_days: number | null; min_days: number | null; max_days: number | null }>(
      pool,
      `SELECT COUNT(*) AS n, AVG(${days}) AS avg_days, MIN(${days}) AS min_days, MAX(${days}) AS max_days FROM contracts WHERE ${where}`,
      params,
    ),
    query<{ month: string; n: number; avg_days: number }>(
      pool,
      `SELECT DATE_FORMAT(ready_to_sign_at, '%Y-%m') AS month, COUNT(*) AS n, AVG(${days}) AS avg_days FROM contracts WHERE ${where} GROUP BY month ORDER BY month`,
      params,
    ),
  ]);
  const round1 = (n: unknown) => (n === null || n === undefined ? null : Math.round(Number(n) * 10) / 10);
  res.json({
    from,
    to,
    count: Number(overall?.n ?? 0),
    average_days: round1(overall?.avg_days),
    min_days: round1(overall?.min_days),
    max_days: round1(overall?.max_days),
    months: monthly.map((m) => ({ month: m.month, count: Number(m.n), average_days: round1(m.avg_days) })),
  });
});

// --- CSV exports (any role; exports respect what the user can see) ----------------

reportsRouter.post('/exports', async (req, res) => {
  const actor = actorOf(req);
  const user = userOf(req);
  const filters = parse(listFiltersSchema, req.body?.filters ?? {});
  const recent = await one<{ n: number }>(pool, "SELECT COUNT(*) AS n FROM exports WHERE user_id = ? AND status IN ('queued','running')", [user.id]);
  if (Number(recent?.n) >= 3) throw badRequest('You already have exports in progress. Wait for them to finish.');
  const r = await exec(pool, 'INSERT INTO exports (org_id, user_id, filters) VALUES (?, ?, ?)', [actor.orgId, user.id, JSON.stringify(filters)]);
  await enqueue('export', 'csv', { exportId: r.insertId }, { attempts: 2 });
  res.status(202).json({ id: r.insertId });
});

reportsRouter.get('/exports', async (req, res) => {
  const user = userOf(req);
  const rows = await query(pool, 'SELECT id, filters, status, row_count, error, created_at, finished_at FROM exports WHERE user_id = ? ORDER BY id DESC LIMIT 20', [user.id]);
  res.json({ exports: rows });
});

reportsRouter.get('/exports/:id/download', async (req, res) => {
  const user = userOf(req);
  const row = await one<{ storage_key: string | null; status: string; created_at: Date }>(pool, 'SELECT storage_key, status, created_at FROM exports WHERE id = ? AND user_id = ?', [idParam(req), user.id]);
  if (!row) throw notFound('Export');
  if (row.status !== 'done' || !row.storage_key) throw badRequest('This export is not ready yet.');
  const obj = await getObjectStream(row.storage_key);
  res.setHeader('Content-Type', 'text/csv; charset=utf-8');
  res.setHeader('Content-Disposition', `attachment; filename="contracts-export-${req.params.id}.csv"`);
  if (obj.length) res.setHeader('Content-Length', String(obj.length));
  obj.body.pipe(res);
});
