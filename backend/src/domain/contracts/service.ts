import { randomUUID } from 'node:crypto';
import type { PoolConnection } from 'mysql2/promise';
import { exec, one, pool, query, tx, type Db } from '../../db/pool.js';
import { actorId, actorLabel, type Actor } from '../../lib/actor.js';
import { audit, diff } from '../../lib/audit.js';
import { sha256 } from '../../lib/crypto.js';
import {
  addMonths,
  endDateFromTerm,
  isValidIsoDate,
  noticeDeadline,
  termInMonths,
  todayInTimezone,
} from '../../lib/dates.js';
import { badRequest, forbidden, invalidTransition, notFound, staleVersion } from '../../lib/errors.js';
import { enqueue } from '../../lib/queue.js';
import { emitContractChanged } from '../../lib/realtime.js';
import { putObject } from '../../lib/storage.js';
import { Effects } from '../effects.js';
import { emailApprovalNeeded, emailOwnerOutcome } from '../notifications.js';
import { getOrg } from '../orgs.js';
import { decide, rowToRule, type RuleFacts } from '../rules.js';
import type { Category, ContractRow, ContractStatus, OrgRow, WebhookEvent } from '../types.js';
import { dispatchWebhookEvent } from '../webhooks.js';
import { toPublicContract } from './dto.js';
import { assertCanManage, loadContractView, lockContract } from './repo.js';

export const MAX_PDF_BYTES = 10 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

/** Values derived from the editable ones: term in months and the notice deadline. */
export function derive(
  c: Pick<ContractRow, 'start_date' | 'end_date' | 'notice_months'>,
  org: Pick<OrgRow, 'default_notice_months'>,
): { term_months: number | null; notice_deadline: string | null } {
  const term = c.start_date && c.end_date && c.end_date >= c.start_date ? termInMonths(c.start_date, c.end_date) : null;
  const deadline = c.end_date ? noticeDeadline(c.end_date, c.notice_months ?? org.default_notice_months) : null;
  return { term_months: term, notice_deadline: deadline };
}

function assertVersion(row: { version: number }, expected: number | undefined): void {
  if (expected !== undefined && expected !== row.version) {
    throw staleVersion({ currentVersion: row.version });
  }
}

/** Queues realtime + webhook notifications for a contract change, to run after commit. */
function announce(fx: Effects, actor: Actor, contractId: number, kind: string, opts: { from?: ContractStatus; to?: ContractStatus; events?: WebhookEvent[]; extra?: Record<string, unknown> } = {}) {
  fx.add(async () => {
    const view = await loadContractView(pool, actor.orgId, contractId);
    emitContractChanged(actor.orgId, { contractId, version: view.version, status: view.status, by: actorLabel(actor), kind });
    const events = [...(opts.events ?? [])];
    if (opts.from && opts.to && opts.from !== opts.to) events.unshift('contract.status_changed');
    if (!events.length) return;
    const org = await getOrg(pool, actor.orgId);
    const contract = toPublicContract(view, org.default_notice_months);
    for (const event of events) {
      await dispatchWebhookEvent(actor.orgId, event, {
        contract,
        ...(event === 'contract.status_changed' ? { previous_status: opts.from, status: opts.to } : {}),
        ...opts.extra,
        changed_by: actor.type === 'api_key' ? { type: 'api_key', id: actor.id, name: actor.name } : actor.type === 'user' ? { type: 'user', id: actor.id, name: actor.name } : { type: 'system', name: actor.name },
      });
    }
  });
}

async function withContract<T>(
  actor: Actor,
  id: number,
  fn: (conn: PoolConnection, row: ContractRow, fx: Effects, org: OrgRow) => Promise<T>,
): Promise<T> {
  const fx = new Effects();
  const result = await tx(async (conn) => {
    const row = await lockContract(conn, actor.orgId, id);
    const org = await getOrg(conn, actor.orgId);
    return fn(conn, row, fx, org);
  });
  await fx.run();
  return result;
}

async function bump(conn: Db, id: number, set: Record<string, unknown>): Promise<void> {
  const keys = Object.keys(set);
  const assignments = keys.map((k) => `\`${k}\` = ?`);
  await exec(conn, `UPDATE contracts SET ${[...assignments, 'version = version + 1'].join(', ')} WHERE id = ?`, [
    ...keys.map((k) => set[k]),
    id,
  ]);
}

