CREATE TABLE organisations (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  name VARCHAR(200) NOT NULL,
  timezone VARCHAR(64) NOT NULL DEFAULT 'UTC',
  default_notice_months INT UNSIGNED NOT NULL DEFAULT 1,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE users (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  org_id INT UNSIGNED NOT NULL,
  email VARCHAR(255) NOT NULL,
  name VARCHAR(200) NOT NULL,
  password_hash VARCHAR(100) NOT NULL,
  role ENUM('owner','reviewer','admin') NOT NULL,
  timezone VARCHAR(64) NOT NULL DEFAULT 'UTC',
  active TINYINT(1) NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_users_email (email),
  KEY ix_users_org_role (org_id, role, active),
  CONSTRAINT fk_users_org FOREIGN KEY (org_id) REFERENCES organisations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE counterparties (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  org_id INT UNSIGNED NOT NULL,
  name VARCHAR(255) NOT NULL,
  signatory_name VARCHAR(255) NULL,
  -- AES-256-GCM ciphertext (base64 iv.tag.data); never returned to non-admins.
  signatory_id_cipher VARCHAR(512) NULL,
  signatory_id_updated_at DATETIME(3) NULL,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY ix_cp_org_name (org_id, name),
  CONSTRAINT fk_cp_org FOREIGN KEY (org_id) REFERENCES organisations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE approval_rules (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  org_id INT UNSIGNED NOT NULL,
  name VARCHAR(200) NOT NULL,
  position INT NOT NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  combinator ENUM('and','or') NOT NULL DEFAULT 'and',
  conditions JSON NOT NULL,
  outcome_type ENUM('require_approval','auto_reject') NOT NULL,
  required_approvals TINYINT UNSIGNED NULL,
  approver_group ENUM('reviewers','admins','users') NULL,
  approver_user_ids JSON NULL,
  priority ENUM('low','normal','high','urgent') NULL,
  reject_reason TEXT NULL,
  version INT UNSIGNED NOT NULL DEFAULT 1,
  deleted_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY ix_rules_org_pos (org_id, deleted_at, position),
  CONSTRAINT fk_rules_org FOREIGN KEY (org_id) REFERENCES organisations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE contracts (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  org_id INT UNSIGNED NOT NULL,
  owner_id INT UNSIGNED NOT NULL,
  counterparty_id INT UNSIGNED NULL,
  title VARCHAR(255) NULL,
  category ENUM('software','professional_services','lease','supply','confidentiality','other') NULL,
  value DECIMAL(15,2) NULL,
  start_date DATE NULL,
  end_date DATE NULL,
  term_months INT NULL,
  notice_months INT NULL,
  auto_renew TINYINT(1) NULL,
  renewal_term_months INT NULL,
  notice_deadline DATE NULL,
  status ENUM('draft','in_review','negotiation','rejected','ready_to_sign','active','notice_given','ended') NOT NULL DEFAULT 'draft',
  processing_status ENUM('pending','processing','done','failed') NOT NULL DEFAULT 'pending',
  processing_error VARCHAR(1000) NULL,
  extraction JSON NULL,
  external_ref VARCHAR(255) NULL,
  signed_date DATE NULL,
  notice_given_at DATETIME(3) NULL,
  notice_given_by INT UNSIGNED NULL,
  rejection_reason TEXT NULL,
  negotiation_comment TEXT NULL,
  current_review_id BIGINT UNSIGNED NULL,
  decided_rule_id INT UNSIGNED NULL,
  decided_rule_name VARCHAR(200) NULL,
  first_submitted_at DATETIME(3) NULL,
  ready_to_sign_at DATETIME(3) NULL,
  reminder_sent_for DATE NULL,
  created_via ENUM('app','api','seed') NOT NULL DEFAULT 'app',
  version INT UNSIGNED NOT NULL DEFAULT 1,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY ix_c_org_status_deadline (org_id, status, notice_deadline),
  KEY ix_c_org_deadline (org_id, notice_deadline),
  KEY ix_c_org_owner (org_id, owner_id, status),
  KEY ix_c_org_cp (org_id, counterparty_id),
  KEY ix_c_org_updated (org_id, updated_at, id),
  KEY ix_c_org_status_end (org_id, status, end_date),
  KEY ix_c_org_processing (org_id, processing_status),
  KEY ix_c_org_extref (org_id, external_ref),
  CONSTRAINT fk_c_org FOREIGN KEY (org_id) REFERENCES organisations(id),
  CONSTRAINT fk_c_owner FOREIGN KEY (owner_id) REFERENCES users(id),
  CONSTRAINT fk_c_cp FOREIGN KEY (counterparty_id) REFERENCES counterparties(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE contract_documents (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  contract_id BIGINT UNSIGNED NOT NULL,
  org_id INT UNSIGNED NOT NULL,
  version_no INT UNSIGNED NOT NULL,
  storage_key VARCHAR(500) NOT NULL,
  filename VARCHAR(255) NOT NULL,
  size_bytes INT UNSIGNED NOT NULL,
  sha256 CHAR(64) NOT NULL,
  uploaded_by INT UNSIGNED NULL,
  uploaded_by_key INT UNSIGNED NULL,
  text_content MEDIUMTEXT NULL,
  page_count INT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_doc_version (contract_id, version_no),
  CONSTRAINT fk_doc_contract FOREIGN KEY (contract_id) REFERENCES contracts(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE contract_reviews (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  contract_id BIGINT UNSIGNED NOT NULL,
  org_id INT UNSIGNED NOT NULL,
  round_no INT UNSIGNED NOT NULL,
  rule_id INT UNSIGNED NULL,
  rule_name VARCHAR(200) NOT NULL,
  outcome_type ENUM('require_approval','auto_reject') NOT NULL,
  required_approvals TINYINT UNSIGNED NOT NULL DEFAULT 0,
  approver_group ENUM('reviewers','admins','users') NULL,
  priority ENUM('low','normal','high','urgent') NULL,
  status ENUM('open','approved','rejected','negotiation','cancelled') NOT NULL,
  submitted_by INT UNSIGNED NULL,
  submitted_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  closed_at DATETIME(3) NULL,
  KEY ix_rev_contract (contract_id, round_no),
  CONSTRAINT fk_rev_contract FOREIGN KEY (contract_id) REFERENCES contracts(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE approval_tasks (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  review_id BIGINT UNSIGNED NOT NULL,
  contract_id BIGINT UNSIGNED NOT NULL,
  org_id INT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  status ENUM('pending','approved','rejected','negotiation','cancelled','reassigned') NOT NULL DEFAULT 'pending',
  comment TEXT NULL,
  reassigned_from INT UNSIGNED NULL,
  decided_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  UNIQUE KEY uq_task_review_user (review_id, user_id),
  KEY ix_task_user (org_id, user_id, status, contract_id),
  KEY ix_task_contract (contract_id),
  CONSTRAINT fk_task_review FOREIGN KEY (review_id) REFERENCES contract_reviews(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE renewals (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  contract_id BIGINT UNSIGNED NOT NULL,
  org_id INT UNSIGNED NOT NULL,
  kind ENUM('automatic','manual') NOT NULL,
  effective_date DATE NOT NULL,
  previous_end_date DATE NOT NULL,
  new_end_date DATE NOT NULL,
  previous_notice_deadline DATE NULL,
  new_notice_deadline DATE NULL,
  renewal_term_months INT NOT NULL,
  actor_type ENUM('user','api_key','system') NOT NULL,
  actor_id INT UNSIGNED NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_ren_contract (contract_id),
  CONSTRAINT fk_ren_contract FOREIGN KEY (contract_id) REFERENCES contracts(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE audit_log (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  org_id INT UNSIGNED NOT NULL,
  entity_type VARCHAR(40) NOT NULL,
  entity_id BIGINT UNSIGNED NOT NULL,
  action VARCHAR(60) NOT NULL,
  actor_type ENUM('user','api_key','system') NOT NULL,
  actor_id INT UNSIGNED NULL,
  actor_label VARCHAR(255) NOT NULL,
  changes JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_audit_entity (org_id, entity_type, entity_id, id),
  KEY ix_audit_org (org_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE api_keys (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  org_id INT UNSIGNED NOT NULL,
  name VARCHAR(200) NOT NULL,
  key_prefix VARCHAR(16) NOT NULL,
  key_hash CHAR(64) NOT NULL,
  access ENUM('read','read_write') NOT NULL,
  rate_limit_per_minute INT UNSIGNED NOT NULL,
  created_by INT UNSIGNED NOT NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_used_at DATETIME(3) NULL,
  revoked_at DATETIME(3) NULL,
  revoked_by INT UNSIGNED NULL,
  UNIQUE KEY uq_key_hash (key_hash),
  KEY ix_key_org (org_id),
  CONSTRAINT fk_key_org FOREIGN KEY (org_id) REFERENCES organisations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE webhooks (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  org_id INT UNSIGNED NOT NULL,
  url VARCHAR(1000) NOT NULL,
  description VARCHAR(255) NULL,
  secret VARCHAR(100) NOT NULL,
  events JSON NOT NULL,
  enabled TINYINT(1) NOT NULL DEFAULT 1,
  created_by INT UNSIGNED NOT NULL,
  deleted_at DATETIME(3) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  updated_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3) ON UPDATE CURRENT_TIMESTAMP(3),
  KEY ix_wh_org (org_id, deleted_at),
  CONSTRAINT fk_wh_org FOREIGN KEY (org_id) REFERENCES organisations(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE webhook_deliveries (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  org_id INT UNSIGNED NOT NULL,
  webhook_id INT UNSIGNED NOT NULL,
  event_id CHAR(36) NOT NULL,
  event VARCHAR(60) NOT NULL,
  payload JSON NOT NULL,
  status ENUM('pending','succeeded','failed') NOT NULL DEFAULT 'pending',
  attempts INT UNSIGNED NOT NULL DEFAULT 0,
  response_status INT NULL,
  last_error VARCHAR(1000) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  last_attempt_at DATETIME(3) NULL,
  KEY ix_whd_webhook (webhook_id, id),
  KEY ix_whd_org (org_id, id),
  CONSTRAINT fk_whd_wh FOREIGN KEY (webhook_id) REFERENCES webhooks(id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE exports (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  org_id INT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  filters JSON NOT NULL,
  status ENUM('queued','running','done','failed') NOT NULL DEFAULT 'queued',
  row_count INT UNSIGNED NULL,
  storage_key VARCHAR(500) NULL,
  error VARCHAR(1000) NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  finished_at DATETIME(3) NULL,
  KEY ix_exp_user (org_id, user_id, id)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE daily_check_runs (
  id INT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  org_id INT UNSIGNED NULL,
  run_date DATE NOT NULL,
  triggered_by VARCHAR(255) NOT NULL,
  stats JSON NULL,
  started_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  finished_at DATETIME(3) NULL,
  KEY ix_dcr_date (run_date)
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;

CREATE TABLE contract_comments (
  id BIGINT UNSIGNED AUTO_INCREMENT PRIMARY KEY,
  contract_id BIGINT UNSIGNED NOT NULL,
  org_id INT UNSIGNED NOT NULL,
  user_id INT UNSIGNED NOT NULL,
  body TEXT NOT NULL,
  mentions JSON NULL,
  created_at DATETIME(3) NOT NULL DEFAULT CURRENT_TIMESTAMP(3),
  KEY ix_cc_contract (contract_id, id),
  CONSTRAINT fk_cc_contract FOREIGN KEY (contract_id) REFERENCES contracts(id) ON DELETE CASCADE
) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_0900_ai_ci;
