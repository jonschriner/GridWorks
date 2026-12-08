-- Groups of HDR staff, and sharing a sheet or workspace with a whole group.
CREATE TABLE groups (
  id          TEXT PRIMARY KEY,
  name        TEXT NOT NULL,
  description TEXT,
  created_by  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE UNIQUE INDEX ux_groups_name ON groups (lower(name));

-- Members are internal users only, so a group share can never grant an outside collaborator anything.
CREATE TABLE group_members (
  group_id  TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  email     TEXT NOT NULL,
  role      TEXT NOT NULL DEFAULT 'member' CHECK (role IN ('member', 'admin')),
  added_by  TEXT,
  added_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (group_id, email)
);
CREATE INDEX ix_group_members_email ON group_members (email);

CREATE TABLE group_shares (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  sheet_id      TEXT REFERENCES sheets(id) ON DELETE CASCADE,
  group_id      TEXT NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  role          TEXT NOT NULL CHECK (role IN ('viewer', 'commenter', 'editor', 'admin')),
  invited_by    TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  expires_at    TIMESTAMPTZ,
  revoked_at    TIMESTAMPTZ,
  revoked_by    TEXT,
  CHECK ((workspace_id IS NULL) <> (sheet_id IS NULL))
);
CREATE UNIQUE INDEX ux_group_shares_sheet ON group_shares (sheet_id, group_id) WHERE revoked_at IS NULL AND sheet_id IS NOT NULL;
CREATE UNIQUE INDEX ux_group_shares_ws ON group_shares (workspace_id, group_id) WHERE revoked_at IS NULL AND workspace_id IS NOT NULL;

-- Everything a person can open: their own shares plus the shares of every group they belong to.
-- Every "what can this email do" query reads this view, so group access is applied in one place.
CREATE VIEW access_shares AS
  SELECT id, workspace_id, sheet_id, email, role, user_type, invited_by, created_at, expires_at, revoked_at, revoked_by FROM shares
  UNION ALL
  SELECT gs.id || ':' || gm.email, gs.workspace_id, gs.sheet_id, gm.email, gs.role, 'internal', gs.invited_by, gs.created_at, gs.expires_at, gs.revoked_at, gs.revoked_by
    FROM group_shares gs JOIN group_members gm ON gm.group_id = gs.group_id;
