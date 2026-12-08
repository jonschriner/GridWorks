import { toCsv, type AccessPrincipal, type AccessReport, type AccessReportItem, type AssetKind, type Role, type UserType } from '@gridworks/shared';
import { iso, isoOrNull, num, type Queryable } from '../db/index.js';

export const EXPIRING_SOON_DAYS = 30;

export interface AccessFilter {
  type?: AssetKind;
  q?: string;
  workspaceId?: string;
  owner?: string;
  /** Only assets this person (email) can reach, directly or through the workspace. */
  user?: string;
  external?: boolean;
  /** Only assets with a share expiring within N days. */
  expiringDays?: number;
  publicForm?: boolean;
  sort?: 'name' | 'modified' | 'rows' | 'external' | 'type';
  dir?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

interface ShareRow {
  workspace_id: string | null;
  sheet_id: string | null;
  asset_type: string | null;
  asset_id: string | null;
  email: string;
  role: Role;
  user_type: UserType;
  role_expires: unknown;
  display_name: string | null;
}

const principal = (s: ShareRow, via: AccessPrincipal['via'], soonCutoff: number): AccessPrincipal => {
  const expiresAt = isoOrNull(s.role_expires);
  const t = expiresAt ? Date.parse(expiresAt) : null;
  return { email: s.email, displayName: s.display_name, role: s.role, userType: s.user_type, via, expiresAt, expiringSoon: t !== null && t <= soonCutoff };
};

/** Every sheet, report and dashboard with who can reach it right now (active shares only). */
export async function buildAccessReport(q: Queryable, f: AccessFilter, opts: { paged?: boolean } = {}): Promise<AccessReport> {
  const now = new Date().toISOString();
  const soonCutoff = Date.now() + EXPIRING_SOON_DAYS * 86_400_000;
  const active = `s.revoked_at IS NULL AND (s.expires_at IS NULL OR s.expires_at > $1)`;

  const [sheets, reports, dashboards, wsShares, sheetShares, assetShares, owners, forms] = await Promise.all([
    q.query<Record<string, unknown>>(
      `SELECT s.id, s.name, s.workspace_id, w.name AS ws_name, s.created_at, s.updated_at, (SELECT COUNT(*) FROM sheet_rows r WHERE r.sheet_id = s.id) AS rows
         FROM sheets s JOIN workspaces w ON w.id = s.workspace_id WHERE s.deleted_at IS NULL AND w.deleted_at IS NULL`,
    ),
    q.query<Record<string, unknown>>(`SELECT a.id, a.name, a.workspace_id, w.name AS ws_name, a.created_at, a.updated_at, a.owner_email FROM reports a JOIN workspaces w ON w.id = a.workspace_id WHERE a.deleted_at IS NULL AND w.deleted_at IS NULL`),
    q.query<Record<string, unknown>>(`SELECT a.id, a.name, a.workspace_id, w.name AS ws_name, a.created_at, a.updated_at, a.owner_email FROM dashboards a JOIN workspaces w ON w.id = a.workspace_id WHERE a.deleted_at IS NULL AND w.deleted_at IS NULL`),
    q.query<ShareRow>(`SELECT s.workspace_id, NULL::text AS sheet_id, NULL::text AS asset_type, NULL::text AS asset_id, s.email, s.role, s.user_type, s.expires_at AS role_expires, u.display_name FROM access_shares s LEFT JOIN users u ON u.email = s.email WHERE s.workspace_id IS NOT NULL AND ${active}`, [now]),
    q.query<ShareRow>(`SELECT NULL::text AS workspace_id, s.sheet_id, NULL::text AS asset_type, NULL::text AS asset_id, s.email, s.role, s.user_type, s.expires_at AS role_expires, u.display_name FROM access_shares s LEFT JOIN users u ON u.email = s.email WHERE s.sheet_id IS NOT NULL AND ${active}`, [now]),
    q.query<ShareRow>(`SELECT NULL::text AS workspace_id, NULL::text AS sheet_id, s.asset_type, s.asset_id, s.email, s.role, s.user_type, s.expires_at AS role_expires, u.display_name FROM asset_shares s LEFT JOIN users u ON u.email = s.email WHERE ${active}`, [now]),
    q.query<{ sheet_id: string; email: string }>(`SELECT sheet_id, email FROM shares WHERE sheet_id IS NOT NULL AND role = 'owner' AND revoked_at IS NULL`),
    q.query<{ sheet_id: string; n: unknown }>(`SELECT sheet_id, COUNT(*) AS n FROM forms WHERE active AND settings->>'access' = 'public' GROUP BY sheet_id`),
  ]);

  const byWs = new Map<string, ShareRow[]>();
  for (const s of wsShares) (byWs.get(s.workspace_id!) ?? byWs.set(s.workspace_id!, []).get(s.workspace_id!)!).push(s);
  const bySheet = new Map<string, ShareRow[]>();
  for (const s of sheetShares) (bySheet.get(s.sheet_id!) ?? bySheet.set(s.sheet_id!, []).get(s.sheet_id!)!).push(s);
  const byAsset = new Map<string, ShareRow[]>();
  for (const s of assetShares) (byAsset.get(`${s.asset_type}:${s.asset_id}`) ?? byAsset.set(`${s.asset_type}:${s.asset_id}`, []).get(`${s.asset_type}:${s.asset_id}`)!).push(s);
  const ownersBySheet = new Map<string, string[]>();
  for (const o of owners) (ownersBySheet.get(o.sheet_id) ?? ownersBySheet.set(o.sheet_id, []).get(o.sheet_id)!).push(o.email);
  const publicForms = new Map(forms.map((r) => [r.sheet_id, num(r.n)]));

  // The highest role wins when someone has both a direct and a workspace share; direct is listed on a tie.
  const merge = (direct: ShareRow[], inherited: ShareRow[]): AccessPrincipal[] => {
    const rank = (r: Role) => ['viewer', 'commenter', 'editor', 'admin', 'owner'].indexOf(r);
    const map = new Map<string, AccessPrincipal>();
    for (const [rows, via] of [[inherited, 'workspace'], [direct, 'direct']] as const) {
      for (const s of rows) {
        const p = principal(s, via, soonCutoff);
        const cur = map.get(s.email);
        if (!cur || rank(p.role) >= rank(cur.role)) map.set(s.email, p);
      }
    }
    return [...map.values()].sort((a, b) => a.email.localeCompare(b.email));
  };

  const items: AccessReportItem[] = [];
  const push = (assetType: AssetKind, r: Record<string, unknown>, direct: ShareRow[], owners: string[], rowCount: number | null, forms: number) => {
    const principals = merge(direct, byWs.get(r.workspace_id as string) ?? []);
    items.push({
      assetType,
      id: r.id as string,
      name: r.name as string,
      workspaceId: r.workspace_id as string,
      workspaceName: r.ws_name as string,
      owners: owners.sort(),
      createdAt: iso(r.created_at),
      lastModified: iso(r.updated_at),
      rowCount,
      principals,
      externalCount: principals.filter((p) => p.userType === 'external').length,
      expiringCount: principals.filter((p) => p.expiringSoon).length,
      publicFormCount: forms,
    });
  };
  for (const r of sheets) push('sheet', r, bySheet.get(r.id as string) ?? [], ownersBySheet.get(r.id as string) ?? [], num(r.rows), publicForms.get(r.id as string) ?? 0);
  for (const [kind, list] of [['report', reports], ['dashboard', dashboards]] as const) {
    for (const r of list) {
      const direct = byAsset.get(`${kind}:${r.id}`) ?? [];
      const owners = new Set<string>([r.owner_email as string]);
      for (const d of direct) if (d.role === 'owner') owners.add(d.email);
      push(kind, r, direct, [...owners], null, 0);
    }
  }

  const needle = f.q?.trim().toLowerCase();
  const ownerNeedle = f.owner?.trim().toLowerCase();
  const userNeedle = f.user?.trim().toLowerCase();
  const filtered = items.filter((i) => {
    if (f.type && i.assetType !== f.type) return false;
    if (f.workspaceId && i.workspaceId !== f.workspaceId) return false;
    if (needle && !(i.name.toLowerCase().includes(needle) || i.workspaceName.toLowerCase().includes(needle) || i.owners.some((o) => o.toLowerCase().includes(needle)))) return false;
    if (ownerNeedle && !i.owners.some((o) => o.toLowerCase().includes(ownerNeedle))) return false;
    if (userNeedle && !i.principals.some((p) => p.email.toLowerCase().includes(userNeedle))) return false;
    if (f.external === true && i.externalCount === 0) return false;
    if (f.external === false && i.externalCount > 0) return false;
    if (f.expiringDays !== undefined) {
      const cutoff = Date.now() + f.expiringDays * 86_400_000;
      if (!i.principals.some((p) => p.expiresAt && Date.parse(p.expiresAt) <= cutoff)) return false;
    }
    if (f.publicForm === true && i.publicFormCount === 0) return false;
    return true;
  });

  const dir = f.dir === 'desc' ? -1 : 1;
  const keyed: Record<string, (i: AccessReportItem) => string | number> = {
    name: (i) => i.name.toLowerCase(),
    modified: (i) => Date.parse(i.lastModified) || 0,
    rows: (i) => i.rowCount ?? -1,
    external: (i) => i.externalCount,
    type: (i) => i.assetType,
  };
  const key = keyed[f.sort ?? 'name'] ?? keyed.name;
  const sortDir = f.sort ? dir : 1;
  filtered.sort((a, b) => {
    const x = key(a);
    const y = key(b);
    return (x < y ? -1 : x > y ? 1 : 0) * sortDir || a.name.localeCompare(b.name) || a.id.localeCompare(b.id);
  });

  const summary = {
    sheets: filtered.filter((i) => i.assetType === 'sheet').length,
    reports: filtered.filter((i) => i.assetType === 'report').length,
    dashboards: filtered.filter((i) => i.assetType === 'dashboard').length,
    withExternal: filtered.filter((i) => i.externalCount > 0).length,
    withExpiring: filtered.filter((i) => i.expiringCount > 0).length,
    withPublicForms: filtered.filter((i) => i.publicFormCount > 0).length,
  };
  const offset = Math.max(f.offset ?? 0, 0);
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 500);
  return { total: filtered.length, summary, items: opts.paged === false ? filtered : filtered.slice(offset, offset + limit) };
}

