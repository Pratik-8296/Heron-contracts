import { Router } from 'express';
import { z } from 'zod';
import { exec, one, pool, query } from '../../db/pool.js';
import { toDetail, toListItem } from '../../domain/contracts/dto.js';
import { listContracts, listFiltersSchema, SORT_COLUMNS, viewableContract, type SortKey } from '../../domain/contracts/repo.js';
import {
  addDocumentVersion,
  createContract,
  decideReview,
  giveNotice,
  reassignApproval,
  recordSigning,
  renewManually,
  retryProcessing,
  submitForReview,
  updateFields,
} from '../../domain/contracts/service.js';
import { emailMention } from '../../domain/notifications.js';
import { getOrg } from '../../domain/orgs.js';
import { CATEGORIES } from '../../domain/types.js';
import { todayInTimezone } from '../../lib/dates.js';
import { badRequest, notFound } from '../../lib/errors.js';
import { emitContractChanged } from '../../lib/realtime.js';
import { getObjectStream } from '../../lib/storage.js';
import { actorOf, requireRole, requireUser, userOf } from '../auth.js';
import { pdfUpload } from '../upload.js';
import { idParam, isoDate, pageSchema, parse } from '../validate.js';

export const contractsRouter = Router();
contractsRouter.use(requireUser);

const listQuery = listFiltersSchema.merge(pageSchema).extend({
  sort: z.enum(Object.keys(SORT_COLUMNS) as [SortKey, ...SortKey[]]).default('updated_at'),
  dir: z.enum(['asc', 'desc']).default('desc'),
});

contractsRouter.get('/', async (req, res) => {
  const actor = actorOf(req);
  const q = parse(listQuery, req.query);
  const org = await getOrg(pool, actor.orgId);
  const today = todayInTimezone(org.timezone);
  const { rows, total } = await listContracts(pool, actor, q, { sort: q.sort, dir: q.dir, page: q.page, pageSize: q.page_size, today });
  res.json({
    items: rows.map((r) => toListItem(r, today, org.default_notice_months)),
    total,
    page: q.page,
    page_size: q.page_size,
    today,
  });
});

contractsRouter.post('/', requireRole('owner', 'admin'), pdfUpload.single('file'), async (req, res) => {
  const body = parse(z.object({ external_ref: z.string().trim().max(255).optional() }), req.body ?? {});
  const id = await createContract(actorOf(req), {
    file: req.file?.buffer,
    filename: req.file?.originalname ?? 'contract.pdf',
    externalRef: body.external_ref || null,
  });
  res.status(201).json({ id });
});

contractsRouter.get('/:id', async (req, res) => {
  const actor = actorOf(req);
  const user = userOf(req);
  const id = idParam(req);
  const row = await viewableContract(pool, actor, id);
  const org = await getOrg(pool, actor.orgId);
  const [documents, reviews, tasks, renewals] = await Promise.all([
    query(
      pool,
      `SELECT d.id, d.version_no, d.filename, d.size_bytes, d.page_count, d.created_at, u.name AS uploaded_by_name, k.name AS uploaded_by_key_name
       FROM contract_documents d LEFT JOIN users u ON u.id = d.uploaded_by LEFT JOIN api_keys k ON k.id = d.uploaded_by_key
       WHERE d.contract_id = ? ORDER BY d.version_no DESC`,
      [id],
    ),
    query(pool, `SELECT r.*, u.name AS submitted_by_name FROM contract_reviews r LEFT JOIN users u ON u.id = r.submitted_by WHERE r.contract_id = ? ORDER BY r.round_no DESC`, [id]),
    query(
      pool,
      `SELECT t.id, t.review_id, t.user_id, t.status, t.comment, t.decided_at, t.reassigned_from, u.name AS user_name, u.role AS user_role
       FROM approval_tasks t JOIN users u ON u.id = t.user_id WHERE t.contract_id = ? ORDER BY t.id`,
      [id],
    ),
    query(pool, 'SELECT * FROM renewals WHERE contract_id = ? ORDER BY id DESC', [id]),
  ]);
  const detail = toDetail(row, org.timezone, org.default_notice_months);
  const current = reviews.find((r: any) => r.id === row.current_review_id) as any;
  const myPending = current?.status === 'open' && tasks.some((t: any) => t.review_id === current.id && t.user_id === user.id && t.status === 'pending');
  const manages = user.role === 'admin' || (user.role === 'owner' && row.owner_id === user.id);
  const editable = ['draft', 'negotiation'].includes(row.status);
  const today = detail.today;

  res.json({
    contract: detail,
    owner: { id: row.owner_id, name: row.owner_name, email: row.owner_email },
    documents,
    reviews: reviews.map((r: any) => ({
      ...r,
      tasks: tasks.filter((t: any) => t.review_id === r.id),
      approved_count: tasks.filter((t: any) => t.review_id === r.id && t.status === 'approved').length,
    })),
    renewals,
    organisation: { timezone: org.timezone, default_notice_months: org.default_notice_months },
    permissions: {
      edit: manages && editable,
      upload_version: manages && editable,
      submit: manages && editable && row.processing_status !== 'pending' && row.processing_status !== 'processing',
      decide: myPending && current?.submitted_by !== user.id,
      reassign: user.role === 'admin' && row.status === 'in_review',
      sign: user.role === 'admin' && row.status === 'ready_to_sign',
      give_notice: manages && row.status === 'active' && !!row.notice_deadline && today <= row.notice_deadline,
      renew: manages && row.status === 'active' && !row.auto_renew && !!row.end_date && today < row.end_date,
      retry_processing: manages && row.processing_status === 'failed',
      comment: true,
    },
  });
});

