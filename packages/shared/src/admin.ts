import { EXTERNAL_MAX_ROLE, MAX_INVITE_EXPIRY_DAYS, roleRank, type PolicyResult } from './permissions.js';
import type { Role, UserType } from './types.js';

/* ---------- Admin Center: shared types and the organisation sharing policy ---------- */

export type LicenseType = 'licensed' | 'free_collaborator' | 'resource_viewer';
export const LICENSE_TYPES: LicenseType[] = ['licensed', 'free_collaborator', 'resource_viewer'];
export const LICENSE_LABEL: Record<LicenseType, string> = {
  licensed: 'Licensed member',
  free_collaborator: 'Free collaborator',
  resource_viewer: 'Resource viewer',
};

/** Licence shown when an admin has not set one: HDR staff are licensed, outside collaborators are free. */
export const defaultLicense = (userType: UserType): LicenseType => (userType === 'external' ? 'free_collaborator' : 'licensed');

export const POLICY_EXTERNAL_ROLES: Role[] = ['viewer', 'commenter', 'editor'];
export const MIN_AUDIT_RETENTION_DAYS = 30;
export const MAX_AUDIT_RETENTION_DAYS = 3650;
export const MAX_ALLOWED_DOMAINS = 500;

export interface ExternalSharingPolicy {
  /** Master switch. Off = nobody can newly share with people outside the internal domains. */
  enabled: boolean;
  /** Highest role an outside collaborator can be given (never above Editor). */
  maxRole: Role;
  /** When non-empty, outside shares are limited to these domains (and their subdomains). Empty = any domain. */
  allowedDomains: string[];
  /** Longest an outside invitation may last, in days. */
  maxExpiryDays: number;
}

export interface OrgPolicies {
  externalSharing: ExternalSharingPolicy;
  /** Audit entries older than this are purged. null = keep forever. */
  auditRetentionDays: number | null;
}

export const DEFAULT_ORG_POLICIES: OrgPolicies = {
  externalSharing: { enabled: true, maxRole: EXTERNAL_MAX_ROLE, allowedDomains: [], maxExpiryDays: MAX_INVITE_EXPIRY_DAYS },
  auditRetentionDays: null,
};

