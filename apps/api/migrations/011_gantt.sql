-- Resolved predecessor links for dependency-enabled sheets. The Predecessors cell is the user-facing
-- text (row numbers); this table is what the scheduler uses and what keeps links stable when rows move.
CREATE TABLE row_dependencies (
  sheet_id     TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  row_id       TEXT NOT NULL REFERENCES sheet_rows(id) ON DELETE CASCADE,
  pred_row_id  TEXT NOT NULL REFERENCES sheet_rows(id) ON DELETE CASCADE,
  link_type    TEXT NOT NULL CHECK (link_type IN ('FS','SS','FF','SF')),
  lag_value    DOUBLE PRECISION NOT NULL DEFAULT 0,
  lag_unit     TEXT NOT NULL DEFAULT 'd' CHECK (lag_unit IN ('d','w','h','m')),
  position     INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (row_id, pred_row_id)
);
CREATE INDEX ix_row_deps_sheet ON row_dependencies (sheet_id);
CREATE INDEX ix_row_deps_pred ON row_dependencies (pred_row_id);
