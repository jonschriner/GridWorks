-- Automation rules (Smartsheet-style workflows), their run history, and row locking.

ALTER TABLE sheet_rows ADD COLUMN locked BOOLEAN NOT NULL DEFAULT FALSE;

-- definition = { trigger, conditions, actions } (see packages/shared/src/automation.ts).
-- The rule runs with the permissions of `owner` (the last person to define or enable it).
CREATE TABLE automation_rules (
  id          TEXT PRIMARY KEY,
  sheet_id    TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  enabled     BOOLEAN NOT NULL DEFAULT FALSE,
  definition  JSONB NOT NULL,
  owner       TEXT NOT NULL,
  enabled_at  TIMESTAMPTZ,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ix_automation_rules_sheet ON automation_rules (sheet_id);

-- row_id is not a foreign key so history survives row deletion and cross-sheet moves.
-- trigger_key makes date triggers fire once per (rule, row, date): the unique index is the claim.
CREATE TABLE automation_runs (
  id           TEXT PRIMARY KEY,
  rule_id      TEXT NOT NULL REFERENCES automation_rules(id) ON DELETE CASCADE,
  sheet_id     TEXT NOT NULL,
  row_id       TEXT,
  trigger      TEXT NOT NULL CHECK (trigger IN ('row_added', 'row_changed', 'date_reached')),
  trigger_key  TEXT,
  status       TEXT NOT NULL CHECK (status IN ('running', 'success', 'failed', 'skipped')),
  error        TEXT,
  detail       JSONB NOT NULL DEFAULT '[]',
  depth        INTEGER NOT NULL DEFAULT 0,
  ts           TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ix_automation_runs_rule ON automation_runs (rule_id, ts DESC);
CREATE UNIQUE INDEX ux_automation_runs_key ON automation_runs (rule_id, row_id, trigger_key) WHERE trigger_key IS NOT NULL;
