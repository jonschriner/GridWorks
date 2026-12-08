-- Hyperlinks on cells: the cell keeps its own text, the link is stored beside it (sparse, like cell formats).
CREATE TABLE cell_links (
  sheet_id    TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  row_id      TEXT NOT NULL REFERENCES sheet_rows(id) ON DELETE CASCADE,
  column_id   TEXT NOT NULL REFERENCES sheet_columns(id) ON DELETE CASCADE,
  url         TEXT NOT NULL,
  updated_by  TEXT,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (row_id, column_id)
);
CREATE INDEX ix_cell_links_sheet ON cell_links (sheet_id);
