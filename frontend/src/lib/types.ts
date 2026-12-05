export type Role = 'owner' | 'reviewer' | 'admin';
export type Status = 'draft' | 'in_review' | 'negotiation' | 'rejected' | 'ready_to_sign' | 'active' | 'notice_given' | 'ended';
export type Category = 'software' | 'professional_services' | 'lease' | 'supply' | 'confidentiality' | 'other';
export type Priority = 'low' | 'normal' | 'high' | 'urgent';

export interface Me {
  user: { id: number; org_id: number; email: string; name: string; role: Role; timezone: string };
  organisation: { id: number; name: string; timezone: string; default_notice_months: number; version: number };
}

export interface DirectoryUser {
  id: number;
  name: string;
  role: Role;
  email: string;
}

export interface ContractListItem {
  id: number;
  title: string | null;
  status: Status;
  category: Category | null;
  value: number | null;
  start_date: string | null;
  end_date: string | null;
  notice_deadline: string | null;
  notice_months: number;
  deadline_soon: boolean;
  auto_renew: boolean | null;
  processing_status: 'pending' | 'processing' | 'done' | 'failed';
  owner: { id: number; name: string };
  counterparty: { id: number; name: string } | null;
  review_priority: Priority | null;
  external_ref: string | null;
  version: number;
  updated_at: string;
}

export interface ExtractedField<T> {
  value: T | null;
  confidence: number;
  source: string | null;
}

export interface ContractDetail extends ContractListItem {
  term_months: number | null;
  notice_months_own: number | null;
  renewal_term_months: number | null;
  processing_error: string | null;
  extraction: {
    fields: Record<string, ExtractedField<unknown>>;
    end_date_from_term: boolean;
    page_count: number;
    engine: string;
  } | null;
  signed_date: string | null;
  notice_given_at: string | null;
  rejection_reason: string | null;
  negotiation_comment: string | null;
  decided_rule: { id: number | null; name: string } | null;
  first_submitted_at: string | null;
  ready_to_sign_at: string | null;
  created_via: string;
  created_at: string;
  today: string;
}

export interface ApprovalTask {
  id: number;
  review_id: number;
  user_id: number;
  user_name: string;
  user_role: Role;
  status: 'pending' | 'approved' | 'rejected' | 'negotiation' | 'cancelled' | 'reassigned';
  comment: string | null;
  decided_at: string | null;
  reassigned_from: number | null;
}

export interface Review {
  id: number;
  round_no: number;
  rule_name: string;
  outcome_type: 'require_approval' | 'auto_reject';
  required_approvals: number;
  approver_group: 'reviewers' | 'admins' | 'users' | null;
  priority: Priority | null;
  status: 'open' | 'approved' | 'rejected' | 'negotiation' | 'cancelled';
  submitted_by: number | null;
  submitted_by_name: string | null;
  submitted_at: string;
  closed_at: string | null;
  tasks: ApprovalTask[];
  approved_count: number;
}

export interface ContractResponse {
  contract: ContractDetail;
  owner: { id: number; name: string; email: string };
  documents: { id: number; version_no: number; filename: string; size_bytes: number; page_count: number | null; created_at: string; uploaded_by_name: string | null; uploaded_by_key_name: string | null }[];
  reviews: Review[];
  renewals: { id: number; kind: 'automatic' | 'manual'; effective_date: string; previous_end_date: string; new_end_date: string; renewal_term_months: number; actor_type: string; created_at: string }[];
  organisation: { timezone: string; default_notice_months: number };
  permissions: Record<'edit' | 'upload_version' | 'submit' | 'decide' | 'reassign' | 'sign' | 'give_notice' | 'renew' | 'retry_processing' | 'comment', boolean>;
}

export interface AuditEvent {
  id: number;
  entity_type?: string;
  entity_id?: number;
  action: string;
  actor_type: 'user' | 'api_key' | 'system';
  actor_label: string;
  changes: Record<string, unknown> | null;
  created_at: string;
}

export interface Counterparty {
  id: number;
  name: string;
  signatory_name: string | null;
  has_signatory_id: boolean;
  signatory_id_updated_at: string | null;
  version: number;
  contract_count: number;
}

export type RuleField = 'value' | 'category' | 'term_months' | 'auto_renew' | 'counterparty_id';
export type Operator = 'eq' | 'neq' | 'gt' | 'lt' | 'in';
export interface Condition {
  field: RuleField;
  op: Operator;
  value: number | string | boolean | (number | string)[];
}
export interface Rule {
  id: number;
  name: string;
  position: number;
  enabled: boolean;
  combinator: 'and' | 'or';
  conditions: Condition[];
  outcome_type: 'require_approval' | 'auto_reject';
  required_approvals: number | null;
  approver_group: 'reviewers' | 'admins' | 'users' | null;
  approver_user_ids: number[] | null;
  priority: Priority | null;
  reject_reason: string | null;
  version: number;
  decided_count: number;
}
