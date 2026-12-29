import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { capRole, maxRole, type FolderNode, type Role, type UserType, type Workspace } from '@gridworks/shared';
import type { AppContext } from '../context.js';
import { iso, toJson, type Queryable } from '../db/index.js';
import { forbidden } from '../errors.js';
import { requireWorkspace } from '../services/access.js';
import { moveToTrash } from '../services/trash.js';
import { assertFolderIn, loadFolders } from './folders.js';
import { body, currentUser, nowIso, params, requireString } from './util.js';

export interface ColumnSeed {
  name: string;
  type: string;
  options?: object;
  formula?: string;
  isPrimary?: boolean;
  width?: number;
}

export const DEFAULT_COLUMNS: readonly ColumnSeed[] = [
  { name: 'Task Name', type: 'text', isPrimary: true, width: 280 },
  { name: 'Assigned To', type: 'contact' },
  { name: 'Status', type: 'dropdown', options: { choices: ['Not Started', 'In Progress', 'Complete', 'Blocked'] } },
  { name: 'Due Date', type: 'date' },
  { name: 'Done', type: 'checkbox', width: 80 },
];

export async function createSheetRecord(
  q: Queryable,
  opts: { workspaceId: string; name: string; ownerEmail: string; columns?: readonly ColumnSeed[]; blankRows?: number; folderId?: string | null },
): Promise<{ sheetId: string; columnIds: string[] }> {
  const sheetId = randomUUID();
  const now = nowIso();
  await q.query(
    'INSERT INTO sheets (id, workspace_id, folder_id, name, settings, created_by, created_at, updated_at) VALUES ($1, $2, $7, $3, $4::jsonb, $5, $6, $6)',
    [sheetId, opts.workspaceId, opts.name, toJson({}), opts.ownerEmail, now, opts.folderId ?? null],
  );
  const columnIds: string[] = [];
  const cols = opts.columns ?? DEFAULT_COLUMNS;
  for (let i = 0; i < cols.length; i++) {
    const c = cols[i];
    const id = randomUUID();
    columnIds.push(id);
    await q.query(
      'INSERT INTO sheet_columns (id, sheet_id, name, type, options, formula, position, width, is_primary) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)',
      [id, sheetId, c.name, c.type, toJson(c.options ?? {}), c.formula ?? null, (i + 1) * 1024, c.width ?? 150, c.isPrimary ?? i === 0],
    );
  }
  for (let i = 0; i < (opts.blankRows ?? 0); i++) {
    await q.query(
      'INSERT INTO sheet_rows (id, sheet_id, parent_id, sort_order, cells, created_by, created_at, updated_at) VALUES ($1, $2, NULL, $3, $4::jsonb, $5, $6, $6)',
      [randomUUID(), sheetId, (i + 1) * 1024, toJson({}), opts.ownerEmail, now],
    );
  }
  await q.query(
    `INSERT INTO shares (id, sheet_id, email, role, user_type, invited_by, created_at, expires_at) VALUES ($1, $2, $3, 'owner', 'internal', $3, $4, NULL)`,
    [randomUUID(), sheetId, opts.ownerEmail, now],
  );
  return { sheetId, columnIds };
}

/** The folders in `keep` and every folder above them. */
function keepAncestors(all: FolderNode[], keep: Set<string>): FolderNode[] {
  const byId = new Map(all.map((f) => [f.id, f]));
  const out = new Set<string>();
  for (const id of keep) for (let cur = byId.get(id); cur && !out.has(cur.id); cur = cur.parentId ? byId.get(cur.parentId) : undefined) out.add(cur.id);
  return all.filter((f) => out.has(f.id));
}

