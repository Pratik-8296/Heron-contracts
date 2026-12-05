import bcrypt from 'bcryptjs';
import { readFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import type { PoolConnection } from 'mysql2/promise';
import { exec, one, pool, query, tx } from '../db/pool.js';
import { createContract, derive } from '../domain/contracts/service.js';
import { extractTerms } from '../domain/extraction/extract.js';
import { decide, rowToRule } from '../domain/rules.js';
import type { Category, ContractStatus } from '../domain/types.js';
import { encryptField, sha256 } from '../lib/crypto.js';
import { addDays, addMonths, endDateFromTerm, termInMonths, todayInTimezone } from '../lib/dates.js';
import { makePdf } from '../lib/pdfgen.js';
import { ensureBucket, putObject } from '../lib/storage.js';
import { contractLines } from './contractText.js';

export const DEMO_PASSWORD = 'Heron-demo-2026';

interface OrgSeed {
  name: string;
  timezone: string;
  defaultNotice: number;
  domain: string;
  apiKey: string;
  readApiKey: string;
  users: { key: string; name: string; role: 'admin' | 'owner' | 'reviewer'; timezone: string }[];
  counterparties: { name: string; signatory: string; id: string | null }[];
}

const ORGS: OrgSeed[] = [
  {
    name: 'Kestrel Freight Co.',
    timezone: 'Australia/Sydney',
    defaultNotice: 2,
    domain: 'kestrel.example',
    apiKey: 'hk_kestrel1_demo-read-write-key-for-kestrel-freight',
    readApiKey: 'hk_kestrel1_demo-read-only-key-for-kestrel-freight',
    users: [
      { key: 'admin', name: 'Priya Natarajan', role: 'admin', timezone: 'Australia/Sydney' },
      { key: 'admin2', name: 'Sam Whitfield', role: 'admin', timezone: 'Australia/Perth' },
      { key: 'owner', name: 'Tom Becker', role: 'owner', timezone: 'Australia/Sydney' },
      { key: 'owner2', name: 'Lucía Romero', role: 'owner', timezone: 'Australia/Brisbane' },
      { key: 'legal', name: 'Hannah Okafor', role: 'reviewer', timezone: 'Australia/Sydney' },
      { key: 'legal2', name: 'Daniel Weiss', role: 'reviewer', timezone: 'Europe/Berlin' },
    ],
    counterparties: [
      { name: 'Copperleaf Analytics Pty Ltd', signatory: 'Marcus Lee', id: 'PA4471093' },
      { name: 'Lyrebird Payroll Ltd', signatory: 'Jo Hartley', id: 'N-552-019-884' },
      { name: 'Greenhill Advisory Partners', signatory: 'Fiona Greenhill', id: 'PB9930021' },
      { name: 'Saltbush Ventures Pty Ltd', signatory: 'Arjun Mehta', id: null },
      { name: 'Ironbark Property Group', signatory: 'Helen Voss', id: 'DL 0471 223' },
      { name: 'Bluewren Logistics Supplies', signatory: 'Kerry Nguyen', id: 'PC1184576' },
      { name: 'Northgate Cloud Services Inc', signatory: 'Rachel Kim', id: 'US-PP-558120394' },
      { name: 'Quokka Print & Packaging', signatory: 'Ben Ashby', id: 'PD7720145' },
      { name: 'Tidewater Legal Consulting', signatory: 'Olivia Hart', id: 'PE3302718' },
      { name: 'Banksia Office Supplies', signatory: 'Graham Pell', id: 'PF5519930' },
    ],
  },
  {
    name: 'Marlow & Pike Architects',
    timezone: 'Europe/London',
    defaultNotice: 1,
    domain: 'marlowpike.example',
    apiKey: 'hk_marlow01_demo-read-write-key-for-marlow-and-pike',
    readApiKey: 'hk_marlow01_demo-read-only-key-for-marlow-and-pike',
    users: [
      { key: 'admin', name: 'Grace Liu', role: 'admin', timezone: 'Europe/London' },
      { key: 'owner', name: 'Oscar Hale', role: 'owner', timezone: 'Europe/London' },
      { key: 'legal', name: 'Nadia Farouk', role: 'reviewer', timezone: 'Europe/London' },
      { key: 'legal2', name: 'Ben Carter', role: 'reviewer', timezone: 'Europe/Dublin' },
    ],
    counterparties: [
      { name: 'Thameside Studios Ltd', signatory: 'Ellie Ward', id: 'GB-PP-503318822' },
      { name: 'Cobalt Render Farm Ltd', signatory: 'Victor Hale', id: 'GB-DL-HALE9712' },
      { name: 'Pennant Office Lettings', signatory: 'Ruth Abara', id: null },
      { name: 'Ashgrove Structural Engineers LLP', signatory: 'Imran Shah', id: 'GB-PP-771020934' },
      { name: 'Linden CAD Software GmbH', signatory: 'Jonas Becker', id: 'DE-C01X00T47' },
    ],
  },
];

interface ContractSeed {
  title: string;
  category: Category;
  cp: number;
  value: number | null;
  status: ContractStatus;
  owner: string;
  term: number;
  notice: number | null;
  auto: boolean;
  renew: number | null;
  /** Days from today to the notice deadline (Active / Notice given). */
  deadlineIn?: number;
  /** Days from today to the end date (Ended). */
  endIn?: number;
  /** Days from today to the start date (pre-signing states). */
  startIn?: number;
  layout?: 0 | 1 | 2;
  reviewNote?: string;
  partialApprovals?: number;
}

function kestrelContracts(): ContractSeed[] {
  const list: ContractSeed[] = [
    { title: 'Data platform support', category: 'professional_services', cp: 0, value: 84000, status: 'active', owner: 'owner', term: 12, notice: 3, auto: true, renew: 12, deadlineIn: 12 },
    { title: 'Payroll software', category: 'software', cp: 1, value: 36000, status: 'active', owner: 'owner', term: 12, notice: 2, auto: true, renew: 12, deadlineIn: 25, layout: 1 },
    { title: 'Warehouse lease - Botany Road', category: 'lease', cp: 4, value: 1250000, status: 'active', owner: 'owner2', term: 60, notice: 6, auto: false, renew: 36, deadlineIn: 140, layout: 2 },
    { title: 'Fleet telematics platform', category: 'software', cp: 6, value: 192000, status: 'active', owner: 'owner', term: 36, notice: 3, auto: true, renew: 12, deadlineIn: 61 },
    { title: 'Packaging supply 2026', category: 'supply', cp: 7, value: 58000, status: 'active', owner: 'owner2', term: 12, notice: null, auto: false, renew: 12, deadlineIn: 5, layout: 1 },
    { title: 'Cloud backup service', category: 'software', cp: 6, value: 14400, status: 'active', owner: 'owner2', term: 12, notice: 1, auto: true, renew: 12, deadlineIn: 28 },
    { title: 'Security monitoring', category: 'professional_services', cp: 0, value: 66000, status: 'active', owner: 'owner', term: 24, notice: 3, auto: true, renew: 12, deadlineIn: 95 },
    { title: 'Yard lease - Altona', category: 'lease', cp: 4, value: 860000, status: 'active', owner: 'owner2', term: 60, notice: 12, auto: false, renew: 24, deadlineIn: 410, layout: 2 },
    { title: 'Customs brokerage software', category: 'software', cp: 1, value: 75000, status: 'active', owner: 'owner', term: 24, notice: 2, auto: true, renew: 12, deadlineIn: 17, layout: 2 },
    { title: 'Fuel card programme', category: 'other', cp: 7, value: 120000, status: 'active', owner: 'owner', term: 24, notice: 1, auto: false, renew: 12, deadlineIn: 200 },
    { title: 'Freight forwarding advisory', category: 'professional_services', cp: 8, value: 45000, status: 'notice_given', owner: 'owner', term: 12, notice: 1, auto: true, renew: 12, deadlineIn: -10 },
    { title: 'Office cleaning', category: 'supply', cp: 5, value: 22000, status: 'ended', owner: 'owner2', term: 12, notice: 1, auto: false, renew: null, endIn: -20 },
    { title: 'Legacy routing software', category: 'software', cp: 6, value: 30000, status: 'ended', owner: 'owner', term: 24, notice: 3, auto: false, renew: null, endIn: -95 },
    { title: 'Label printers', category: 'supply', cp: 7, value: 18500, status: 'ended', owner: 'owner2', term: 12, notice: null, auto: false, renew: null, endIn: -210, layout: 1 },
    { title: 'Greenhill strategy review', category: 'professional_services', cp: 2, value: 145000, status: 'ready_to_sign', owner: 'owner', term: 18, notice: 3, auto: false, renew: null, startIn: 30, layout: 1 },
    { title: 'HR advisory retainer', category: 'professional_services', cp: 2, value: 27000, status: 'ready_to_sign', owner: 'owner2', term: 12, notice: 1, auto: true, renew: 12, startIn: 14 },
    { title: 'Courier API integration', category: 'software', cp: 6, value: 310000, status: 'in_review', owner: 'owner', term: 24, notice: 3, auto: true, renew: 12, startIn: 20, partialApprovals: 1 },
    { title: 'Mutual NDA - Saltbush', category: 'confidentiality', cp: 3, value: 0, status: 'in_review', owner: 'owner', term: 24, notice: 1, auto: false, renew: null, startIn: 10 },
    { title: 'Depot lease - Kewdale', category: 'lease', cp: 4, value: 210000, status: 'in_review', owner: 'owner2', term: 36, notice: 6, auto: false, renew: 36, startIn: 60, layout: 2 },
    { title: 'Linehaul subcontracting', category: 'supply', cp: 5, value: 88000, status: 'in_review', owner: 'owner2', term: 12, notice: 2, auto: false, renew: null, startIn: 21 },
    { title: 'Pallet supply', category: 'supply', cp: 5, value: 96000, status: 'negotiation', owner: 'owner2', term: 24, notice: 2, auto: true, renew: 12, startIn: 40, reviewNote: 'Cap the yearly price escalation at 3% and add a termination-for-convenience clause.' },
    { title: 'Stationery panel', category: 'supply', cp: 9, value: 12000, status: 'rejected', owner: 'owner', term: 12, notice: 1, auto: false, renew: null, startIn: 15 },
    { title: 'Marketing agency retainer', category: 'other', cp: 8, value: 54000, status: 'rejected', owner: 'owner', term: 12, notice: 1, auto: true, renew: 12, startIn: 25, reviewNote: 'Duplicates the existing agency arrangement; procurement asked us not to proceed.' },
    { title: 'Driver training programme', category: 'professional_services', cp: 8, value: 38000, status: 'draft', owner: 'owner', term: 12, notice: 1, auto: false, renew: null, startIn: 45 },
    { title: 'Forklift maintenance', category: 'supply', cp: 5, value: null, status: 'draft', owner: 'owner2', term: 24, notice: 2, auto: true, renew: 12, startIn: 30, layout: 2 },
  ];
  // Spread more Active contracts over the next year for the deadlines report.
  const extra: [string, Category, number, number][] = [
    ['Racking inspection', 'professional_services', 0, 19000],
    ['Pallet wrap supply', 'supply', 7, 41000],
    ['Dock door servicing', 'supply', 5, 23500],
    ['Route optimisation SaaS', 'software', 6, 132000],
    ['Payroll audit', 'professional_services', 2, 16000],
    ['Satellite office lease', 'lease', 4, 340000],
    ['Hi-vis workwear', 'supply', 5, 12800],
    ['Data warehouse licences', 'software', 0, 98000],
    ['Insurance broking', 'professional_services', 8, 30000],
    ['Print management', 'supply', 7, 26500],
    ['Tyre supply', 'supply', 5, 155000],
  ];
  extra.forEach(([title, category, cp, value], i) => {
    list.push({ title, category, cp, value, status: 'active', owner: i % 2 ? 'owner2' : 'owner', term: 12 + (i % 3) * 12, notice: i % 4 === 0 ? null : 1 + (i % 3), auto: i % 2 === 0, renew: 12, deadlineIn: 35 + i * 30, layout: (i % 3) as 0 | 1 | 2 });
  });
  return list;
}

function marlowContracts(): ContractSeed[] {
  return [
    { title: 'Render farm capacity', category: 'software', cp: 1, value: 64000, status: 'active', owner: 'owner', term: 12, notice: 1, auto: true, renew: 12, deadlineIn: 21 },
    { title: 'CAD licences', category: 'software', cp: 4, value: 118000, status: 'active', owner: 'owner', term: 36, notice: 3, auto: true, renew: 12, deadlineIn: 120, layout: 2 },
    { title: 'Studio lease - Shoreditch', category: 'lease', cp: 2, value: 720000, status: 'active', owner: 'owner', term: 60, notice: 6, auto: false, renew: 36, deadlineIn: 300 },
    { title: 'Structural engineering panel', category: 'professional_services', cp: 3, value: 150000, status: 'active', owner: 'owner', term: 24, notice: 2, auto: false, renew: 12, deadlineIn: 75, layout: 1 },
    { title: 'Model making', category: 'supply', cp: 0, value: 22000, status: 'ended', owner: 'owner', term: 12, notice: 1, auto: false, renew: null, endIn: -30 },
    { title: 'Photography framework', category: 'professional_services', cp: 0, value: 31000, status: 'ready_to_sign', owner: 'owner', term: 12, notice: 1, auto: false, renew: null, startIn: 20 },
    { title: 'Visualisation outsourcing', category: 'professional_services', cp: 1, value: 185000, status: 'in_review', owner: 'owner', term: 18, notice: 2, auto: false, renew: null, startIn: 30, layout: 1 },
    { title: 'Site survey services', category: 'professional_services', cp: 3, value: 42000, status: 'negotiation', owner: 'owner', term: 12, notice: 1, auto: true, renew: 12, startIn: 25, reviewNote: 'Liability cap is too low for survey work; ask for 2x fees.' },
    { title: 'Mutual NDA - Thameside', category: 'confidentiality', cp: 0, value: null, status: 'draft', owner: 'owner', term: 24, notice: 1, auto: false, renew: null, startIn: 7 },
  ];
}

function rulesFor(orgIndex: number, cpIds: number[], userIds: Record<string, number>) {
  if (orgIndex === 0) {
    return [
      { name: 'Blocked supplier', combinator: 'and', conditions: [{ field: 'counterparty_id', op: 'in', value: [cpIds[9]] }], outcome_type: 'auto_reject', reject_reason: 'Banksia Office Supplies is on the blocked supplier list (audit finding, March 2026).' },
      { name: 'High value: two Legal approvals', combinator: 'and', conditions: [{ field: 'value', op: 'gt', value: 250000 }], outcome_type: 'require_approval', required_approvals: 2, approver_group: 'reviewers', priority: 'high' },
      { name: 'Property leases need an Admin', combinator: 'and', conditions: [{ field: 'category', op: 'eq', value: 'lease' }], outcome_type: 'require_approval', required_approvals: 1, approver_group: 'admins', priority: 'normal' },
      { name: 'Auto-renewing software or long terms', combinator: 'or', conditions: [{ field: 'term_months', op: 'gt', value: 36 }, { field: 'auto_renew', op: 'eq', value: true }], outcome_type: 'require_approval', required_approvals: 1, approver_group: 'reviewers', priority: 'high' },
      { name: 'NDAs fast track', combinator: 'and', conditions: [{ field: 'category', op: 'eq', value: 'confidentiality' }], outcome_type: 'require_approval', required_approvals: 1, approver_group: 'users', approver_user_ids: [userIds.legal2], priority: 'low' },
      { name: 'Supply contracts to Hannah (paused)', combinator: 'and', conditions: [{ field: 'category', op: 'in', value: ['supply'] }], outcome_type: 'require_approval', required_approvals: 1, approver_group: 'users', approver_user_ids: [userIds.legal], priority: 'normal', enabled: false },
    ];
  }
  return [
    { name: 'Over £100k: two approvals', combinator: 'and', conditions: [{ field: 'value', op: 'gt', value: 100000 }], outcome_type: 'require_approval', required_approvals: 2, approver_group: 'reviewers', priority: 'high' },
    { name: 'Professional services', combinator: 'and', conditions: [{ field: 'category', op: 'in', value: ['professional_services', 'other'] }], outcome_type: 'require_approval', required_approvals: 1, approver_group: 'reviewers', priority: 'normal' },
  ];
}

const daysAgo = (n: number) => new Date(Date.now() - n * 86_400_000);
const datetimeOn = (iso: string, hour = 10) => new Date(`${iso}T${String(hour).padStart(2, '0')}:00:00Z`);

export async function seed(opts: { reset: boolean }): Promise<void> {
  const existing = await one<{ n: number }>(pool, 'SELECT COUNT(*) AS n FROM organisations');
  if (Number(existing?.n) > 0 && !opts.reset) {
    console.log('The database already has data; nothing to do. Run "seed --reset" to wipe and seed again.');
    return;
  }
  if (opts.reset) await wipe();
  await ensureBucket();
  const hash = await bcrypt.hash(DEMO_PASSWORD, 10);

  for (const [orgIndex, o] of ORGS.entries()) {
    const orgId = (await exec(pool, 'INSERT INTO organisations (name, timezone, default_notice_months) VALUES (?, ?, ?)', [o.name, o.timezone, o.defaultNotice])).insertId;
    const userIds: Record<string, number> = {};
    for (const u of o.users) {
      userIds[u.key] = (await exec(pool, 'INSERT INTO users (org_id, email, name, password_hash, role, timezone) VALUES (?, ?, ?, ?, ?, ?)', [orgId, `${u.key}@${o.domain}`, u.name, hash, u.role, u.timezone])).insertId;
    }
    const cpIds: number[] = [];
    for (const cp of o.counterparties) {
      cpIds.push((await exec(pool, 'INSERT INTO counterparties (org_id, name, signatory_name, signatory_id_cipher, signatory_id_updated_at) VALUES (?, ?, ?, ?, ?)', [orgId, cp.name, cp.signatory, cp.id ? encryptField(cp.id) : null, cp.id ? daysAgo(200) : null])).insertId);
    }
    const rules = rulesFor(orgIndex, cpIds, userIds);
    for (const [i, r] of rules.entries()) {
      await exec(
        pool,
        `INSERT INTO approval_rules (org_id, name, position, enabled, combinator, conditions, outcome_type, required_approvals, approver_group, approver_user_ids, priority, reject_reason)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [orgId, r.name, i + 1, (r as any).enabled === false ? 0 : 1, r.combinator, JSON.stringify(r.conditions), r.outcome_type, (r as any).required_approvals ?? null, (r as any).approver_group ?? null, (r as any).approver_user_ids ? JSON.stringify((r as any).approver_user_ids) : null, (r as any).priority ?? null, (r as any).reject_reason ?? null],
      );
    }
    await exec(pool, "INSERT INTO api_keys (org_id, name, key_prefix, key_hash, access, rate_limit_per_minute, created_by) VALUES (?, 'Demo procurement system', ?, ?, 'read_write', 120, ?)", [orgId, o.apiKey.split('_').slice(0, 2).join('_'), sha256(o.apiKey), userIds.admin]);
    await exec(pool, "INSERT INTO api_keys (org_id, name, key_prefix, key_hash, access, rate_limit_per_minute, created_by) VALUES (?, 'Demo reporting (read-only)', ?, ?, 'read', 120, ?)", [orgId, o.readApiKey.split("_").slice(0, 2).join("_"), sha256(o.readApiKey), userIds.admin]);

    const ruleRows = (await query(pool, 'SELECT * FROM approval_rules WHERE org_id = ? ORDER BY position', [orgId])).map(rowToRule);
    const today = todayInTimezone(o.timezone);
    const specs = orgIndex === 0 ? kestrelContracts() : marlowContracts();
    for (const [i, spec] of specs.entries()) {
      await tx((conn) => seedContract(conn, { orgId, org: o, today, spec, index: i, userIds, cpIds, rules: ruleRows }));
    }
    console.log(`Seeded ${o.name}: ${o.users.length} users, ${cpIds.length} counterparties, ${rules.length} rules, ${specs.length} contracts`);

    // The provided sample PDFs go through the real pipeline (upload → worker reads them).
    if (orgIndex === 0) {
      const dir = process.env.SAMPLES_DIR ?? join(process.cwd(), 'samples');
      for (const f of ['sample-1.pdf', 'sample-2.pdf', 'sample-3.pdf']) {
        const p = join(dir, f);
        if (!existsSync(p)) continue;
        await createContract(
          { type: 'user', id: userIds.owner!, orgId, role: 'owner', name: 'Tom Becker', email: `owner@${o.domain}` },
          { file: readFileSync(p), filename: f, externalRef: null },
        );
      }
    }
  }
}

async function seedContract(
  conn: PoolConnection,
  ctx: { orgId: number; org: OrgSeed; today: string; spec: ContractSeed; index: number; userIds: Record<string, number>; cpIds: number[]; rules: ReturnType<typeof rowToRule>[] },
): Promise<void> {
  const { orgId, org, today, spec, userIds, cpIds } = ctx;
  const notice = spec.notice ?? org.defaultNotice;
  let start: string;
  let end: string;
  if (spec.deadlineIn !== undefined) {
    end = addMonths(addDays(today, spec.deadlineIn), notice);
    start = addDays(addMonths(end, -spec.term), 1);
  } else if (spec.endIn !== undefined) {
    end = addDays(today, spec.endIn);
    start = addDays(addMonths(end, -spec.term), 1);
  } else {
    start = addDays(today, spec.startIn ?? 30);
    end = endDateFromTerm(start, spec.term);
  }
  if (spec.layout === 1) end = endDateFromTerm(start, spec.term);

  const cpName = org.counterparties[spec.cp]!.name;
  const lines = contractLines({ title: spec.title, category: spec.category, counterparty: cpName, value: spec.value, start, end, term: spec.term, notice: spec.notice, autoRenew: spec.auto, renewalTerm: spec.renew }, spec.layout ?? 0);
  const pdf = makePdf(lines);
  const key = `orgs/${orgId}/contracts/seed/${ctx.index + 1}-${spec.title.toLowerCase().replace(/[^a-z0-9]+/g, '-')}.pdf`;
  await putObject(key, pdf, 'application/pdf');
  const extraction = extractTerms(lines.join('\n'), 1);

  const ownerId = userIds[spec.owner]!;
  const owner = org.users.find((u) => u.key === spec.owner)!;
  const derived = derive({ start_date: start, end_date: end, notice_months: spec.notice }, { default_notice_months: org.defaultNotice });
  const createdAt = spec.status === 'draft' ? daysAgo(2 + ctx.index % 5) : datetimeOn(addDays(start, -40 - (ctx.index % 20)));

  const res = await exec(
    conn,
    `INSERT INTO contracts (org_id, owner_id, counterparty_id, title, category, value, start_date, end_date, term_months, notice_months, auto_renew, renewal_term_months,
       notice_deadline, status, processing_status, extraction, created_via, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'draft', 'done', ?, 'seed', ?)`,
    [orgId, ownerId, cpIds[spec.cp], spec.title, spec.category, spec.value, start, end, termInMonths(start, end), spec.notice, spec.auto ? 1 : 0, spec.renew, derived.notice_deadline, JSON.stringify(extraction), createdAt],
  );
  const id = res.insertId;
  await exec(conn, 'INSERT INTO contract_documents (contract_id, org_id, version_no, storage_key, filename, size_bytes, sha256, uploaded_by, text_content, page_count, created_at) VALUES (?, ?, 1, ?, ?, ?, ?, ?, ?, 1, ?)', [
    id, orgId, key, `${spec.title.replace(/[^\w -]+/g, '')}.pdf`, pdf.length, sha256(pdf), ownerId, lines.join('\n'), createdAt,
  ]);
  const ownerLabel = `${owner.name} <${spec.owner}@${org.domain}>`;
  const log = (action: string, at: Date, label: string, actorType: 'user' | 'system', actorId: number | null, changes: unknown = null) =>
    exec(conn, 'INSERT INTO audit_log (org_id, entity_type, entity_id, action, actor_type, actor_id, actor_label, changes, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)', [orgId, 'contract', id, action, actorType, actorId, label, changes ? JSON.stringify(changes) : null, at]);
  await log('contract.created', createdAt, ownerLabel, 'user', ownerId, { filename: `${spec.title}.pdf` });
  await log('contract.read', new Date(createdAt.getTime() + 4000), 'Contract reading', 'system', null, { document_version: 1 });
  if (spec.status === 'draft') return;

  // Everything else went through review.
  const decision = decide(ctx.rules, { value: spec.value, category: spec.category, term_months: termInMonths(start, end), auto_renew: spec.auto, counterparty_id: cpIds[spec.cp]! });
  const submittedAt = new Date(createdAt.getTime() + 86_400_000 * (1 + (ctx.index % 3)));
  const reviewers = org.users.filter((u) => u.role === 'reviewer').map((u) => u.key);
  const admins = org.users.filter((u) => u.role === 'admin').map((u) => u.key);
  const nameOf = (k: string) => org.users.find((u) => u.key === k)!;
  const labelOf = (k: string) => `${nameOf(k).name} <${k}@${org.domain}>`;
  await log('contract.submitted', submittedAt, ownerLabel, 'user', ownerId, { status: { from: 'draft', to: 'in_review' }, rule: decision.ruleName });

  if (decision.outcome.type === 'auto_reject') {
    const rev = await exec(conn, "INSERT INTO contract_reviews (contract_id, org_id, round_no, rule_id, rule_name, outcome_type, status, submitted_by, submitted_at, closed_at) VALUES (?, ?, 1, ?, ?, 'auto_reject', 'rejected', ?, ?, ?)", [id, orgId, decision.rule?.id ?? null, decision.ruleName, ownerId, submittedAt, submittedAt]);
    await exec(conn, "UPDATE contracts SET status = 'rejected', rejection_reason = ?, current_review_id = ?, decided_rule_id = ?, decided_rule_name = ?, first_submitted_at = ? WHERE id = ?", [decision.outcome.reason, rev.insertId, decision.rule?.id ?? null, decision.ruleName, submittedAt, id]);
    await log('contract.auto_rejected', submittedAt, 'Approval rules', 'system', null, { status: { from: 'in_review', to: 'rejected' }, reason: decision.outcome.reason });
    return;
  }

  const { required, group, userIds: named, priority } = decision.outcome;
  const poolKeys = group === 'admins' ? admins : group === 'users' ? org.users.filter((u) => named.includes(userIds[u.key]!)).map((u) => u.key) : reviewers;
  const approverKeys = poolKeys.filter((k) => userIds[k] !== ownerId);
  const rev = await exec(conn, "INSERT INTO contract_reviews (contract_id, org_id, round_no, rule_id, rule_name, outcome_type, required_approvals, approver_group, priority, status, submitted_by, submitted_at) VALUES (?, ?, 1, ?, ?, 'require_approval', ?, ?, ?, 'open', ?, ?)", [id, orgId, decision.rule?.id ?? null, decision.ruleName, required, group, priority, ownerId, submittedAt]);
  const reviewId = rev.insertId;
  const decidedAt = new Date(submittedAt.getTime() + 86_400_000 * (1 + (ctx.index * 7) % 12) + 3_600_000 * (ctx.index % 9));
  const set: Record<string, unknown> = { current_review_id: reviewId, decided_rule_id: decision.rule?.id ?? null, decided_rule_name: decision.ruleName, first_submitted_at: submittedAt };

  if (spec.status === 'in_review') {
    for (const [n, k] of approverKeys.entries()) {
      const approved = n < (spec.partialApprovals ?? 0);
      await exec(conn, 'INSERT INTO approval_tasks (review_id, contract_id, org_id, user_id, status, decided_at) VALUES (?, ?, ?, ?, ?, ?)', [reviewId, id, orgId, userIds[k], approved ? 'approved' : 'pending', approved ? decidedAt : null]);
      if (approved) await log('review.approved', decidedAt, labelOf(k), 'user', userIds[k]!);
    }
    set.status = 'in_review';
  } else if (spec.status === 'negotiation' || spec.status === 'rejected') {
    const decider = approverKeys[0]!;
    const outcome = spec.status;
    for (const k of approverKeys) {
      const mine = k === decider;
      await exec(conn, 'INSERT INTO approval_tasks (review_id, contract_id, org_id, user_id, status, comment, decided_at) VALUES (?, ?, ?, ?, ?, ?, ?)', [reviewId, id, orgId, userIds[k], mine ? outcome : 'cancelled', mine ? spec.reviewNote : null, mine ? decidedAt : null]);
    }
    await exec(conn, 'UPDATE contract_reviews SET status = ?, closed_at = ? WHERE id = ?', [outcome, decidedAt, reviewId]);
    set.status = outcome;
    if (outcome === 'rejected') set.rejection_reason = spec.reviewNote ?? 'Not approved.';
    else set.negotiation_comment = spec.reviewNote;
    await log(`review.${outcome}`, decidedAt, labelOf(decider), 'user', userIds[decider]!, { status: { from: 'in_review', to: outcome }, comment: spec.reviewNote });
  } else {
    // Approved, then possibly signed, given notice, ended.
    const approvers = approverKeys.slice(0, required);
    for (const k of approverKeys) {
      const approved = approvers.includes(k);
      await exec(conn, 'INSERT INTO approval_tasks (review_id, contract_id, org_id, user_id, status, decided_at) VALUES (?, ?, ?, ?, ?, ?)', [reviewId, id, orgId, userIds[k], approved ? 'approved' : 'cancelled', approved ? decidedAt : null]);
      if (approved) await log('review.approved', decidedAt, labelOf(k), 'user', userIds[k]!, approvers.indexOf(k) === approvers.length - 1 ? { status: { from: 'in_review', to: 'ready_to_sign' } } : null);
    }
    await exec(conn, "UPDATE contract_reviews SET status = 'approved', closed_at = ? WHERE id = ?", [decidedAt, reviewId]);
    set.ready_to_sign_at = decidedAt;
    set.status = spec.status;
    if (['active', 'notice_given', 'ended'].includes(spec.status)) {
      const signed = addDays(start, -3) < today ? addDays(start, -3) : today;
      set.signed_date = signed;
      await log('contract.signed', datetimeOn(signed, 9), labelOf('admin'), 'user', userIds.admin!, { status: { from: 'ready_to_sign', to: 'active' }, signed_date: signed });
    }
    if (spec.status === 'notice_given') {
      const at = datetimeOn(addDays(derived.notice_deadline!, -6), 3);
      set.notice_given_at = at;
      set.notice_given_by = ownerId;
      await log('contract.notice_given', at, ownerLabel, 'user', ownerId, { status: { from: 'active', to: 'notice_given' } });
    }
    if (spec.status === 'ended') {
      await log('contract.ended', datetimeOn(addDays(end, 1), 1), 'Daily check', 'system', null, { status: { from: 'active', to: 'ended' } });
    }
    if (spec.status === 'active' && spec.deadlineIn !== undefined && spec.deadlineIn <= 30) {
      // Already reminded, so the first daily check doesn't flood the inbox.
      set.reminder_sent_for = derived.notice_deadline;
    }
  }
  const keys = Object.keys(set);
  await exec(conn, `UPDATE contracts SET ${keys.map((k) => `${k} = ?`).join(', ')} WHERE id = ?`, [...keys.map((k) => set[k]), id]);
}

async function wipe(): Promise<void> {
  const tables = ['contract_comments', 'daily_check_runs', 'exports', 'webhook_deliveries', 'webhooks', 'api_keys', 'audit_log', 'renewals', 'approval_tasks', 'contract_reviews', 'contract_documents', 'contracts', 'approval_rules', 'counterparties', 'users', 'organisations'];
  const conn = await pool.getConnection();
  try {
    await conn.query('SET FOREIGN_KEY_CHECKS = 0');
    for (const t of tables) await conn.query(`TRUNCATE TABLE ${t}`);
    await conn.query('SET FOREIGN_KEY_CHECKS = 1');
  } finally {
    conn.release();
  }
}

export { ORGS };
