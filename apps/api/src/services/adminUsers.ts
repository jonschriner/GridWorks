import { defaultLicense, type AdminUser, type AdminUserList, type LicenseType, type UserType } from '@gridworks/shared';
import { bool, iso, isoOrNull, num, toJson, type Queryable } from '../db/index.js';

export const likeEscape = (s: string) => s.replace(/[\\%_]/g, (c) => '\\' + c);

export interface UserFilter {
  q?: string;
  type?: UserType;
  status?: 'active' | 'deactivated';
  license?: LicenseType;
  admin?: boolean;
  sort?: string;
  dir?: 'asc' | 'desc';
  limit?: number;
  offset?: number;
}

const SORTS: Record<string, string> = {
  email: 'lower(u.email)',
  name: 'lower(u.display_name)',
  type: 'u.user_type',
  lastSeen: 'u.last_seen_at',
  created: 'u.created_at',
};

const ADMIN_EXPR = (cfgParam: string) => `(u.user_type = 'internal' AND (u.is_system_admin OR u.email IN (SELECT jsonb_array_elements_text(${cfgParam}::jsonb))))`;

const OWNED = `
  (SELECT COUNT(*) FROM shares h WHERE h.email = u.email AND h.role = 'owner' AND h.revoked_at IS NULL AND h.sheet_id IS NOT NULL) AS owned_sheets,
  (SELECT COUNT(*) FROM shares h WHERE h.email = u.email AND h.role = 'owner' AND h.revoked_at IS NULL AND h.workspace_id IS NOT NULL) AS owned_workspaces,
  (SELECT COUNT(*) FROM reports r WHERE r.owner_email = u.email) AS owned_reports,
  (SELECT COUNT(*) FROM dashboards d WHERE d.owner_email = u.email) AS owned_dashboards`;

export function mapAdminUser(r: Record<string, unknown>, configAdmins: string[]): AdminUser {
  const userType = r.user_type as UserType;
  const email = r.email as string;
  const fromConfig = userType === 'internal' && configAdmins.includes(email);
  const granted = userType === 'internal' && bool(r.is_system_admin);
  const override = (r.license_type as LicenseType | null) ?? null;
  return {
    id: r.id as string,
    email,
    displayName: r.display_name as string,
    userType,
    issuer: (r.issuer as string | null) ?? null,
    license: override ?? defaultLicense(userType),
    licenseOverride: override,
    isSystemAdmin: fromConfig || granted,
    adminSource: fromConfig ? 'config' : granted ? 'granted' : null,
    active: !r.deactivated_at,
    deactivatedAt: isoOrNull(r.deactivated_at),
    deactivatedBy: (r.deactivated_by as string | null) ?? null,
    lastSeenAt: isoOrNull(r.last_seen_at),
    createdAt: iso(r.created_at),
    ownedSheets: num(r.owned_sheets),
    ownedWorkspaces: num(r.owned_workspaces),
    ownedReports: num(r.owned_reports),
    ownedDashboards: num(r.owned_dashboards),
  };
}

export async function getAdminUser(q: Queryable, id: string, configAdmins: string[]): Promise<AdminUser | null> {
  const rows = await q.query<Record<string, unknown>>(`SELECT u.*, ${OWNED} FROM users u WHERE u.id = $1`, [id]);
  return rows[0] ? mapAdminUser(rows[0], configAdmins) : null;
}

export async function listAdminUsers(q: Queryable, f: UserFilter, configAdmins: string[]): Promise<AdminUserList> {
  const params: unknown[] = [toJson(configAdmins)];
  const adminExpr = ADMIN_EXPR('$1');
  const where: string[] = ['$1::jsonb IS NOT NULL'];
  const add = (v: unknown) => (params.push(v), `$${params.length}`);
  if (f.q?.trim()) {
    const p = add(`%${likeEscape(f.q.trim().toLowerCase())}%`);
    where.push(`(lower(u.email) LIKE ${p} ESCAPE '\\' OR lower(u.display_name) LIKE ${p} ESCAPE '\\')`);
  }
  if (f.type) where.push(`u.user_type = ${add(f.type)}`);
  if (f.status === 'active') where.push('u.deactivated_at IS NULL');
  if (f.status === 'deactivated') where.push('u.deactivated_at IS NOT NULL');
  if (f.license) {
    const p = add(f.license);
    where.push(`COALESCE(u.license_type, CASE WHEN u.user_type = 'external' THEN 'free_collaborator' ELSE 'licensed' END) = ${p}`);
  }
  if (f.admin === true) where.push(adminExpr);
  if (f.admin === false) where.push(`NOT ${adminExpr}`);
  const whereSql = where.length ? `WHERE ${where.join(' AND ')}` : '';
  const sort = SORTS[f.sort ?? 'email'] ?? SORTS.email;
  const dir = f.dir === 'desc' ? 'DESC' : 'ASC';
  const limit = Math.min(Math.max(f.limit ?? 50, 1), 500);
  const offset = Math.max(f.offset ?? 0, 0);

  const total = num((await q.query<{ n: unknown }>(`SELECT COUNT(*) AS n FROM users u ${whereSql}`, params))[0]?.n);
  const rows = await q.query<Record<string, unknown>>(
    `SELECT u.*, ${OWNED} FROM users u ${whereSql} ORDER BY ${sort} ${dir} NULLS LAST, u.id LIMIT ${limit} OFFSET ${offset}`,
    params,
  );
  const c = (
    await q.query<Record<string, unknown>>(
      `SELECT COUNT(*) AS n_all,
              COUNT(*) FILTER (WHERE u.user_type = 'internal') AS n_internal,
              COUNT(*) FILTER (WHERE u.user_type = 'external') AS n_external,
              COUNT(*) FILTER (WHERE u.deactivated_at IS NOT NULL) AS n_deactivated,
              COUNT(*) FILTER (WHERE ${adminExpr}) AS n_admins
         FROM users u`,
      [toJson(configAdmins)],
    )
  )[0];
  return {
    total,
    items: rows.map((r) => mapAdminUser(r, configAdmins)),
    counts: { all: num(c.n_all), internal: num(c.n_internal), external: num(c.n_external), deactivated: num(c.n_deactivated), admins: num(c.n_admins) },
  };
}

/** Active system administrators (config list ∪ granted flag), used to keep at least one. */
export async function activeAdminCount(q: Queryable, configAdmins: string[], excludeId?: string): Promise<number> {
  const r = await q.query<{ n: unknown }>(
    `SELECT COUNT(*) AS n FROM users u WHERE ${ADMIN_EXPR('$1')} AND u.deactivated_at IS NULL AND u.id <> $2`,
    [toJson(configAdmins), excludeId ?? ''],
  );
  return num(r[0]?.n);
}
