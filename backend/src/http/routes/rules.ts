import { Router } from 'express';
import { z } from 'zod';
import { exec, one, pool, query, tx } from '../../db/pool.js';
import { conditionSchema, ruleInputSchema, ruleToSql, rowToRule, type RuleInput } from '../../domain/rules.js';
import { STATUSES } from '../../domain/types.js';
import { audit, diff } from '../../lib/audit.js';
import { badRequest, notFound, staleVersion } from '../../lib/errors.js';
import { actorOf, requireRole, requireUser } from '../auth.js';
import { idParam, parse } from '../validate.js';

export const rulesRouter = Router();
rulesRouter.use(requireUser, requireRole('admin'));

function toColumns(r: RuleInput) {
  const approval = r.outcome_type === 'require_approval';
  return {
    name: r.name,
    enabled: r.enabled ? 1 : 0,
    combinator: r.combinator,
    conditions: JSON.stringify(r.conditions),
    outcome_type: r.outcome_type,
    required_approvals: approval ? r.required_approvals : null,
    approver_group: approval ? r.approver_group : null,
    approver_user_ids: approval && r.approver_group === 'users' ? JSON.stringify(r.approver_user_ids) : null,
    priority: approval ? r.priority : null,
    reject_reason: approval ? null : r.reject_reason,
  };
}

async function assertApproversInOrg(orgId: number, r: RuleInput) {
  if (r.outcome_type !== 'require_approval' || r.approver_group !== 'users') return;
  const ids = r.approver_user_ids ?? [];
  const found = await query<{ id: number }>(pool, "SELECT id FROM users WHERE org_id = ? AND id IN (?) AND role IN ('reviewer','admin')", [orgId, ids]);
  if (found.length !== new Set(ids).size) throw badRequest('Named approvers must be Legal reviewers or Admins in your organisation.');
}

async function assertCounterpartiesInOrg(orgId: number, r: RuleInput) {
  const ids = r.conditions
    .filter((c) => c.field === 'counterparty_id')
    .flatMap((c) => (Array.isArray(c.value) ? c.value : [c.value])) as number[];
  if (!ids.length) return;
  const found = await query(pool, 'SELECT id FROM counterparties WHERE org_id = ? AND id IN (?)', [orgId, ids]);
  if (found.length !== new Set(ids).size) throw badRequest('Conditions refer to a counterparty outside your organisation.');
}

const snapshot = (row: any) => {
  const r = rowToRule(row);
  const { id: _id, position: _p, ...rest } = r;
  return rest as Record<string, unknown>;
};

rulesRouter.get('/', async (req, res) => {
  const rows = await query(
    pool,
    `SELECT r.*, (SELECT COUNT(*) FROM contracts c WHERE c.decided_rule_id = r.id) AS decided_count
     FROM approval_rules r WHERE r.org_id = ? AND r.deleted_at IS NULL ORDER BY r.position, r.id`,
    [actorOf(req).orgId],
  );
  res.json({ rules: rows.map((r: any) => ({ ...rowToRule(r), version: r.version, decided_count: Number(r.decided_count), updated_at: r.updated_at })) });
});

rulesRouter.post('/', async (req, res) => {
  const actor = actorOf(req);
  const input = parse(ruleInputSchema, req.body);
  await assertApproversInOrg(actor.orgId, input);
  await assertCounterpartiesInOrg(actor.orgId, input);
  const id = await tx(async (conn) => {
    const pos = await one<{ p: number }>(conn, 'SELECT COALESCE(MAX(position), 0) + 1 AS p FROM approval_rules WHERE org_id = ? AND deleted_at IS NULL FOR UPDATE', [actor.orgId]);
    const cols = { ...toColumns(input), org_id: actor.orgId, position: pos!.p };
    const r = await exec(conn, `INSERT INTO approval_rules (${Object.keys(cols).join(', ')}) VALUES (${Object.keys(cols).map(() => '?').join(', ')})`, Object.values(cols));
    await audit(conn, actor, 'approval_rule', r.insertId, 'rule.created', { ...input, position: pos!.p });
    return r.insertId;
  });
  res.status(201).json({ id });
});

rulesRouter.put('/:id', async (req, res) => {
  const actor = actorOf(req);
  const id = idParam(req);
  const { version, ...rest } = parse(z.object({ version: z.number().int() }).passthrough(), req.body);
  const input = parse(ruleInputSchema, rest);
  await assertApproversInOrg(actor.orgId, input);
  await assertCounterpartiesInOrg(actor.orgId, input);
  await tx(async (conn) => {
    const before = await one<any>(conn, 'SELECT * FROM approval_rules WHERE id = ? AND org_id = ? AND deleted_at IS NULL FOR UPDATE', [id, actor.orgId]);
    if (!before) throw notFound('Rule');
    if (before.version !== version) throw staleVersion({ currentVersion: before.version });
    const cols = toColumns(input);
    await exec(conn, `UPDATE approval_rules SET ${Object.keys(cols).map((k) => `${k} = ?`).join(', ')}, version = version + 1 WHERE id = ?`, [...Object.values(cols), id]);
    const after = { ...snapshot(before), ...input };
    const changes = diff(snapshot(before), after, Object.keys(after));
    if (Object.keys(changes).length) await audit(conn, actor, 'approval_rule', id, 'rule.updated', changes);
  });
  res.json({ ok: true });
});

