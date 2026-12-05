import bcrypt from 'bcryptjs';
import { Router } from 'express';
import { z } from 'zod';
import { exec, one, pool, query, tx } from '../../db/pool.js';
import { ROLES } from '../../domain/types.js';
import { getOrg } from '../../domain/orgs.js';
import { audit, diff } from '../../lib/audit.js';
import { isValidTimezone } from '../../lib/dates.js';
import { badRequest, conflict, HttpError, notFound, staleVersion } from '../../lib/errors.js';
import { emitToOrg } from '../../lib/realtime.js';
import {
  actorOf,
  createSession,
  destroySession,
  requireRole,
  requireUser,
  SESSION_COOKIE,
  setSessionCookie,
  userOf,
} from '../auth.js';
import { hitRateLimit } from '../rateLimit.js';
import { idParam, parse } from '../validate.js';

export const accountRouter = Router();

const timezone = z.string().refine(isValidTimezone, 'Unknown timezone');
const DUMMY_HASH = bcrypt.hashSync('not-a-real-password', 10);

// --- sign-in ---------------------------------------------------------------

accountRouter.post('/auth/login', async (req, res) => {
  const body = parse(z.object({ email: z.string().trim().toLowerCase().email(), password: z.string().min(1).max(200) }), req.body);
  // Slow down password guessing, per address and per client.
  const ip = req.ip ?? 'unknown';
  const [byEmail, byIp] = await Promise.all([hitRateLimit(`login:e:${body.email}`, 10, 300), hitRateLimit(`login:i:${ip}`, 50, 300)]);
  if (!byEmail.allowed || !byIp.allowed) throw new HttpError(429, 'rate_limited', 'Too many sign-in attempts. Try again in a few minutes.');

  const user = await one<{ id: number; password_hash: string; active: number }>(pool, 'SELECT id, password_hash, active FROM users WHERE email = ?', [body.email]);
  // Compare against a dummy hash when the user is unknown, so timing doesn't reveal which emails exist.
  const ok = await bcrypt.compare(body.password, user?.password_hash ?? DUMMY_HASH);
  if (!user || !ok || !user.active) throw new HttpError(401, 'invalid_credentials', 'That email and password do not match.');
  const token = await createSession(user.id);
  setSessionCookie(res, token);
  res.json({ ok: true });
});

accountRouter.post('/auth/logout', requireUser, async (req, res) => {
  if (req.sessionToken) await destroySession(req.sessionToken);
  res.clearCookie(SESSION_COOKIE, { path: '/' });
  res.json({ ok: true });
});

accountRouter.get('/me', requireUser, async (req, res) => {
  const u = userOf(req);
  const org = await getOrg(pool, u.org_id);
  res.json({ user: u, organisation: org });
});

