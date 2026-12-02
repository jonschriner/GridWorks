import { randomUUID } from 'node:crypto';
import { DEFAULT_ORG_POLICIES, parsePolicyPatch, type OrgPolicies } from '@gridworks/shared';
import { json, toJson, type Queryable } from '../db/index.js';
import { badRequest } from '../errors.js';

export interface OrgAuditInput {
  actor: string;
  action: string;
  targetType?: string | null;
  targetId?: string | null;
  targetLabel?: string | null;
  details?: unknown;
}

/** Administrative actions. Sheet-level data changes use services/audit.ts. */
export async function writeOrgAudit(q: Queryable, e: OrgAuditInput): Promise<void> {
  await q.query(
    'INSERT INTO org_audit_log (id, actor_email, action, target_type, target_id, target_label, details, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb, $8)',
    [randomUUID(), e.actor, e.action, e.targetType ?? null, e.targetId ?? null, e.targetLabel ?? null, e.details === undefined ? null : toJson(e.details), new Date().toISOString()],
  );
}

const KEY = 'policies';

export async function getPolicies(q: Queryable): Promise<OrgPolicies> {
  const row = (await q.query<{ value: unknown }>('SELECT value FROM org_settings WHERE key = $1', [KEY]))[0];
  const stored = json<Partial<OrgPolicies>>(row?.value, {});
  return {
    externalSharing: { ...DEFAULT_ORG_POLICIES.externalSharing, ...stored.externalSharing },
    auditRetentionDays: stored.auditRetentionDays ?? DEFAULT_ORG_POLICIES.auditRetentionDays,
  };
}

export async function savePolicies(q: Queryable, patch: unknown, actor: string, internalDomains: string[]): Promise<{ before: OrgPolicies; after: OrgPolicies }> {
  const before = await getPolicies(q);
  const parsed = parsePolicyPatch(before, patch, internalDomains);
  if (!parsed.ok) throw badRequest(parsed.message);
  await q.query(
    `INSERT INTO org_settings (key, value, updated_at, updated_by) VALUES ($1, $2::jsonb, $3, $4)
     ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = EXCLUDED.updated_at, updated_by = EXCLUDED.updated_by`,
    [KEY, toJson(parsed.value), new Date().toISOString(), actor],
  );
  return { before, after: parsed.value };
}
