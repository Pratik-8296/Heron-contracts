import { exec, one, pool, query, tx } from '../db/pool.js';
import { systemActor, type Actor } from '../lib/actor.js';
import { audit } from '../lib/audit.js';
import { addDays, isValidIsoDate, todayInTimezone } from '../lib/dates.js';
import { logger } from '../lib/logger.js';
import { emitContractChanged } from '../lib/realtime.js';
import { toPublicContract } from './contracts/dto.js';
import { loadContractView } from './contracts/repo.js';
import { applyRenewal } from './contracts/service.js';
import { emailNoticeDeadlineApproaching } from './notifications.js';
import { getOrg } from './orgs.js';
import type { ContractRow, OrgRow, WebhookEvent } from './types.js';
import { dispatchWebhookEvent } from './webhooks.js';

export interface DailyCheckStats {
  org_id: number;
  date: string;
  renewed: number;
  ended: number;
  reminders: number;
  errors: number;
}

const BATCH = 500;

/**
 * The daily background check for one organisation, as of calendar date `date`:
 *   1. Active, auto-renewing contracts with no notice whose deadline has passed
 *      renew (the day after the deadline), possibly several times when
 *      catching up on a far-future test date.
 *   2. Active / Notice given contracts whose end date has passed become Ended.
 *   3. Owners and Admins are emailed once when a notice deadline is ≤ 30 days away.
 * Re-running for the same date changes nothing.
 */
export async function runDailyCheckForOrg(orgId: number, date: string, triggeredBy: string): Promise<DailyCheckStats> {
  if (!isValidIsoDate(date)) throw new Error(`Invalid date ${date}`);
  const org = await getOrg(pool, orgId);
  const actor = systemActor(orgId, triggeredBy === 'schedule' ? 'Daily check' : `Daily check (run manually for ${date})`);
  const stats: DailyCheckStats = { org_id: orgId, date, renewed: 0, ended: 0, reminders: 0, errors: 0 };
  const run = await exec(pool, 'INSERT INTO daily_check_runs (org_id, run_date, triggered_by) VALUES (?, ?, ?)', [orgId, date, triggeredBy]);

  // 1. Automatic renewals: renews on deadline + 1 day, i.e. when deadline < date.
  await forEachId(
    `SELECT id FROM contracts WHERE org_id = ? AND status = 'active' AND auto_renew = 1 AND notice_deadline < ? AND id > ? ORDER BY id LIMIT ${BATCH}`,
    [orgId, date],
    async (id) => {
      const n = await renewContract(actor, org, id, date);
      stats.renewed += n;
    },
    () => stats.errors++,
  );

  // 2. Contracts past their end date (that did not renew) end.
  await forEachId(
    `SELECT id FROM contracts WHERE org_id = ? AND status IN ('active','notice_given') AND end_date < ? AND id > ? ORDER BY id LIMIT ${BATCH}`,
    [orgId, date],
    async (id) => {
      if (await endContract(actor, org, id, date)) stats.ended++;
    },
    () => stats.errors++,
  );

  // 3. 30-day notice deadline reminders, once per deadline.
  await forEachId(
    `SELECT id FROM contracts WHERE org_id = ? AND status = 'active' AND notice_deadline BETWEEN ? AND ?
       AND (reminder_sent_for IS NULL OR reminder_sent_for <> notice_deadline) AND id > ? ORDER BY id LIMIT ${BATCH}`,
    [orgId, date, addDays(date, 30)],
    async (id) => {
      if (await remind(org, id)) stats.reminders++;
    },
    () => stats.errors++,
  );

  await exec(pool, 'UPDATE daily_check_runs SET stats = ?, finished_at = CURRENT_TIMESTAMP(3) WHERE id = ?', [JSON.stringify(stats), run.insertId]);
  logger.info(stats, 'daily check finished');
  return stats;
}

/** Runs the check for every organisation, each on today's date in its own timezone (or a fixed date). */
export async function runDailyCheckAll(triggeredBy: string, fixedDate?: string): Promise<DailyCheckStats[]> {
  const orgs = await query<{ id: number; timezone: string }>(pool, 'SELECT id, timezone FROM organisations ORDER BY id');
  const out: DailyCheckStats[] = [];
  for (const org of orgs) {
    const date = fixedDate ?? todayInTimezone(org.timezone);
    if (!fixedDate) {
      // Scheduled runs fire hourly; each org is checked once per local day.
      const done = await one(pool, 'SELECT id FROM daily_check_runs WHERE org_id = ? AND run_date = ? AND finished_at IS NOT NULL LIMIT 1', [org.id, date]);
      if (done) continue;
    }
    out.push(await runDailyCheckForOrg(org.id, date, triggeredBy));
  }
  return out;
}

