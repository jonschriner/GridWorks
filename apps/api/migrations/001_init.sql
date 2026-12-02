-- GridWorks initial schema. Plain PostgreSQL; ids are application-generated UUID strings.

CREATE TABLE users (
  id            TEXT PRIMARY KEY,
  email         TEXT NOT NULL UNIQUE,
  display_name  TEXT NOT NULL,
  user_type     TEXT NOT NULL CHECK (user_type IN ('internal', 'external')),
  issuer        TEXT,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  last_seen_at  TIMESTAMPTZ
);

CREATE TABLE workspaces (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  created_by  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE sheets (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  settings      JSONB NOT NULL DEFAULT '{}',
  created_by    TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ix_sheets_workspace ON sheets (workspace_id);

CREATE TABLE sheet_columns (
  id          TEXT PRIMARY KEY,
  sheet_id    TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  type        TEXT NOT NULL CHECK (type IN ('text','number','date','checkbox','dropdown','contact','percent','formula')),
  options     JSONB NOT NULL DEFAULT '{}',
  formula     TEXT,
  position    DOUBLE PRECISION NOT NULL,
  width       INTEGER NOT NULL DEFAULT 150,
  is_primary  BOOLEAN NOT NULL DEFAULT FALSE
);
CREATE UNIQUE INDEX ux_columns_sheet_name ON sheet_columns (sheet_id, lower(name));

-- Cell values live in a JSONB object keyed by column id. Hierarchy = parent_id + sort_order
-- among siblings (gap-numbered/fractional); depth is derived when the tree is read.
CREATE TABLE sheet_rows (
  id          TEXT PRIMARY KEY,
  sheet_id    TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  parent_id   TEXT REFERENCES sheet_rows(id) ON DELETE CASCADE,
  sort_order  DOUBLE PRECISION NOT NULL,
  cells       JSONB NOT NULL DEFAULT '{}',
  created_by  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ix_rows_tree ON sheet_rows (sheet_id, parent_id, sort_order);

-- Shares (invitations) by email, either on a workspace (inherited by its sheets) or on one sheet.
-- The CHECK constraint is a database-level backstop for the external-collaborator cap.
CREATE TABLE shares (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  sheet_id      TEXT REFERENCES sheets(id) ON DELETE CASCADE,
  email         TEXT NOT NULL,
  role          TEXT NOT NULL CHECK (role IN ('viewer','commenter','editor','admin','owner')),
  user_type     TEXT NOT NULL CHECK (user_type IN ('internal','external')),
  invited_by    TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at    TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ,
  revoked_by    TEXT,
  CHECK ((workspace_id IS NULL) <> (sheet_id IS NULL)),
  CHECK (user_type = 'internal' OR role IN ('viewer','commenter','editor'))
);
CREATE INDEX ix_shares_email ON shares (email);
CREATE UNIQUE INDEX ux_shares_sheet_email ON shares (sheet_id, email) WHERE revoked_at IS NULL AND sheet_id IS NOT NULL;
CREATE UNIQUE INDEX ux_shares_ws_email ON shares (workspace_id, email) WHERE revoked_at IS NULL AND workspace_id IS NOT NULL;

CREATE TABLE comments (
  id            TEXT PRIMARY KEY,
  sheet_id      TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  row_id        TEXT NOT NULL REFERENCES sheet_rows(id) ON DELETE CASCADE,
  author_email  TEXT NOT NULL,
  body          TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ix_comments_row ON comments (row_id, created_at);

CREATE TABLE attachments (
  id            TEXT PRIMARY KEY,
  sheet_id      TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  row_id        TEXT NOT NULL REFERENCES sheet_rows(id) ON DELETE CASCADE,
  file_name     TEXT NOT NULL,
  content_type  TEXT NOT NULL,
  size_bytes    INTEGER NOT NULL,
  storage_key   TEXT NOT NULL,
  uploaded_by   TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ix_attachments_row ON attachments (row_id);

-- Append-only audit trail. Row/column ids are not foreign keys so history survives deletes.
CREATE TABLE audit_log (
  id          TEXT PRIMARY KEY,
  sheet_id    TEXT NOT NULL,
  row_id      TEXT,
  column_id   TEXT,
  action      TEXT NOT NULL,
  old_value   JSONB,
  new_value   JSONB,
  user_email  TEXT NOT NULL,
  via         TEXT NOT NULL DEFAULT 'app',
  created_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ix_audit_cell ON audit_log (sheet_id, row_id, column_id, created_at);

CREATE TABLE summary_fields (
  id        TEXT PRIMARY KEY,
  sheet_id  TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  name      TEXT NOT NULL,
  type      TEXT NOT NULL,
  options   JSONB NOT NULL DEFAULT '{}',
  value     JSONB,
  position  DOUBLE PRECISION NOT NULL
);
CREATE INDEX ix_summary_sheet ON summary_fields (sheet_id);

CREATE TABLE update_requests (
  id               TEXT PRIMARY KEY,
  sheet_id         TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  row_id           TEXT NOT NULL REFERENCES sheet_rows(id) ON DELETE CASCADE,
  recipient_email  TEXT NOT NULL,
  column_ids       JSONB NOT NULL,
  message          TEXT,
  created_by       TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at       TIMESTAMPTZ NOT NULL,
  completed_at     TIMESTAMPTZ,
  revoked_at       TIMESTAMPTZ
);
CREATE INDEX ix_update_requests_sheet ON update_requests (sheet_id);
