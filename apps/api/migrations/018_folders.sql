-- Folders inside a workspace, nested. They only organise sheets: sharing stays on the workspace and the sheet.
CREATE TABLE folders (
  id            TEXT PRIMARY KEY,
  workspace_id  TEXT NOT NULL REFERENCES workspaces(id) ON DELETE CASCADE,
  parent_id     TEXT REFERENCES folders(id) ON DELETE CASCADE,
  name          TEXT NOT NULL,
  created_by    TEXT NOT NULL,
  created_at    TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ix_folders_workspace ON folders (workspace_id);
CREATE UNIQUE INDEX ux_folders_name ON folders (workspace_id, COALESCE(parent_id, ''), lower(name));

ALTER TABLE sheets ADD COLUMN folder_id TEXT REFERENCES folders(id) ON DELETE SET NULL;
CREATE INDEX ix_sheets_folder ON sheets (folder_id) WHERE folder_id IS NOT NULL;
