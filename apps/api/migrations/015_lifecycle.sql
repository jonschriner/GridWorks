-- Recycle bin (soft delete) and templates for sheets, workspaces, reports and dashboards.
ALTER TABLE workspaces ADD COLUMN deleted_at TIMESTAMPTZ;
ALTER TABLE workspaces ADD COLUMN deleted_by TEXT;
ALTER TABLE workspaces ADD COLUMN is_template BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE sheets ADD COLUMN deleted_at TIMESTAMPTZ;
ALTER TABLE sheets ADD COLUMN deleted_by TEXT;
ALTER TABLE sheets ADD COLUMN is_template BOOLEAN NOT NULL DEFAULT FALSE;

ALTER TABLE reports ADD COLUMN deleted_at TIMESTAMPTZ;
ALTER TABLE reports ADD COLUMN deleted_by TEXT;
ALTER TABLE dashboards ADD COLUMN deleted_at TIMESTAMPTZ;
ALTER TABLE dashboards ADD COLUMN deleted_by TEXT;

CREATE INDEX ix_workspaces_deleted ON workspaces (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX ix_sheets_deleted ON sheets (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX ix_reports_deleted ON reports (deleted_at) WHERE deleted_at IS NOT NULL;
CREATE INDEX ix_dashboards_deleted ON dashboards (deleted_at) WHERE deleted_at IS NOT NULL;
