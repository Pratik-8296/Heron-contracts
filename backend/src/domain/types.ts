export const ROLES = ['owner', 'reviewer', 'admin'] as const;
export type Role = (typeof ROLES)[number];

export const STATUSES = [
  'draft',
  'in_review',
  'negotiation',
  'rejected',
  'ready_to_sign',
  'active',
  'notice_given',
  'ended',
] as const;
export type ContractStatus = (typeof STATUSES)[number];

export const CATEGORIES = ['software', 'professional_services', 'lease', 'supply', 'confidentiality', 'other'] as const;
export type Category = (typeof CATEGORIES)[number];

export const PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export type Priority = (typeof PRIORITIES)[number];

export const WEBHOOK_EVENTS = ['contract.status_changed', 'contract.signed', 'contract.renewed'] as const;
export type WebhookEvent = (typeof WEBHOOK_EVENTS)[number];

/** A contract row as stored. DATE columns come back as YYYY-MM-DD strings. */
export interface ContractRow {
  id: number;
  org_id: number;
  owner_id: number;
  counterparty_id: number | null;
  title: string | null;
  category: Category | null;
  value: number | null;
  start_date: string | null;
  end_date: string | null;
  term_months: number | null;
  notice_months: number | null;
  auto_renew: number | null;
  renewal_term_months: number | null;
  notice_deadline: string | null;
  status: ContractStatus;
  processing_status: 'pending' | 'processing' | 'done' | 'failed';
  processing_error: string | null;
  extraction: Extraction | string | null;
  external_ref: string | null;
  signed_date: string | null;
  notice_given_at: Date | null;
  notice_given_by: number | null;
  rejection_reason: string | null;
  negotiation_comment: string | null;
  current_review_id: number | null;
  decided_rule_id: number | null;
  decided_rule_name: string | null;
  first_submitted_at: Date | null;
  ready_to_sign_at: Date | null;
  reminder_sent_for: string | null;
  created_via: 'app' | 'api' | 'seed';
  version: number;
  created_at: Date;
  updated_at: Date;
}

export interface ExtractedField<T> {
  value: T | null;
  confidence: number;
  /** The text the value was read from, to help the owner check it. */
  source: string | null;
}

export interface Extraction {
  fields: {
    title: ExtractedField<string>;
    counterparty: ExtractedField<string>;
    value: ExtractedField<number>;
    start_date: ExtractedField<string>;
    end_date: ExtractedField<string>;
    term_months: ExtractedField<number>;
    notice_months: ExtractedField<number>;
    auto_renew: ExtractedField<boolean>;
    renewal_term_months: ExtractedField<number>;
    category: ExtractedField<Category>;
  };
  /** Set when the end date was computed from a term rather than read directly. */
  end_date_from_term: boolean;
  page_count: number;
  char_count: number;
  extracted_at: string;
  engine: string;
}

export interface OrgRow {
  id: number;
  name: string;
  timezone: string;
  default_notice_months: number;
  version: number;
}