async function forEachId(sql: string, params: unknown[], fn: (id: number) => Promise<void>, onError: () => void): Promise<void> {
  let lastId = 0;
  for (;;) {
    const rows = await query<{ id: number }>(pool, sql, [...params, lastId]);
    if (!rows.length) return;
    for (const { id } of rows) {
      try {
        await fn(Number(id));
      } catch (err) {
        onError();
        logger.error({ err, contractId: id }, 'daily check failed for contract');
      }
    }
    lastId = Number(rows[rows.length - 1]!.id);
  }
}

async function renewContract(actor: Actor, org: OrgRow, id: number, date: string): Promise<number> {
  let renewals = 0;
  await tx(async (conn) => {
    let row = await one<ContractRow>(conn, 'SELECT * FROM contracts WHERE id = ? FOR UPDATE', [id]);
    // Guard against runaway loops on bad data (e.g. a 0-month term).
    while (row && row.status === 'active' && row.auto_renew && row.notice_deadline && row.notice_deadline < date && renewals < 600) {
      const term = row.renewal_term_months ?? row.term_months;
      if (!term || term <= 0) break; // cannot renew; it will end when its end date passes
      await applyRenewal(conn, actor, row, org, term, addDays(row.notice_deadline, 1), 'automatic');
      renewals++;
      row = await one<ContractRow>(conn, 'SELECT * FROM contracts WHERE id = ?', [id]);
    }
  });
  if (renewals) await announce(actor, id, 'renewed', ['contract.renewed'], { renewals });
  return renewals;
}

async function endContract(actor: Actor, org: OrgRow, id: number, date: string): Promise<boolean> {
  let from: string | null = null;
  await tx(async (conn) => {
    const row = await one<ContractRow>(conn, 'SELECT * FROM contracts WHERE id = ? FOR UPDATE', [id]);
    if (!row || !['active', 'notice_given'].includes(row.status) || !row.end_date || row.end_date >= date) return;
    from = row.status;
    await exec(conn, "UPDATE contracts SET status = 'ended', version = version + 1 WHERE id = ?", [id]);
    await audit(conn, actor, 'contract', id, 'contract.ended', { status: { from: row.status, to: 'ended' }, end_date: row.end_date, org_timezone: org.timezone });
  });
  if (!from) return false;
  await announce(actor, id, 'status', ['contract.status_changed'], { previous_status: from, status: 'ended' });
  return true;
}

async function remind(org: OrgRow, id: number): Promise<boolean> {
  // Claim the reminder first so concurrent runs never double-send.
  const claimed = await exec(
    pool,
    "UPDATE contracts SET reminder_sent_for = notice_deadline WHERE id = ? AND status = 'active' AND (reminder_sent_for IS NULL OR reminder_sent_for <> notice_deadline)",
    [id],
  );
  if (!claimed.affectedRows) return false;
  const c = await one<ContractRow>(pool, 'SELECT * FROM contracts WHERE id = ?', [id]);
  if (!c?.notice_deadline || !c.end_date) return false;
  await emailNoticeDeadlineApproaching(org.id, c.owner_id, {
    id: c.id,
    title: c.title,
    notice_deadline: c.notice_deadline,
    end_date: c.end_date,
    auto_renew: !!c.auto_renew,
  });
  return true;
}

async function announce(actor: Actor, id: number, kind: string, events: WebhookEvent[], extra: Record<string, unknown>): Promise<void> {
  try {
    const view = await loadContractView(pool, actor.orgId, id);
    emitContractChanged(actor.orgId, { contractId: id, version: view.version, status: view.status, by: actor.name, kind });
    const org = await getOrg(pool, actor.orgId);
    for (const event of events) {
      await dispatchWebhookEvent(actor.orgId, event, {
        contract: toPublicContract(view, org.default_notice_months),
        ...extra,
        changed_by: { type: 'system', name: actor.name },
      });
    }
  } catch (err) {
    logger.error({ err, contractId: id }, 'daily check announce failed');
  }
}
