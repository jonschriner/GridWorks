import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { FOLDER_NAME_MAX, MAX_FOLDER_DEPTH, folderDepth, folderHeight, isInsideFolder, type FolderNode } from '@gridworks/shared';
import type { AppContext } from '../context.js';
import type { Queryable } from '../db/index.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { requireSheet, requireWorkspace } from '../services/access.js';
import { writeAudit } from '../services/audit.js';
import { body, currentUser, nowIso, params, requireString } from './util.js';

export async function loadFolders(q: Queryable, workspaceId: string): Promise<FolderNode[]> {
  const rows = await q.query<{ id: string; parent_id: string | null; name: string }>('SELECT id, parent_id, name FROM folders WHERE workspace_id = $1 ORDER BY lower(name)', [workspaceId]);
  return rows.map((r) => ({ id: r.id, parentId: r.parent_id, name: r.name }));
}

/** The folder must exist in this workspace; null means the top of the workspace. */
export async function assertFolderIn(q: Queryable, workspaceId: string, folderId: string | null | undefined): Promise<string | null> {
  if (folderId === null || folderId === undefined || folderId === '') return null;
  const f = await q.query('SELECT 1 FROM folders WHERE id = $1 AND workspace_id = $2', [folderId, workspaceId]);
  if (!f.length) throw badRequest('That folder is not in this workspace.');
  return folderId;
}

export function folderRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db } = ctx;

  const folderRow = async (q: Queryable, id: string) => {
    const f = (await q.query<{ id: string; workspace_id: string; parent_id: string | null; name: string }>('SELECT id, workspace_id, parent_id, name FROM folders WHERE id = $1', [id]))[0];
    if (!f) throw notFound('Folder not found');
    return f;
  };

  const cleanName = (v: unknown) => {
    const name = requireString(v, 'name', FOLDER_NAME_MAX);
    if (/[\\/]/.test(name)) throw badRequest('A folder name cannot contain / or \\.');
    return name;
  };

  const uniqueName = async (q: Queryable, workspaceId: string, parentId: string | null, name: string, exceptId?: string) => {
    const dup = await q.query('SELECT 1 FROM folders WHERE workspace_id = $1 AND COALESCE(parent_id, \'\') = $2 AND lower(name) = $3 AND id <> $4', [workspaceId, parentId ?? '', name.toLowerCase(), exceptId ?? '']);
    if (dup.length) throw conflict(`There is already a folder named "${name}" here.`);
  };

  app.post('/api/workspaces/:workspaceId/folders', async (req, reply) => {
    const user = currentUser(req);
    const { workspaceId } = params<{ workspaceId: string }>(req);
    await requireWorkspace(db, user, workspaceId, 'createSheet');
    const b = body<{ name: string; parentId: string | null }>(req);
    const name = cleanName(b.name);
    const id = randomUUID();
    await db.tx(async (q) => {
      const parentId = await assertFolderIn(q, workspaceId, b.parentId);
      const all = await loadFolders(q, workspaceId);
      if (parentId && folderDepth(all, parentId) >= MAX_FOLDER_DEPTH) throw badRequest(`Folders can be nested at most ${MAX_FOLDER_DEPTH} levels deep.`);
      await uniqueName(q, workspaceId, parentId, name);
      await q.query('INSERT INTO folders (id, workspace_id, parent_id, name, created_by, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [id, workspaceId, parentId, name, user.email, nowIso()]);
      await writeAudit(q, [{ sheetId: `workspace:${workspaceId}`, action: 'folder.create', newValue: name, userEmail: user.email }]);
    });
    return reply.code(201).send({ id, parentId: b.parentId ?? null, name } satisfies FolderNode);
  });

  /** Rename a folder, or move it into another folder (or to the top with parentId null). */
  app.patch('/api/folders/:folderId', async (req) => {
    const user = currentUser(req);
    const { folderId } = params<{ folderId: string }>(req);
    const b = body<{ name: string; parentId: string | null }>(req);
    const f = await folderRow(db, folderId);
    await requireWorkspace(db, user, f.workspace_id, 'createSheet');
    return db.tx(async (q) => {
      const all = await loadFolders(q, f.workspace_id);
      let name = f.name;
      let parentId = f.parent_id;
      if (b.name !== undefined) name = cleanName(b.name);
      if (b.parentId !== undefined) {
        parentId = await assertFolderIn(q, f.workspace_id, b.parentId);
        if (isInsideFolder(all, folderId, parentId)) throw badRequest('A folder cannot be moved into itself.');
        const base = parentId ? folderDepth(all, parentId) : 0;
        if (base + folderHeight(all, folderId) > MAX_FOLDER_DEPTH) throw badRequest(`Folders can be nested at most ${MAX_FOLDER_DEPTH} levels deep.`);
      }
      await uniqueName(q, f.workspace_id, parentId, name, folderId);
      await q.query('UPDATE folders SET name = $2, parent_id = $3 WHERE id = $1', [folderId, name, parentId]);
      await writeAudit(q, [{ sheetId: `workspace:${f.workspace_id}`, action: b.parentId !== undefined ? 'folder.move' : 'folder.rename', oldValue: f.name, newValue: name, userEmail: user.email }]);
      return { id: folderId, parentId, name } satisfies FolderNode;
    });
  });

  /** Deleting a folder never deletes what is in it: its sheets and subfolders move up one level. */
  app.delete('/api/folders/:folderId', async (req, reply) => {
    const user = currentUser(req);
    const { folderId } = params<{ folderId: string }>(req);
    const f = await folderRow(db, folderId);
    await requireWorkspace(db, user, f.workspace_id, 'createSheet');
    await db.tx(async (q) => {
      const clashes = await q.query<{ name: string }>(
        `SELECT c.name FROM folders c WHERE c.parent_id = $1 AND EXISTS (SELECT 1 FROM folders o WHERE o.workspace_id = $2 AND COALESCE(o.parent_id, '') = $3 AND lower(o.name) = lower(c.name) AND o.id <> $1)`,
        [folderId, f.workspace_id, f.parent_id ?? ''],
      );
      if (clashes.length) throw conflict(`Its subfolder "${clashes[0].name}" would clash with a folder of the same name one level up. Rename one of them first.`);
      await q.query('UPDATE sheets SET folder_id = $2 WHERE folder_id = $1', [folderId, f.parent_id]);
      await q.query('UPDATE folders SET parent_id = $2 WHERE parent_id = $1', [folderId, f.parent_id]);
      await q.query('DELETE FROM folders WHERE id = $1', [folderId]);
      await writeAudit(q, [{ sheetId: `workspace:${f.workspace_id}`, action: 'folder.delete', oldValue: f.name, userEmail: user.email }]);
    });
    return reply.code(204).send();
  });

  /** Put a sheet in a folder of its own workspace, or back at the top. */
  app.put('/api/sheets/:sheetId/folder', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<{ sheetId: string }>(req);
    const { sheet } = await requireSheet(db, user, sheetId, 'view');
    await requireWorkspace(db, user, sheet.workspaceId, 'createSheet');
    const folderId = await assertFolderIn(db, sheet.workspaceId, body<{ folderId: string | null }>(req).folderId);
    await db.query('UPDATE sheets SET folder_id = $2 WHERE id = $1', [sheetId, folderId]);
    return { id: sheetId, folderId };
  });
}