/** Neutralise spreadsheet formulas in exported text (CSV injection). */
export const safeCell = (v: string) => (/^[=+\-@\t\r]/.test(v) ? `'${v}` : v);

/** One line per (asset, person) like Smartsheet's Sheet Access report; assets nobody was shared on still get a line. */
export function accessReportCsv(items: AccessReportItem[]): string {
  const rows: string[][] = [
    ['Type', 'Name', 'Item ID', 'Workspace', 'Workspace ID', 'Owner(s)', 'Last modified (UTC)', 'Row count', 'Public form links', 'User email', 'User name', 'User type', 'Access level', 'Access via', 'Expires (UTC)', 'Expiring within 30 days'],
  ];
  for (const i of items) {
    const base = [i.assetType, safeCell(i.name), i.id, safeCell(i.workspaceName), i.workspaceId, safeCell(i.owners.join('; ')), i.lastModified, i.rowCount === null ? '' : String(i.rowCount), String(i.publicFormCount)];
    if (!i.principals.length) rows.push([...base, '', '', '', '', '', '', '']);
    for (const p of i.principals) rows.push([...base, safeCell(p.email), safeCell(p.displayName ?? ''), p.userType, p.role, p.via, p.expiresAt ?? '', p.expiringSoon ? 'yes' : 'no']);
  }
  return '\ufeff' + toCsv(rows);
}
