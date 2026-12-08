import type { FastifyInstance } from 'fastify';
import { COPY_NAME_MAX, TRASH_KINDS, can, copyName, type CopyOptions, type CopyResult, type TemplateItem, type TrashItem, type TrashKind } from '@gridworks/shared';
import type { AppContext } from '../context.js';
import type { Queryable } from '../db/index.js';
import { badRequest, forbidden } from '../errors.js';
import { effectiveAccess, requireSheet, requireWorkspace } from '../services/access.js';
import { writeAudit } from '../services/audit.js';
import { copyAssetsInto, copyFoldersInto, copySheetInto, planSheets } from '../services/copy.js';
import { assertFolderIn } from './folders.js';
import { listTrash, permanentlyDelete, restoreFromTrash } from '../services/trash.js';
import { body, currentUser, nowIso, params, requireString } from './util.js';
import { randomUUID } from 'node:crypto';

function copyOptions(raw: unknown): CopyOptions {
  const o = (raw && typeof raw === 'object' ? raw : {}) as Record<string, unknown>;
  for (const k of Object.keys(o)) if (!['data', 'attachments', 'comments', 'automations', 'forms'].includes(k)) throw badRequest(`Unknown copy option "${k}".`);
  const flag = (k: string, dflt: boolean) => {
    if (o[k] === undefined) return dflt;
    if (typeof o[k] !== 'boolean') throw badRequest(`${k} must be true or false.`);
    return o[k] as boolean;
  };
  return { data: flag('data', true), attachments: flag('attachments', false), comments: flag('comments', false), automations: flag('automations', true), forms: flag('forms', true) };
}

const cleanName = (v: unknown, dflt: string) => (v === undefined || v === null || v === '' ? dflt : requireString(v, 'name', COPY_NAME_MAX));

