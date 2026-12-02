import { toCsv, type AdminAuditEntry } from '@gridworks/shared';
import { iso, jsonValue, num, type Queryable } from '../db/index.js';
import { likeEscape } from './adminUsers.js';
import { safeCell } from './accessReport.js';

export interface AuditFilter {
  from?: string;
  to?: string;
  /** Actor email contains. */
  user?: string;
  /** Action prefix, e.g. "share." or "cell.update". */
  action?: string;
  /** Sheet (or workspace:/report:/dashboard: id) the entry is about. */
  target?: string;
  q?: string;
  source?: 'data' | 'admin';
  limit?: number;
  offset?: number;
}

const UNION = `(
  SELECT a.id, 'data' AS source, a.created_at, a.user_email AS actor, a.action, a.sheet_id AS target_id,
         COALESCE(s.name, w.name) AS target_label, a.old_value::text AS old_value, a.new_value::text AS new_value, a.via
    FROM audit_log a LEFT JOIN sheets s ON s.id = a.sheet_id LEFT JOIN workspaces w ON a.sheet_id = 'workspace:' || w.id
  UNION ALL
  SELECT o.id, 'admin', o.created_at, o.actor_email, o.action, o.target_id, o.target_label, NULL, o.details::text, 'admin' FROM org_audit_log o
) u`;

function where(f: AuditFilter): { sql: string; params: unknown[] } {
  const params: unknown[] = [];
  const parts: string[] = [];
  const add = (v: unknown) => (params.push(v), `$${params.length}`);
  if (f.from) parts.push(`u.created_at >= ${add(f.from)}::timestamptz`);
  if (f.to) parts.push(`u.created_at <= ${add(f.to)}::timestamptz`);
  if (f.user?.trim()) parts.push(`lower(u.actor) LIKE ${add(`%${likeEscape(f.user.trim().toLowerCase())}%`)} ESCAPE '\\'`);
  if (f.action?.trim()) parts.push(`u.action LIKE ${add(`${likeEscape(f.action.trim())}%`)} ESCAPE '\\'`);
  if (f.target?.trim()) parts.push(`u.target_id = ${add(f.target.trim())}`);
  if (f.source) parts.push(`u.source = ${add(f.source)}`);
  if (f.q?.trim()) {
    const p = add(`%${likeEscape(f.q.trim().toLowerCase())}%`);
    parts.push(`(lower(u.actor) LIKE ${p} ESCAPE '\\' OR lower(u.action) LIKE ${p} ESCAPE '\\' OR lower(COALESCE(u.target_label, '')) LIKE ${p} ESCAPE '\\' OR lower(COALESCE(u.new_value, '')) LIKE ${p} ESCAPE '\\' OR lower(COALESCE(u.old_value, '')) LIKE ${p} ESCAPE '\\')`);
  }
  return { sql: parts.length ? `WHERE ${parts.join(' AND ')}` : '', params };
}

const mapEntry = (r: Record<string, unknown>): AdminAuditEntry => {
  // Values arrive as JSON text (column::text); show plain strings unquoted and everything else as JSON.
  const show = (v: unknown): string | null => {
    if (v === null || v === undefined) return null;
    const parsed = jsonValue(v);
    return typeof parsed === 'string' ? parsed : String(v);
  };
  return {
    id: r.id as string,
    source: r.source as 'data' | 'admin',
    at: iso(r.created_at),
    actor: r.actor as string,
    action: r.action as string,
    targetId: (r.target_id as string | null) ?? null,
    targetLabel: (r.target_label as string | null) ?? null,
    oldValue: show(r.old_value),
    newValue: show(r.new_value),
    via: r.via as string,
  };
};

export async function queryAudit(q: Queryable, f: AuditFilter): Promise<{ total: number; items: AdminAuditEntry[] }> {
  const { sql, params } = where(f);
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 500);
  const offset = Math.max(f.offset ?? 0, 0);
  const total = num((await q.query<{ n: unknown }>(`SELECT COUNT(*) AS n FROM ${UNION} ${sql}`, params))[0]?.n);
  const rows = await q.query<Record<string, unknown>>(`SELECT * FROM ${UNION} ${sql} ORDER BY u.created_at DESC, u.id DESC LIMIT ${limit} OFFSET ${offset}`, params);
  return { total, items: rows.map(mapEntry) };
}

export const AUDIT_EXPORT_MAX = 50_000;

/** Returns CSV text and whether it was cut at AUDIT_EXPORT_MAX rows. */
export async function exportAuditCsv(q: Queryable, f: AuditFilter): Promise<{ csv: string; rows: number; truncated: boolean }> {
  const { sql, params } = where(f);
  const rows = await q.query<Record<string, unknown>>(`SELECT * FROM ${UNION} ${sql} ORDER BY u.created_at DESC, u.id DESC LIMIT ${AUDIT_EXPORT_MAX + 1}`, params);
  const truncated = rows.length > AUDIT_EXPORT_MAX;
  const entries = rows.slice(0, AUDIT_EXPORT_MAX).map(mapEntry);
  const out: string[][] = [['Time (UTC)', 'Source', 'User', 'Action', 'Target', 'Target ID', 'Old value', 'New value / details', 'Via']];
  for (const e of entries) out.push([e.at, e.source, safeCell(e.actor), e.action, safeCell(e.targetLabel ?? ''), e.targetId ?? '', safeCell(e.oldValue ?? ''), safeCell(e.newValue ?? ''), e.via]);
  return { csv: '\ufeff' + toCsv(out), rows: entries.length, truncated };
}

/** Delete entries older than the cutoff from both logs; with dryRun only count them. */
export async function purgeAudit(q: Queryable, cutoffIso: string, dryRun: boolean): Promise<{ data: number; admin: number }> {
  if (dryRun) {
    const a = num((await q.query<{ n: unknown }>('SELECT COUNT(*) AS n FROM audit_log WHERE created_at < $1', [cutoffIso]))[0]?.n);
    const b = num((await q.query<{ n: unknown }>('SELECT COUNT(*) AS n FROM org_audit_log WHERE created_at < $1', [cutoffIso]))[0]?.n);
    return { data: a, admin: b };
  }
  const a = await q.query<{ n: unknown }>('WITH d AS (DELETE FROM audit_log WHERE created_at < $1 RETURNING 1) SELECT COUNT(*) AS n FROM d', [cutoffIso]);
  const b = await q.query<{ n: unknown }>('WITH d AS (DELETE FROM org_audit_log WHERE created_at < $1 RETURNING 1) SELECT COUNT(*) AS n FROM d', [cutoffIso]);
  return { data: num(a[0]?.n), admin: num(b[0]?.n) };
}