accountRouter.patch('/me', requireUser, async (req, res) => {
  const u = userOf(req);
  const body = parse(
    z.object({
      name: z.string().trim().min(1).max(200).optional(),
      timezone: timezone.optional(),
      current_password: z.string().optional(),
      new_password: z.string().min(10).max(200).optional(),
    }),
    req.body,
  );
  const set: Record<string, unknown> = {};
  if (body.name) set.name = body.name;
  if (body.timezone) set.timezone = body.timezone;
  if (body.new_password) {
    const row = await one<{ password_hash: string }>(pool, 'SELECT password_hash FROM users WHERE id = ?', [u.id]);
    if (!body.current_password || !(await bcrypt.compare(body.current_password, row!.password_hash))) throw badRequest('Your current password is not correct.');
    set.password_hash = await bcrypt.hash(body.new_password, 10);
  }
  if (Object.keys(set).length) {
    await exec(pool, `UPDATE users SET ${Object.keys(set).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...Object.values(set), u.id]);
  }
  res.json({ ok: true });
});

/** Everyone in the org, minimal fields: for filters, pickers and @mentions. */
accountRouter.get('/directory', requireUser, async (req, res) => {
  const u = userOf(req);
  const users = await query(pool, 'SELECT id, name, role, email FROM users WHERE org_id = ? AND active = 1 ORDER BY name', [u.org_id]);
  res.json({ users });
});

// --- users (Admin) -----------------------------------------------------------

accountRouter.get('/users', requireUser, requireRole('admin'), async (req, res) => {
  const users = await query(pool, 'SELECT id, email, name, role, timezone, active, created_at FROM users WHERE org_id = ? ORDER BY active DESC, name', [userOf(req).org_id]);
  res.json({ users });
});

const userInput = z.object({
  email: z.string().trim().toLowerCase().email(),
  name: z.string().trim().min(1).max(200),
  role: z.enum(ROLES),
  timezone: timezone.default('UTC'),
  password: z.string().min(10).max(200),
});

accountRouter.post('/users', requireUser, requireRole('admin'), async (req, res) => {
  const actor = actorOf(req);
  const body = parse(userInput, req.body);
  const exists = await one(pool, 'SELECT id FROM users WHERE email = ?', [body.email]);
  if (exists) throw conflict('Someone already uses that email address.');
  const hash = await bcrypt.hash(body.password, 10);
  const id = await tx(async (conn) => {
    const r = await exec(conn, 'INSERT INTO users (org_id, email, name, password_hash, role, timezone) VALUES (?, ?, ?, ?, ?, ?)', [actor.orgId, body.email, body.name, hash, body.role, body.timezone]);
    await audit(conn, actor, 'user', r.insertId, 'user.created', { email: body.email, role: body.role });
    return r.insertId;
  });
  res.status(201).json({ id });
});

accountRouter.patch('/users/:id', requireUser, requireRole('admin'), async (req, res) => {
  const actor = actorOf(req);
  const id = idParam(req);
  const body = parse(
    z.object({
      name: z.string().trim().min(1).max(200).optional(),
      role: z.enum(ROLES).optional(),
      timezone: timezone.optional(),
      active: z.boolean().optional(),
      password: z.string().min(10).max(200).optional(),
    }),
    req.body,
  );
  if (id === userOf(req).id && (body.active === false || (body.role && body.role !== 'admin'))) {
    throw badRequest('You cannot deactivate yourself or remove your own Admin role.');
  }
  await tx(async (conn) => {
    const before = await one<any>(conn, 'SELECT id, name, role, timezone, active FROM users WHERE id = ? AND org_id = ? FOR UPDATE', [id, actor.orgId]);
    if (!before) throw notFound('User');
    const set: Record<string, unknown> = {};
    for (const k of ['name', 'role', 'timezone'] as const) if (body[k] !== undefined) set[k] = body[k];
    if (body.active !== undefined) set.active = body.active ? 1 : 0;
    if (body.password) set.password_hash = await bcrypt.hash(body.password, 10);
    if (!Object.keys(set).length) return;
    await exec(conn, `UPDATE users SET ${Object.keys(set).map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...Object.values(set), id]);
    const changes = diff(before, { ...set, active: set.active ?? before.active }, ['name', 'role', 'timezone', 'active']);
    await audit(conn, actor, 'user', id, 'user.updated', { ...changes, ...(body.password ? { password: 'reset' } : {}) });
  });
  res.json({ ok: true });
});

// --- organisation settings ---------------------------------------------------

accountRouter.get('/settings', requireUser, async (req, res) => {
  res.json({ organisation: await getOrg(pool, userOf(req).org_id) });
});

accountRouter.patch('/settings', requireUser, requireRole('admin'), async (req, res) => {
  const actor = actorOf(req);
  const body = parse(
    z.object({
      version: z.number().int(),
      name: z.string().trim().min(1).max(200).optional(),
      timezone: timezone.optional(),
      default_notice_months: z.number().int().min(0).max(36).optional(),
    }),
    req.body,
  );
  let recalculated = 0;
  await tx(async (conn) => {
    const org = await one<any>(conn, 'SELECT * FROM organisations WHERE id = ? FOR UPDATE', [actor.orgId]);
    if (org.version !== body.version) throw staleVersion({ currentVersion: org.version });
    const set: Record<string, unknown> = {};
    for (const k of ['name', 'timezone', 'default_notice_months'] as const) if (body[k] !== undefined) set[k] = body[k];
    const changes = diff(org, set, ['name', 'timezone', 'default_notice_months']);
    if (!Object.keys(changes).length) return;
    await exec(conn, `UPDATE organisations SET ${Object.keys(set).map((k) => `${k} = ?`).join(', ')}, version = version + 1 WHERE id = ?`, [...Object.values(set), actor.orgId]);
    if (changes.default_notice_months) {
      // Contracts without their own notice period follow the org default.
      // MySQL's DATE_SUB clamps to the month's last day, matching our month arithmetic.
      const r = await exec(
        conn,
        `UPDATE contracts SET notice_deadline = DATE_SUB(end_date, INTERVAL ? MONTH), version = version + 1
         WHERE org_id = ? AND notice_months IS NULL AND end_date IS NOT NULL`,
        [body.default_notice_months, actor.orgId],
      );
      recalculated = r.affectedRows;
    }
    await audit(conn, actor, 'organisation', actor.orgId, 'organisation.updated', { ...changes, ...(recalculated ? { contracts_recalculated: recalculated } : {}) });
  });
  emitToOrg(actor.orgId, 'contracts:bulk_changed', { reason: 'settings' });
  res.json({ ok: true, recalculated });
});