export function isPdf(buf: Buffer): boolean {
  return buf.length > 5 && buf.subarray(0, 1024).includes(Buffer.from('%PDF-'));
}

async function storeDocument(orgId: number, buf: Buffer): Promise<string> {
  const key = `orgs/${orgId}/contracts/${new Date().toISOString().slice(0, 7)}/${randomUUID()}.pdf`;
  await putObject(key, buf, 'application/pdf');
  return key;
}

function validatePdf(buf: Buffer | undefined, filename: string | undefined): asserts buf is Buffer {
  if (!buf || !buf.length) throw badRequest('Attach a PDF file.');
  if (buf.length > MAX_PDF_BYTES) throw badRequest('The file is larger than 10 MB.');
  if (!isPdf(buf) || (filename && !/\.pdf$/i.test(filename))) throw badRequest('Only PDF files can be uploaded.');
}

// ---------------------------------------------------------------------------
// Create & documents
// ---------------------------------------------------------------------------

export interface CreateInput {
  file: Buffer | undefined;
  filename: string;
  externalRef?: string | null;
  ownerId?: number;
}

export async function createContract(actor: Actor, input: CreateInput): Promise<number> {
  const file = input.file;
  validatePdf(file, input.filename);
  let ownerId: number;
  if (actor.type === 'user') {
    if (actor.role === 'reviewer') throw forbidden('Legal reviewers cannot upload contracts.');
    ownerId = actor.id;
  } else if (actor.type === 'api_key') {
    ownerId = input.ownerId ?? actor.createdBy;
  } else {
    throw forbidden();
  }
  const owner = await one<{ id: number; role: string }>(pool, "SELECT id, role FROM users WHERE id = ? AND org_id = ? AND active = 1", [ownerId, actor.orgId]);
  if (!owner || owner.role === 'reviewer') throw badRequest('The contract owner must be an active Contract owner or Admin in this organisation.');

  const key = await storeDocument(actor.orgId, file);
  const fx = new Effects();
  const id = await tx(async (conn) => {
    const res = await exec(
      conn,
      `INSERT INTO contracts (org_id, owner_id, status, processing_status, external_ref, created_via, title)
       VALUES (?, ?, 'draft', 'pending', ?, ?, ?)`,
      [actor.orgId, ownerId, input.externalRef ?? null, actor.type === 'api_key' ? 'api' : 'app', null],
    );
    const contractId = res.insertId;
    const doc = await exec(
      conn,
      `INSERT INTO contract_documents (contract_id, org_id, version_no, storage_key, filename, size_bytes, sha256, uploaded_by, uploaded_by_key)
       VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?)`,
      [
        contractId,
        actor.orgId,
        key,
        input.filename.slice(0, 255),
        file.length,
        sha256(file),
        actor.type === 'user' ? actor.id : null,
        actor.type === 'api_key' ? actor.id : null,
      ],
    );
    await audit(conn, actor, 'contract', contractId, 'contract.created', {
      filename: input.filename,
      owner_id: ownerId,
      external_ref: input.externalRef ?? null,
    });
    fx.add(() => enqueue('extraction', 'read', { contractId, documentId: doc.insertId }, { attempts: 2 }));
    announce(fx, actor, contractId, 'created');
    return contractId;
  });
  await fx.run();
  return id;
}

