-- Named cross-sheet references: {Name} in a formula on `sheet_id` reads the listed columns of `source_sheet_id`.
-- source_sheet_id has no foreign key on purpose: when the source sheet is deleted the reference stays and
-- every formula using it evaluates to #INVALID REF (as in Smartsheet) instead of silently disappearing.
CREATE TABLE sheet_xrefs (
  id               TEXT PRIMARY KEY,
  sheet_id         TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  name             TEXT NOT NULL,
  source_sheet_id  TEXT NOT NULL,
  source_column_ids JSONB NOT NULL DEFAULT '[]'::jsonb,
  created_by       TEXT NOT NULL,
  created_at       TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX sheet_xrefs_name_idx ON sheet_xrefs (sheet_id, lower(name));
CREATE INDEX sheet_xrefs_source_idx ON sheet_xrefs (source_sheet_id);
