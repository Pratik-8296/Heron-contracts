import { randomBytes } from 'node:crypto';
import { Router } from 'express';
import { z } from 'zod';
import { config } from '../../config.js';
import { exec, one, pool, query, tx } from '../../db/pool.js';
import { runDailyCheckForOrg } from '../../domain/dailyCheck.js';
import { WEBHOOK_EVENTS } from '../../domain/types.js';
import { assertSafeWebhookUrl, enqueueDelivery } from '../../domain/webhooks.js';
import { audit, diff } from '../../lib/audit.js';
import { randomToken, sha256 } from '../../lib/crypto.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { emitToOrg } from '../../lib/realtime.js';
import { actorOf, requireRole, requireUser } from '../auth.js';
import { idParam, isoDate, pageSchema, parse } from '../validate.js';

export const adminRouter = Router();
adminRouter.use(requireUser, requireRole('admin'));

// --- API keys -----------------------------------------------------------------

adminRouter.get('/api-keys', async (req, res) => {
  const keys = await query(
    pool,
    `SELECT k.id, k.name, k.key_prefix, k.access, k.rate_limit_per_minute, k.created_at, k.last_used_at, k.revoked_at, u.name AS created_by_name
     FROM api_keys k JOIN users u ON u.id = k.created_by WHERE k.org_id = ? ORDER BY k.revoked_at IS NULL DESC, k.id DESC`,
    [actorOf(req).orgId],
  );
  res.json({ api_keys: keys, default_rate_limit_per_minute: config.API_RATE_LIMIT_PER_MINUTE });
});

adminRouter.post('/api-keys', async (req, res) => {
  const actor = actorOf(req);
  const body = parse(
    z.object({
      name: z.string().trim().min(1).max(200),
      access: z.enum(['read', 'read_write']),
      rate_limit_per_minute: z.number().int().min(1).max(10_000).optional(),
    }),
    req.body,
  );
  const prefix = `hk_${randomBytes(4).toString('hex')}`;
  const secret = `${prefix}_${randomToken(24)}`;
  const limit = body.rate_limit_per_minute ?? config.API_RATE_LIMIT_PER_MINUTE;
  const id = await tx(async (conn) => {
    const r = await exec(conn, 'INSERT INTO api_keys (org_id, name, key_prefix, key_hash, access, rate_limit_per_minute, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)', [
      actor.orgId,
      body.name,
      prefix,
      sha256(secret),
      body.access,
      limit,
      actor.type === 'user' ? actor.id : null,
    ]);
    await audit(conn, actor, 'api_key', r.insertId, 'api_key.created', { name: body.name, access: body.access, prefix, rate_limit_per_minute: limit });
    return r.insertId;
  });
  // The secret is shown once and never stored in plain text.
  res.status(201).json({ id, key: secret, prefix });
});

adminRouter.post('/api-keys/:id/revoke', async (req, res) => {
  const actor = actorOf(req);
  const id = idParam(req);
  await tx(async (conn) => {
    const k = await one<any>(conn, 'SELECT * FROM api_keys WHERE id = ? AND org_id = ? FOR UPDATE', [id, actor.orgId]);
    if (!k) throw notFound('API key');
    if (k.revoked_at) return;
    await exec(conn, 'UPDATE api_keys SET revoked_at = CURRENT_TIMESTAMP(3), revoked_by = ? WHERE id = ?', [actor.type === 'user' ? actor.id : null, id]);
    await audit(conn, actor, 'api_key', id, 'api_key.revoked', { name: k.name, prefix: k.key_prefix });
  });
  res.json({ ok: true });
});

// --- webhooks -------------------------------------------------------------------

const webhookInput = z.object({
  url: z.string().trim().url().max(1000),
  description: z.string().trim().max(255).nullish(),
  events: z.array(z.enum(WEBHOOK_EVENTS)).min(1),
  enabled: z.boolean().default(true),
});

