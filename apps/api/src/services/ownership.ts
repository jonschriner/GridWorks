import type { OwnedItem, TransferResult } from '@gridworks/shared';
import { toJson, type Queryable } from '../db/index.js';
import { badRequest } from '../errors.js';
import { writeAudit } from './audit.js';

/**
 * "Owner" of a sheet or workspace = an active share with role owner; of a report or dashboard =
 * its owner_email plus an owner asset share. (sheets.created_by is history and is left alone.)
 */
export async function listOwned(q: Queryable, email: string): Promise<OwnedItem[]> {
  const rows = await q.query<{ type: OwnedItem['type']; id: string; name: string }>(
    `SELECT * FROM (
       SELECT 'sheet' AS type, s.id, s.name FROM shares h JOIN sheets s ON s.id = h.sheet_id WHERE h.email = $1 AND h.role = 'owner' AND h.revoked_at IS NULL
       UNION ALL
       SELECT 'workspace', w.id, w.name FROM shares h JOIN workspaces w ON w.id = h.workspace_id WHERE h.email = $1 AND h.role = 'owner' AND h.revoked_at IS NULL
       UNION ALL
       SELECT 'report', r.id, r.name FROM reports r WHERE r.owner_email = $1
          OR EXISTS (SELECT 1 FROM asset_shares a WHERE a.asset_type = 'report' AND a.asset_id = r.id AND a.email = $1 AND a.role = 'owner' AND a.revoked_at IS NULL)
       UNION ALL
       SELECT 'dashboard', d.id, d.name FROM dashboards d WHERE d.owner_email = $1
          OR EXISTS (SELECT 1 FROM asset_shares a WHERE a.asset_type = 'dashboard' AND a.asset_id = d.id AND a.email = $1 AND a.role = 'owner' AND a.revoked_at IS NULL)
     ) u ORDER BY type, lower(name), id`,
    [email],
  );
  return rows;
}

export interface TransferOptions {
  from: string;
  to: string;
  actor: string;
  /** What the previous owner keeps: nothing (offboarding, default) or Admin on the items. */
  sourceAccess?: 'remove' | 'admin';
}

/**
 * Move everything `from` owns to `to` in the caller's transaction. The recipient must already be a
 * valid (internal, active) account; callers check that. Existing lower shares for the recipient are
 * upgraded in place, so the one-active-share-per-person invariant holds.
 */
export async function transferOwnership(q: Queryable, o: TransferOptions): Promise<TransferResult> {
  if (o.from === o.to) throw badRequest('Choose a different user to receive ownership.');
  const now = new Date().toISOString();
  const keep = o.sourceAccess === 'admin';
  const owned = await listOwned(q, o.from);
  const ids = (t: OwnedItem['type']) => toJson(owned.filter((i) => i.type === t).map((i) => i.id));

  for (const [kind, col] of [['sheet', 'sheet_id'], ['workspace', 'workspace_id']] as const) {
    const list = ids(kind);
    const inList = `${col} IN (SELECT jsonb_array_elements_text($1::jsonb))`;
    await q.query(
      `INSERT INTO shares (id, ${col}, email, role, user_type, invited_by, created_at)
       SELECT gen_random_uuid()::text, s.${col}, $2, 'owner', 'internal', $3, $4 FROM shares s
        WHERE s.email = $5 AND s.role = 'owner' AND s.revoked_at IS NULL AND s.${col} IN (SELECT jsonb_array_elements_text($1::jsonb))
          AND NOT EXISTS (SELECT 1 FROM shares t WHERE t.${col} = s.${col} AND t.email = $2 AND t.revoked_at IS NULL)`,
      [list, o.to, o.actor, now, o.from],
    );
    await q.query(`UPDATE shares SET role = 'owner', user_type = 'internal', expires_at = NULL, invited_by = $3 WHERE email = $2 AND revoked_at IS NULL AND ${inList}`, [list, o.to, o.actor]);
    if (keep) await q.query(`UPDATE shares SET role = 'admin' WHERE email = $2 AND role = 'owner' AND revoked_at IS NULL AND ${inList}`, [list, o.from]);
    else await q.query(`UPDATE shares SET revoked_at = $3, revoked_by = $4 WHERE email = $2 AND role = 'owner' AND revoked_at IS NULL AND ${inList}`, [list, o.from, now, o.actor]);
  }

  for (const [kind, table] of [['report', 'reports'], ['dashboard', 'dashboards']] as const) {
    const list = ids(kind);
    const inList = `asset_id IN (SELECT jsonb_array_elements_text($1::jsonb))`;
    await q.query(
      `INSERT INTO asset_shares (id, asset_type, asset_id, email, role, user_type, invited_by, created_at)
       SELECT gen_random_uuid()::text, '${kind}', x.id, $2, 'owner', 'internal', $3, $4 FROM (SELECT jsonb_array_elements_text($1::jsonb) AS id) x
        WHERE NOT EXISTS (SELECT 1 FROM asset_shares t WHERE t.asset_type = '${kind}' AND t.asset_id = x.id AND t.email = $2 AND t.revoked_at IS NULL)`,
      [list, o.to, o.actor, now],
    );
    await q.query(`UPDATE asset_shares SET role = 'owner', user_type = 'internal', expires_at = NULL, invited_by = $3 WHERE asset_type = '${kind}' AND email = $2 AND revoked_at IS NULL AND ${inList}`, [list, o.to, o.actor]);
    if (keep) await q.query(`UPDATE asset_shares SET role = 'admin' WHERE asset_type = '${kind}' AND email = $2 AND role = 'owner' AND revoked_at IS NULL AND ${inList}`, [list, o.from]);
    else await q.query(`UPDATE asset_shares SET revoked_at = $3, revoked_by = $4 WHERE asset_type = '${kind}' AND email = $2 AND revoked_at IS NULL AND ${inList}`, [list, o.from, now, o.actor]);
    await q.query(`UPDATE ${table} SET owner_email = $2 WHERE owner_email = $3 AND id IN (SELECT jsonb_array_elements_text($1::jsonb))`, [list, o.to, o.from]);
  }

  await writeAudit(
    q,
    owned.map((i) => ({
      sheetId: i.type === 'sheet' ? i.id : `${i.type}:${i.id}`,
      action: 'ownership.transfer',
      oldValue: o.from,
      newValue: o.to,
      userEmail: o.actor,
      via: 'admin' as const,
    })),
  );

  const count = (t: OwnedItem['type']) => owned.filter((i) => i.type === t).length;
  return { from: o.from, to: o.to, sheets: count('sheet'), workspaces: count('workspace'), reports: count('report'), dashboards: count('dashboard') };
}