const DOMAIN_RE = /^(?=.{3,253}$)[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?(\.[a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?)+$/;

/** "@Example.com", "*.example.com" and " example.com " all become "example.com"; null when it is not a domain. */
export function normalizeDomain(input: unknown): string | null {
  if (typeof input !== 'string') return null;
  const d = input.trim().toLowerCase().replace(/^@/, '').replace(/^\*\./, '');
  return DOMAIN_RE.test(d) ? d : null;
}

export function emailDomain(email: string): string {
  return email.trim().toLowerCase().split('@')[1] ?? '';
}

/** A domain matches an allow-list entry when equal or a subdomain of it (same rule as internal-domain classification). */
export function domainAllowed(domain: string, allowed: readonly string[]): boolean {
  const d = domain.toLowerCase();
  return allowed.some((a) => d === a || d.endsWith('.' + a));
}

export interface ExternalShareRequest {
  email: string;
  granteeType: UserType;
  role: Role;
  expiresInDays?: number | null;
}

/**
 * Organisation policy for a share. Applies only to outside collaborators; internal grantees are
 * unaffected. Messages are written for the person who is trying to share.
 */
export function checkExternalSharePolicy(policy: ExternalSharingPolicy, req: ExternalShareRequest): PolicyResult {
  if (req.granteeType !== 'external') return { ok: true };
  const domain = emailDomain(req.email);
  if (!policy.enabled) {
    return { ok: false, status: 403, message: `Your organization does not allow sharing with people outside the company (${req.email}). Ask a system administrator to change the external sharing policy.` };
  }
  if (policy.allowedDomains.length && !domainAllowed(domain, policy.allowedDomains)) {
    return { ok: false, status: 403, message: `Your organization only allows sharing with approved external domains, and ${domain} is not on the list. Ask a system administrator to add it.` };
  }
  if (roleRank(req.role) > roleRank(policy.maxRole)) {
    return { ok: false, status: 403, message: `Your organization limits outside collaborators to ${policy.maxRole} access. Choose ${policy.maxRole} or lower for ${req.email}.` };
  }
  if (req.expiresInDays != null && req.expiresInDays > policy.maxExpiryDays) {
    return { ok: false, status: 403, message: `Your organization limits outside invitations to ${policy.maxExpiryDays} days. Choose ${policy.maxExpiryDays} days or fewer.` };
  }
  return { ok: true };
}

/** Whether an existing outside share already conflicts with the policy (used by "apply policy to existing shares"). */
export function externalShareViolation(policy: ExternalSharingPolicy, share: { email: string; role: Role }): 'disabled' | 'domain' | 'role' | null {
  if (!policy.enabled) return 'disabled';
  if (policy.allowedDomains.length && !domainAllowed(emailDomain(share.email), policy.allowedDomains)) return 'domain';
  if (roleRank(share.role) > roleRank(policy.maxRole)) return 'role';
  return null;
}

export type PolicyParse = { ok: true; value: OrgPolicies } | { ok: false; message: string };

/** Validate a (partial) policy update against the current policy. Unknown keys are rejected. */
export function parsePolicyPatch(current: OrgPolicies, patch: unknown, internalDomains: readonly string[] = []): PolicyParse {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return { ok: false, message: 'Expected a JSON object.' };
  const p = patch as Record<string, unknown>;
  const unknownTop = Object.keys(p).filter((k) => k !== 'externalSharing' && k !== 'auditRetentionDays');
  if (unknownTop.length) return { ok: false, message: `Unknown policy setting: ${unknownTop[0]}.` };
  const next: OrgPolicies = { externalSharing: { ...current.externalSharing, allowedDomains: [...current.externalSharing.allowedDomains] }, auditRetentionDays: current.auditRetentionDays };

  if (p.externalSharing !== undefined) {
    const e = p.externalSharing;
    if (!e || typeof e !== 'object' || Array.isArray(e)) return { ok: false, message: 'externalSharing must be an object.' };
    const x = e as Record<string, unknown>;
    const unknown = Object.keys(x).filter((k) => !['enabled', 'maxRole', 'allowedDomains', 'maxExpiryDays'].includes(k));
    if (unknown.length) return { ok: false, message: `Unknown external sharing setting: ${unknown[0]}.` };
    if (x.enabled !== undefined) {
      if (typeof x.enabled !== 'boolean') return { ok: false, message: 'enabled must be true or false.' };
      next.externalSharing.enabled = x.enabled;
    }
    if (x.maxRole !== undefined) {
      if (typeof x.maxRole !== 'string' || !POLICY_EXTERNAL_ROLES.includes(x.maxRole as Role)) {
        return { ok: false, message: `maxRole must be one of ${POLICY_EXTERNAL_ROLES.join(', ')}. Outside collaborators can never be Admin or Owner.` };
      }
      next.externalSharing.maxRole = x.maxRole as Role;
    }
    if (x.maxExpiryDays !== undefined) {
      const n = x.maxExpiryDays;
      if (typeof n !== 'number' || !Number.isInteger(n) || n < 1 || n > MAX_INVITE_EXPIRY_DAYS) {
        return { ok: false, message: `maxExpiryDays must be a whole number from 1 to ${MAX_INVITE_EXPIRY_DAYS}.` };
      }
      next.externalSharing.maxExpiryDays = n;
    }
    if (x.allowedDomains !== undefined) {
      if (!Array.isArray(x.allowedDomains)) return { ok: false, message: 'allowedDomains must be a list of domains.' };
      if (x.allowedDomains.length > MAX_ALLOWED_DOMAINS) return { ok: false, message: `At most ${MAX_ALLOWED_DOMAINS} domains can be listed.` };
      const out: string[] = [];
      for (const raw of x.allowedDomains) {
        const d = normalizeDomain(raw);
        if (!d) return { ok: false, message: `"${String(raw).slice(0, 80)}" is not a valid domain (use a form like partner.com).` };
        if (internalDomains.some((i) => d === i || d.endsWith('.' + i))) return { ok: false, message: `${d} is an internal domain; the allow-list is only for outside domains.` };
        if (!out.includes(d)) out.push(d);
      }
      next.externalSharing.allowedDomains = out.sort();
    }
  }
  if (p.auditRetentionDays !== undefined) {
    const n = p.auditRetentionDays;
    if (n !== null && (typeof n !== 'number' || !Number.isInteger(n) || n < MIN_AUDIT_RETENTION_DAYS || n > MAX_AUDIT_RETENTION_DAYS)) {
      return { ok: false, message: `auditRetentionDays must be null (keep forever) or a whole number from ${MIN_AUDIT_RETENTION_DAYS} to ${MAX_AUDIT_RETENTION_DAYS}.` };
    }
    next.auditRetentionDays = n as number | null;
  }
  return { ok: true, value: next };
}

/* ---------- API shapes ---------- */

export interface AdminUser {
  id: string;
  email: string;
  displayName: string;
  userType: UserType;
  issuer: string | null;
  license: LicenseType;
  licenseOverride: LicenseType | null;
  isSystemAdmin: boolean;
  /** "config" = listed in SYSTEM_ADMINS (cannot be removed in the UI); "granted" = set by an admin. */
  adminSource: 'config' | 'granted' | null;
  active: boolean;
  deactivatedAt: string | null;
  deactivatedBy: string | null;
  lastSeenAt: string | null;
  createdAt: string;
  ownedSheets: number;
  ownedWorkspaces: number;
  ownedReports: number;
  ownedDashboards: number;
}

export interface AdminUserList {
  total: number;
  items: AdminUser[];
  counts: { all: number; internal: number; external: number; deactivated: number; admins: number };
}

export interface OwnedItem {
  type: 'sheet' | 'workspace' | 'report' | 'dashboard';
  id: string;
  name: string;
}

export interface TransferResult {
  from: string;
  to: string;
  sheets: number;
  workspaces: number;
  reports: number;
  dashboards: number;
}

export type AssetKind = 'sheet' | 'report' | 'dashboard';

export interface AccessPrincipal {
  email: string;
  displayName: string | null;
  role: Role;
  userType: UserType;
  via: 'direct' | 'workspace';
  expiresAt: string | null;
  expiringSoon: boolean;
}

export interface AccessReportItem {
  assetType: AssetKind;
  id: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  owners: string[];
  createdAt: string;
  lastModified: string;
  rowCount: number | null;
  principals: AccessPrincipal[];
  externalCount: number;
  expiringCount: number;
  publicFormCount: number;
}

export interface AccessReport {
  total: number;
  items: AccessReportItem[];
  summary: { sheets: number; reports: number; dashboards: number; withExternal: number; withExpiring: number; withPublicForms: number };
}

export interface UsageStats {
  generatedAt: string;
  totals: { sheets: number; reports: number; dashboards: number; workspaces: number; rows: number; forms: number; publicForms: number; automationRules: number };
  users: { total: number; internal: number; external: number; active: number; deactivated: number; admins: number; activeLast30Days: number };
  sharing: { activeShares: number; externalShares: number; expiringIn30Days: number; externalUsers: number };
  storage: { attachmentCount: number; attachmentBytes: number; topSheets: { sheetId: string; name: string; bytes: number; count: number }[] };
  activity: { days: number; series: { date: string; edits: number; sharing: number; admin: number; activeUsers: number }[] };
}

export interface AdminAuditEntry {
  id: string;
  source: 'data' | 'admin';
  at: string;
  actor: string;
  action: string;
  targetId: string | null;
  targetLabel: string | null;
  oldValue: string | null;
  newValue: string | null;
  via: string;
}

export interface AdminAuditPage {
  total: number;
  items: AdminAuditEntry[];
  retentionDays: number | null;
}

export interface PolicyEnforcementResult {
  dryRun: boolean;
  revoked: number;
  downgraded: number;
  details: { kind: 'sheet' | 'workspace' | 'report' | 'dashboard'; targetId: string; email: string; role: Role; action: 'revoke' | 'downgrade'; reason: 'disabled' | 'domain' | 'role' }[];
}