const patchSchema = z.object({
  version: z.number().int(),
  title: z.string().trim().max(255).nullish(),
  category: z.enum(CATEGORIES).nullish(),
  value: z.number().min(0).max(9_999_999_999_999).nullish(),
  start_date: isoDate.nullish(),
  end_date: isoDate.nullish(),
  term_months: z.number().int().min(1).max(600).nullish(),
  notice_months: z.number().int().min(0).max(120).nullish(),
  auto_renew: z.boolean().nullish(),
  renewal_term_months: z.number().int().min(1).max(600).nullish(),
  counterparty_id: z.number().int().positive().nullish(),
  external_ref: z.string().trim().max(255).nullish(),
});

contractsRouter.patch('/:id', async (req, res) => {
  const { version, ...patch } = parse(patchSchema, req.body);
  await updateFields(actorOf(req), idParam(req), version, patch);
  res.json({ ok: true });
});

contractsRouter.post('/:id/documents', requireRole('owner', 'admin'), pdfUpload.single('file'), async (req, res) => {
  await addDocumentVersion(actorOf(req), idParam(req), req.file?.buffer, req.file?.originalname ?? 'contract.pdf');
  res.status(201).json({ ok: true });
});

contractsRouter.get('/:id/documents/:docId/file', async (req, res) => {
  const actor = actorOf(req);
  const id = idParam(req);
  await viewableContract(pool, actor, id);
  const doc = await one<{ storage_key: string; filename: string }>(pool, 'SELECT storage_key, filename FROM contract_documents WHERE id = ? AND contract_id = ?', [idParam(req, 'docId'), id]);
  if (!doc) throw notFound('Document');
  const obj = await getObjectStream(doc.storage_key);
  res.setHeader('Content-Type', 'application/pdf');
  res.setHeader('Content-Disposition', `${req.query.download ? 'attachment' : 'inline'}; filename="${doc.filename.replace(/[^\w.\- ]/g, '_')}"`);
  res.setHeader('X-Content-Type-Options', 'nosniff');
  if (obj.length) res.setHeader('Content-Length', String(obj.length));
  obj.body.pipe(res);
});

contractsRouter.get('/:id/documents/:docId/text', async (req, res) => {
  const id = idParam(req);
  await viewableContract(pool, actorOf(req), id);
  const doc = await one<{ text_content: string | null }>(pool, 'SELECT text_content FROM contract_documents WHERE id = ? AND contract_id = ?', [idParam(req, 'docId'), id]);
  if (!doc) throw notFound('Document');
  res.json({ text: doc.text_content });
});

contractsRouter.post('/:id/submit', async (req, res) => {
  const { version } = parse(z.object({ version: z.number().int().optional() }), req.body ?? {});
  res.json(await submitForReview(actorOf(req), idParam(req), version));
});

