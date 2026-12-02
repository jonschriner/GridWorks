import { DEFAULT_INVITE_EXPIRY_DAYS, checkExternalSharePolicy, externalShareViolation, roleRank, type ExternalShareRequest, type PolicyEnforcementResult, type Role } from '@gridworks/shared';
import { toJson, type Queryable } from '../db/index.js';
import { HttpError } from '../errors.js';
import { writeAudit } from './audit.js';
import { getPolicies } from './orgSettings.js';

/** Throws a clear 403 (code `org_policy`) when the organisation's external-sharing policy forbids this share. */
export async function enforceExternalPolicy(q: Queryable, req: ExternalShareRequest): Promise<void> {
  if (req.granteeType !== 'external') return;
  const { externalSharing } = await getPolicies(q);
  const r = checkExternalSharePolicy(externalSharing, req);
  if (!r.ok) throw new HttpError(r.status, r.message, 'org_policy');
}

/** Default invitation length for an outside collaborator: 90 days, or the policy maximum when that is shorter. */
export async function defaultExternalInviteDays(q: Queryable): Promise<number> {
  return Math.min(DEFAULT_INVITE_EXPIRY_DAYS, (await getPolicies(q)).externalSharing.maxExpiryDays);
}

/**
 * Editing an existing outside share: lowering access or shortening it is always allowed (so admins and
 * owners can tighten things even after a policy changed); raising the role or extending the expiry is checked.
 */
export async function enforceExternalPolicyOnChange(
  q: Queryable,
  req: ExternalShareRequest,
  current: { role: Role; expiresAt: string | null },
  newExpiresAt: string | null,
): Promise<void> {
  const raises = roleRank(req.role) > roleRank(current.role);
  const cur = current.expiresAt ? Date.parse(current.expiresAt) : Infinity;
  const next = newExpiresAt ? Date.parse(newExpiresAt) : Infinity;
  if (raises || next > cur) await enforceExternalPolicy(q, req);
}

interface ExternalShareRow {
  id: string;
  email: string;
  role: Role;
  target: string;
  audit: string;
}

/**
 * Bring existing outside shares in line with the policy: revoke those that are no longer allowed
 * (sharing off, or domain not on the allow-list) and lower roles above the maximum. Runs in the
 * caller's transaction; with dryRun nothing is written.
 */
export async function applyPolicyToExistingShares(q: Queryable, actor: string, dryRun: boolean): Promise<PolicyEnforcementResult> {
  const { externalSharing: policy } = await getPolicies(q);
  const now = new Date().toISOString();
  const live = `user_type = 'external' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $1)`;
  const sheetRows = await q.query<ExternalShareRow & { kind: 'sheet' | 'workspace' }>(
    `SELECT id, email, role, CASE WHEN sheet_id IS NOT NULL THEN 'sheet' ELSE 'workspace' END AS kind, COALESCE(sheet_id, workspace_id) AS target,
            CASE WHEN sheet_id IS NOT NULL THEN sheet_id ELSE 'workspace:' || workspace_id END AS audit FROM shares WHERE ${live}`,
    [now],
  );
  const assetRows = await q.query<ExternalShareRow & { kind: 'report' | 'dashboard' }>(
    `SELECT id, email, role, asset_type AS kind, asset_id AS target, asset_type || ':' || asset_id AS audit FROM asset_shares WHERE ${live}`,
    [now],
  );

  const result: PolicyEnforcementResult = { dryRun, revoked: 0, downgraded: 0, details: [] };
  const plan = { shares: { revoke: [] as string[], lower: [] as string[] }, asset_shares: { revoke: [] as string[], lower: [] as string[] } };
  const audit: Parameters<typeof writeAudit>[1] = [];
  for (const [table, rows] of [['shares', sheetRows], ['asset_shares', assetRows]] as const) {
    for (const r of rows) {
      const reason = externalShareViolation(policy, r);
      if (!reason) continue;
      const action = reason === 'role' ? 'downgrade' : 'revoke';
      plan[table][action === 'revoke' ? 'revoke' : 'lower'].push(r.id);
      if (action === 'revoke') result.revoked++;
      else result.downgraded++;
      if (result.details.length < 500) result.details.push({ kind: r.kind, targetId: r.target, email: r.email, role: r.role, action, reason });
      audit.push({
        sheetId: r.audit,
        action: action === 'revoke' ? 'share.revoke' : 'share.update',
        oldValue: `${r.email}:${r.role}`,
        newValue: action === 'revoke' ? null : `${r.email}:${policy.maxRole}`,
        userEmail: actor,
        via: 'admin',
      });
    }
  }
  if (dryRun) return result;

  for (const table of ['shares', 'asset_shares'] as const) {
    await q.query(`UPDATE ${table} SET revoked_at = $2, revoked_by = $3 WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))`, [toJson(plan[table].revoke), now, actor]);
    await q.query(`UPDATE ${table} SET role = $2 WHERE id IN (SELECT jsonb_array_elements_text($1::jsonb))`, [toJson(plan[table].lower), policy.maxRole]);
  }
  await writeAudit(q, audit);
  return result;
}
