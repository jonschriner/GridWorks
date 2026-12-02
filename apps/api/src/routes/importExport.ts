import type { FastifyInstance } from 'fastify';
import { parseFilterDefinition, type FilterDefinition } from '@gridworks/shared';
import type { AppContext } from '../context.js';
import { json } from '../db/index.js';
import { badRequest } from '../errors.js';
import { requireSheet, requireWorkspace } from '../services/access.js';
import { loadColumns, loadSheetPayload } from '../services/sheetData.js';
import { ImportStash, analyze, importAsNewSheet, importIntoSheet, pickSheet, suggestMapping, viewOf, type ExistingSpec, type NewSheetSpec } from '../services/tabularImport.js';
import { buildCsv, buildPrintHtml, buildXlsx, prepareExport, safeFileName, type PrintOptions } from '../services/tabularExport.js';
import { normalizeHeaderNames, detectHeaderRow } from '@gridworks/shared';
import { parseUpload } from '../services/tabularFile.js';
import { body, currentUser, params, query } from './util.js';

const XLSX_TYPE = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

interface ExportBody {
  format?: string;
  filter?: FilterDefinition | null;
  filterId?: string;
  today?: string;
  includeFormulas?: boolean;
  hierarchy?: 'indent' | 'none';
  columnIds?: string[];
  paper?: PrintOptions['paper'];
  orientation?: PrintOptions['orientation'];
  fontSize?: PrintOptions['fontSize'];
}

function validFilter(f: unknown): FilterDefinition | null {
  if (f === undefined || f === null) return null;
  const r = parseFilterDefinition(f);
  if (!r.ok) throw badRequest(r.error);
  return r.value;
}

