import type { TrashItem, TrashKind } from '@gridworks/shared';
import type { AuthUser } from '../auth/index.js';
import type { Db, Queryable } from '../db/index.js';
import { iso } from '../db/index.js';
import { badRequest, conflict, forbidden, notFound } from '../errors.js';
import type { FileStorage } from '../storage/index.js';
import { writeAudit } from './audit.js';
import { effectiveAccess } from './access.js';

/** SQL for "this sheet is live": neither it nor its workspace is in the recycle bin. Use with aliases s and w. */
export const LIVE_SHEET = 's.deleted_at IS NULL AND w.deleted_at IS NULL';

type Row = Record<string, unknown>;

const TABLE: Record<TrashKind, string> = { sheet: 'sheets', workspace: 'workspaces', report: 'reports', dashboard: 'dashboards' };
const OWNER_COLUMN: Record<TrashKind, string> = { sheet: 'created_by', workspace: 'created_by', report: 'owner_email', dashboard: 'owner_email' };

export interface TrashDeps {
  db: Db;
  storage: FileStorage;
  retentionDays: number;
}

const purgeAt = (deletedAt: string, days: number) => new Date(Date.parse(deletedAt) + days * 86_400_000).toISOString();

export async function moveToTrash(q: Queryable, kind: TrashKind, id: string, userEmail: string): Promise<void> {
  const r = await q.query(`UPDATE ${TABLE[kind]} SET deleted_at = $2, deleted_by = $3 WHERE id = $1 AND deleted_at IS NULL RETURNING id`, [id, new Date().toISOString(), userEmail]);
  if (!r.length) throw notFound('Not found');
  if (kind === 'sheet' || kind === 'workspace') {
    await writeAudit(q, [{ sheetId: kind === 'sheet' ? id : `workspace:${id}`, action: `${kind}.trash`, userEmail }]);
  }
}

/** Who may see, restore or permanently delete an item: whoever deleted it, its owner or creator, anyone who owns its sheet or workspace, and system administrators. */
async function canManage(q: Queryable, user: AuthUser, kind: TrashKind, row: Row): Promise<boolean> {
  if (user.isSystemAdmin) return true;
  const me = user.email.toLowerCase();
  const mine = String(row.deleted_by ?? '').toLowerCase() === me || String(row[OWNER_COLUMN[kind]] ?? '').toLowerCase() === me;
  // A creator or deleter who has since lost all access to a sheet or workspace has no say over it.
  if (mine && (kind === 'report' || kind === 'dashboard')) return true;
  if (mine) {
    const workspaceId = (kind === 'workspace' ? row.id : row.workspace_id) as string;
    const access = await effectiveAccess(q, user, { workspaceId, sheetId: kind === 'sheet' ? (row.id as string) : undefined });
    if (access.role) return true;
  }
  const owns = await q.query(
    `SELECT 1 FROM shares WHERE email = $1 AND role = 'owner' AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2)
        AND ((workspace_id = $3) OR (sheet_id = $4))`,
    [user.email, new Date().toISOString(), kind === 'workspace' ? row.id : (row.workspace_id ?? '__none__'), kind === 'sheet' ? row.id : '__none__'],
  );
  return owns.length > 0;
}

export async function listTrash(q: Queryable, user: AuthUser, retentionDays: number): Promise<TrashItem[]> {
  const out: TrashItem[] = [];
  const push = async (kind: TrashKind, rows: Row[]) => {
    for (const r of rows) {
      if (!(await canManage(q, user, kind, r))) continue;
      const deletedAt = iso(r.deleted_at);
      out.push({
        kind,
        id: r.id as string,
        name: r.name as string,
        workspaceId: kind === 'workspace' ? null : ((r.workspace_id as string | null) ?? null),
        workspaceName: kind === 'workspace' ? null : ((r.workspace_name as string | null) ?? null),
        workspaceDeleted: kind !== 'workspace' && !!r.workspace_deleted_at,
        deletedAt,
        deletedBy: (r.deleted_by as string | null) ?? null,
        purgeAt: purgeAt(deletedAt, retentionDays),
      });
    }
  };
  await push('workspace', await q.query<Row>('SELECT id, name, created_by, deleted_at, deleted_by FROM workspaces WHERE deleted_at IS NOT NULL'));
  for (const kind of ['sheet', 'report', 'dashboard'] as const) {
    const t = TABLE[kind];
    const owner = OWNER_COLUMN[kind];
    await push(
      kind,
      await q.query<Row>(
        `SELECT a.id, a.name, a.workspace_id, a.${owner}, a.deleted_at, a.deleted_by, w.name AS workspace_name, w.deleted_at AS workspace_deleted_at
           FROM ${t} a JOIN workspaces w ON w.id = a.workspace_id WHERE a.deleted_at IS NOT NULL`,
      ),
    );
  }
  return out.sort((a, b) => b.deletedAt.localeCompare(a.deletedAt));
}

async function load(q: Queryable, kind: TrashKind, id: string): Promise<Row> {
  const cols = kind === 'workspace' ? 'id, name, created_by, deleted_at, deleted_by' : `id, name, workspace_id, ${OWNER_COLUMN[kind]}, deleted_at, deleted_by`;
  const r = (await q.query<Row>(`SELECT ${cols} FROM ${TABLE[kind]} WHERE id = $1 AND deleted_at IS NOT NULL`, [id]))[0];
  if (!r) throw notFound('That item is not in the recycle bin.');
  return r;
}

