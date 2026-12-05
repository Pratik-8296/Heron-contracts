import { exec, one, pool, query } from '../db/pool.js';
import { CATEGORIES, type Category, type ContractStatus } from '../domain/types.js';
import { sha256 } from '../lib/crypto.js';
import { addDays, addMonths, endDateFromTerm, noticeDeadline, termInMonths, todayInTimezone } from '../lib/dates.js';
import { makePdf } from '../lib/pdfgen.js';
import { ensureBucket, putObject } from '../lib/storage.js';

/** Small deterministic PRNG so runs are reproducible. */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const NOUNS: Record<Category, string[]> = {
  software: ['Platform licence', 'SaaS subscription', 'Analytics seats', 'Support plan', 'Hosting', 'API access'],
  professional_services: ['Advisory retainer', 'Consulting engagement', 'Audit services', 'Implementation services', 'Training'],
  lease: ['Warehouse lease', 'Office lease', 'Yard lease', 'Equipment lease'],
  supply: ['Packaging supply', 'Fuel supply', 'Spare parts', 'Uniform supply', 'Pallet supply'],
  confidentiality: ['Mutual NDA', 'Confidentiality deed'],
  other: ['Sponsorship', 'Insurance', 'Membership'],
};
const PLACES = ['Botany', 'Kewdale', 'Altona', 'Eagle Farm', 'Wingfield', 'Parkhurst', 'Derrimut', 'Yennora', 'Truganina', 'Pinkenba'];
const CP_WORDS = ['Acacia', 'Banksia', 'Coolabah', 'Dingo', 'Emu', 'Fern', 'Galah', 'Heath', 'Ibis', 'Jarrah', 'Karri', 'Lorikeet', 'Mallee', 'Numbat', 'Orchid', 'Possum', 'Quandong', 'Rosella', 'Spinifex', 'Tuart', 'Urchin', 'Wattle', 'Yabby', 'Zamia'];
const CP_SUFFIX = ['Pty Ltd', 'Ltd', 'Group', 'Partners', 'Services Pty Ltd', 'Holdings Ltd', 'Co.'];

// Rough mix of states a mature organisation would have.
const STATUS_MIX: [ContractStatus, number][] = [
  ['active', 0.52],
  ['ended', 0.14],
  ['notice_given', 0.04],
  ['draft', 0.08],
  ['in_review', 0.07],
  ['negotiation', 0.03],
  ['rejected', 0.04],
  ['ready_to_sign', 0.08],
];

