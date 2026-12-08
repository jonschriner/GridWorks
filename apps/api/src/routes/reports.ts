import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  atLeast,
  can,
  mapReportColumns,
  parseReportDefinition,
  reportToCsv,
  type ReportDefinition,
  type ReportResult,
  type ReportRow,
  isCalculatedType,
} from '@gridworks/shared';
import type { AppContext } from '../context.js';
import { LIVE_SHEET, moveToTrash } from '../services/trash.js';
import { toJson } from '../db/index.js';
import { badRequest, forbidden, notFound } from '../errors.js';
import { requireWorkspace } from '../services/access.js';
import { writeAudit } from '../services/audit.js';
import { listAssets, requireAsset, type AssetRecord } from '../services/assets.js';
import { updateCells } from '../services/cells.js';
import { loadSheetValues, reportRowsForSheet, runReport, sheetInSources, visibleSheets } from '../services/reports.js';
import { body, currentUser, nowIso, params, query, requireString } from './util.js';

const DAY_RE = /^\d{4}-\d{2}-\d{2}$/;
const PREVIEW_LIMIT = 200;

function todayParam(v: unknown): string {
  if (v === undefined || v === '') return new Date().toISOString().slice(0, 10);
  if (typeof v !== 'string' || !DAY_RE.test(v) || Number.isNaN(Date.parse(v))) throw badRequest('today must be YYYY-MM-DD.');
  return v;
}

