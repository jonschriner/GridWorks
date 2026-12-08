import type { Role, UserType } from './types.js';

export const ROLES: Role[] = ['viewer', 'commenter', 'editor', 'admin', 'owner'];

/** Highest role an external (non-HDR) collaborator may ever hold. */
export const EXTERNAL_MAX_ROLE: Role = 'editor';

export const DEFAULT_INVITE_EXPIRY_DAYS = 90;
export const MAX_INVITE_EXPIRY_DAYS = 365;

export function roleRank(role: Role | null | undefined): number {
  return role ? ROLES.indexOf(role) : -1;
}

export function isRole(value: unknown): value is Role {
  return typeof value === 'string' && (ROLES as string[]).includes(value);
}

export function atLeast(role: Role | null | undefined, required: Role): boolean {
  return roleRank(role) >= roleRank(required);
}

export function maxRole(...roles: (Role | null | undefined)[]): Role | null {
  let best: Role | null = null;
  for (const r of roles) if (r && roleRank(r) > roleRank(best)) best = r;
  return best;
}

/** Apply the external-collaborator cap: externals never exceed Editor. */
export function capRole(role: Role | null, userType: UserType): Role | null {
  if (!role) return null;
  if (userType === 'external' && roleRank(role) > roleRank(EXTERNAL_MAX_ROLE)) return EXTERNAL_MAX_ROLE;
  return role;
}

/** Classify an email by domain. Subdomains of an internal domain are internal. */
export function classifyEmail(email: string, internalDomains: string[]): UserType {
  const domain = email.trim().toLowerCase().split('@')[1] ?? '';
  const internal = internalDomains.some((d) => {
    const dd = d.trim().toLowerCase();
    return dd && (domain === dd || domain.endsWith('.' + dd));
  });
  return internal ? 'internal' : 'external';
}

export type Capability =
  | 'view'
  | 'comment'
  | 'editCells'
  | 'editRows'
  | 'attach'
  | 'sendUpdateRequest'
  | 'requestProof'
  | 'manageWebhooks'
  | 'manageForms'
  | 'editColumns'
  | 'editSummaryDefinitions'
  | 'renameSheet'
  | 'share'
  | 'deleteSheet'
  | 'createSheet';

const CAPABILITY_MIN_ROLE: Record<Capability, Role> = {
  view: 'viewer',
  comment: 'commenter',
  editCells: 'editor',
  editRows: 'editor',
  attach: 'editor',
  sendUpdateRequest: 'editor',
  requestProof: 'editor',
  manageWebhooks: 'editor',
  manageForms: 'editor',
  createSheet: 'editor',
  editColumns: 'admin',
  editSummaryDefinitions: 'admin',
  renameSheet: 'admin',
  share: 'admin',
  deleteSheet: 'owner',
};

/** Capabilities that external users never get, regardless of role. */
const INTERNAL_ONLY: Capability[] = ['share', 'deleteSheet', 'createSheet', 'sendUpdateRequest', 'requestProof', 'manageWebhooks', 'manageForms', 'editColumns', 'editSummaryDefinitions', 'renameSheet'];

/** True for capabilities that external collaborators can never have, whatever their role. */
export function isInternalOnly(capability: Capability): boolean {
  return INTERNAL_ONLY.includes(capability);
}

export function can(role: Role | null, userType: UserType, capability: Capability): boolean {
  const effective = capRole(role, userType);
  if (!atLeast(effective, CAPABILITY_MIN_ROLE[capability])) return false;
  if (userType === 'external' && INTERNAL_ONLY.includes(capability)) return false;
  return true;
}

export interface GrantRequest {
  granterRole: Role | null;
  granterType: UserType;
  granteeEmail: string;
  granteeType: UserType;
  role: Role;
  expiresInDays?: number | null;
}

export type PolicyResult = { ok: true } | { ok: false; status: 400 | 403; message: string };

/**
 * Sharing policy. Encodes HDR's rules for outside collaboration:
 *  - only INTERNAL admins/owners may invite, change or revoke access;
 *  - nobody can grant a role above their own;
 *  - external users may be granted at most Editor (never Admin/Owner);
 *  - invitations expire (default 90 days, max 365).
 */
export function checkGrant(req: GrantRequest): PolicyResult {
  if (req.granterType === 'external') {
    return { ok: false, status: 403, message: 'External collaborators cannot share or manage access.' };
  }
  if (!atLeast(req.granterRole, 'admin')) {
    return { ok: false, status: 403, message: 'Only sheet admins and owners can share.' };
  }
  if (!isRole(req.role)) {
    return { ok: false, status: 400, message: `Unknown role. Valid roles: ${ROLES.join(', ')}.` };
  }
  if (roleRank(req.role) > roleRank(req.granterRole)) {
    return { ok: false, status: 403, message: `You cannot grant a role higher than your own (${req.granterRole}).` };
  }
  if (req.granteeType === 'external' && roleRank(req.role) > roleRank(EXTERNAL_MAX_ROLE)) {
    return {
      ok: false,
      status: 403,
      message: `External collaborators (${req.granteeEmail}) can be at most Editor. Admin and Owner are reserved for HDR staff.`,
    };
  }
  if (req.expiresInDays != null) {
    if (!Number.isFinite(req.expiresInDays) || req.expiresInDays <= 0) {
      return { ok: false, status: 400, message: 'expiresInDays must be a positive number.' };
    }
    if (req.expiresInDays > MAX_INVITE_EXPIRY_DAYS) {
      return { ok: false, status: 400, message: `Invitations can last at most ${MAX_INVITE_EXPIRY_DAYS} days.` };
    }
  }
  return { ok: true };
}
