import {
  can,
  capRole,
  isInternalOnly,
  maxRole,
  roleRank,
  type Capability,
  type Role,
  type SheetSettings,
  type UserType,
} from '@gridworks/shared';
import type { AuthUser } from '../auth/index.js';
import { iso, json, type Queryable } from '../db/index.js';
import { forbidden, notFound } from '../errors.js';

export interface SheetRecord {
  id: string;
  workspaceId: string;
  name: string;
  settings: SheetSettings;
  isTemplate: boolean;
  folderId: string | null;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export async function getSheetRecord(q: Queryable, sheetId: string): Promise<SheetRecord | null> {
  const rows = await q.query<Record<string, unknown>>(
    'SELECT s.* FROM sheets s JOIN workspaces w ON w.id = s.workspace_id WHERE s.id = $1 AND s.deleted_at IS NULL AND w.deleted_at IS NULL',
    [sheetId],
  );
  const r = rows[0];
  if (!r) return null;
  return {
    id: r.id as string,
    workspaceId: r.workspace_id as string,
    name: r.name as string,
    settings: json<SheetSettings>(r.settings, {}),
    isTemplate: r.is_template === true,
    folderId: (r.folder_id as string | null) ?? null,
    createdBy: r.created_by as string,
    createdAt: iso(r.created_at),
    updatedAt: iso(r.updated_at),
  };
}

export interface Access {
  role: Role | null;
  userType: UserType;
}

/**
 * Effective role = highest active (non-revoked, non-expired) share on the sheet or its workspace,
 * then capped for external users. A user is treated as external if either their sign-in or any
 * share record says so (most restrictive wins).
 */
export async function effectiveAccess(q: Queryable, user: Pick<AuthUser, 'email' | 'userType' | 'isSystemAdmin'>, scope: { workspaceId: string; sheetId?: string }): Promise<Access> {
  // System administrators act as owners everywhere, so content left by departed users is never orphaned.
  if (user.isSystemAdmin && user.userType === 'internal') return { role: 'owner', userType: 'internal' };
  const rows = await q.query<{ role: Role; user_type: UserType }>(
    `SELECT role, user_type FROM access_shares
      WHERE email = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2)
        AND (workspace_id = $3 OR sheet_id = $4)`,
    [user.email, new Date().toISOString(), scope.workspaceId, scope.sheetId ?? '__none__'],
  );
  const userType: UserType = user.userType === 'external' || rows.some((r) => r.user_type === 'external') ? 'external' : 'internal';
  const role = capRole(maxRole(...rows.map((r) => r.role)), userType);
  return { role, userType };
}

const CAPABILITY_TEXT: Record<Capability, string> = {
  view: 'view this sheet',
  comment: 'comment',
  editCells: 'edit cells',
  editRows: 'add, delete or move rows',
  attach: 'manage attachments',
  sendUpdateRequest: 'send update requests',
  requestProof: 'request proof reviews',
  manageWebhooks: 'manage webhooks',
  manageForms: 'manage intake forms',
  editColumns: 'change columns',
  editSummaryDefinitions: 'change summary field definitions',
  renameSheet: 'rename this sheet',
  share: 'share or manage access',
  deleteSheet: 'delete this sheet',
  createSheet: 'create sheets',
};

export function assertCan(access: Access, capability: Capability): void {
  if (can(access.role, access.userType, capability)) return;
  if (access.userType === 'external' && roleRank(access.role) >= roleRank('viewer') && isInternalOnly(capability)) {
    throw forbidden(`External collaborators cannot ${CAPABILITY_TEXT[capability]}.`);
  }
  throw forbidden(`Your role (${access.role ?? 'none'}) cannot ${CAPABILITY_TEXT[capability]}.`);
}

export async function requireSheet(q: Queryable, user: AuthUser, sheetId: string, capability: Capability) {
  const sheet = await getSheetRecord(q, sheetId);
  if (!sheet) throw notFound('Sheet not found');
  const access = await effectiveAccess(q, user, { workspaceId: sheet.workspaceId, sheetId });
  if (!access.role) throw notFound('Sheet not found or you do not have access');
  assertCan(access, capability);
  return { sheet, ...access };
}

export async function requireWorkspace(q: Queryable, user: AuthUser, workspaceId: string, capability: Capability) {
  const ws = (await q.query<{ id: string; name: string; is_template: boolean }>('SELECT id, name, is_template FROM workspaces WHERE id = $1 AND deleted_at IS NULL', [workspaceId]))[0];
  if (!ws) throw notFound('Workspace not found');
  const access = await effectiveAccess(q, user, { workspaceId });
  if (!access.role) throw notFound('Workspace not found or you do not have access');
  assertCan(access, capability);
  return { workspace: ws, ...access };
}