export function reportRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db } = ctx;

  async function validDefinition(user: ReturnType<typeof currentUser>, input: unknown): Promise<ReportDefinition> {
    const parsed = parseReportDefinition(input);
    if (!parsed.ok) throw badRequest(parsed.error);
    const def = parsed.value;
    // The author must be able to see everything the report reads, so saving cannot probe other people's sheets.
    const sheetIds = def.sources.filter((s) => s.type === 'sheet').map((s) => s.id);
    if (sheetIds.length) {
      const visible = new Set((await visibleSheets(db, user, def.sources.filter((s) => s.type === 'sheet'))).map((s) => s.id));
      if (sheetIds.some((id) => !visible.has(id))) throw badRequest('One or more source sheets do not exist or you do not have access to them.');
    }
    for (const s of def.sources) if (s.type === 'workspace') await requireWorkspace(db, user, s.id, 'view').catch(() => { throw badRequest('One or more source workspaces do not exist or you do not have access to them.'); });
    return def;
  }

  const view = (a: AssetRecord<ReportDefinition>, role: string) => ({
    id: a.id,
    workspaceId: a.workspaceId,
    workspaceName: a.workspaceName,
    name: a.name,
    ownerEmail: a.ownerEmail,
    role,
    definition: a.definition,
    createdAt: a.createdAt,
    updatedAt: a.updatedAt,
  });

  app.get('/api/reports', async (req) => listAssets(db, currentUser(req), 'report'));

  app.post('/api/reports', async (req, reply) => {
    const user = currentUser(req);
    const b = body<{ name: string; workspaceId: string; definition: unknown }>(req);
    const name = requireString(b.name, 'name', 200);
    const workspaceId = requireString(b.workspaceId, 'workspaceId');
    await requireWorkspace(db, user, workspaceId, 'createSheet');
    const def = await validDefinition(user, b.definition);
    const id = randomUUID();
    const now = nowIso();
    await db.tx(async (q) => {
      await q.query('INSERT INTO reports (id, workspace_id, name, owner_email, definition, created_at, updated_at) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$6)', [id, workspaceId, name, user.email, toJson(def), now]);
      await q.query(`INSERT INTO asset_shares (id, asset_type, asset_id, email, role, user_type, invited_by, created_at) VALUES ($1,'report',$2,$3,'owner',$4,$3,$5)`, [randomUUID(), id, user.email, user.userType, now]);
    });
    const { asset, role } = await requireAsset<ReportDefinition>(db, user, 'report', id, 'view');
    return reply.code(201).send(view(asset, role as string));
  });

  // Sheets (and their columns) the caller can read, for the report builder's source picker.
  app.get('/api/reports/source-catalog', async (req) => {
    const user = currentUser(req);
    const ids = await db.query<{ id: string }>(`SELECT s.id FROM sheets s JOIN workspaces w ON w.id = s.workspace_id WHERE ${LIVE_SHEET}`);
    const sheets = await visibleSheets(db, user, ids.map((s) => ({ type: 'sheet' as const, id: s.id })));
    const out = [];
    for (const s of sheets) {
      const cols = await db.query<{ id: string; name: string; type: string; options: unknown }>('SELECT id, name, type, options FROM sheet_columns WHERE sheet_id = $1 ORDER BY position', [s.id]);
      out.push({ id: s.id, name: s.name, workspaceId: s.workspaceId, workspaceName: s.workspaceName, columns: cols });
    }
    return out;
  });

  app.post('/api/reports/preview', async (req) => {
    const user = currentUser(req);
    const b = body<{ definition: unknown }>(req);
    const def = await validDefinition(user, b.definition);
    return runReport(db, user, def, { today: todayParam(query<{ today?: string }>(req).today), limit: PREVIEW_LIMIT });
  });

  app.get('/api/reports/:id', async (req) => {
    const { id } = params<{ id: string }>(req);
    const { asset, role } = await requireAsset<ReportDefinition>(db, currentUser(req), 'report', id, 'view');
    return view(asset, role as string);
  });

  app.patch('/api/reports/:id', async (req) => {
    const user = currentUser(req);
    const { id } = params<{ id: string }>(req);
    await requireAsset(db, user, 'report', id, 'edit');
    const b = body<{ name: string; definition: unknown }>(req);
    const name = b.name === undefined ? null : requireString(b.name, 'name', 200);
    const def = b.definition === undefined ? null : await validDefinition(user, b.definition);
    if (name === null && def === null) throw badRequest('Nothing to update.');
    await db.query('UPDATE reports SET name = COALESCE($2, name), definition = COALESCE($3::jsonb, definition), updated_at = $4 WHERE id = $1', [id, name, def ? toJson(def) : null, nowIso()]);
    const { asset, role } = await requireAsset<ReportDefinition>(db, user, 'report', id, 'view');
    return view(asset, role as string);
  });

  app.delete('/api/reports/:id', async (req, reply) => {
    const { id } = params<{ id: string }>(req);
    await requireAsset(db, currentUser(req), 'report', id, 'delete');
    await moveToTrash(db, 'report', id, currentUser(req).email);
    return reply.code(204).send();
  });

  app.get('/api/reports/:id/data', async (req): Promise<ReportResult> => {
    const user = currentUser(req);
    const { id } = params<{ id: string }>(req);
    const { asset } = await requireAsset<ReportDefinition>(db, user, 'report', id, 'view');
    return runReport(db, user, asset.definition, { today: todayParam(query<{ today?: string }>(req).today) });
  });

  app.get('/api/reports/:id/export', async (req, reply) => {
    const user = currentUser(req);
    const { id } = params<{ id: string }>(req);
    const { asset } = await requireAsset<ReportDefinition>(db, user, 'report', id, 'view');
    const format = query<{ format?: string }>(req).format ?? 'csv';
    if (format !== 'csv') throw badRequest('Only csv export is supported.');
    const result = await runReport(db, user, asset.definition, { today: todayParam(query<{ today?: string }>(req).today) });
    const header = [...result.columns.map((c) => c.name), 'Source sheet'];
    const rows = result.rows.map((r) => [...result.columns.map((c) => r.values[c.id] ?? null), r.sheetName]);
    const csv = '\uFEFF' + reportToCsv(header, rows);
    const fileName = `${asset.name.replace(/[^\w.-]+/g, '_').slice(0, 80) || 'report'}.csv`;
    return reply.header('content-type', 'text/csv; charset=utf-8').header('content-disposition', `attachment; filename="${fileName}"`).send(csv);
  });

  // Write-back: edit cells of a report row; the change is applied to the source sheet under the editor's own role there.
  app.patch('/api/reports/:id/rows/:rowId', async (req): Promise<ReportRow> => {
    const user = currentUser(req);
    const { id, rowId } = params<{ id: string; rowId: string }>(req);
    const { asset } = await requireAsset<ReportDefinition>(db, user, 'report', id, 'view');
    const updates = body<{ cells: Record<string, unknown> }>(req).cells;
    if (!updates || typeof updates !== 'object' || Array.isArray(updates) || !Object.keys(updates).length) throw badRequest('cells object is required');

    const src = (await db.query<{ sheet_id: string }>('SELECT sheet_id FROM sheet_rows WHERE id = $1', [rowId]))[0];
    // Rows outside the report's sources, or on sheets the caller cannot see, look like missing rows.
    if (!src || !(await sheetInSources(db, src.sheet_id, asset.definition.sources))) throw notFound('Row not found in this report');
    const [sheet] = await visibleSheets(db, user, [{ type: 'sheet', id: src.sheet_id }]);
    if (!sheet) throw notFound('Row not found in this report');
    if (!can(sheet.role, sheet.userType, 'editCells')) throw forbidden(`Your role (${sheet.role}) cannot edit this sheet.`);

    const data = await loadSheetValues(db, sheet.id);
    const mapping = mapReportColumns(asset.definition.columns, data.columns);
    const sheetUpdates: Record<string, unknown> = {};
    for (const [rcId, value] of Object.entries(updates)) {
      const rc = asset.definition.columns.find((c) => c.id === rcId);
      if (!rc) throw badRequest(`Unknown report column ${rcId}`);
      const sc = mapping[rcId];
      if (rc.source !== 'column') throw badRequest(`Column "${rc.name}" is computed and cannot be edited.`);
      if (!sc) throw badRequest(`Column "${rc.name}" does not exist in the sheet "${sheet.name}".`);
      if (isCalculatedType(sc.type)) throw badRequest(`Column "${rc.name}" is a formula or system column in "${sheet.name}" and cannot be edited.`);
      sheetUpdates[sc.id] = value;
    }
    const changes = await updateCells(db, { sheetId: sheet.id, rowId, updates: sheetUpdates, userEmail: user.email, via: 'app', canEditLocked: atLeast(sheet.role, 'admin') });
    await writeAudit(db, [{ sheetId: sheet.id, rowId, action: 'report.writeback', newValue: { reportId: id }, userEmail: user.email }]);
    await ctx.automations.dispatch({ sheetId: sheet.id, rowId, kind: 'changed', changes, actor: user.email });
    const fresh = reportRowsForSheet(asset.definition, sheet, await loadSheetValues(db, sheet.id)).find((r) => r.id === rowId);
    if (!fresh) throw notFound('Row not found');
    return fresh;
  });

}
