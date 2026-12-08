import type { FastifyInstance } from 'fastify';
import { renameXRefInFormula } from '@gridworks/shared';
import type { AppContext } from '../context.js';
import { toJson } from '../db/index.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { effectiveAccess, getSheetRecord, requireSheet } from '../services/access.js';
import { loadColumns, loadRawRows } from '../services/sheetData.js';
import { XSHEET_LIMITS, createXRef, dependentsOf, loadXRefs, notifySheetChanged, validateXRefName } from '../services/xrefs.js';
import { body, currentUser, nowIso, params, query, requireString } from './util.js';

type SheetParams = { sheetId: string };
type XRefParams = SheetParams & { xrefId: string };

export function xrefRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db } = ctx;

  // Tell realtime consumers which sheets read from a sheet that was just changed through the API.
  app.addHook('onResponse', async (req, reply) => {
    if (req.method === 'GET' || req.method === 'HEAD' || reply.statusCode >= 400) return;
    const m = /^\/api\/sheets\/([^/?]+)/.exec(req.url ?? '');
    if (m) notifySheetChanged(db, decodeURIComponent(m[1]));
  });

  /** Creating a reference needs to change the destination's formulas and to be able to see the source. */
  async function requireSource(user: ReturnType<typeof currentUser>, sourceSheetId: string) {
    const src = await getSheetRecord(db, sourceSheetId);
    const access = src ? await effectiveAccess(db, user, { workspaceId: src.workspaceId, sheetId: src.id }) : null;
    if (!src || !access?.role) throw notFound('Source sheet not found or you do not have access');
    return src;
  }

  async function describe(user: ReturnType<typeof currentUser>, refs: Awaited<ReturnType<typeof loadXRefs>>) {
    const out = [];
    for (const r of refs) {
      const src = await getSheetRecord(db, r.sourceSheetId);
      const access = src ? await effectiveAccess(db, user, { workspaceId: src.workspaceId, sheetId: src.id }) : null;
      const visible = !!src && !!access?.role;
      const cols = src ? await loadColumns(db, src.id) : [];
      const names = r.sourceColumnIds.map((id) => cols.find((c) => c.id === id)?.name ?? null);
      out.push({
        ...r,
        // Names of sheets the viewer cannot open are not disclosed.
        sourceSheetName: visible ? src!.name : null,
        sourceColumnNames: visible ? names : [],
        valid: !!src && names.every((n) => n !== null),
      });
    }
    return out;
  }

  app.get('/api/sheets/:sheetId/xrefs', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'view');
    return { xrefs: await describe(user, await loadXRefs(db, sheetId)) };
  });

  app.post('/api/sheets/:sheetId/xrefs', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'editColumns');
    const b = body<{ name: string; sourceSheetId: string; columnIds: string[] }>(req);
    const name = requireString(b.name, 'name', 100);
    validateXRefName(name);
    const sourceSheetId = requireString(b.sourceSheetId, 'sourceSheetId', 100);
    if (sourceSheetId === sheetId) throw badRequest('A reference must point at a different sheet; use [Column] ranges within the same sheet.');
    if (!Array.isArray(b.columnIds) || !b.columnIds.length) throw badRequest('columnIds must list at least one column.');
    if (b.columnIds.length > XSHEET_LIMITS.columnsPerRef) throw badRequest(`A reference can span at most ${XSHEET_LIMITS.columnsPerRef} columns.`);
    await requireSource(user, sourceSheetId);
    const cols = await loadColumns(db, sourceSheetId);
    const byId = new Map(cols.map((c) => [c.id, c]));
    const ids = [...new Set(b.columnIds.map(String))];
    if (ids.some((id) => !byId.has(id))) throw badRequest('Unknown source column.');
    // Keep columns in the source sheet's order so INDEX/VLOOKUP column numbers match what users see.
    ids.sort((a, c) => byId.get(a)!.position - byId.get(c)!.position);
    const existing = await loadXRefs(db, sheetId);
    if (existing.length >= XSHEET_LIMITS.refsPerSheet) throw badRequest(`A sheet can have at most ${XSHEET_LIMITS.refsPerSheet} cross-sheet references.`);
    if (existing.some((r) => r.name.toLowerCase() === name.toLowerCase())) throw conflict(`A reference named "${name}" already exists on this sheet.`);
    const xref = await createXRef(db, { sheetId, name, sourceSheetId, sourceColumnIds: ids, createdBy: user.email });
    return reply.code(201).send({ xref: (await describe(user, [xref]))[0] });
  });

  app.patch('/api/sheets/:sheetId/xrefs/:xrefId', async (req) => {
    const user = currentUser(req);
    const { sheetId, xrefId } = params<XRefParams>(req);
    await requireSheet(db, user, sheetId, 'editColumns');
    const b = body<{ name: string }>(req);
    const name = requireString(b.name, 'name', 100);
    validateXRefName(name);
    await db.tx(async (q) => {
      const refs = await loadXRefs(q, sheetId);
      const ref = refs.find((r) => r.id === xrefId);
      if (!ref) throw notFound('Reference not found');
      if (refs.some((r) => r.id !== xrefId && r.name.toLowerCase() === name.toLowerCase())) throw conflict(`A reference named "${name}" already exists on this sheet.`);
      await q.query('UPDATE sheet_xrefs SET name = $2 WHERE id = $1', [xrefId, name]);
      // Keep formulas working: rewrite {Old Name} in column and cell formulas.
      for (const c of await loadColumns(q, sheetId)) {
        if (!c.formula) continue;
        const f = renameXRefInFormula(c.formula, ref.name, name);
        if (f !== c.formula) await q.query('UPDATE sheet_columns SET formula = $2 WHERE id = $1', [c.id, f]);
      }
      for (const r of await loadRawRows(q, sheetId)) {
        const cells = { ...r.cells };
        let changed = false;
        for (const [k, v] of Object.entries(cells)) {
          if (typeof v === 'string' && v.startsWith('=')) {
            const f = renameXRefInFormula(v, ref.name, name);
            if (f !== v) {
              cells[k] = f;
              changed = true;
            }
          }
        }
        if (changed) await q.query('UPDATE sheet_rows SET cells = $2::jsonb WHERE id = $1', [r.id, toJson(cells)]);
      }
      await q.query('UPDATE sheets SET updated_at = $2 WHERE id = $1', [sheetId, nowIso()]);
    });
    return { xrefs: await describe(user, await loadXRefs(db, sheetId)) };
  });

  app.delete('/api/sheets/:sheetId/xrefs/:xrefId', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId, xrefId } = params<XRefParams>(req);
    await requireSheet(db, user, sheetId, 'editColumns');
    const refs = await loadXRefs(db, sheetId);
    if (!refs.some((r) => r.id === xrefId)) throw notFound('Reference not found');
    // Formulas that still use {name} evaluate to #INVALID REF afterwards.
    await db.query('DELETE FROM sheet_xrefs WHERE id = $1 AND sheet_id = $2', [xrefId, sheetId]);
    await db.query('UPDATE sheets SET updated_at = $2 WHERE id = $1', [sheetId, nowIso()]);
    return reply.code(204).send();
  });

  /** Where this sheet reads from and which sheets read from it (only sheets the caller can open are named). */
  app.get('/api/sheets/:sheetId/xref-graph', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'view');
    const sources = await describe(user, await loadXRefs(db, sheetId));
    const dependents = [];
    for (const d of await dependentsOf(db, sheetId)) {
      const sheet = await getSheetRecord(db, d.sheetId);
      const access = sheet ? await effectiveAccess(db, user, { workspaceId: sheet.workspaceId, sheetId: sheet.id }) : null;
      if (sheet && access?.role) dependents.push({ sheetId: sheet.id, name: sheet.name, refName: d.refName, viaSheetId: d.viaSheetId });
    }
    return { sources, dependents };
  });

  /** Sheets the caller can read, for the "Reference another sheet" picker. */
  app.get('/api/xref/sheets', async (req) => {
    const user = currentUser(req);
    const q = String(query<{ q?: string }>(req).q ?? '').trim().toLowerCase().replace(/[\\%_]/g, (c) => '\\' + c);
    const rows = await db.query<{ id: string; name: string; workspace_id: string; workspace_name: string }>(
      `SELECT s.id, s.name, s.workspace_id, w.name AS workspace_name
         FROM sheets s JOIN workspaces w ON w.id = s.workspace_id
        WHERE EXISTS (SELECT 1 FROM access_shares sh WHERE sh.email = $1 AND sh.revoked_at IS NULL AND (sh.expires_at IS NULL OR sh.expires_at > $2)
                        AND (sh.workspace_id = s.workspace_id OR sh.sheet_id = s.id))
          AND s.deleted_at IS NULL AND w.deleted_at IS NULL AND lower(s.name) LIKE $3
        ORDER BY lower(s.name) LIMIT 50`,
      [user.email, new Date().toISOString(), `%${q}%`],
    );
    return { sheets: rows.map((r) => ({ id: r.id, name: r.name, workspaceId: r.workspace_id, workspaceName: r.workspace_name })) };
  });

  app.get('/api/xref/sheets/:sheetId/columns', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    const { sheet } = await requireSheet(db, user, sheetId, 'view');
    const columns = await loadColumns(db, sheetId);
    return { sheet: { id: sheet.id, name: sheet.name }, columns: columns.map((c) => ({ id: c.id, name: c.name, type: c.type })) };
  });
}