adminRouter.get('/webhooks', async (req, res) => {
  const rows = await query(
    pool,
    `SELECT w.id, w.url, w.description, w.events, w.enabled, w.created_at, w.secret,
       (SELECT COUNT(*) FROM webhook_deliveries d WHERE d.webhook_id = w.id AND d.status = 'failed') AS failed_count,
       (SELECT MAX(d.created_at) FROM webhook_deliveries d WHERE d.webhook_id = w.id) AS last_delivery_at
     FROM webhooks w WHERE w.org_id = ? AND w.deleted_at IS NULL ORDER BY w.id`,
    [actorOf(req).orgId],
  );
  res.json({
    webhooks: rows.map((w: any) => ({ ...w, enabled: !!w.enabled, failed_count: Number(w.failed_count), secret_hint: `${w.secret.slice(0, 10)}…`, secret: undefined })),
    events: WEBHOOK_EVENTS,
  });
});

adminRouter.post('/webhooks', async (req, res) => {
  const actor = actorOf(req);
  const body = parse(webhookInput, req.body);
  await assertSafeWebhookUrl(body.url).catch((e) => {
    throw badRequest(e.message);
  });
  const secret = `whsec_${randomToken(24)}`;
  const id = await tx(async (conn) => {
    const r = await exec(conn, 'INSERT INTO webhooks (org_id, url, description, secret, events, enabled, created_by) VALUES (?, ?, ?, ?, ?, ?, ?)', [
      actor.orgId,
      body.url,
      body.description ?? null,
      secret,
      JSON.stringify(body.events),
      body.enabled ? 1 : 0,
      actor.type === 'user' ? actor.id : 0,
    ]);
    await audit(conn, actor, 'webhook', r.insertId, 'webhook.created', { url: body.url, events: body.events });
    return r.insertId;
  });
  res.status(201).json({ id, secret });
});

adminRouter.put('/webhooks/:id', async (req, res) => {
  const actor = actorOf(req);
  const id = idParam(req);
  const body = parse(webhookInput, req.body);
  await assertSafeWebhookUrl(body.url).catch((e) => {
    throw badRequest(e.message);
  });
  await tx(async (conn) => {
    const before = await one<any>(conn, 'SELECT * FROM webhooks WHERE id = ? AND org_id = ? AND deleted_at IS NULL FOR UPDATE', [id, actor.orgId]);
    if (!before) throw notFound('Webhook');
    await exec(conn, 'UPDATE webhooks SET url = ?, description = ?, events = ?, enabled = ? WHERE id = ?', [body.url, body.description ?? null, JSON.stringify(body.events), body.enabled ? 1 : 0, id]);
    const b = { url: before.url, description: before.description, events: typeof before.events === 'string' ? JSON.parse(before.events) : before.events, enabled: !!before.enabled };
    await audit(conn, actor, 'webhook', id, 'webhook.updated', diff(b, body, ['url', 'description', 'events', 'enabled']));
  });
  res.json({ ok: true });
});

adminRouter.delete('/webhooks/:id', async (req, res) => {
  const actor = actorOf(req);
  const id = idParam(req);
  const r = await exec(pool, 'UPDATE webhooks SET deleted_at = CURRENT_TIMESTAMP(3), enabled = 0 WHERE id = ? AND org_id = ? AND deleted_at IS NULL', [id, actor.orgId]);
  if (!r.affectedRows) throw notFound('Webhook');
  await audit(pool, actor, 'webhook', id, 'webhook.deleted');
  res.json({ ok: true });
});

