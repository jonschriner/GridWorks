-- Approval requests (a row sent to people who approve or decline it) and scheduled automations.
CREATE TABLE approvals (
  id               TEXT PRIMARY KEY,
  sheet_id         TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  row_id           TEXT NOT NULL REFERENCES sheet_rows(id) ON DELETE CASCADE,
  message          TEXT,
  requested_by     TEXT NOT NULL,
  rule_id          TEXT,
  status           TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined', 'expired', 'cancelled')),
  status_column_id TEXT,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at       TIMESTAMPTZ NOT NULL,
  resolved_at      TIMESTAMPTZ
);
CREATE INDEX ix_approvals_row ON approvals (sheet_id, row_id, created_at DESC);

-- One line per person asked. The row is approved when everyone approves, declined as soon as one person declines.
CREATE TABLE approval_approvers (
  id           TEXT PRIMARY KEY,
  approval_id  TEXT NOT NULL REFERENCES approvals(id) ON DELETE CASCADE,
  email        TEXT NOT NULL,
  status       TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'declined')),
  comment      TEXT,
  decided_at   TIMESTAMPTZ
);
CREATE INDEX ix_approval_approvers ON approval_approvers (approval_id);

ALTER TABLE automation_runs DROP CONSTRAINT automation_runs_trigger_check;
ALTER TABLE automation_runs ADD CONSTRAINT automation_runs_trigger_check CHECK (trigger IN ('row_added', 'row_changed', 'date_reached', 'scheduled', 'approval_decided'));
-- Scheduled runs belong to the rule rather than a row: the occurrence key is the claim, so two servers never both fire it.
CREATE UNIQUE INDEX ux_automation_runs_scheduled ON automation_runs (rule_id, trigger_key) WHERE row_id IS NULL AND trigger_key IS NOT NULL;

ALTER TABLE notifications DROP CONSTRAINT notifications_type_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check CHECK (type IN ('mention', 'assignment', 'update_request', 'automation', 'share', 'proof', 'approval'));
ALTER TABLE notification_prefs DROP CONSTRAINT notification_prefs_type_check;
ALTER TABLE notification_prefs ADD CONSTRAINT notification_prefs_type_check CHECK (type IN ('mention', 'assignment', 'update_request', 'automation', 'share', 'proof', 'approval'));