export async function addDocumentVersion(actor: Actor, id: number, file: Buffer | undefined, filename: string): Promise<void> {
  validatePdf(file, filename);
  const key = await storeDocument(actor.orgId, file);
  await withContract(actor, id, async (conn, row, fx) => {
    assertCanManage(actor, row);
    if (!['draft', 'negotiation'].includes(row.status)) {
      throw invalidTransition('A new version can only be uploaded while the contract is a Draft or in Negotiation.');
    }
    const last = await one<{ v: number }>(conn, 'SELECT COALESCE(MAX(version_no), 0) AS v FROM contract_documents WHERE contract_id = ?', [id]);
    const versionNo = (last?.v ?? 0) + 1;
    const doc = await exec(
      conn,
      `INSERT INTO contract_documents (contract_id, org_id, version_no, storage_key, filename, size_bytes, sha256, uploaded_by)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, actor.orgId, versionNo, key, filename.slice(0, 255), file.length, sha256(file), actorId(actor)],
    );
    await bump(conn, id, { processing_status: 'pending', processing_error: null });
    await audit(conn, actor, 'contract', id, 'document.uploaded', { version_no: versionNo, filename });
    fx.add(() => enqueue('extraction', 'read', { contractId: id, documentId: doc.insertId }, { attempts: 2 }));
    announce(fx, actor, id, 'document');
  });
}

export async function retryProcessing(actor: Actor, id: number): Promise<void> {
  await withContract(actor, id, async (conn, row, fx) => {
    assertCanManage(actor, row);
    const doc = await one<{ id: number }>(conn, 'SELECT id FROM contract_documents WHERE contract_id = ? ORDER BY version_no DESC LIMIT 1', [id]);
    if (!doc) throw notFound('Document');
    await bump(conn, id, { processing_status: 'pending', processing_error: null });
    fx.add(() => enqueue('extraction', 'read', { contractId: id, documentId: doc.id }, { attempts: 2 }));
    announce(fx, actor, id, 'processing');
  });
}

// ---------------------------------------------------------------------------
// Editing values
// ---------------------------------------------------------------------------

export interface FieldPatch {
  title?: string | null;
  category?: Category | null;
  value?: number | null;
  start_date?: string | null;
  end_date?: string | null;
  /** Alternative to end_date: the end date becomes start + term − 1 day. */
  term_months?: number | null;
  notice_months?: number | null;
  auto_renew?: boolean | null;
  renewal_term_months?: number | null;
  counterparty_id?: number | null;
  external_ref?: string | null;
}

const EDITABLE: (keyof ContractRow)[] = [
  'title',
  'category',
  'value',
  'start_date',
  'end_date',
  'term_months',
  'notice_months',
  'auto_renew',
  'renewal_term_months',
  'counterparty_id',
  'external_ref',
  'notice_deadline',
];

export async function updateFields(actor: Actor, id: number, expectedVersion: number, patch: FieldPatch): Promise<void> {
  await withContract(actor, id, async (conn, row, fx, org) => {
    assertCanManage(actor, row);
    assertVersion(row, expectedVersion);
    if (!['draft', 'negotiation'].includes(row.status)) {
      throw invalidTransition('Values can only be changed while the contract is a Draft or in Negotiation.');
    }
    const next: Record<string, unknown> = {};
    for (const k of ['title', 'category', 'value', 'start_date', 'end_date', 'notice_months', 'renewal_term_months', 'counterparty_id', 'external_ref'] as const) {
      if (patch[k] !== undefined) next[k] = patch[k];
    }
    if (patch.auto_renew !== undefined) next.auto_renew = patch.auto_renew === null ? null : patch.auto_renew ? 1 : 0;

    const start = (next.start_date !== undefined ? next.start_date : row.start_date) as string | null;
    if (patch.term_months != null && patch.end_date === undefined) {
      if (!start) throw badRequest('Set a start date before entering a term.');
      next.end_date = endDateFromTerm(start, patch.term_months);
    }
    const end = (next.end_date !== undefined ? next.end_date : row.end_date) as string | null;
    for (const d of [start, end]) if (d !== null && !isValidIsoDate(d)) throw badRequest(`${d} is not a valid date.`);
    if (start && end && end < start) throw badRequest('The end date must be on or after the start date.');

    if (next.counterparty_id) {
      const cp = await one(conn, 'SELECT id FROM counterparties WHERE id = ? AND org_id = ?', [next.counterparty_id, actor.orgId]);
      if (!cp) throw badRequest('Choose a counterparty from your list.');
    }
    const merged = { ...row, ...next } as ContractRow;
    Object.assign(next, derive(merged, org));

    const changes = diff(row as unknown as Record<string, unknown>, next, EDITABLE as string[]);
    if (!Object.keys(changes).length) return;
    await bump(conn, id, next);
    await audit(conn, actor, 'contract', id, 'contract.updated', changes);
    announce(fx, actor, id, 'updated');
  });
}

// ---------------------------------------------------------------------------
// Workflow
// ---------------------------------------------------------------------------

export async function submitForReview(actor: Actor, id: number, expectedVersion?: number): Promise<{ status: ContractStatus }> {
  return withContract(actor, id, async (conn, row, fx) => {
    assertCanManage(actor, row);
    assertVersion(row, expectedVersion);
    if (!['draft', 'negotiation'].includes(row.status)) {
      throw invalidTransition('Only Draft or Negotiation contracts can be submitted for review.');
    }
    if (row.processing_status === 'pending' || row.processing_status === 'processing') {
      throw invalidTransition('Wait until the document has been read before submitting.');
    }
    const missing = [
      !row.title && 'title',
      !row.counterparty_id && 'counterparty',
      !row.start_date && 'start date',
      !row.end_date && 'end date (or term)',
    ].filter(Boolean);
    if (missing.length) throw badRequest(`Fill in the ${missing.join(', ')} before submitting.`);

    if (row.status === 'negotiation') {
      const last = await one<{ closed_at: Date }>(conn, "SELECT closed_at FROM contract_reviews WHERE id = ?", [row.current_review_id]);
      const doc = await one<{ created_at: Date }>(conn, 'SELECT MAX(created_at) AS created_at FROM contract_documents WHERE contract_id = ?', [id]);
      if (last?.closed_at && doc?.created_at && doc.created_at <= last.closed_at) {
        throw invalidTransition('Upload the revised version before submitting again.');
      }
    }

    const rules = (await query(conn, 'SELECT * FROM approval_rules WHERE org_id = ? AND deleted_at IS NULL ORDER BY position, id', [actor.orgId])).map(rowToRule);
    const facts: RuleFacts = {
      value: row.value,
      category: row.category,
      term_months: row.term_months,
      auto_renew: row.auto_renew === null ? null : !!row.auto_renew,
      counterparty_id: row.counterparty_id,
    };
    const decision = decide(rules, facts);
    const roundRow = await one<{ n: number }>(conn, 'SELECT COALESCE(MAX(round_no), 0) AS n FROM contract_reviews WHERE contract_id = ?', [id]);
    const roundNo = (roundRow?.n ?? 0) + 1;
    const submittedBy = actorId(actor);

    if (decision.outcome.type === 'auto_reject') {
      const rev = await exec(
        conn,
        `INSERT INTO contract_reviews (contract_id, org_id, round_no, rule_id, rule_name, outcome_type, required_approvals, status, submitted_by, closed_at)
         VALUES (?, ?, ?, ?, ?, 'auto_reject', 0, 'rejected', ?, CURRENT_TIMESTAMP(3))`,
        [id, actor.orgId, roundNo, decision.rule?.id ?? null, decision.ruleName, submittedBy],
      );
      await bump(conn, id, {
        status: 'rejected',
        rejection_reason: decision.outcome.reason,
        current_review_id: rev.insertId,
        decided_rule_id: decision.rule?.id ?? null,
        decided_rule_name: decision.ruleName,
        first_submitted_at: row.first_submitted_at ?? new Date(),
      });
      await audit(conn, actor, 'contract', id, 'contract.submitted', { round: roundNo, rule: decision.ruleName });
      await audit(conn, actor, 'contract', id, 'contract.auto_rejected', {
        status: { from: row.status, to: 'rejected' },
        rule: decision.ruleName,
        reason: decision.outcome.reason,
      });
      const reason = decision.outcome.reason;
      fx.add(() => emailOwnerOutcome(row.owner_id, row, 'rejected', reason));
      announce(fx, actor, id, 'status', { from: row.status, to: 'rejected' });
      return { status: 'rejected' as const };
    }

    const { required, group, userIds, priority } = decision.outcome;
    let eligible: { id: number }[];
    if (group === 'users') {
      eligible = userIds.length
        ? await query(conn, 'SELECT id FROM users WHERE org_id = ? AND active = 1 AND id IN (?)', [actor.orgId, userIds])
        : [];
    } else {
      eligible = await query(conn, 'SELECT id FROM users WHERE org_id = ? AND active = 1 AND role = ?', [
        actor.orgId,
        group === 'admins' ? 'admin' : 'reviewer',
      ]);
    }
    // Nobody can approve a contract they submitted.
    const approvers = eligible.map((u) => u.id).filter((uid) => uid !== submittedBy);
    if (approvers.length < required) {
      // Refuse rather than open a review that can never be completed.
      throw invalidTransition(
        `The rule "${decision.ruleName}" needs ${required} approval${required === 1 ? '' : 's'}, but only ${approvers.length} active ${approvers.length === 1 ? 'person' : 'people'} other than the submitter can give ${required === 1 ? 'it' : 'them'}. Ask an Admin to adjust the rule or add reviewers.`,
      );
    }

    const rev = await exec(
      conn,
      `INSERT INTO contract_reviews (contract_id, org_id, round_no, rule_id, rule_name, outcome_type, required_approvals, approver_group, priority, status, submitted_by)
       VALUES (?, ?, ?, ?, ?, 'require_approval', ?, ?, ?, 'open', ?)`,
      [id, actor.orgId, roundNo, decision.rule?.id ?? null, decision.ruleName, required, group, priority, submittedBy],
    );
    for (const uid of approvers) {
      await exec(conn, 'INSERT INTO approval_tasks (review_id, contract_id, org_id, user_id) VALUES (?, ?, ?, ?)', [rev.insertId, id, actor.orgId, uid]);
    }
    await bump(conn, id, {
      status: 'in_review',
      current_review_id: rev.insertId,
      decided_rule_id: decision.rule?.id ?? null,
      decided_rule_name: decision.ruleName,
      negotiation_comment: null,
      first_submitted_at: row.first_submitted_at ?? new Date(),
    });
    await audit(conn, actor, 'contract', id, 'contract.submitted', {
      status: { from: row.status, to: 'in_review' },
      round: roundNo,
      rule: decision.ruleName,
      required_approvals: required,
      approvers,
      priority,
    });
    fx.add(() => emailApprovalNeeded(approvers, row, priority));
    announce(fx, actor, id, 'status', { from: row.status, to: 'in_review' });
    return { status: 'in_review' as const };
  });
}

export type ReviewDecision = 'approve' | 'reject' | 'negotiate';

export async function decideReview(actor: Actor, id: number, decisionKind: ReviewDecision, comment?: string): Promise<{ status: ContractStatus }> {
  if (actor.type !== 'user' || actor.role === 'owner') throw forbidden('Only Legal reviewers and Admins can decide on approvals.');
  const text = comment?.trim() ?? '';
  if (decisionKind === 'reject' && !text) throw badRequest('Give a reason for rejecting.');
  if (decisionKind === 'negotiate' && !text) throw badRequest('Say what needs to change.');

  return withContract(actor, id, async (conn, row, fx) => {
    if (row.status !== 'in_review' || !row.current_review_id) throw invalidTransition('This contract is not waiting for approval.');
    const review = await one<{ id: number; required_approvals: number; submitted_by: number | null }>(
      conn,
      "SELECT id, required_approvals, submitted_by FROM contract_reviews WHERE id = ? AND status = 'open' FOR UPDATE",
      [row.current_review_id],
    );
    if (!review) throw invalidTransition('This contract is not waiting for approval.');
    if (review.submitted_by === actor.id) throw forbidden('You cannot approve a contract you submitted.');
    const task = await one<{ id: number }>(conn, "SELECT id FROM approval_tasks WHERE review_id = ? AND user_id = ? AND status = 'pending'", [review.id, actor.id]);
    if (!task) throw forbidden('This contract is not waiting for your approval.');

    const taskStatus = decisionKind === 'approve' ? 'approved' : decisionKind === 'reject' ? 'rejected' : 'negotiation';
    await exec(conn, 'UPDATE approval_tasks SET status = ?, comment = ?, decided_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [taskStatus, text || null, task.id]);

    let next: ContractStatus = 'in_review';
    if (decisionKind === 'approve') {
      const approved = await one<{ n: number }>(conn, "SELECT COUNT(*) AS n FROM approval_tasks WHERE review_id = ? AND status = 'approved'", [review.id]);
      if (Number(approved?.n) >= review.required_approvals) next = 'ready_to_sign';
    } else {
      next = decisionKind === 'reject' ? 'rejected' : 'negotiation';
    }

    if (next !== 'in_review') {
      await exec(conn, "UPDATE contract_reviews SET status = ?, closed_at = CURRENT_TIMESTAMP(3) WHERE id = ?", [
        next === 'ready_to_sign' ? 'approved' : next,
        review.id,
      ]);
      await exec(conn, "UPDATE approval_tasks SET status = 'cancelled' WHERE review_id = ? AND status = 'pending'", [review.id]);
      const set: Record<string, unknown> = { status: next };
      if (next === 'ready_to_sign') set.ready_to_sign_at = new Date();
      if (next === 'rejected') set.rejection_reason = text;
      if (next === 'negotiation') set.negotiation_comment = text;
      await bump(conn, id, set);
    } else {
      await bump(conn, id, {});
    }
    await audit(conn, actor, 'contract', id, `review.${taskStatus}`, {
      ...(next !== row.status ? { status: { from: row.status, to: next } } : {}),
      ...(text ? { comment: text } : {}),
    });
    if (next === 'rejected' || next === 'negotiation') fx.add(() => emailOwnerOutcome(row.owner_id, row, next as 'rejected' | 'negotiation', text));
    announce(fx, actor, id, 'review', { from: row.status, to: next });
    return { status: next };
  });
}

/**
 * Moves a pending approval from one person to another (e.g. holidays). With no
 * `fromUserId` it adds an approver, for when the rule's group had too few people.
 */
export async function reassignApproval(actor: Actor, id: number, toUserId: number, fromUserId?: number): Promise<void> {
  if (actor.type !== 'user' || actor.role !== 'admin') throw forbidden('Only Admins can reassign approvals.');
  await withContract(actor, id, async (conn, row, fx) => {
    if (row.status !== 'in_review' || !row.current_review_id) throw invalidTransition('This contract has no pending approvals.');
    const review = await one<{ id: number; submitted_by: number | null; priority: string }>(conn, 'SELECT id, submitted_by, priority FROM contract_reviews WHERE id = ? FOR UPDATE', [row.current_review_id]);
    if (!review) throw invalidTransition('This contract has no pending approvals.');
    const to = await one<{ id: number; role: string; name: string }>(conn, 'SELECT id, role, name FROM users WHERE id = ? AND org_id = ? AND active = 1', [toUserId, actor.orgId]);
    if (!to || to.role === 'owner') throw badRequest('Approvals can only go to an active Legal reviewer or Admin.');
    if (to.id === review.submitted_by) throw badRequest('That person submitted the contract, so they cannot approve it.');

    const existing = await one<{ id: number; status: string }>(conn, 'SELECT id, status FROM approval_tasks WHERE review_id = ? AND user_id = ?', [review.id, to.id]);
    if (existing && ['pending', 'approved'].includes(existing.status)) throw badRequest(`${to.name} is already an approver on this contract.`);

    if (fromUserId) {
      const from = await one<{ id: number }>(conn, "SELECT id FROM approval_tasks WHERE review_id = ? AND user_id = ? AND status = 'pending'", [review.id, fromUserId]);
      if (!from) throw badRequest('That person has no pending approval on this contract.');
      await exec(conn, "UPDATE approval_tasks SET status = 'reassigned', decided_at = CURRENT_TIMESTAMP(3) WHERE id = ?", [from.id]);
    }
    if (existing) {
      await exec(conn, "UPDATE approval_tasks SET status = 'pending', comment = NULL, decided_at = NULL, reassigned_from = ? WHERE id = ?", [fromUserId ?? null, existing.id]);
    } else {
      await exec(conn, 'INSERT INTO approval_tasks (review_id, contract_id, org_id, user_id, reassigned_from) VALUES (?, ?, ?, ?, ?)', [review.id, id, actor.orgId, to.id, fromUserId ?? null]);
    }
    await bump(conn, id, {});
    await audit(conn, actor, 'contract', id, fromUserId ? 'approval.reassigned' : 'approval.assigned', { from_user_id: fromUserId ?? null, to_user_id: to.id });
    fx.add(() => emailApprovalNeeded([to.id], row, review.priority ?? 'normal'));
    announce(fx, actor, id, 'review');
  });
}

export async function recordSigning(actor: Actor, id: number, signedDate: string): Promise<void> {
  const allowed = (actor.type === 'user' && actor.role === 'admin') || (actor.type === 'api_key' && actor.access === 'read_write');
  if (!allowed) throw forbidden('Only Admins (or a read-write API key) can record a signing.');
  if (!isValidIsoDate(signedDate)) throw badRequest('Give the signing date as YYYY-MM-DD.');
  await withContract(actor, id, async (conn, row, fx, org) => {
    if (row.status !== 'ready_to_sign') throw invalidTransition('Only contracts that are Ready to sign can be marked as signed.');
    if (signedDate > todayInTimezone(org.timezone)) throw badRequest('The signing date cannot be in the future.');
    await bump(conn, id, { status: 'active', signed_date: signedDate });
    await audit(conn, actor, 'contract', id, 'contract.signed', { status: { from: row.status, to: 'active' }, signed_date: signedDate });
    announce(fx, actor, id, 'status', { from: row.status, to: 'active', events: ['contract.signed'], extra: { signed_date: signedDate } });
  });
}

export async function giveNotice(actor: Actor, id: number, now: Date = new Date()): Promise<void> {
  await withContract(actor, id, async (conn, row, fx, org) => {
    assertCanManage(actor, row);
    if (row.status !== 'active') throw invalidTransition('Notice can only be given on an Active contract.');
    const today = todayInTimezone(org.timezone, now);
    if (!row.notice_deadline || today > row.notice_deadline) {
      throw invalidTransition(`The notice deadline (${row.notice_deadline}) has passed in ${org.timezone}, so notice can no longer be given.`);
    }
    await bump(conn, id, { status: 'notice_given', notice_given_at: now, notice_given_by: actorId(actor) });
    await audit(conn, actor, 'contract', id, 'contract.notice_given', { status: { from: 'active', to: 'notice_given' }, org_date: today });
    announce(fx, actor, id, 'status', { from: 'active', to: 'notice_given' });
  });
}

export async function renewManually(actor: Actor, id: number, now: Date = new Date()): Promise<void> {
  await withContract(actor, id, async (conn, row, fx, org) => {
    assertCanManage(actor, row);
    if (row.status !== 'active') throw invalidTransition('Only Active contracts can be renewed.');
    if (row.auto_renew) throw invalidTransition('This contract renews automatically; it cannot be renewed by hand.');
    const today = todayInTimezone(org.timezone, now);
    if (!row.end_date || today >= row.end_date) throw invalidTransition('A contract can only be renewed before its end date.');
    const term = row.renewal_term_months ?? row.term_months;
    if (!term || term <= 0) throw badRequest('Set a renewal term before renewing.');
    await applyRenewal(conn, actor, row, org, term, today, 'manual');
    announce(fx, actor, id, 'renewed', { events: ['contract.renewed'] });
  });
}

/** Shared by manual renewals and the daily check. Returns the new end date. */
export async function applyRenewal(
  conn: Db,
  actor: Actor,
  row: ContractRow,
  org: OrgRow,
  termMonths: number,
  effectiveDate: string,
  kind: 'manual' | 'automatic',
): Promise<{ end_date: string; notice_deadline: string }> {
  const newEnd = addMonths(row.end_date!, termMonths);
  const newDeadline = noticeDeadline(newEnd, row.notice_months ?? org.default_notice_months);
  const newTerm = row.start_date ? termInMonths(row.start_date, newEnd) : row.term_months;
  await exec(
    conn,
    `INSERT INTO renewals (contract_id, org_id, kind, effective_date, previous_end_date, new_end_date, previous_notice_deadline, new_notice_deadline, renewal_term_months, actor_type, actor_id)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [row.id, org.id, kind, effectiveDate, row.end_date, newEnd, row.notice_deadline, newDeadline, termMonths, actor.type, actorId(actor)],
  );
  await bump(conn, row.id, { end_date: newEnd, notice_deadline: newDeadline, term_months: newTerm });
  await audit(conn, actor, 'contract', row.id, kind === 'manual' ? 'contract.renewed' : 'contract.auto_renewed', {
    end_date: { from: row.end_date, to: newEnd },
    notice_deadline: { from: row.notice_deadline, to: newDeadline },
    renewal_term_months: termMonths,
  });
  return { end_date: newEnd, notice_deadline: newDeadline };
}
