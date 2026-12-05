import { Router } from 'express';
import { z } from 'zod';
import { exec, one, pool, query, tx } from '../../db/pool.js';
import { audit, diff } from '../../lib/audit.js';
import { decryptField, encryptField } from '../../lib/crypto.js';
import { badRequest, invalidTransition, notFound, staleVersion } from '../../lib/errors.js';
import { actorOf, requireRole, requireUser, userOf } from '../auth.js';
import { idParam, parse } from '../validate.js';

export const counterpartiesRouter = Router();
counterpartiesRouter.use(requireUser);

const signatoryId = z.string().trim().min(3).max(64).regex(/^[A-Za-z0-9 ./-]+$/, 'Use letters, digits, spaces, dots, slashes or dashes');

/** Never includes the signatory ID itself, only whether one is on file. */
const SELECT = `SELECT cp.id, cp.name, cp.signatory_name, cp.signatory_id_cipher IS NOT NULL AS has_signatory_id,
  cp.signatory_id_updated_at, cp.version, cp.created_at, cp.updated_at,
  (SELECT COUNT(*) FROM contracts c WHERE c.counterparty_id = cp.id) AS contract_count
  FROM counterparties cp`;

const shape = (r: any) => ({ ...r, has_signatory_id: !!r.has_signatory_id, contract_count: Number(r.contract_count) });

counterpartiesRouter.get('/', async (req, res) => {
  const { q } = parse(z.object({ q: z.string().trim().max(200).optional() }), req.query);
  const params: unknown[] = [userOf(req).org_id];
  let where = 'cp.org_id = ?';
  if (q) {
    where += ' AND cp.name LIKE ?';
    params.push(`%${q.replace(/[%_\\]/g, '\\$&')}%`);
  }
  const rows = await query(pool, `${SELECT} WHERE ${where} ORDER BY cp.name LIMIT 500`, params);
  res.json({ counterparties: rows.map(shape) });
});

counterpartiesRouter.get('/:id', async (req, res) => {
  const row = await one(pool, `${SELECT} WHERE cp.id = ? AND cp.org_id = ?`, [idParam(req), userOf(req).org_id]);
  if (!row) throw notFound('Counterparty');
  res.json({ counterparty: shape(row) });
});

counterpartiesRouter.post('/', requireRole('owner', 'admin'), async (req, res) => {
  const actor = actorOf(req);
  const body = parse(
    z.object({
      name: z.string().trim().min(1).max(255),
      signatory_name: z.string().trim().max(255).nullish(),
      signatory_id: signatoryId.nullish(),
    }),
    req.body,
  );
  const id = await tx(async (conn) => {
    const r = await exec(
      conn,
      'INSERT INTO counterparties (org_id, name, signatory_name, signatory_id_cipher, signatory_id_updated_at) VALUES (?, ?, ?, ?, ?)',
      [actor.orgId, body.name, body.signatory_name ?? null, body.signatory_id ? encryptField(body.signatory_id) : null, body.signatory_id ? new Date() : null],
    );
    await audit(conn, actor, 'counterparty', r.insertId, 'counterparty.created', { name: body.name, signatory_name: body.signatory_name ?? null });
    if (body.signatory_id) await audit(conn, actor, 'counterparty', r.insertId, 'signatory_id.set', { signatory_id: '(hidden)' });
    return r.insertId;
  });
  res.status(201).json({ id });
});

counterpartiesRouter.patch('/:id', requireRole('owner', 'admin'), async (req, res) => {
  const actor = actorOf(req);
  const id = idParam(req);
  const body = parse(
    z.object({
      version: z.number().int(),
      name: z.string().trim().min(1).max(255).optional(),
      signatory_name: z.string().trim().max(255).nullish(),
      // A string sets/replaces the ID; null removes it; absent leaves it alone.
      signatory_id: signatoryId.nullish(),
    }),
    req.body,
  );
  await tx(async (conn) => {
    const before = await one<any>(conn, 'SELECT * FROM counterparties WHERE id = ? AND org_id = ? FOR UPDATE', [id, actor.orgId]);
    if (!before) throw notFound('Counterparty');
    if (before.version !== body.version) throw staleVersion({ currentVersion: before.version });
    const set: Record<string, unknown> = {};
    if (body.name !== undefined) set.name = body.name;
    if (body.signatory_name !== undefined) set.signatory_name = body.signatory_name;
    const changes = diff(before, set, ['name', 'signatory_name']);
    if (body.signatory_id !== undefined) {
      set.signatory_id_cipher = body.signatory_id ? encryptField(body.signatory_id) : null;
      set.signatory_id_updated_at = new Date();
    }
    if (!Object.keys(set).length) return;
    await exec(conn, `UPDATE counterparties SET ${Object.keys(set).map((k) => `${k} = ?`).join(', ')}, version = version + 1 WHERE id = ?`, [...Object.values(set), id]);
    if (Object.keys(changes).length) await audit(conn, actor, 'counterparty', id, 'counterparty.updated', changes);
    if (body.signatory_id !== undefined) {
      await audit(conn, actor, 'counterparty', id, body.signatory_id ? (before.signatory_id_cipher ? 'signatory_id.changed' : 'signatory_id.set') : 'signatory_id.removed', {
        signatory_id: '(hidden)',
      });
    }
  });
  res.json({ ok: true });
});

/**
 * Admins may see a signatory's ID only while recording the signing of a
 * contract with that counterparty. Every view is audited.
 */
counterpartiesRouter.post('/:id/signatory-id/reveal', requireRole('admin'), async (req, res) => {
  const actor = actorOf(req);
  const id = idParam(req);
  const { contract_id } = parse(z.object({ contract_id: z.number().int().positive() }), req.body);
  const contract = await one<{ status: string; counterparty_id: number | null }>(pool, 'SELECT status, counterparty_id FROM contracts WHERE id = ? AND org_id = ?', [contract_id, actor.orgId]);
  if (!contract || contract.counterparty_id !== id) throw badRequest('That contract is not with this counterparty.');
  if (contract.status !== 'ready_to_sign') throw invalidTransition('The ID number can only be viewed while recording the signing of a Ready to sign contract.');
  const cp = await one<{ signatory_id_cipher: string | null; signatory_name: string | null }>(pool, 'SELECT signatory_id_cipher, signatory_name FROM counterparties WHERE id = ? AND org_id = ?', [id, actor.orgId]);
  if (!cp) throw notFound('Counterparty');
  await audit(pool, actor, 'counterparty', id, 'signatory_id.viewed', { contract_id });
  res.set('Cache-Control', 'no-store');
  res.json({ signatory_name: cp.signatory_name, signatory_id: cp.signatory_id_cipher ? decryptField(cp.signatory_id_cipher) : null });
});
