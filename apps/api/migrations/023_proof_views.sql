-- Records that a reviewer opened a proof version. A decision is refused until this row exists (same rule as approvals).
CREATE TABLE proof_views (
  version_id  TEXT NOT NULL REFERENCES proof_versions(id) ON DELETE CASCADE,
  email       TEXT NOT NULL,
  viewed_at   TIMESTAMPTZ NOT NULL DEFAULT CURRENT_TIMESTAMP,
  PRIMARY KEY (version_id, email)
);
