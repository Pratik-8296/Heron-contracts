import { addDays, todayInTimezone } from '../../lib/dates.js';
import type { ContractRow, Extraction } from '../types.js';

export const DEADLINE_WARNING_DAYS = 30;

export function parseJson<T>(v: unknown): T | null {
  if (v === null || v === undefined) return null;
  return (typeof v === 'string' ? JSON.parse(v) : v) as T;
}

/** Whether an Active contract's notice deadline is within the next 30 days. */
export function deadlineSoon(row: Pick<ContractRow, 'status' | 'notice_deadline'>, today: string): boolean {
  if (row.status !== 'active' || !row.notice_deadline) return false;
  return row.notice_deadline >= today && row.notice_deadline <= addDays(today, DEADLINE_WARNING_DAYS);
}

export interface ListRow extends ContractRow {
  owner_name: string;
  counterparty_name: string | null;
  review_priority?: string | null;
}

export function toListItem(row: ListRow, today: string, orgDefaultNotice: number) {
  return {
    id: Number(row.id),
    title: row.title,
    status: row.status,
    category: row.category,
    value: row.value,
    start_date: row.start_date,
    end_date: row.end_date,
    notice_deadline: row.notice_deadline,
    notice_months: row.notice_months ?? orgDefaultNotice,
    deadline_soon: deadlineSoon(row, today),
    auto_renew: row.auto_renew === null ? null : !!row.auto_renew,
    processing_status: row.processing_status,
    owner: { id: row.owner_id, name: row.owner_name },
    counterparty: row.counterparty_id ? { id: row.counterparty_id, name: row.counterparty_name } : null,
    review_priority: row.review_priority ?? null,
    external_ref: row.external_ref,
    version: row.version,
    updated_at: row.updated_at,
  };
}

export function toDetail(row: ListRow, orgTimezone: string, orgDefaultNotice: number) {
  const today = todayInTimezone(orgTimezone);
  return {
    ...toListItem(row, today, orgDefaultNotice),
    term_months: row.term_months,
    notice_months_own: row.notice_months,
    renewal_term_months: row.renewal_term_months,
    processing_error: row.processing_error,
    extraction: parseJson<Extraction>(row.extraction),
    signed_date: row.signed_date,
    notice_given_at: row.notice_given_at,
    rejection_reason: row.rejection_reason,
    negotiation_comment: row.negotiation_comment,
    decided_rule: row.decided_rule_name ? { id: row.decided_rule_id, name: row.decided_rule_name } : null,
    first_submitted_at: row.first_submitted_at,
    ready_to_sign_at: row.ready_to_sign_at,
    created_via: row.created_via,
    created_at: row.created_at,
    today,
  };
}

/** Shape used by the public API and webhooks: stable, snake_case, no internals. */
export function toPublicContract(row: ListRow & { owner_email?: string }, orgDefaultNotice: number) {
  return {
    id: Number(row.id),
    external_reference: row.external_ref,
    title: row.title,
    status: row.status,
    category: row.category,
    value: row.value,
    start_date: row.start_date,
    end_date: row.end_date,
    term_months: row.term_months,
    notice_period_months: row.notice_months ?? orgDefaultNotice,
    notice_deadline: row.notice_deadline,
    auto_renew: row.auto_renew === null ? null : !!row.auto_renew,
    renewal_term_months: row.renewal_term_months,
    signed_date: row.signed_date,
    processing_status: row.processing_status,
    counterparty: row.counterparty_id ? { id: row.counterparty_id, name: row.counterparty_name } : null,
    owner: { id: row.owner_id, name: row.owner_name, email: row.owner_email ?? null },
    version: row.version,
    created_at: row.created_at,
    updated_at: row.updated_at,
  };
}
