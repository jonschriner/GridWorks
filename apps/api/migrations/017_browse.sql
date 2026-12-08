-- Favorites and recently opened items, per person. Polymorphic (sheet, workspace, report, dashboard), so no foreign keys:
-- anything that is deleted, trashed or no longer shared simply stops resolving.
CREATE TABLE favorites (
  email       TEXT NOT NULL,
  kind        TEXT NOT NULL CHECK (kind IN ('sheet', 'workspace', 'report', 'dashboard')),
  item_id     TEXT NOT NULL,
  created_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (email, kind, item_id)
);

CREATE TABLE recent_items (
  email      TEXT NOT NULL,
  kind       TEXT NOT NULL CHECK (kind IN ('sheet', 'workspace', 'report', 'dashboard')),
  item_id    TEXT NOT NULL,
  opened_at  TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (email, kind, item_id)
);
CREATE INDEX ix_recent_items_recent ON recent_items (email, opened_at DESC);
