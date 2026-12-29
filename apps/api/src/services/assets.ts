import { atLeast, can, capRole, maxRole, type Role, type UserType } from '@gridworks/shared';
import type { AuthUser } from '../auth/index.js';
import { iso, json, type Queryable } from '../db/index.js';
import { forbidden, notFound } from '../errors.js';

/** Reports and dashboards are "assets": they live in a workspace and can be shared on their own. */
export type AssetType = 'report' | 'dashboard';
export const ASSET_TABLE: Record<AssetType, string> = { report: 'reports', dashboard: 'dashboards' };
export const ASSET_LABEL: Record<AssetType, string> = { report: 'Report', dashboard: 'Dashboard' };

export interface AssetRecord<D = unknown> {
  id: string;
  workspaceId: string;
  workspaceName: string;
  name: string;
  ownerEmail: string;
  definition: D;
  createdAt: string;
  updatedAt: string;
}

function mapAsset<D>(r: Record<string, unknown>): AssetRecord<D> {
  return {
    id: r.id as string,
    workspaceId: r.workspace_id as string,
    workspaceName: (r.workspace_name as string) ?? '',
    name: r.name as string,
    ownerEmail: r.owner_email as string,
    definition: json<D>(r.definition, {} as D),
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

const SELECT = (type: AssetType) => `SELECT a.*, w.name AS workspace_name FROM ${ASSET_TABLE[type]} a JOIN workspaces w ON w.id = a.workspace_id AND a.deleted_at IS NULL AND w.deleted_at IS NULL`;

export async function getAsset<D = unknown>(q: Queryable, type: AssetType, id: string): Promise<AssetRecord<D> | null> {
  const rows = await q.query<Record<string, unknown>>(`${SELECT(type)} WHERE a.id = $1`, [id]);
  return rows[0] ? mapAsset<D>(rows[0]) : null;
}

interface ShareRow {
  workspace_id: string | null;
  role: Role;
  user_type: UserType;
}

/** The user's active workspace shares and direct shares on assets of one type. */
async function userShares(q: Queryable, user: AuthUser, type: AssetType) {
  const now = new Date().toISOString();
  const ws = await q.query<ShareRow>(
    `SELECT workspace_id, role, user_type FROM access_shares WHERE email = $1 AND revoked_at IS NULL AND workspace_id IS NOT NULL AND (expires_at IS NULL OR expires_at > $2)`,
    [user.email, now],
  );
  const direct = await q.query<{ asset_id: string; role: Role; user_type: UserType }>(
    `SELECT asset_id, role, user_type FROM asset_shares WHERE email = $1 AND asset_type = $3 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2)`,
    [user.email, now, type],
  );
  // External on the sign-in or on any share means external here too (most restrictive wins).
  const userType: UserType = user.userType === 'external' || ws.some((s) => s.user_type === 'external') || direct.some((d) => d.user_type === 'external') ? 'external' : 'internal';
  return { ws, direct, userType };
}

export interface AssetAccess {
  role: Role | null;
  userType: UserType;
}

/** Effective role on an asset = highest of its own shares and shares of its workspace, capped for externals. */
export async function assetAccess(q: Queryable, user: AuthUser, type: AssetType, asset: Pick<AssetRecord, 'id' | 'workspaceId'>): Promise<AssetAccess> {
  const { ws, direct, userType } = await userShares(q, user, type);
  if (user.isSystemAdmin && userType === 'internal') return { role: 'owner', userType };
  const role = capRole(
    maxRole(...ws.filter((s) => s.workspace_id === asset.workspaceId).map((s) => s.role), ...direct.filter((d) => d.asset_id === asset.id).map((d) => d.role)),
    userType,
  );
  return { role, userType };
}

export type AssetNeed = 'view' | 'edit' | 'share' | 'delete';

export function assertAssetCan(access: AssetAccess, need: AssetNeed, type: AssetType): void {
  const ok =
    need === 'view'
      ? atLeast(access.role, 'viewer')
      : need === 'edit'
        ? access.userType === 'internal' && atLeast(access.role, 'editor')
        : need === 'share'
          ? can(access.role, access.userType, 'share')
          : can(access.role, access.userType, 'deleteSheet');
  if (ok) return;
  const what = { view: 'view', edit: 'change', share: 'share', delete: 'delete' }[need];
  throw forbidden(`Your role (${access.role ?? 'none'}) cannot ${what} this ${ASSET_LABEL[type].toLowerCase()}.`);
}

/** Load an asset and require a level of access. Without any access the asset does not exist for the caller. */
export async function requireAsset<D = unknown>(q: Queryable, user: AuthUser, type: AssetType, id: string, need: AssetNeed) {
  const asset = await getAsset<D>(q, type, id);
  if (!asset) throw notFound(`${ASSET_LABEL[type]} not found`);
  const access = await assetAccess(q, user, type, asset);
  if (!access.role) throw notFound(`${ASSET_LABEL[type]} not found or you do not have access`);
  assertAssetCan(access, need, type);
  return { asset, ...access };
}

export interface AssetSummary {
  id: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  ownerEmail: string;
  role: Role;
  updatedAt: string;
}

/** Every asset of a type the user can see, with their role. */
export async function listAssets(q: Queryable, user: AuthUser, type: AssetType): Promise<AssetSummary[]> {
  const { ws, direct, userType } = await userShares(q, user, type);
  const wsRole = new Map<string, Role | null>();
  for (const s of ws) if (s.workspace_id) wsRole.set(s.workspace_id, maxRole(wsRole.get(s.workspace_id), s.role));
  const own = new Map<string, Role | null>();
  for (const d of direct) own.set(d.asset_id, maxRole(own.get(d.asset_id), d.role));
  const rows = await q.query<Record<string, unknown>>(
    `SELECT a.id, a.name, a.workspace_id, a.owner_email, a.updated_at, w.name AS workspace_name FROM ${ASSET_TABLE[type]} a JOIN workspaces w ON w.id = a.workspace_id AND a.deleted_at IS NULL AND w.deleted_at IS NULL ORDER BY lower(a.name), a.id`,
  );
  const out: AssetSummary[] = [];
  for (const r of rows) {
    const role = capRole(maxRole(wsRole.get(r.workspace_id as string), own.get(r.id as string)), userType);
    if (!role) continue;
    out.push({ id: r.id as string, name: r.name as string, workspaceId: r.workspace_id as string, workspaceName: r.workspace_name as string, ownerEmail: r.owner_email as string, role, updatedAt: iso(r.updated_at) });
  }
  return out;
}