adminRouter.post('/webhooks/:id/test', async (req, res) => {
  const actor = actorOf(req);
  const id = idParam(req);
  const hook = await one<any>(pool, 'SELECT id FROM webhooks WHERE id = ? AND org_id = ? AND deleted_at IS NULL', [id, actor.orgId]);
  if (!hook) throw notFound('Webhook');
  const payload = { id: `test-${Date.now()}`, type: 'webhook.test', created_at: new Date().toISOString(), organisation_id: actor.orgId, data: { message: 'Test delivery from Heron Contracts' } };
  const r = await exec(pool, 'INSERT INTO webhook_deliveries (org_id, webhook_id, event_id, event, payload) VALUES (?, ?, UUID(), ?, ?)', [actor.orgId, id, 'webhook.test', JSON.stringify(payload)]);
  await enqueueDelivery(r.insertId);
  res.json({ ok: true, delivery_id: r.insertId });
});

adminRouter.get('/webhooks/:id/deliveries', async (req, res) => {
  const actor = actorOf(req);
  const { page, page_size } = parse(pageSchema, req.query);
  const rows = await query(
    pool,
    `SELECT id, event_id, event, status, attempts, response_status, last_error, created_at, last_attempt_at, payload
     FROM webhook_deliveries WHERE webhook_id = ? AND org_id = ? ORDER BY id DESC LIMIT ? OFFSET ?`,
    [idParam(req), actor.orgId, page_size, (page - 1) * page_size],
  );
  res.json({ deliveries: rows });
});

adminRouter.post('/webhook-deliveries/:id/redeliver', async (req, res) => {
  const actor = actorOf(req);
  const id = idParam(req);
  const d = await one<any>(pool, 'SELECT id FROM webhook_deliveries WHERE id = ? AND org_id = ?', [id, actor.orgId]);
  if (!d) throw notFound('Delivery');
  await exec(pool, "UPDATE webhook_deliveries SET status = 'pending', last_error = NULL WHERE id = ?", [id]);
  await enqueueDelivery(id);
  res.json({ ok: true });
});

// --- audit history ----------------------------------------------------------------

adminRouter.get('/audit', async (req, res) => {
  const actor = actorOf(req);
  const q = parse(
    pageSchema.extend({
      entity_type: z.enum(['contract', 'approval_rule', 'api_key', 'counterparty', 'webhook', 'organisation', 'user']).optional(),
      entity_id: z.coerce.number().int().positive().optional(),
      actor_type: z.enum(['user', 'api_key', 'system']).optional(),
      action: z.string().max(60).optional(),
      before_id: z.coerce.number().int().positive().optional(),
    }),
    req.query,
  );
  const where = ['org_id = ?'];
  const params: unknown[] = [actor.orgId];
  if (q.entity_type) where.push('entity_type = ?'), params.push(q.entity_type);
  if (q.entity_id) where.push('entity_id = ?'), params.push(q.entity_id);
  if (q.actor_type) where.push('actor_type = ?'), params.push(q.actor_type);
  if (q.action) where.push('action LIKE ?'), params.push(`${q.action.replace(/[%_\\]/g, '\\$&')}%`);
  if (q.before_id) where.push('id < ?'), params.push(q.before_id);
  const rows = await query(pool, `SELECT * FROM audit_log WHERE ${where.join(' AND ')} ORDER BY id DESC LIMIT ?`, [...params, q.page_size]);
  res.json({ events: rows, next_before_id: rows.length === q.page_size ? (rows[rows.length - 1] as any).id : null });
});

// --- daily check (manual run) ------------------------------------------------------

adminRouter.post('/daily-check', async (req, res) => {
  const actor = actorOf(req);
  const { date } = parse(z.object({ date: isoDate }), req.body);
  const stats = await runDailyCheckForOrg(actor.orgId, date, actor.type === 'user' ? `manual:${actor.email}` : 'manual');
  emitToOrg(actor.orgId, 'contracts:bulk_changed', { reason: 'daily-check' });
  res.json({ stats });
});

adminRouter.get('/daily-check/runs', async (req, res) => {
  const rows = await query(pool, 'SELECT * FROM daily_check_runs WHERE org_id = ? ORDER BY id DESC LIMIT 20', [actorOf(req).orgId]);
  res.json({ runs: rows });
});