export function workspaceRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db } = ctx;

  app.get('/api/workspaces', async (req): Promise<Workspace[]> => {
    const user = currentUser(req);
    const shares = await db.query<{ workspace_id: string | null; sheet_id: string | null; role: Role; user_type: UserType }>(
      `SELECT workspace_id, sheet_id, role, user_type FROM access_shares
        WHERE email = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2)`,
      [user.email, nowIso()],
    );
    const userType: UserType = user.userType === 'external' || shares.some((s) => s.user_type === 'external') ? 'external' : 'internal';
    const wsRole = new Map<string, Role | null>();
    const sheetRole = new Map<string, Role | null>();
    for (const s of shares) {
      if (s.workspace_id) wsRole.set(s.workspace_id, maxRole(wsRole.get(s.workspace_id), s.role));
      if (s.sheet_id) sheetRole.set(s.sheet_id, maxRole(sheetRole.get(s.sheet_id), s.role));
    }
    const workspaces = await db.query<{ id: string; name: string; is_template: boolean }>('SELECT id, name, is_template FROM workspaces WHERE deleted_at IS NULL ORDER BY name');
    if (user.isSystemAdmin && userType === 'internal') for (const w of workspaces) wsRole.set(w.id, 'owner');
    const sheets = await db.query<{ id: string; workspace_id: string; name: string; updated_at: unknown; is_template: boolean; folder_id: string | null }>(
      'SELECT id, workspace_id, name, updated_at, is_template, folder_id FROM sheets WHERE deleted_at IS NULL ORDER BY name',
    );
    const allFolders = await db.query<{ id: string; workspace_id: string; parent_id: string | null; name: string }>('SELECT id, workspace_id, parent_id, name FROM folders ORDER BY lower(name)');
    const out: Workspace[] = [];
    for (const w of workspaces) {
      const wr = wsRole.get(w.id) ?? null;
      const visibleSheets = sheets
        .filter((s) => s.workspace_id === w.id)
        .map((s) => ({ s, role: capRole(maxRole(wr, sheetRole.get(s.id)), userType) }))
        .filter((x) => x.role)
        .map(({ s, role }) => ({ id: s.id, name: s.name, role: role as Role, updatedAt: iso(s.updated_at), isTemplate: s.is_template === true, folderId: s.folder_id }));
      // Someone with a share on single sheets sees only the folders those sheets sit in, not the rest of the structure.
      const mine = allFolders.filter((f) => f.workspace_id === w.id).map((f) => ({ id: f.id, parentId: f.parent_id, name: f.name }));
      const folders = wr ? mine : keepAncestors(mine, new Set(visibleSheets.map((s) => s.folderId).filter((x): x is string => !!x)));
      if (wr || visibleSheets.length) out.push({ id: w.id, name: w.name, role: capRole(wr, userType), isTemplate: w.is_template === true, folders, sheets: visibleSheets });
    }
    return out;
  });

  app.post('/api/workspaces', async (req, reply) => {
    const user = currentUser(req);
    if (user.userType === 'external') throw forbidden('External collaborators cannot create workspaces.');
    const name = requireString(body<{ name: string }>(req).name, 'name', 200);
    const id = randomUUID();
    const now = nowIso();
    await db.tx(async (q) => {
      await q.query('INSERT INTO workspaces (id, name, created_by, created_at) VALUES ($1, $2, $3, $4)', [id, name, user.email, now]);
      await q.query(
        `INSERT INTO shares (id, workspace_id, email, role, user_type, invited_by, created_at) VALUES ($1, $2, $3, 'owner', 'internal', $3, $4)`,
        [randomUUID(), id, user.email, now],
      );
    });
    return reply.code(201).send({ id, name });
  });

  app.patch('/api/workspaces/:workspaceId', async (req) => {
    const user = currentUser(req);
    const { workspaceId } = params<{ workspaceId: string }>(req);
    await requireWorkspace(db, user, workspaceId, 'renameSheet');
    const name = requireString(body<{ name: string }>(req).name, 'name', 200);
    await db.query('UPDATE workspaces SET name = $2 WHERE id = $1', [workspaceId, name]);
    return { id: workspaceId, name };
  });

  app.delete('/api/workspaces/:workspaceId', async (req, reply) => {
    const user = currentUser(req);
    const { workspaceId } = params<{ workspaceId: string }>(req);
    await requireWorkspace(db, user, workspaceId, 'deleteSheet');
    await moveToTrash(db, 'workspace', workspaceId, user.email);
    return reply.code(204).send();
  });

  app.post('/api/workspaces/:workspaceId/sheets', async (req, reply) => {
    const user = currentUser(req);
    const { workspaceId } = params<{ workspaceId: string }>(req);
    await requireWorkspace(db, user, workspaceId, 'createSheet');
    const b = body<{ name: string; folderId: string | null }>(req);
    const name = requireString(b.name, 'name', 200);
    const { sheetId } = await db.tx(async (q) => createSheetRecord(q, { workspaceId, name, ownerEmail: user.email, blankRows: 5, folderId: await assertFolderIn(q, workspaceId, b.folderId) }));
    return reply.code(201).send({ id: sheetId, name });
  });

  /** Create a sheet without picking a workspace: it goes into the caller's personal workspace, created on first use. */
  app.post('/api/sheets', async (req, reply) => {
    const user = currentUser(req);
    if (user.userType === 'external') throw forbidden('External collaborators cannot create sheets.');
    const name = requireString(body<{ name: string }>(req).name, 'name', 200);
    const wsName = `${user.displayName || user.email}'s Sheets`;
    const result = await db.tx(async (q) => {
      let ws = (await q.query<{ id: string }>(
        `SELECT w.id FROM workspaces w JOIN shares s ON s.workspace_id = w.id
          WHERE w.created_by = $1 AND w.name = $2 AND s.email = $1 AND s.role = 'owner' AND s.revoked_at IS NULL LIMIT 1`,
        [user.email, wsName],
      ))[0]?.id;
      if (!ws) {
        ws = randomUUID();
        const now = nowIso();
        await q.query('INSERT INTO workspaces (id, name, created_by, created_at) VALUES ($1, $2, $3, $4)', [ws, wsName, user.email, now]);
        await q.query(`INSERT INTO shares (id, workspace_id, email, role, user_type, invited_by, created_at) VALUES ($1, $2, $3, 'owner', 'internal', $3, $4)`, [randomUUID(), ws, user.email, now]);
      }
      const { sheetId } = await createSheetRecord(q, { workspaceId: ws, name, ownerEmail: user.email, blankRows: 5 });
      return { sheetId, workspaceId: ws };
    });
    return reply.code(201).send({ id: result.sheetId, name, workspaceId: result.workspaceId });
  });
}
