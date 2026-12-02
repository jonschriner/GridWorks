-- Reports (saved cross-sheet queries) and dashboards (widget grids).
-- Both live in a workspace, are shared like sheets (workspace shares are inherited), and never store
-- source data: rows are read from the source sheets with the *viewer's* access at request time.

CREATE TABLE reports (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  owner_email   TEXT NOT NULL,
  definition    JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ix_reports_workspace ON reports (workspace_id);

CREATE TABLE dashboards (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  owner_email   TEXT NOT NULL,
  definition    JSONB NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ix_dashboards_workspace ON dashboards (workspace_id);

-- Shares on a single report or dashboard (asset_id is polymorphic, so no foreign key; routes clean up on delete).
-- Same external-collaborator cap as sheet shares.
CREATE TABLE asset_shares (
  id          TEXT PRIMARY KEY,
  asset_type  TEXT NOT NULL CHECK (asset_type IN ('report','dashboard')),
  asset_id    TEXT NOT NULL,
  email       TEXT NOT NULL,
  role        TEXT NOT NULL CHECK (role IN ('viewer','commenter','editor','admin','owner')),
  user_type   TEXT NOT NULL CHECK (user_type IN ('internal','external')),
  invited_by  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at  TIMESTAMPTZ,
  revoked_at  TIMESTAMPTZ,
  revoked_by  TEXT,
  CHECK (user_type = 'internal' OR role IN ('viewer','commenter','editor'))
);
CREATE INDEX ix_asset_shares_email ON asset_shares (email);
CREATE UNIQUE INDEX ux_asset_shares_active ON asset_shares (asset_type, asset_id, email) WHERE revoked_at IS NULL;