export async function loadLarge(opts: { count: number; orgId?: number }): Promise<void> {
  const started = Date.now();
  const org = await one<{ id: number; timezone: string; default_notice_months: number }>(
    pool,
    opts.orgId ? 'SELECT id, timezone, default_notice_months FROM organisations WHERE id = ?' : 'SELECT id, timezone, default_notice_months FROM organisations ORDER BY id LIMIT 1',
    opts.orgId ? [opts.orgId] : [],
  );
  if (!org) throw new Error('No organisation found. Run the seed first.');
  const owners = await query<{ id: number }>(pool, "SELECT id FROM users WHERE org_id = ? AND role IN ('owner','admin') AND active = 1", [org.id]);
  const reviewers = await query<{ id: number }>(pool, "SELECT id FROM users WHERE org_id = ? AND role = 'reviewer' AND active = 1", [org.id]);
  if (!owners.length || !reviewers.length) throw new Error('The organisation needs owners and reviewers. Run the seed first.');

  const runTag = Date.now().toString(36).toUpperCase();
  const random = rng(Number.parseInt(runTag, 36) % 2 ** 31);
  const pick = <T>(arr: T[]) => arr[Math.floor(random() * arr.length)]!;

  // Counterparties for the bulk data.
  const cpRows: unknown[][] = [];
  for (let i = 0; i < 400; i++) cpRows.push([org.id, `${pick(CP_WORDS)} ${pick(CP_WORDS)} ${pick(CP_SUFFIX)}`, `Signatory ${i + 1}`]);
  const cpStart = (await exec(pool, 'INSERT INTO counterparties (org_id, name, signatory_name) VALUES ?', [cpRows])).insertId;
  const cpIds = Array.from({ length: cpRows.length }, (_, i) => cpStart + i);

  // One shared PDF object backs all bulk contracts (they are for scale testing).
  await ensureBucket();
  const pdf = makePdf(['BULK LOADED CONTRACT', 'This document stands in for bulk-loaded test contracts.']);
  const docKey = `orgs/${org.id}/contracts/bulk/${runTag}.pdf`;
  await putObject(docKey, pdf, 'application/pdf');
  const pdfHash = sha256(pdf);

  const today = todayInTimezone(org.timezone);
  const BATCH = 4000;
  let inserted = 0;
  const cumulative = STATUS_MIX.reduce<[ContractStatus, number][]>((acc, [s, p]) => [...acc, [s, (acc.at(-1)?.[1] ?? 0) + p]], []);
  console.log(`Loading ${opts.count.toLocaleString()} contracts into organisation ${org.id} (tag ${runTag})...`);

  while (inserted < opts.count) {
    const n = Math.min(BATCH, opts.count - inserted);
    const rows: unknown[][] = [];
    for (let i = 0; i < n; i++) {
      const seq = inserted + i + 1;
      const r = random();
      const status = cumulative.find(([, c]) => r <= c)?.[0] ?? 'active';
      const category = CATEGORIES[Math.floor(random() ** 1.4 * CATEGORIES.length)]!;
      const term = pick([6, 12, 12, 12, 24, 24, 36, 48, 60]);
      const noticeOwn = random() < 0.3 ? null : pick([1, 1, 2, 3, 3, 6]);
      const notice = noticeOwn ?? org.default_notice_months;
      const auto = random() < 0.45;
      let end: string;
      if (status === 'ended') end = addDays(today, -1 - Math.floor(random() * 900));
      else if (status === 'active') end = addMonths(addDays(today, Math.floor(random() * 1100)), notice);
      else if (status === 'notice_given') end = addDays(today, 1 + Math.floor(random() * 200));
      else end = endDateFromTerm(addDays(today, Math.floor(random() * 120)), term);
      const start = addDays(addMonths(end, -term), 1);
      const value = random() < 0.03 ? null : Math.round(Math.exp(7 + random() * 7.5) / 10) * 10;
      const deadline = noticeDeadline(end, notice);
      const submitted = !['draft'].includes(status);
      const approved = ['ready_to_sign', 'active', 'notice_given', 'ended'].includes(status);
      const createdAt = new Date(`${addDays(start, -30 - Math.floor(random() * 60))}T09:00:00Z`);
      const firstSubmitted = submitted ? new Date(createdAt.getTime() + 86_400_000 * (1 + random() * 5)) : null;
      const rts = approved && firstSubmitted ? new Date(firstSubmitted.getTime() + 86_400_000 * (0.5 + random() * 14)) : null;
      rows.push([
        org.id,
        pick(owners).id,
        pick(cpIds),
        `${pick(NOUNS[category])} - ${pick(PLACES)}`,
        category,
        value,
        start,
        end,
        termInMonths(start, end),
        noticeOwn,
        auto ? 1 : 0,
        auto || random() < 0.5 ? pick([12, 12, 24]) : null,
        deadline,
        status,
        'done',
        ['active', 'notice_given', 'ended'].includes(status) ? addDays(start, -2) : null,
        status === 'rejected' ? 'Terms not acceptable (bulk data)' : null,
        status === 'negotiation' ? 'Please revise the liability clause (bulk data)' : null,
        firstSubmitted,
        rts,
        status === 'active' && deadline >= today && deadline <= addDays(today, 30) ? deadline : null,
        `BULK-${runTag}-${String(seq).padStart(6, '0')}`,
        'seed',
        createdAt,
        status === 'notice_given' ? new Date() : null,
      ]);
    }
    await exec(
      pool,
      `INSERT INTO contracts (org_id, owner_id, counterparty_id, title, category, value, start_date, end_date, term_months, notice_months, auto_renew, renewal_term_months,
         notice_deadline, status, processing_status, signed_date, rejection_reason, negotiation_comment, first_submitted_at, ready_to_sign_at, reminder_sent_for,
         external_ref, created_via, created_at, notice_given_at) VALUES ?`,
      [rows],
    );
    inserted += n;
    if (inserted % 20000 === 0 || inserted === opts.count) {
      console.log(`  ${inserted.toLocaleString()} contracts (${((Date.now() - started) / 1000).toFixed(1)}s)`);
    }
  }

  const like = `BULK-${runTag}-%`;
  console.log('Adding documents, reviews and approvals...');
  await exec(
    pool,
    `INSERT INTO contract_documents (contract_id, org_id, version_no, storage_key, filename, size_bytes, sha256, uploaded_by, created_at)
     SELECT id, org_id, 1, ?, CONCAT(external_ref, '.pdf'), ?, ?, owner_id, created_at FROM contracts WHERE org_id = ? AND external_ref LIKE ?`,
    [docKey, pdf.length, pdfHash, org.id, like],
  );
  // One review round per submitted contract; open for those still in review.
  await exec(
    pool,
    `INSERT INTO contract_reviews (contract_id, org_id, round_no, rule_name, outcome_type, required_approvals, approver_group, priority, status, submitted_by, submitted_at, closed_at)
     SELECT id, org_id, 1, 'Default: one Legal reviewer', 'require_approval', 1, 'reviewers', ELT(1 + (id % 4), 'low', 'normal', 'high', 'urgent'),
       CASE status WHEN 'in_review' THEN 'open' WHEN 'negotiation' THEN 'negotiation' WHEN 'rejected' THEN 'rejected' ELSE 'approved' END,
       owner_id, first_submitted_at, CASE WHEN status = 'in_review' THEN NULL ELSE COALESCE(ready_to_sign_at, first_submitted_at) END
     FROM contracts WHERE org_id = ? AND external_ref LIKE ? AND status <> 'draft'`,
    [org.id, like],
  );
  await exec(
    pool,
    `UPDATE contracts c JOIN contract_reviews r ON r.contract_id = c.id SET c.current_review_id = r.id, c.decided_rule_name = r.rule_name
     WHERE c.org_id = ? AND c.external_ref LIKE ?`,
    [org.id, like],
  );
  // Each review is assigned to one reviewer, chosen by contract id.
  const reviewerIds = reviewers.map((r) => r.id);
  await exec(
    pool,
    `INSERT INTO approval_tasks (review_id, contract_id, org_id, user_id, status, decided_at)
     SELECT r.id, r.contract_id, r.org_id, ELT(1 + (r.contract_id % ?), ${reviewerIds.map(() => '?').join(', ')}),
       CASE r.status WHEN 'open' THEN 'pending' ELSE r.status END, r.closed_at
     FROM contract_reviews r JOIN contracts c ON c.id = r.contract_id WHERE c.org_id = ? AND c.external_ref LIKE ?`,
    [reviewerIds.length, ...reviewerIds, org.id, like],
  );
  console.log(`Done: ${opts.count.toLocaleString()} contracts in ${((Date.now() - started) / 1000).toFixed(1)}s.`);
}
