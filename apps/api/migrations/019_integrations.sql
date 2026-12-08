-- Personal API tokens and outbound webhooks, for scripts and for Power Automate.
-- Only a hash of a token is stored; the token itself is shown once when it is created.
CREATE TABLE api_tokens (
  id           TEXT PRIMARY KEY,
  email        TEXT NOT NULL,
  name         TEXT NOT NULL,
  prefix       TEXT NOT NULL,
  token_hash   TEXT NOT NULL UNIQUE,
  scope        TEXT NOT NULL CHECK (scope IN ('read', 'write')),
  created_at   TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at   TIMESTAMPTZ NOT NULL,
  last_used_at TIMESTAMPTZ,
  revoked_at   TIMESTAMPTZ,
  revoked_by   TEXT
);
CREATE INDEX ix_api_tokens_email ON api_tokens (email);

-- A webhook tells another system that a sheet changed. Payloads carry ids, never cell values.
CREATE TABLE webhooks (
  id               TEXT PRIMARY KEY,
  sheet_id         TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  name             TEXT NOT NULL,
  callback_url     TEXT NOT NULL,
  secret           TEXT NOT NULL,
  enabled          BOOLEAN NOT NULL DEFAULT TRUE,
  created_by       TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  failure_streak   INTEGER NOT NULL DEFAULT 0,
  disabled_reason  TEXT,
  last_success_at  TIMESTAMPTZ,
  last_failure_at  TIMESTAMPTZ
);
CREATE INDEX ix_webhooks_sheet ON webhooks (sheet_id);

CREATE TABLE webhook_deliveries (
  id           TEXT PRIMARY KEY,
  webhook_id   TEXT NOT NULL REFERENCES webhooks(id) ON DELETE CASCADE,
  ok           BOOLEAN NOT NULL,
  status_code  INTEGER,
  error        TEXT,
  attempt      INTEGER NOT NULL DEFAULT 1,
  event_count  INTEGER NOT NULL DEFAULT 0,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ix_webhook_deliveries ON webhook_deliveries (webhook_id, created_at DESC);
