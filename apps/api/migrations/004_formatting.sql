-- Conditional formatting rules and static cell formats.

-- Staging table written by scripts/gridworks_import.py (002_artifacts.sql). Declared here too so the
-- CF/format import step works on any database; keep it column-compatible with that script.
CREATE TABLE IF NOT EXISTS import_artifacts (
  id           TEXT PRIMARY KEY,
  kind         TEXT NOT NULL,
  source_id    TEXT NOT NULL,
  workspace_id TEXT REFERENCES workspaces(id) ON DELETE CASCADE,
  sheet_id     TEXT REFERENCES sheets(id) ON DELETE CASCADE,
  name         TEXT NOT NULL,
  payload      JSONB NOT NULL,
  imported_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX IF NOT EXISTS ix_import_artifacts_sheet ON import_artifacts (sheet_id, kind);

-- One row per rule. Lower position = higher priority. The typed model (packages/shared formatting) lives in
-- `definition`; its column references are validated by the API, and pruned when a column is deleted.
CREATE TABLE sheet_cf_rules (
  id          TEXT PRIMARY KEY,
  sheet_id    TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  position    DOUBLE PRECISION NOT NULL,
  definition  JSONB NOT NULL,
  source      TEXT NOT NULL DEFAULT 'app' CHECK (source IN ('app', 'smartsheet-import')),
  created_by  TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_by  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ix_cf_rules_sheet ON sheet_cf_rules (sheet_id, position);

-- Static formats are sparse and edited cell-by-cell, so they get their own table rather than a blob on
-- `sheets`: point updates never rewrite the whole sheet's formatting, and the foreign keys remove a
-- format automatically when its row or column is deleted.
CREATE TABLE sheet_cell_formats (
  sheet_id    TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  row_id      TEXT NOT NULL REFERENCES sheet_rows(id) ON DELETE CASCADE,
  column_id   TEXT NOT NULL REFERENCES sheet_columns(id) ON DELETE CASCADE,
  format      JSONB NOT NULL,
  updated_by  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (row_id, column_id)
);
CREATE INDEX ix_cell_formats_sheet ON sheet_cell_formats (sheet_id);