export function lifecycleRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db, storage, cfg } = ctx;
  const deps = { db, storage, retentionDays: cfg.trashRetentionDays };

  const canCreateIn = (user: ReturnType<typeof currentUser>) => async (q: Queryable, workspaceId: string) => {
    const a = await effectiveAccess(q, user, { workspaceId });
    return can(a.role, a.userType, 'createSheet');
  };

  /* ------------------------------ recycle bin ------------------------------ */

  app.get('/api/trash', async (req): Promise<{ items: TrashItem[]; retentionDays: number }> => ({
    items: await listTrash(db, currentUser(req), cfg.trashRetentionDays),
    retentionDays: cfg.trashRetentionDays,
  }));

  const kindOf = (v: string): TrashKind => {
    if (!TRASH_KINDS.includes(v as TrashKind)) throw badRequest(`kind must be one of: ${TRASH_KINDS.join(', ')}.`);
    return v as TrashKind;
  };

  app.post('/api/trash/:kind/:id/restore', async (req) => {
    const user = currentUser(req);
    const { kind, id } = params<{ kind: string; id: string }>(req);
    const { workspaceId } = body<{ workspaceId: string }>(req);
    const r = await db.tx((q) => restoreFromTrash(q, user, kindOf(kind), id, { workspaceId: typeof workspaceId === 'string' ? workspaceId : undefined, canCreateIn: canCreateIn(user) }));
    return { ok: true, workspaceId: r.workspaceId };
  });

  app.delete('/api/trash/:kind/:id', async (req, reply) => {
    const { kind, id } = params<{ kind: string; id: string }>(req);
    await permanentlyDelete(deps, currentUser(req), kindOf(kind), id);
    return reply.code(204).send();
  });

  /* ---------------------------------- copy ---------------------------------- */

  app.post('/api/sheets/:sheetId/copy', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId } = params<{ sheetId: string }>(req);
    const b = body<{ name: string; workspaceId: string; folderId: string | null; include: unknown }>(req);
    const { sheet } = await requireSheet(db, user, sheetId, 'view');
    const workspaceId = typeof b.workspaceId === 'string' && b.workspaceId ? b.workspaceId : sheet.workspaceId;
    await requireWorkspace(db, user, workspaceId, 'createSheet');
    const include = copyOptions(b.include);
    // A copy stays in the original's folder when it stays in the workspace; otherwise it goes to the top unless a folder is named.
    const folderId = b.folderId !== undefined ? await assertFolderIn(db, workspaceId, b.folderId) : workspaceId === sheet.workspaceId ? sheet.folderId : null;
    const taken = (await db.query<{ name: string }>('SELECT name FROM sheets WHERE workspace_id = $1 AND deleted_at IS NULL', [workspaceId])).map((r) => r.name);
    const name = cleanName(b.name, copyName(sheet.name, taken));
    const written: string[] = [];
    try {
      const result = await db.tx(async (q) => {
        const plan = await planSheets(q, [sheetId]);
        const r = await copySheetInto(q, { storage }, { sourceId: sheetId, workspaceId, folderId, name, user, plan, include });
        written.push(...r.files);
        return r;
      });
      return reply.code(201).send({ id: result.id, name, workspaceId } satisfies CopyResult);
    } catch (e) {
      for (const k of written) await storage.delete(k).catch(() => undefined);
      throw e;
    }
  });

  app.post('/api/workspaces/:workspaceId/copy', async (req, reply) => {
    const user = currentUser(req);
    if (user.userType === 'external') throw forbidden('External collaborators cannot create workspaces.');
    const { workspaceId } = params<{ workspaceId: string }>(req);
    const b = body<{ name: string; include: unknown }>(req);
    const { workspace } = await requireWorkspace(db, user, workspaceId, 'view');
    const include = copyOptions(b.include);
    const taken = (await db.query<{ name: string }>('SELECT name FROM workspaces WHERE deleted_at IS NULL')).map((r) => r.name);
    const name = cleanName(b.name, copyName(workspace.name, taken));

    // Only the sheets this person can open are copied; the rest are left out without saying what they are.
    const all = await db.query<{ id: string; name: string; folder_id: string | null }>('SELECT id, name, folder_id FROM sheets WHERE workspace_id = $1 AND deleted_at IS NULL ORDER BY name', [workspaceId]);
    const visible: { id: string; name: string; folder_id: string | null }[] = [];
    for (const s of all) if ((await effectiveAccess(db, user, { workspaceId, sheetId: s.id })).role) visible.push(s);

    const newWorkspaceId = randomUUID();
    const written: string[] = [];
    try {
      await db.tx(async (q) => {
        const stamp = nowIso();
        await q.query('INSERT INTO workspaces (id, name, created_by, created_at) VALUES ($1, $2, $3, $4)', [newWorkspaceId, name, user.email, stamp]);
        await q.query(`INSERT INTO shares (id, workspace_id, email, role, user_type, invited_by, created_at) VALUES ($1, $2, $3, 'owner', 'internal', $3, $4)`, [randomUUID(), newWorkspaceId, user.email, stamp]);
        const plan = await planSheets(q, visible.map((s) => s.id));
        const folderMap = await copyFoldersInto(q, { sourceWorkspaceId: workspaceId, workspaceId: newWorkspaceId, user });
        for (const s of visible) {
          const r = await copySheetInto(q, { storage }, { sourceId: s.id, workspaceId: newWorkspaceId, folderId: s.folder_id ? (folderMap.get(s.folder_id) ?? null) : null, name: s.name, user, plan, include });
          written.push(...r.files);
        }
        await copyAssetsInto(q, { sourceWorkspaceId: workspaceId, workspaceId: newWorkspaceId, user, plan });
        await writeAudit(q, [{ sheetId: `workspace:${newWorkspaceId}`, action: 'workspace.copy', oldValue: workspaceId, newValue: name, userEmail: user.email }]);
      });
    } catch (e) {
      for (const k of written) await storage.delete(k).catch(() => undefined);
      throw e;
    }
    return reply.code(201).send({ id: newWorkspaceId, name, workspaceId: newWorkspaceId, skippedCount: all.length - visible.length } satisfies CopyResult);
  });

  /* ---------------------------------- move ---------------------------------- */

  app.post('/api/sheets/:sheetId/move', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<{ sheetId: string }>(req);
    const mv = body<{ workspaceId: string; folderId: string | null }>(req);
    const workspaceId = requireString(mv.workspaceId, 'workspaceId', 100);
    const { sheet } = await requireSheet(db, user, sheetId, 'share');
    await requireWorkspace(db, user, workspaceId, 'createSheet');
    const folderId = mv.folderId !== undefined ? await assertFolderIn(db, workspaceId, mv.folderId) : workspaceId === sheet.workspaceId ? sheet.folderId : null;
    if (workspaceId !== sheet.workspaceId || folderId !== sheet.folderId) {
      await db.tx(async (q) => {
        await q.query('UPDATE sheets SET workspace_id = $2, folder_id = $4, updated_at = $3 WHERE id = $1', [sheetId, workspaceId, nowIso(), folderId]);
        await writeAudit(q, [{ sheetId, action: 'sheet.move', oldValue: sheet.workspaceId, newValue: workspaceId, userEmail: user.email }]);
      });
    }
    return { id: sheetId, workspaceId, folderId };
  });

  /* -------------------------------- templates -------------------------------- */

  const setTemplate = async (table: 'sheets' | 'workspaces', id: string, value: unknown) => {
    if (typeof value !== 'boolean') throw badRequest('isTemplate must be true or false.');
    await db.query(`UPDATE ${table} SET is_template = $2 WHERE id = $1`, [id, value]);
    return { id, isTemplate: value };
  };

  app.put('/api/sheets/:sheetId/template', async (req) => {
    const { sheetId } = params<{ sheetId: string }>(req);
    await requireSheet(db, currentUser(req), sheetId, 'share');
    return setTemplate('sheets', sheetId, body<{ isTemplate: boolean }>(req).isTemplate);
  });

  app.put('/api/workspaces/:workspaceId/template', async (req) => {
    const { workspaceId } = params<{ workspaceId: string }>(req);
    await requireWorkspace(db, currentUser(req), workspaceId, 'share');
    return setTemplate('workspaces', workspaceId, body<{ isTemplate: boolean }>(req).isTemplate);
  });

  /** Templates the caller can open, to start a new sheet or workspace from. */
  app.get('/api/templates', async (req): Promise<TemplateItem[]> => {
    const user = currentUser(req);
    const out: TemplateItem[] = [];
    const sheets = await db.query<{ id: string; name: string; workspace_id: string; workspace_name: string }>(
      `SELECT s.id, s.name, s.workspace_id, w.name AS workspace_name FROM sheets s JOIN workspaces w ON w.id = s.workspace_id
        WHERE s.is_template AND s.deleted_at IS NULL AND w.deleted_at IS NULL ORDER BY lower(s.name)`,
    );
    for (const s of sheets) {
      if ((await effectiveAccess(db, user, { workspaceId: s.workspace_id, sheetId: s.id })).role) out.push({ kind: 'sheet', id: s.id, name: s.name, workspaceName: s.workspace_name, sheetCount: 1 });
    }
    const spaces = await db.query<{ id: string; name: string; n: unknown }>(
      `SELECT w.id, w.name, (SELECT COUNT(*) FROM sheets s WHERE s.workspace_id = w.id AND s.deleted_at IS NULL) AS n FROM workspaces w
        WHERE w.is_template AND w.deleted_at IS NULL ORDER BY lower(w.name)`,
    );
    for (const w of spaces) {
      if ((await effectiveAccess(db, user, { workspaceId: w.id })).role) out.push({ kind: 'workspace', id: w.id, name: w.name, workspaceName: null, sheetCount: Number(w.n) });
    }
    return out;
  });
}
