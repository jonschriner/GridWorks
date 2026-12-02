-- Saved grid filters. Personal filters are visible only to their owner; shared filters to everyone with sheet access.
CREATE TABLE sheet_filters (
  id          UUID PRIMARY KEY,
  sheet_id    TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  owner_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  shared      BOOLEAN NOT NULL DEFAULT FALSE,
  definition  JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ix_sheet_filters_sheet ON sheet_filters (sheet_id);
CREATE UNIQUE INDEX ux_sheet_filters_shared_name ON sheet_filters (sheet_id, lower(name)) WHERE shared;
CREATE UNIQUE INDEX ux_sheet_filters_personal_name ON sheet_filters (sheet_id, owner_id, lower(name)) WHERE NOT shared;
