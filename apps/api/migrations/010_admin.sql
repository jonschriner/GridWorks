-- Admin Center: user administration, organisation policies and an org-level audit trail.

ALTER TABLE users ADD COLUMN is_system_admin BOOLEAN NOT NULL DEFAULT FALSE;
-- NULL = derive from user_type (internal -> licensed, external -> free collaborator).
ALTER TABLE users ADD COLUMN license_type TEXT CHECK (license_type IS NULL OR license_type IN ('licensed', 'free_collaborator', 'resource_viewer'));
ALTER TABLE users ADD COLUMN deactivated_at TIMESTAMPTZ;
ALTER TABLE users ADD COLUMN deactivated_by TEXT;
-- Database backstop: outside collaborators can never be system administrators.
ALTER TABLE users ADD CONSTRAINT ck_users_admin_internal CHECK (user_type = 'internal' OR is_system_admin = FALSE);

-- Key/value organisation settings (JSON values), e.g. key 'policies'.
CREATE TABLE org_settings (
  key         TEXT PRIMARY KEY,
  value       JSONB NOT NULL,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by  TEXT
);

-- Administrative actions (user changes, ownership transfers, policy changes, exports, purges).
-- Sheet-level data changes stay in audit_log; the admin audit viewer reads both.
CREATE TABLE org_audit_log (
  id            TEXT PRIMARY KEY,
  actor_email   TEXT NOT NULL,
  action        TEXT NOT NULL,
  target_type   TEXT,
  target_id     TEXT,
  target_label  TEXT,
  details       JSONB,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ix_org_audit_created ON org_audit_log (created_at DESC);

-- Org-wide audit queries filter by time rather than sheet.
CREATE INDEX ix_audit_created ON audit_log (created_at DESC);
