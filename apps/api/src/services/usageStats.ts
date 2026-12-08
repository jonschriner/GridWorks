import type { UsageStats } from '@gridworks/shared';
import { num, toJson, type Queryable } from '../db/index.js';

const one = async (q: Queryable, sql: string, params: unknown[] = []) => (await q.query<Record<string, unknown>>(sql, params))[0] ?? {};

export async function buildUsageStats(q: Queryable, configAdmins: string[], days: number): Promise<UsageStats> {
  const now = new Date();
  const since = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate() - (days - 1))).toISOString();
  const d30 = new Date(Date.now() - 30 * 86_400_000).toISOString();
  const nowIso = now.toISOString();

  const t = await one(
    q,
    `SELECT (SELECT COUNT(*) FROM sheets WHERE deleted_at IS NULL) AS sheets, (SELECT COUNT(*) FROM reports WHERE deleted_at IS NULL) AS reports, (SELECT COUNT(*) FROM dashboards WHERE deleted_at IS NULL) AS dashboards,
            (SELECT COUNT(*) FROM workspaces WHERE deleted_at IS NULL) AS workspaces, (SELECT COUNT(*) FROM sheet_rows) AS rows, (SELECT COUNT(*) FROM forms) AS forms,
            (SELECT COUNT(*) FROM forms WHERE active AND settings->>'access' = 'public') AS public_forms, (SELECT COUNT(*) FROM automation_rules) AS rules`,
  );
  const u = await one(
    q,
    `SELECT COUNT(*) AS total, COUNT(*) FILTER (WHERE user_type = 'internal') AS internal, COUNT(*) FILTER (WHERE user_type = 'external') AS external,
            COUNT(*) FILTER (WHERE deactivated_at IS NOT NULL) AS deactivated,
            COUNT(*) FILTER (WHERE user_type = 'internal' AND (is_system_admin OR email IN (SELECT jsonb_array_elements_text($2::jsonb)))) AS admins,
            COUNT(*) FILTER (WHERE last_seen_at >= $1) AS active30 FROM users`,
    [d30, toJson(configAdmins)],
  );
  const s = await one(
    q,
    `SELECT (SELECT COUNT(*) FROM shares WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $1)) + (SELECT COUNT(*) FROM asset_shares WHERE revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $1)) AS active,
            (SELECT COUNT(*) FROM shares WHERE user_type = 'external' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $1)) + (SELECT COUNT(*) FROM asset_shares WHERE user_type = 'external' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $1)) AS external,
            (SELECT COUNT(*) FROM shares WHERE revoked_at IS NULL AND expires_at > $1 AND expires_at <= $2) + (SELECT COUNT(*) FROM asset_shares WHERE revoked_at IS NULL AND expires_at > $1 AND expires_at <= $2) AS expiring,
            (SELECT COUNT(DISTINCT email) FROM (SELECT email FROM shares WHERE user_type = 'external' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $1) UNION SELECT email FROM asset_shares WHERE user_type = 'external' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $1)) e) AS external_users`,
    [nowIso, new Date(Date.now() + 30 * 86_400_000).toISOString()],
  );
  const a = await one(q, 'SELECT COUNT(*) AS n, COALESCE(SUM(size_bytes), 0) AS bytes FROM attachments');
  const top = await q.query<{ sheet_id: string; name: string; bytes: unknown; n: unknown }>(
    `SELECT a.sheet_id, s.name, SUM(a.size_bytes) AS bytes, COUNT(*) AS n FROM attachments a JOIN sheets s ON s.id = a.sheet_id GROUP BY a.sheet_id, s.name ORDER BY SUM(a.size_bytes) DESC, s.name LIMIT 10`,
  );
  const data = await q.query<{ d: string; edits: unknown; sharing: unknown; users: unknown }>(
    `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d,
            COUNT(*) FILTER (WHERE action NOT LIKE 'share.%' AND action NOT LIKE 'ownership.%') AS edits,
            COUNT(*) FILTER (WHERE action LIKE 'share.%' OR action LIKE 'ownership.%') AS sharing,
            COUNT(DISTINCT user_email) AS users
       FROM audit_log WHERE created_at >= $1 GROUP BY 1`,
    [since],
  );
  const admin = await q.query<{ d: string; n: unknown }>(
    `SELECT to_char(created_at AT TIME ZONE 'UTC', 'YYYY-MM-DD') AS d, COUNT(*) AS n FROM org_audit_log WHERE created_at >= $1 GROUP BY 1`,
    [since],
  );
  const dataBy = new Map(data.map((r) => [r.d, r]));
  const adminBy = new Map(admin.map((r) => [r.d, num(r.n)]));
  const series: UsageStats['activity']['series'] = [];
  for (let i = 0; i < days; i++) {
    const date = new Date(Date.parse(since) + i * 86_400_000).toISOString().slice(0, 10);
    const r = dataBy.get(date);
    series.push({ date, edits: num(r?.edits), sharing: num(r?.sharing), admin: adminBy.get(date) ?? 0, activeUsers: num(r?.users) });
  }

  return {
    generatedAt: nowIso,
    totals: { sheets: num(t.sheets), reports: num(t.reports), dashboards: num(t.dashboards), workspaces: num(t.workspaces), rows: num(t.rows), forms: num(t.forms), publicForms: num(t.public_forms), automationRules: num(t.rules) },
    users: { total: num(u.total), internal: num(u.internal), external: num(u.external), active: num(u.total) - num(u.deactivated), deactivated: num(u.deactivated), admins: num(u.admins), activeLast30Days: num(u.active30) },
    sharing: { activeShares: num(s.active), externalShares: num(s.external), expiringIn30Days: num(s.expiring), externalUsers: num(s.external_users) },
    storage: { attachmentCount: num(a.n), attachmentBytes: num(a.bytes), topSheets: top.map((r) => ({ sheetId: r.sheet_id, name: r.name, bytes: num(r.bytes), count: num(r.n) })) },
    activity: { days, series },
  };
}
