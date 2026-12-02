-- In-app notifications and per-user notification preferences. Keyed by email so a notification can
-- exist before the person has ever signed in (e.g. a share invitation).
CREATE TABLE notifications (
  id           TEXT PRIMARY KEY,
  recipient    TEXT NOT NULL,
  type         TEXT NOT NULL CHECK (type IN ('mention', 'assignment', 'update_request', 'automation', 'share')),
  sheet_id     TEXT REFERENCES sheets(id) ON DELETE CASCADE,
  row_id       TEXT,
  actor_email  TEXT,
  title        TEXT NOT NULL,
  body         TEXT NOT NULL DEFAULT '',
  link         TEXT NOT NULL DEFAULT '/',
  created_at   TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  read_at      TIMESTAMPTZ
);
CREATE INDEX ix_notifications_recipient ON notifications (recipient, created_at DESC);

CREATE TABLE notification_prefs (
  email   TEXT NOT NULL,
  type    TEXT NOT NULL CHECK (type IN ('mention', 'assignment', 'update_request', 'automation', 'share')),
  in_app  BOOLEAN NOT NULL DEFAULT TRUE,
  email_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  PRIMARY KEY (email, type)
);
