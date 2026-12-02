-- Saved sheet views: display state only (filter, sort, columns, mode). Personal views are visible only to their owner;
-- shared views to everyone with sheet access. A view never carries or grants access to data.
CREATE TABLE sheet_views (
  id          UUID PRIMARY KEY,
  sheet_id    TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  owner_id    TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name        TEXT NOT NULL,
  shared      BOOLEAN NOT NULL DEFAULT FALSE,
  state       JSONB NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  updated_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP
);
CREATE INDEX ix_sheet_views_sheet ON sheet_views (sheet_id);
CREATE UNIQUE INDEX ux_sheet_views_shared_name ON sheet_views (sheet_id, lower(name)) WHERE shared;
CREATE UNIQUE INDEX ux_sheet_views_personal_name ON sheet_views (sheet_id, owner_id, lower(name)) WHERE NOT shared;

-- At most one default view per user per sheet.
CREATE TABLE sheet_view_defaults (
  sheet_id  TEXT NOT NULL REFERENCES sheets(id) ON DELETE CASCADE,
  user_id   TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  view_id   UUID NOT NULL REFERENCES sheet_views(id) ON DELETE CASCADE,
  PRIMARY KEY (sheet_id, user_id)
);