contractsRouter.post('/:id/decision', async (req, res) => {
  const body = parse(z.object({ decision: z.enum(['approve', 'reject', 'negotiate']), comment: z.string().max(5000).optional() }), req.body);
  res.json(await decideReview(actorOf(req), idParam(req), body.decision, body.comment));
});

contractsRouter.post('/:id/reassign', requireRole('admin'), async (req, res) => {
  const body = parse(z.object({ to_user_id: z.number().int().positive(), from_user_id: z.number().int().positive().optional() }), req.body);
  await reassignApproval(actorOf(req), idParam(req), body.to_user_id, body.from_user_id);
  res.json({ ok: true });
});

contractsRouter.post('/:id/sign', requireRole('admin'), async (req, res) => {
  const body = parse(z.object({ signed_date: isoDate }), req.body);
  await recordSigning(actorOf(req), idParam(req), body.signed_date);
  res.json({ ok: true });
});

contractsRouter.post('/:id/notice', async (req, res) => {
  await giveNotice(actorOf(req), idParam(req));
  res.json({ ok: true });
});

contractsRouter.post('/:id/renew', async (req, res) => {
  await renewManually(actorOf(req), idParam(req));
  res.json({ ok: true });
});

contractsRouter.post('/:id/retry-processing', async (req, res) => {
  await retryProcessing(actorOf(req), idParam(req));
  res.json({ ok: true });
});

contractsRouter.get('/:id/history', async (req, res) => {
  const actor = actorOf(req);
  const id = idParam(req);
  await viewableContract(pool, actor, id);
  const rows = await query(
    pool,
    "SELECT id, action, actor_type, actor_label, changes, created_at FROM audit_log WHERE org_id = ? AND entity_type = 'contract' AND entity_id = ? ORDER BY id DESC LIMIT 500",
    [actor.orgId, id],
  );
  res.json({ events: rows });
});

// --- comments with @mentions --------------------------------------------------

contractsRouter.get('/:id/comments', async (req, res) => {
  const id = idParam(req);
  await viewableContract(pool, actorOf(req), id);
  const rows = await query(
    pool,
    'SELECT c.id, c.body, c.mentions, c.created_at, c.user_id, u.name AS user_name FROM contract_comments c JOIN users u ON u.id = c.user_id WHERE c.contract_id = ? ORDER BY c.id',
    [id],
  );
  res.json({ comments: rows });
});

contractsRouter.post('/:id/comments', async (req, res) => {
  const actor = actorOf(req);
  const user = userOf(req);
  const id = idParam(req);
  const row = await viewableContract(pool, actor, id);
  const { body, mentions } = parse(z.object({ body: z.string().trim().min(1).max(5000), mentions: z.array(z.number().int().positive()).max(20).default([]) }), req.body);
  // Only mention people who can actually open the contract: the owner, Admins, and its reviewers.
  const valid = mentions.length
    ? await query<{ id: number }>(
        pool,
        `SELECT u.id FROM users u WHERE u.org_id = ? AND u.active = 1 AND u.id IN (?) AND (
           u.role = 'admin' OR u.id = ? OR EXISTS (SELECT 1 FROM approval_tasks t WHERE t.contract_id = ? AND t.user_id = u.id AND t.status IN ('pending','approved','rejected','negotiation')))`,
        [actor.orgId, mentions, row.owner_id, id],
      )
    : [];
  const ids = valid.map((v) => v.id).filter((uid) => uid !== user.id);
  if (mentions.length && !ids.length && mentions.some((m) => m !== user.id)) {
    throw badRequest('The people you mentioned cannot see this contract.');
  }
  await exec(pool, 'INSERT INTO contract_comments (contract_id, org_id, user_id, body, mentions) VALUES (?, ?, ?, ?, ?)', [id, actor.orgId, user.id, body, JSON.stringify(ids)]);
  if (ids.length) await emailMention(ids, row, user.name, body);
  emitContractChanged(actor.orgId, { contractId: id, version: row.version, status: row.status, by: user.name, kind: 'comment' });
  res.status(201).json({ ok: true });
});
