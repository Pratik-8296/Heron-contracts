import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { exec, one, pool, query } from '../db/pool.js';
import { LIST_SELECT, loadContractView } from '../domain/contracts/repo.js';
import { toPublicContract, type ListRow } from '../domain/contracts/dto.js';
import { createContract, recordSigning } from '../domain/contracts/service.js';
import { getOrg } from '../domain/orgs.js';
import { STATUSES } from '../domain/types.js';
import { sha256 } from '../lib/crypto.js';
import { badRequest, forbidden, HttpError, notFound } from '../lib/errors.js';
import { hitRateLimit } from './rateLimit.js';
import { pdfUpload } from './upload.js';
import { idParam, isoDate, parse } from './validate.js';
import { openApiSpec } from './openapi.js';

export const publicApi = Router();

publicApi.get('/openapi.json', (_req, res) => {
  res.json(openApiSpec);
});

async function apiKeyAuth(req: Request, res: Response, next: NextFunction): Promise<void> {
  const header = req.get('authorization') ?? '';
  const token = /^Bearer\s+(\S+)$/i.exec(header)?.[1];
  if (!token) throw new HttpError(401, 'unauthorized', 'Send your API key as "Authorization: Bearer <key>".');
  const key = await one<{ id: number; org_id: number; name: string; access: 'read' | 'read_write'; rate_limit_per_minute: number; created_by: number; last_used_at: Date | null }>(
    pool,
    'SELECT id, org_id, name, access, rate_limit_per_minute, created_by, last_used_at FROM api_keys WHERE key_hash = ? AND revoked_at IS NULL',
    [sha256(token)],
  );
  if (!key) throw new HttpError(401, 'unauthorized', 'This API key is not valid or has been revoked.');

  const rl = await hitRateLimit(`api:${key.id}`, key.rate_limit_per_minute);
  res.setHeader('X-RateLimit-Limit', String(rl.limit));
  res.setHeader('X-RateLimit-Remaining', String(rl.remaining));
  res.setHeader('X-RateLimit-Reset', String(rl.resetSeconds));
  if (!rl.allowed) {
    res.setHeader('Retry-After', String(rl.resetSeconds));
    throw new HttpError(429, 'rate_limited', `Rate limit of ${rl.limit} requests per minute exceeded. Retry in ${rl.resetSeconds}s.`);
  }
  if (!key.last_used_at || Date.now() - new Date(key.last_used_at).getTime() > 60_000) {
    exec(pool, 'UPDATE api_keys SET last_used_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [key.id]).catch(() => undefined);
  }
  req.actor = { type: 'api_key', id: key.id, orgId: key.org_id, name: key.name, access: key.access, createdBy: key.created_by };
  next();
}

function requireWrite(req: Request, _res: Response, next: NextFunction) {
  if (req.actor?.type !== 'api_key' || req.actor.access !== 'read_write') throw forbidden('This API key is read-only.');
  next();
}

publicApi.use(apiKeyAuth);

interface Cursor {
  u: string; // updated_at, ISO
  i: number; // id
}
const encodeCursor = (c: Cursor) => Buffer.from(JSON.stringify(c)).toString('base64url');
function decodeCursor(s: string): Cursor {
  try {
    const c = JSON.parse(Buffer.from(s, 'base64url').toString('utf8')) as Cursor;
    if (typeof c.u !== 'string' || !Number.isInteger(c.i)) throw new Error();
    return c;
  } catch {
    throw badRequest('Invalid cursor.');
  }
}

/** MySQL DATETIME(3) literal in UTC. */
const toSqlTime = (d: Date) => d.toISOString().replace('T', ' ').replace('Z', '');

publicApi.get('/contracts', async (req, res) => {
  const actor = req.actor!;
  const q = parse(
    z.object({
      state: z
        .string()
        .transform((v) => v.split(',').map((s) => s.trim()))
        .pipe(z.array(z.enum(STATUSES)))
        .optional(),
      changed_since: z.string().datetime({ offset: true }).optional(),
      limit: z.coerce.number().int().min(1).max(200).default(50),
      cursor: z.string().optional(),
    }),
    req.query,
  );
  const where = ['c.org_id = ?'];
  const params: unknown[] = [actor.orgId];
  if (q.state?.length) where.push('c.status IN (?)'), params.push(q.state);
  if (q.changed_since) where.push('c.updated_at >= ?'), params.push(toSqlTime(new Date(q.changed_since)));
  if (q.cursor) {
    const c = decodeCursor(q.cursor);
    const t = toSqlTime(new Date(c.u));
    where.push('(c.updated_at > ? OR (c.updated_at = ? AND c.id > ?))');
    params.push(t, t, c.i);
  }
  const rows = await query<ListRow & { owner_email: string }>(
    pool,
    `${LIST_SELECT} WHERE ${where.join(' AND ')} ORDER BY c.updated_at ASC, c.id ASC LIMIT ?`,
    [...params, q.limit + 1],
  );
  const org = await getOrg(pool, actor.orgId);
  const page = rows.slice(0, q.limit);
  const last = page[page.length - 1];
  res.json({
    data: page.map((r) => toPublicContract(r, org.default_notice_months)),
    next_cursor: rows.length > q.limit && last ? encodeCursor({ u: new Date(last.updated_at).toISOString(), i: Number(last.id) }) : null,
  });
});

publicApi.get('/contracts/:id', async (req, res) => {
  const actor = req.actor!;
  const row = await loadContractView(pool, actor.orgId, idParam(req));
  const org = await getOrg(pool, actor.orgId);
  res.json({ data: toPublicContract(row, org.default_notice_months) });
});

publicApi.post('/contracts', requireWrite, pdfUpload.single('file'), async (req, res) => {
  const actor = req.actor!;
  const body = parse(
    z.object({ external_reference: z.string().trim().max(255).optional(), owner_email: z.string().trim().toLowerCase().email().optional() }),
    req.body ?? {},
  );
  let ownerId: number | undefined;
  if (body.owner_email) {
    const owner = await one<{ id: number }>(pool, "SELECT id FROM users WHERE email = ? AND org_id = ? AND active = 1 AND role IN ('owner','admin')", [body.owner_email, actor.orgId]);
    if (!owner) throw badRequest('owner_email must belong to an active Contract owner or Admin in your organisation.');
    ownerId = owner.id;
  }
  const id = await createContract(actor, {
    file: req.file?.buffer,
    filename: req.file?.originalname ?? 'contract.pdf',
    externalRef: body.external_reference || null,
    ownerId,
  });
  const org = await getOrg(pool, actor.orgId);
  res.status(201).json({ data: toPublicContract(await loadContractView(pool, actor.orgId, id), org.default_notice_months) });
});

publicApi.post('/contracts/:id/signing', requireWrite, async (req, res) => {
  const actor = req.actor!;
  const id = idParam(req);
  const body = parse(z.object({ signed_date: isoDate }), req.body);
  await recordSigning(actor, id, body.signed_date);
  const org = await getOrg(pool, actor.orgId);
  res.json({ data: toPublicContract(await loadContractView(pool, actor.orgId, id), org.default_notice_months) });
});

publicApi.use((_req, _res) => {
  throw notFound('Endpoint');
});
