-- Proofing: a PDF or image on a row, reviewed with pinned markups, versions and approvals.
CREATE TABLE proofs (
  id          TEXT PRIMARY KEY,
  sheet_id    TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  row_id      TEXT NOT NULL REFERENCES sheet_rows(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  status      TEXT NOT NULL DEFAULT 'open' CHECK (status IN ('open', 'changes_requested', 'approved')),
  created_by  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ix_proofs_row ON proofs (row_id);
CREATE INDEX ix_proofs_sheet ON proofs (sheet_id);

-- sheet_id/row_id are repeated here so row and sheet deletes can find the stored files with one query.
CREATE TABLE proof_versions (
  id           TEXT PRIMARY KEY,
  proof_id     TEXT NOT NULL REFERENCES proofs(id) ON DELETE CASCADE,
  sheet_id     TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  row_id       TEXT NOT NULL REFERENCES sheet_rows(id) ON DELETE CASCADE,
  version      INTEGER NOT NULL,
  file_name    TEXT NOT NULL,
  content_type TEXT NOT NULL,
  size_bytes   INTEGER NOT NULL,
  storage_key  TEXT NOT NULL,
  uploaded_by  TEXT NOT NULL,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (proof_id, version)
);
CREATE INDEX ix_proof_versions_sheet ON proof_versions (sheet_id, row_id);

-- Position is a fraction of the page (0..1). x/y null = a general comment; w/h set = a rectangle. Replies carry parent_id.
CREATE TABLE proof_markups (
  id           TEXT PRIMARY KEY,
  proof_id     TEXT NOT NULL REFERENCES proofs(id) ON DELETE CASCADE,
  version_id   TEXT NOT NULL REFERENCES proof_versions(id) ON DELETE CASCADE,
  parent_id    TEXT REFERENCES proof_markups(id) ON DELETE CASCADE,
  author_email TEXT NOT NULL,
  page         INTEGER NOT NULL DEFAULT 1,
  x            DOUBLE PRECISION,
  y            DOUBLE PRECISION,
  w            DOUBLE PRECISION,
  h            DOUBLE PRECISION,
  body         TEXT NOT NULL,
  resolved_at  TIMESTAMPTZ,
  resolved_by  TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  CHECK ((x IS NULL) = (y IS NULL)),
  CHECK ((w IS NULL) = (h IS NULL))
);
CREATE INDEX ix_proof_markups_proof ON proof_markups (proof_id, created_at);

CREATE TABLE proof_decisions (
  id          TEXT PRIMARY KEY,
  proof_id    TEXT NOT NULL REFERENCES proofs(id) ON DELETE CASCADE,
  version_id  TEXT NOT NULL REFERENCES proof_versions(id) ON DELETE CASCADE,
  email       TEXT NOT NULL,
  decision    TEXT NOT NULL CHECK (decision IN ('approved', 'changes_requested')),
  created_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  UNIQUE (version_id, email)
);

-- One row per emailed review request. The link is an HMAC-signed token carrying only this id and the expiry.
CREATE TABLE proof_reviewers (
  id           TEXT PRIMARY KEY,
  proof_id     TEXT NOT NULL REFERENCES proofs(id) ON DELETE CASCADE,
  email        TEXT NOT NULL,
  requested_by TEXT NOT NULL,
  message      TEXT,
  created_at   TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at   TIMESTAMPTZ NOT NULL,
  revoked_at   TIMESTAMPTZ
);
CREATE INDEX ix_proof_reviewers_proof ON proof_reviewers (proof_id);

-- Notification type 'proof'.
ALTER TABLE notifications DROP CONSTRAINT notifications_type_check;
ALTER TABLE notifications ADD CONSTRAINT notifications_type_check CHECK (type IN ('mention', 'assignment', 'update_request', 'automation', 'share', 'proof'));
ALTER TABLE notification_prefs DROP CONSTRAINT notification_prefs_type_check;
ALTER TABLE notification_prefs ADD CONSTRAINT notification_prefs_type_check CHECK (type IN ('mention', 'assignment', 'update_request', 'automation', 'share', 'proof'));