/** Take something out of the bin. A sheet, report or dashboard whose workspace is also in the bin must go to a live workspace (`workspaceId`). */
export async function restoreFromTrash(
  q: Queryable,
  user: AuthUser,
  kind: TrashKind,
  id: string,
  opts: { workspaceId?: string; canCreateIn: (q: Queryable, workspaceId: string) => Promise<boolean> },
): Promise<{ workspaceId: string | null }> {
  const row = await load(q, kind, id);
  if (!(await canManage(q, user, kind, row))) throw notFound('That item is not in the recycle bin.');
  let workspaceId: string | null = kind === 'workspace' ? null : (row.workspace_id as string);
  if (kind !== 'workspace') {
    const live = async (w: string) => (await q.query('SELECT 1 FROM workspaces WHERE id = $1 AND deleted_at IS NULL', [w])).length > 0;
    if (opts.workspaceId && opts.workspaceId !== workspaceId) {
      if (!(await live(opts.workspaceId))) throw badRequest('That workspace is not available.');
      if (!(await opts.canCreateIn(q, opts.workspaceId))) throw forbidden('You cannot add items to that workspace.');
      workspaceId = opts.workspaceId;
    } else if (!(await live(workspaceId!))) {
      throw conflict('Its workspace is in the recycle bin. Restore the workspace first, or choose another workspace to restore it into.');
    }
  }
  const moved = kind !== 'workspace' && workspaceId !== row.workspace_id;
  const sets =
    kind === 'workspace'
      ? 'deleted_at = NULL, deleted_by = NULL'
      : `deleted_at = NULL, deleted_by = NULL, workspace_id = $2${moved && kind === 'sheet' ? ', folder_id = NULL' : ''}`;
  await q.query(`UPDATE ${TABLE[kind]} SET ${sets} WHERE id = $1`, kind === 'workspace' ? [id] : [id, workspaceId]);
  if (kind === 'sheet' || kind === 'workspace') await writeAudit(q, [{ sheetId: kind === 'sheet' ? id : `workspace:${id}`, action: `${kind}.restore`, userEmail: user.email }]);
  return { workspaceId };
}

async function filesOf(q: Queryable, kind: TrashKind, id: string): Promise<string[]> {
  const sheetIds =
    kind === 'sheet'
      ? [id]
      : kind === 'workspace'
        ? (await q.query<{ id: string }>('SELECT id FROM sheets WHERE workspace_id = $1', [id])).map((r) => r.id)
        : [];
  if (!sheetIds.length) return [];
  const rows = await q.query<{ storage_key: string }>(
    'SELECT storage_key FROM attachments WHERE sheet_id = ANY($1::text[]) UNION ALL SELECT storage_key FROM proof_versions WHERE sheet_id = ANY($1::text[])',
    [sheetIds],
  );
  return rows.map((r) => r.storage_key);
}

/** Delete for good, files included. Used by "Delete forever" and by the automatic purge. */
export async function purgeItem(deps: Pick<TrashDeps, 'db' | 'storage'>, kind: TrashKind, id: string, actor: string): Promise<void> {
  const keys = await filesOf(deps.db, kind, id);
  await deps.db.tx(async (q) => {
    if (kind === 'report' || kind === 'dashboard') await q.query('DELETE FROM asset_shares WHERE asset_type = $1 AND asset_id = $2', [kind, id]);
    if (kind === 'workspace') {
      await q.query(`DELETE FROM asset_shares WHERE asset_id IN (SELECT id FROM reports WHERE workspace_id = $1 UNION SELECT id FROM dashboards WHERE workspace_id = $1)`, [id]);
    }
    await q.query(`DELETE FROM ${TABLE[kind]} WHERE id = $1 AND deleted_at IS NOT NULL`, [id]);
    if (kind === 'sheet' || kind === 'workspace') await writeAudit(q, [{ sheetId: kind === 'sheet' ? id : `workspace:${id}`, action: `${kind}.purge`, userEmail: actor }]);
  });
  for (const key of keys) await deps.storage.delete(key).catch(() => undefined);
}

export async function permanentlyDelete(deps: Pick<TrashDeps, 'db' | 'storage'>, user: AuthUser, kind: TrashKind, id: string): Promise<void> {
  const row = await load(deps.db, kind, id);
  if (!(await canManage(deps.db, user, kind, row))) throw notFound('That item is not in the recycle bin.');
  await purgeItem(deps, kind, id, user.email);
}

/** Remove everything that has been in the bin longer than the retention period. Returns how many items went. */
export async function purgeExpired(deps: TrashDeps): Promise<number> {
  const cutoff = new Date(Date.now() - deps.retentionDays * 86_400_000).toISOString();
  let n = 0;
  // Workspaces first: they take their sheets with them.
  for (const kind of ['workspace', 'sheet', 'report', 'dashboard'] as const) {
    const rows = await deps.db.query<{ id: string }>(`SELECT id FROM ${TABLE[kind]} WHERE deleted_at IS NOT NULL AND deleted_at < $1`, [cutoff]);
    for (const r of rows) {
      await purgeItem(deps, kind, r.id, 'system');
      n++;
    }
  }
  return n;
}

/** Empties the bin of expired items shortly after start and then daily. Returns a stop function. */
export function startTrashJob(deps: TrashDeps, log: (msg: string, err?: unknown) => void): () => void {
  const run = () => purgeExpired(deps).catch((e) => log('trash purge failed', e));
  const first = setTimeout(run, 90_000);
  const timer = setInterval(run, 86_400_000);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}