export function importExportRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db } = ctx;
  const stash = new ImportStash();
  const ownerOf = (email: string) => email.toLowerCase();

  /* -------------------------------- export -------------------------------- */

  app.post('/api/sheets/:sheetId/export', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId } = params<{ sheetId: string }>(req);
    const { sheet, role, userType } = await requireSheet(db, user, sheetId, 'view');
    const b = body<ExportBody>(req);
    const format = b.format ?? 'xlsx';
    if (!['xlsx', 'csv', 'html'].includes(format)) throw badRequest('format must be xlsx, csv or html.');
    let filter = validFilter(b.filter);
    let filterLabel: string | null = null;
    if (!filter && b.filterId) {
      const rows = await db.query<{ definition: unknown; name: string }>(
        `SELECT f.definition, f.name FROM sheet_filters f JOIN users u ON u.id = f.owner_id
          WHERE f.id = $1 AND f.sheet_id = $2 AND (f.shared OR lower(u.email) = lower($3))`,
        [b.filterId, sheetId, user.email],
      );
      if (!rows[0]) throw badRequest('Filter not found.');
      filter = validFilter(json(rows[0].definition, null));
      filterLabel = rows[0].name;
    }
    if (b.today !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(b.today)) throw badRequest('today must be YYYY-MM-DD.');
    if (b.columnIds !== undefined && (!Array.isArray(b.columnIds) || b.columnIds.some((x) => typeof x !== 'string'))) throw badRequest('columnIds must be a list of ids.');

    const payload = await loadSheetPayload(db, sheet, role!, userType);
    const data = prepareExport(payload, { columnIds: b.columnIds, filter, filterLabel, me: user.email, today: b.today });
    if (!data.columns.length) throw badRequest('No columns to export.');
    reply.header('cache-control', 'no-store');
    if (format === 'xlsx') {
      const buf = await buildXlsx(data, { includeFormulas: !!b.includeFormulas, paper: b.paper, orientation: b.orientation });
      reply.header('content-disposition', `attachment; filename="${safeFileName(sheet.name, 'xlsx').replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(safeFileName(sheet.name, 'xlsx'))}`);
      return reply.type(XLSX_TYPE).send(buf);
    }
    if (format === 'csv') {
      const text = buildCsv(data, { indent: b.hierarchy === 'indent' });
      reply.header('content-disposition', `attachment; filename="${safeFileName(sheet.name, 'csv').replace(/[^\x20-\x7e]/g, '_')}"; filename*=UTF-8''${encodeURIComponent(safeFileName(sheet.name, 'csv'))}`);
      return reply.type('text/csv; charset=utf-8').send(text);
    }
    reply.header('content-security-policy', "default-src 'none'; style-src 'unsafe-inline'");
    return reply.type('text/html; charset=utf-8').send(buildPrintHtml(data, { paper: b.paper, orientation: b.orientation, fontSize: b.fontSize }));
  });

  /* -------------------------------- import -------------------------------- */

  app.post('/api/imports', { bodyLimit: ctx.cfg.maxUploadBytes }, async (req) => {
    const user = currentUser(req);
    const { filename } = query<{ filename?: string }>(req);
    const buf = req.body;
    if (!Buffer.isBuffer(buf) || !buf.length) throw badRequest('Upload the file as application/octet-stream.');
    const file = await parseUpload(buf, filename ?? 'import.csv');
    const token = stash.put(ownerOf(user.email), filename ?? 'import', file);
    return analyze(token, filename ?? 'import', file);
  });

  app.post('/api/imports/:token/analyze', async (req) => {
    const user = currentUser(req);
    const { token } = params<{ token: string }>(req);
    const b = body<{ sheet?: string; headerRow?: number; targetSheetId?: string }>(req);
    const it = stash.get(ownerOf(user.email), token);
    const a = analyze(token, it.fileName, it.file, b.sheet, b.headerRow);
    if (!b.targetSheetId) return a;
    await requireSheet(db, user, b.targetSheetId, 'editRows');
    const columns = await loadColumns(db, b.targetSheetId);
    const sheet = pickSheet(it.file, a.sheet);
    const names = normalizeHeaderNames(viewOf(sheet, a.headerRow).header, a.columns.length);
    return { ...a, targetColumns: columns, mapping: suggestMapping(names, columns) };
  });

  app.post('/api/imports/:token/commit-new', async (req) => {
    const user = currentUser(req);
    const { token } = params<{ token: string }>(req);
    const b = body<NewSheetSpec & { workspaceId: string }>(req);
    if (typeof b.workspaceId !== 'string') throw badRequest('workspaceId is required.');
    const workspaceId = b.workspaceId;
    await requireWorkspace(db, user, workspaceId, 'createSheet');
    const it = stash.get(ownerOf(user.email), token);
    const name = typeof b.name === 'string' ? b.name.trim().slice(0, 200) : '';
    if (!name) throw badRequest('Sheet name is required.');
    if (!Array.isArray(b.columns)) throw badRequest('columns is required.');
    const spec: NewSheetSpec = { ...(b as NewSheetSpec), name, headerRow: b.headerRow ?? detectHeaderRow(pickSheet(it.file, b.sheet).rows), hierarchy: !!b.hierarchy };
    const result = await db.tx((q) => importAsNewSheet(q, it.file, spec, { workspaceId, ownerEmail: user.email }));
    stash.delete(token);
    return result;
  });

  app.post('/api/imports/:token/commit-existing', async (req) => {
    const user = currentUser(req);
    const { token } = params<{ token: string }>(req);
    const b = body<ExistingSpec & { sheetId: string }>(req);
    if (typeof b.sheetId !== 'string') throw badRequest('sheetId is required.');
    const sheetId = b.sheetId;
    const { role } = await requireSheet(db, user, sheetId, 'editRows');
    if (b.mode === 'upsert') await requireSheet(db, user, sheetId, 'editCells');
    if (!Array.isArray(b.mapping)) throw badRequest('mapping is required.');
    const it = stash.get(ownerOf(user.email), token);
    const spec: ExistingSpec = { ...(b as ExistingSpec), headerRow: b.headerRow ?? detectHeaderRow(pickSheet(it.file, b.sheet).rows), hierarchy: !!b.hierarchy };
    const result = await db.tx((q) => importIntoSheet(q, it.file, spec, { sheetId, userEmail: user.email, role }));
    stash.delete(token);
    return result;
  });
}