rulesRouter.patch('/:id/enabled', async (req, res) => {
  const actor = actorOf(req);
  const id = idParam(req);
  const { enabled } = parse(z.object({ enabled: z.boolean() }), req.body);
  await tx(async (conn) => {
    const before = await one<any>(conn, 'SELECT enabled FROM approval_rules WHERE id = ? AND org_id = ? AND deleted_at IS NULL FOR UPDATE', [id, actor.orgId]);
    if (!before) throw notFound('Rule');
    if (!!before.enabled === enabled) return;
    await exec(conn, 'UPDATE approval_rules SET enabled = ?, version = version + 1 WHERE id = ?', [enabled ? 1 : 0, id]);
    await audit(conn, actor, 'approval_rule', id, enabled ? 'rule.enabled' : 'rule.disabled', { enabled: { from: !enabled, to: enabled } });
  });
  res.json({ ok: true });
});

rulesRouter.post('/reorder', async (req, res) => {
  const actor = actorOf(req);
  const { ids } = parse(z.object({ ids: z.array(z.number().int().positive()).min(1).max(500) }), req.body);
  await tx(async (conn) => {
    const rows = await query<{ id: number; position: number }>(conn, 'SELECT id, position FROM approval_rules WHERE org_id = ? AND deleted_at IS NULL ORDER BY position, id FOR UPDATE', [actor.orgId]);
    if (rows.length !== ids.length || !rows.every((r) => ids.includes(r.id))) throw badRequest('The list of rules changed. Reload and try again.');
    const before = rows.map((r) => r.id);
    for (let i = 0; i < ids.length; i++) {
      await exec(conn, 'UPDATE approval_rules SET position = ?, version = version + 1 WHERE id = ?', [i + 1, ids[i]]);
    }
    for (const id of ids) {
      const from = before.indexOf(id) + 1;
      const to = ids.indexOf(id) + 1;
      if (from !== to) await audit(conn, actor, 'approval_rule', id, 'rule.moved', { position: { from, to } });
    }
  });
  res.json({ ok: true });
});

rulesRouter.delete('/:id', async (req, res) => {
  const actor = actorOf(req);
  const id = idParam(req);
  await tx(async (conn) => {
    const before = await one<any>(conn, 'SELECT * FROM approval_rules WHERE id = ? AND org_id = ? AND deleted_at IS NULL FOR UPDATE', [id, actor.orgId]);
    if (!before) throw notFound('Rule');
    // Soft delete, so contracts can still show which rule decided their approvals.
    await exec(conn, 'UPDATE approval_rules SET deleted_at = CURRENT_TIMESTAMP(3), enabled = 0 WHERE id = ?', [id]);
    await audit(conn, actor, 'approval_rule', id, 'rule.deleted', { name: before.name });
  });
  res.json({ ok: true });
});

/** Which existing contracts would a (draft) rule's conditions match? */
rulesRouter.post('/preview', async (req, res) => {
  const actor = actorOf(req);
  const body = parse(
    z.object({
      combinator: z.enum(['and', 'or']).default('and'),
      conditions: z.array(conditionSchema).max(20),
      statuses: z.array(z.enum(STATUSES)).optional(),
    }),
    req.body,
  );
  const where = ruleToSql({ combinator: body.combinator, conditions: body.conditions });
  const statusSql = body.statuses?.length ? ' AND c.status IN (?)' : '';
  const params = [actor.orgId, ...(body.statuses?.length ? [body.statuses] : []), ...where.params];
  const base = `FROM contracts c WHERE c.org_id = ?${statusSql} AND ${where.sql}`;
  const [count, sample, byStatus] = await Promise.all([
    one<{ n: number }>(pool, `SELECT COUNT(*) AS n ${base}`, params),
    query(pool, `SELECT c.id, c.title, c.status, c.value, c.category, c.term_months, c.auto_renew, cp.name AS counterparty_name ${base.replace('FROM contracts c', 'FROM contracts c LEFT JOIN counterparties cp ON cp.id = c.counterparty_id')} ORDER BY c.id DESC LIMIT 20`, params),
    query(pool, `SELECT c.status, COUNT(*) AS n ${base} GROUP BY c.status`, params),
  ]);
  res.json({ total: Number(count?.n ?? 0), sample, by_status: byStatus.map((r: any) => ({ status: r.status, count: Number(r.n) })) });
});
