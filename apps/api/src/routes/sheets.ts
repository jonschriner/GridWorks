import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  COLUMN_TYPES,
  HierarchyError,
  MAX_SORT_KEYS,
  SORT_GAP,
  planIndent,
  planInsert,
  planMove,
  planOutdent,
  planShift,
  planSort,
  renameColumnInFormula,
  renameSummaryInFormula,
  validateFormula,
  descendantIds,
  orderTree,
  validateColumnViewSettings,
  applyPlacements as applyPlan,
  atLeast,
  MULTI_CHOICE_FORBIDDEN,
  cleanAutoNumber,
  isCalculatedType,
  symbolSet,
  type CellRaw,
  type Column,
  type ColumnOptions,
  type ColumnType,
  type InsertPosition,
  type RowPlacement,
  type SheetSettings,
  type SortKey,
  type TreeRow,
} from '@gridworks/shared';
import type { AuthUser } from '../auth/index.js';
import { EMAIL_RE } from '../auth/index.js';
import type { AppContext } from '../context.js';
import { json, toJson, type Queryable } from '../db/index.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { requireSheet } from '../services/access.js';
import { listAudit, writeAudit } from '../services/audit.js';
import { moveToTrash } from '../services/trash.js';
import { bulkUpdateCells, lockedColumnError, lockedError, updateCells, type BulkRowUpdate } from '../services/cells.js';
import { pruneRulesForColumn } from '../services/formatting.js';
import { loadColumns, loadRawRows, loadRows, loadRowsDelta, loadSheetPayload, loadSummaryFields, normalizeCell } from '../services/sheetData.js';
import { insertRows, updatePlacements, type NewRow } from '../services/rowBatch.js';
import { applySchedule, checkScheduleSettings, rebuildSchedule, scheduleColumnGuard } from '../services/schedule.js';
import { assertNoCrossSheetCycle, loadXRefs } from '../services/xrefs.js';
import { body, currentUser, nowIso, params, query, requireString } from './util.js';

type SheetParams = { sheetId: string };
type RowParams = SheetParams & { rowId: string };
type ColParams = SheetParams & { columnId: string };

const touch = (q: Queryable, sheetId: string) => q.query('UPDATE sheets SET updated_at = $2 WHERE id = $1', [sheetId, nowIso()]);
const xrefNames = async (q: Queryable, sheetId: string) => (await loadXRefs(q, sheetId)).map((r) => r.name);

const MAX_BULK_ROWS = 5000;
const MAX_BULK_CELLS = 50_000;

/** Delete rows plus their descendants inside a transaction; returns attachment storage keys to remove afterwards. */
async function deleteRowsTx(q: Queryable, sheetId: string, rowIds: string[], user: AuthUser, canEditLocked: boolean): Promise<string[]> {
  const raw = await loadRawRows(q, sheetId);
  const tree = raw.map((r) => ({ id: r.id, parentId: r.parentId, sortOrder: r.sortOrder }));
  const known = new Set(tree.map((r) => r.id));
  const doomed = new Set<string>();
  for (const id of rowIds) {
    if (!known.has(id)) throw notFound('Row not found');
    doomed.add(id);
    for (const d of descendantIds(tree, id)) doomed.add(d);
  }
  const rows = raw.filter((r) => doomed.has(r.id));
  if (rows.some((r) => r.locked) && !canEditLocked) throw lockedError();
  const ids = rows.map((r) => r.id);
  const att = ids.length
    ? await q.query<{ storage_key: string }>(
        `SELECT storage_key FROM attachments WHERE sheet_id = $1 AND row_id = ANY($2::text[])
         UNION ALL SELECT storage_key FROM proof_versions WHERE sheet_id = $1 AND row_id = ANY($2::text[])`,
        [sheetId, ids],
      )
    : [];
  const files = att.map((f) => f.storage_key);
  if (ids.length) await q.query('DELETE FROM sheet_rows WHERE sheet_id = $1 AND id = ANY($2::text[])', [sheetId, ids]);
  await writeAudit(q, rows.map((r) => ({ sheetId, rowId: r.id, action: 'row.delete', oldValue: r.cells, userEmail: user.email })));
  await touch(q, sheetId);
  await applySchedule(q, { sheetId, userEmail: user.email, via: 'schedule', canEditLocked, structural: true });
  return files;
}

function validateOptions(type: ColumnType, options: unknown): ColumnOptions {
  const o = (options && typeof options === 'object' ? options : {}) as ColumnOptions;
  const out: ColumnOptions = {};
  if (type === 'dropdown') {
    const choices = Array.isArray(o.choices) ? o.choices.map((c) => String(c).trim()).filter(Boolean) : [];
    if (new Set(choices.map((c) => c.toLowerCase())).size !== choices.length) throw badRequest('Dropdown options must be unique.');
    if (o.multi === true) {
      if (choices.some((c) => MULTI_CHOICE_FORBIDDEN.test(c))) throw badRequest('Options of a multi-select dropdown cannot contain commas, semicolons or line breaks.');
      out.multi = true;
    }
    out.choices = choices;
    if (o.restrict === false) out.restrict = false;
  }
  if (type === 'contact') {
    if (o.multi === true) out.multi = true;
    if (o.restrict === false) out.restrict = false;
    if (Array.isArray(o.contactChoices) && o.contactChoices.length) {
      const emails = [...new Set(o.contactChoices.map((e) => String(e).trim().toLowerCase()))];
      if (emails.length > 1000) throw badRequest('A contact list can have at most 1000 people.');
      const bad = emails.find((e) => !EMAIL_RE.test(e));
      if (bad) throw badRequest(`"${bad}" is not an email address.`);
      out.contactChoices = emails;
    }
  }
  if (type === 'autoNumber') out.autoNumber = cleanAutoNumber(o.autoNumber);
  if (o.symbol !== undefined && o.symbol !== '') {
    const set = symbolSet(o.symbol);
    if (!set || set.type !== type) throw badRequest(`The "${o.symbol}" symbols cannot be used on a ${type} column.`);
    out.symbol = set.id;
  }
  if (o.locked === true && !isCalculatedType(type)) out.locked = true;
  if (type === 'formula' && o.format) {
    if (!['text', 'number', 'percent', 'date', 'currency'].includes(o.format)) throw badRequest('Invalid formula display format.');
    out.format = o.format;
  }
  if (type === 'number' && o.currency) out.currency = true;
  if ((type === 'number' || type === 'formula') && o.noSeparators === true) out.noSeparators = true;
  return out;
}

async function treeRows(q: Queryable, sheetId: string): Promise<TreeRow[]> {
  return (await loadRawRows(q, sheetId)).map((r) => ({ id: r.id, parentId: r.parentId, sortOrder: r.sortOrder }));
}

async function applyPlacements(q: Queryable, sheetId: string, user: AuthUser, placements: RowPlacement[], skipId?: string) {
  await updatePlacements(q, sheetId, skipId ? placements.filter((p) => p.id !== skipId) : placements, user.email);
}

export function sheetRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db } = ctx;

  /* ------------------------------- sheet ------------------------------- */

  app.get('/api/sheets/:sheetId', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    const { sheet, role, userType } = await requireSheet(db, user, sheetId, 'view');
    return loadSheetPayload(db, sheet, role!, userType);
  });

  // Fresh values for just the rows another client touched; `delta: null` tells the caller to refetch the whole sheet.
  app.get('/api/sheets/:sheetId/rows-delta', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'view');
    const q = query<{ rows?: string; columns?: string }>(req);
    const rowIds = (q.rows ?? '').split(',').filter(Boolean).slice(0, 500);
    const columnIds = (q.columns ?? '').split(',').filter(Boolean);
    return { delta: await loadRowsDelta(db, sheetId, { editedRowIds: rowIds, editedColumnIds: columnIds }) };
  });

  app.patch('/api/sheets/:sheetId', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    const b = body<{ name: string; settings: SheetSettings }>(req);
    if (b.name !== undefined) {
      await requireSheet(db, user, sheetId, 'renameSheet');
      await db.query('UPDATE sheets SET name = $2, updated_at = $3 WHERE id = $1', [sheetId, requireString(b.name, 'name', 200), nowIso()]);
      db.mutations?.emit([{ sheetId, action: 'sheet.rename', userEmail: user.email }]);
    }
    if (b.settings !== undefined) {
      const { sheet } = await requireSheet(db, user, sheetId, 'editCells');
      const incoming = b.settings as SheetSettings;
      const invalid = validateColumnViewSettings(incoming);
      if (invalid) throw badRequest(invalid);
      const merged: SheetSettings = { ...sheet.settings, ...incoming };
      if (incoming.schedule !== undefined) {
        await requireSheet(db, user, sheetId, 'editColumns');
        await db.tx(async (q) => {
          await checkScheduleSettings(q, sheetId, incoming.schedule);
          await q.query('UPDATE sheets SET settings = $2::jsonb WHERE id = $1', [sheetId, toJson(merged)]);
          await rebuildSchedule(q, sheetId, user.email);
        });
      } else await db.query('UPDATE sheets SET settings = $2::jsonb WHERE id = $1', [sheetId, toJson(merged)]);
      db.mutations?.emit([{ sheetId, action: 'sheet.settings', userEmail: user.email }]);
    }
    const { sheet } = await requireSheet(db, user, sheetId, 'view');
    return sheet;
  });

  app.delete('/api/sheets/:sheetId', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'deleteSheet');
    await moveToTrash(db, 'sheet', sheetId, user.email);
    return reply.code(204).send();
  });

  /* ------------------------------ columns ------------------------------ */

  app.post('/api/sheets/:sheetId/columns', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'editColumns');
    const b = body<{ name: string; type: ColumnType; options: ColumnOptions; formula: string; afterColumnId: string; width: number }>(req);
    const name = requireString(b.name, 'name', 100);
    if (/[\[\]]/.test(name)) throw badRequest('Column names cannot contain [ or ].');
    const type = (b.type ?? 'text') as ColumnType;
    if (!COLUMN_TYPES.includes(type)) throw badRequest(`Invalid column type. Valid: ${COLUMN_TYPES.join(', ')}`);
    const id = randomUUID();
    await db.tx(async (q) => {
      const cols = await loadColumns(q, sheetId);
      if (cols.some((c) => c.name.toLowerCase() === name.toLowerCase())) throw conflict(`A column named "${name}" already exists.`);
      let formula: string | null = null;
      if (type === 'formula') {
        formula = requireString(b.formula, 'formula', 2000);
        const err = validateFormula(formula, [...cols.map((c) => c.name), name], await xrefNames(q, sheetId), (await loadSummaryFields(q, sheetId)).map((f) => f.name));
        if (err) throw badRequest(`Invalid formula: ${err}`);
      }
      let position = (cols.at(-1)?.position ?? 0) + 1024;
      if (b.afterColumnId) {
        const idx = cols.findIndex((c) => c.id === b.afterColumnId);
        if (idx < 0) throw badRequest('afterColumnId not found');
        const next = cols[idx + 1];
        position = next ? (cols[idx].position + next.position) / 2 : cols[idx].position + 1024;
      }
      await q.query(
        'INSERT INTO sheet_columns (id, sheet_id, name, type, options, formula, position, width, is_primary) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)',
        [id, sheetId, name, type, toJson(validateOptions(type, b.options)), formula, position, Math.max(60, Math.min(Number(b.width) || 150, 800)), false],
      );
      await writeAudit(q, [{ sheetId, columnId: id, action: 'column.create', newValue: name, userEmail: user.email }]);
      await touch(q, sheetId);
      if (formula) await assertNoCrossSheetCycle(q, sheetId, [{ columnId: id }]);
    });
    const columns = await loadColumns(db, sheetId);
    return reply.code(201).send({ column: columns.find((c) => c.id === id), columns, rows: await loadRows(db, sheetId, columns) });
  });

  app.patch('/api/sheets/:sheetId/columns/:columnId', async (req) => {
    const user = currentUser(req);
    const { sheetId, columnId } = params<ColParams>(req);
    const b = body<{ name: string; type: ColumnType; options: ColumnOptions; formula: string; width: number; isPrimary: boolean }>(req);
    const structural = ['name', 'type', 'options', 'formula', 'isPrimary'].some((k) => (b as Record<string, unknown>)[k] !== undefined);
    await requireSheet(db, user, sheetId, structural ? 'editColumns' : 'editCells');

    await db.tx(async (q) => {
      const cols = await loadColumns(q, sheetId);
      const col = cols.find((c) => c.id === columnId);
      if (!col) throw notFound('Column not found');
      const next: Column = { ...col };
      if (b.width !== undefined) next.width = Math.max(60, Math.min(Number(b.width) || 150, 800));
      if (b.name !== undefined) {
        next.name = requireString(b.name, 'name', 100);
        if (/[\[\]]/.test(next.name)) throw badRequest('Column names cannot contain [ or ].');
        if (cols.some((c) => c.id !== columnId && c.name.toLowerCase() === next.name.toLowerCase())) {
          throw conflict(`A column named "${next.name}" already exists.`);
        }
      }
      if (b.type !== undefined) {
        if (!COLUMN_TYPES.includes(b.type)) throw badRequest('Invalid column type');
        if (b.type !== col.type) await scheduleColumnGuard(q, sheetId, columnId);
        next.type = b.type;
      }
      if (b.options !== undefined || b.type !== undefined) next.options = validateOptions(next.type, b.options ?? col.options);
      if (next.type === 'formula') {
        next.formula = b.formula !== undefined ? requireString(b.formula, 'formula', 2000) : col.formula;
        if (!next.formula) throw badRequest('formula is required for formula columns');
      } else next.formula = null;
      if (b.isPrimary === true) next.isPrimary = true;
      if (next.isPrimary && (isCalculatedType(next.type) || next.type === 'checkbox')) {
        throw badRequest('The primary column must be a text-like column (not formula, system or checkbox).');
      }
      const names = cols.map((c) => (c.id === columnId ? next.name : c.name));
      if (next.formula) {
        const err = validateFormula(next.formula, names, await xrefNames(q, sheetId), (await loadSummaryFields(q, sheetId)).map((f) => f.name));
        if (err) throw badRequest(`Invalid formula: ${err}`);
      }

      const renamed = next.name !== col.name;
      if (renamed) {
        // Keep formulas working: rewrite [Old Name] references in column and cell formulas.
        for (const c of cols) {
          if (c.id !== columnId && c.formula) {
            const f = renameColumnInFormula(c.formula, col.name, next.name);
            if (f !== c.formula) await q.query('UPDATE sheet_columns SET formula = $2 WHERE id = $1', [c.id, f]);
          }
        }
        if (next.formula) next.formula = renameColumnInFormula(next.formula, col.name, next.name);
        const rows = await loadRawRows(q, sheetId);
        for (const r of rows) {
          let changed = false;
          const cells = { ...r.cells };
          for (const [k, v] of Object.entries(cells)) {
            if (typeof v === 'string' && v.startsWith('=')) {
              const f = renameColumnInFormula(v, col.name, next.name);
              if (f !== v) {
                cells[k] = f;
                changed = true;
              }
            }
          }
          if (changed) await q.query('UPDATE sheet_rows SET cells = $2::jsonb WHERE id = $1', [r.id, toJson(cells)]);
        }
      }
      if (next.type !== col.type && next.type !== 'formula') {
        // Convert existing values where possible; leave unconvertible values untouched.
        const rows = await loadRawRows(q, sheetId);
        for (const r of rows) {
          const v = r.cells[columnId];
          if (v === undefined || v === null) continue;
          let converted: CellRaw = v;
          try {
            converted = normalizeCell(next, typeof v === 'boolean' && next.type !== 'checkbox' ? String(v) : v, names);
          } catch {
            /* keep */
          }
          if (converted !== v) await q.query('UPDATE sheet_rows SET cells = $2::jsonb WHERE id = $1', [r.id, toJson({ ...r.cells, [columnId]: converted })]);
        }
      }
      if (b.isPrimary === true) await q.query('UPDATE sheet_columns SET is_primary = FALSE WHERE sheet_id = $1', [sheetId]);
      await q.query(
        'UPDATE sheet_columns SET name = $2, type = $3, options = $4::jsonb, formula = $5, width = $6, is_primary = $7 WHERE id = $1',
        [columnId, next.name, next.type, toJson(next.options), next.formula, next.width, next.isPrimary],
      );
      if (structural) {
        await writeAudit(q, [{ sheetId, columnId, action: 'column.update', oldValue: col.name, newValue: next.name, userEmail: user.email }]);
        await touch(q, sheetId);
        if (next.formula && next.formula !== col.formula) await assertNoCrossSheetCycle(q, sheetId, [{ columnId }]);
      }
    });
    const columns = await loadColumns(db, sheetId);
    return { columns, rows: await loadRows(db, sheetId, columns) };
  });

  app.delete('/api/sheets/:sheetId/columns/:columnId', async (req) => {
    const user = currentUser(req);
    const { sheetId, columnId } = params<ColParams>(req);
    await requireSheet(db, user, sheetId, 'editColumns');
    await db.tx(async (q) => {
      const cols = await loadColumns(q, sheetId);
      const col = cols.find((c) => c.id === columnId);
      if (!col) throw notFound('Column not found');
      if (col.isPrimary) throw badRequest('The primary column cannot be deleted.');
      await scheduleColumnGuard(q, sheetId, columnId);
      await q.query('DELETE FROM sheet_columns WHERE id = $1', [columnId]);
      await pruneRulesForColumn(q, sheetId, columnId);
      for (const r of await loadRawRows(q, sheetId)) {
        if (columnId in r.cells) {
          const { [columnId]: _removed, ...rest } = r.cells;
          await q.query('UPDATE sheet_rows SET cells = $2::jsonb WHERE id = $1', [r.id, toJson(rest)]);
        }
      }
      await writeAudit(q, [{ sheetId, columnId, action: 'column.delete', oldValue: col.name, userEmail: user.email }]);
      await touch(q, sheetId);
    });
    const columns = await loadColumns(db, sheetId);
    return { columns, rows: await loadRows(db, sheetId, columns) };
  });

  app.post('/api/sheets/:sheetId/columns/reorder', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'editColumns');
    const ids = body<{ columnIds: string[] }>(req).columnIds;
    await db.tx(async (q) => {
      const cols = await loadColumns(q, sheetId);
      if (!Array.isArray(ids) || ids.length !== cols.length || new Set(ids).size !== ids.length || !ids.every((id) => cols.some((c) => c.id === id))) {
        throw badRequest('columnIds must list every column of the sheet exactly once.');
      }
      for (let i = 0; i < ids.length; i++) await q.query('UPDATE sheet_columns SET position = $2 WHERE id = $1', [ids[i], (i + 1) * 1024]);
      await touch(q, sheetId);
    });
    return { columns: await loadColumns(db, sheetId) };
  });

  /* -------------------------------- rows ------------------------------- */

  app.post('/api/sheets/:sheetId/rows', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    const { role } = await requireSheet(db, user, sheetId, 'editRows');
    const b = body<{ position: InsertPosition; anchorRowId: string | null; cells: Record<string, unknown> }>(req);
    const position = b.position ?? 'bottom';
    if (!['above', 'below', 'child', 'top', 'bottom'].includes(position)) throw badRequest('Invalid position');
    if (['above', 'below', 'child'].includes(position) && !b.anchorRowId) throw badRequest('anchorRowId is required for that position');
    const id = randomUUID();
    let created: Record<string, CellRaw> = {};
    await db.tx(async (q) => {
      const cols = await loadColumns(q, sheetId);
      const names = cols.map((c) => c.name);
      const cells: Record<string, CellRaw> = {};
      for (const [colId, v] of Object.entries(b.cells ?? {})) {
        const col = cols.find((c) => c.id === colId);
        if (!col) throw badRequest(`Unknown column ${colId}`);
        const n = normalizeCell(col, v, names);
        if (n !== null) {
          if (col.options.locked && !atLeast(role, 'admin')) throw lockedColumnError(col.name);
          cells[colId] = n;
        }
      }
      const tree = await treeRows(q, sheetId);
      if (b.anchorRowId && !tree.some((r) => r.id === b.anchorRowId)) throw notFound('Anchor row not found');
      const placements = planInsert(tree, position, b.anchorRowId ?? null, id);
      const mine = placements.find((p) => p.id === id)!;
      const now = nowIso();
      await q.query(
        'INSERT INTO sheet_rows (id, sheet_id, parent_id, sort_order, cells, created_by, created_at, updated_by, updated_at) VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $6, $7)',
        [id, sheetId, mine.parentId, mine.sortOrder, toJson(cells), user.email, now],
      );
      await applyPlacements(q, sheetId, user, placements, id);
      await writeAudit(q, [
        { sheetId, rowId: id, action: 'row.create', userEmail: user.email },
        ...Object.entries(cells).map(([columnId, v]) => ({ sheetId, rowId: id, columnId, action: 'cell.update', oldValue: null, newValue: v, userEmail: user.email })),
      ]);
      await touch(q, sheetId);
      await applySchedule(q, { sheetId, userEmail: user.email, via: 'schedule', canEditLocked: atLeast(role, 'admin'), edits: new Map([[id, Object.keys(cells)]]), structural: position !== 'bottom' });
      created = cells;
    });
    await ctx.automations.dispatch({
      sheetId,
      rowId: id,
      kind: 'added',
      changes: Object.entries(created).map(([columnId, to]) => ({ columnId, from: null, to })),
      actor: user.email,
    });
    return reply.code(201).send({ rowId: id, rows: await loadRows(db, sheetId) });
  });

  app.patch('/api/sheets/:sheetId/rows/:rowId', async (req) => {
    const user = currentUser(req);
    const { sheetId, rowId } = params<RowParams>(req);
    const { role } = await requireSheet(db, user, sheetId, 'editCells');
    const updates = body<{ cells: Record<string, unknown> }>(req).cells;
    if (!updates || typeof updates !== 'object') throw badRequest('cells object is required');
    const T = Date.now();
    const since = new Date(T - 1).toISOString();
    const changes = await updateCells(db, { sheetId, rowId, updates, userEmail: user.email, via: 'app', canEditLocked: atLeast(role, 'admin') });
    await ctx.automations.dispatch({ sheetId, rowId, kind: 'changed', changes, actor: user.email });
    if (query<{ delta?: string }>(req).delta === '1') {
      const delta = await loadRowsDelta(db, sheetId, { since, editedRowIds: changes.length ? [rowId] : [], editedColumnIds: changes.map((c) => c.columnId) });
      if (delta) return { delta };
    }
    return { rows: await loadRows(db, sheetId) };
  });

  app.delete('/api/sheets/:sheetId/rows/:rowId', async (req) => {
    const user = currentUser(req);
    const { sheetId, rowId } = params<RowParams>(req);
    const { role } = await requireSheet(db, user, sheetId, 'editRows');
    const keys = await db.tx((q) => deleteRowsTx(q, sheetId, [rowId], user, atLeast(role, 'admin')));
    for (const k of keys) await ctx.storage.delete(k).catch(() => undefined);
    return { rows: await loadRows(db, sheetId) };
  });

  /** Delete several rows (and their descendants) atomically. */
  app.post('/api/sheets/:sheetId/rows/delete', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    const { role } = await requireSheet(db, user, sheetId, 'editRows');
    const ids = body<{ rowIds: unknown }>(req).rowIds;
    if (!Array.isArray(ids) || !ids.length || !ids.every((x): x is string => typeof x === 'string')) throw badRequest('rowIds must be a non-empty list of row ids.');
    if (ids.length > MAX_BULK_ROWS) throw badRequest(`At most ${MAX_BULK_ROWS} rows can be deleted at once.`);
    const keys = await db.tx((q) => deleteRowsTx(q, sheetId, [...new Set(ids)], user, atLeast(role, 'admin')));
    for (const k of keys) await ctx.storage.delete(k).catch(() => undefined);
    return { rows: await loadRows(db, sheetId) };
  });

  /**
   * Bulk grid edit used by paste, fill, clear and undo: many cell updates plus optional new rows in one
   * atomic, audited transaction. Locked rows are refused unless the caller is an admin.
   */
  app.post('/api/sheets/:sheetId/cells/bulk', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    const { role } = await requireSheet(db, user, sheetId, 'editCells');
    const b = body<{ updates?: unknown; newRows?: unknown; restore?: unknown }>(req);
    const since = new Date(Date.now() - 1).toISOString();
    const updates = b.updates === undefined ? [] : b.updates;
    const newRows = b.newRows === undefined ? [] : b.newRows;
    if (!Array.isArray(updates) || !Array.isArray(newRows)) throw badRequest('updates and newRows must be lists.');
    if (updates.length > MAX_BULK_ROWS || newRows.length > MAX_BULK_ROWS) throw badRequest(`At most ${MAX_BULK_ROWS} rows can be changed at once.`);
    let cellCount = 0;
    for (const u of updates as { rowId?: unknown; cells?: unknown }[]) {
      if (!u || typeof u.rowId !== 'string' || !u.cells || typeof u.cells !== 'object' || Array.isArray(u.cells)) throw badRequest('Each update needs a rowId and a cells object.');
      cellCount += Object.keys(u.cells).length;
    }
    if (cellCount > MAX_BULK_CELLS) throw badRequest(`At most ${MAX_BULK_CELLS} cells can be changed at once.`);
    if (newRows.length) await requireSheet(db, user, sheetId, 'editRows');
    const planned = (newRows as { cells?: unknown; position?: string; anchorRowId?: unknown; anchorIndex?: unknown }[]).map((n, i) => {
      if (!n || typeof n !== 'object') throw badRequest('Each new row must be an object.');
      const position = (n.position ?? 'bottom') as InsertPosition;
      if (!['above', 'below', 'child', 'top', 'bottom'].includes(position)) throw badRequest('Invalid position');
      if (n.cells !== undefined && (typeof n.cells !== 'object' || n.cells === null || Array.isArray(n.cells))) throw badRequest('cells must be an object.');
      const anchorIndex = n.anchorIndex === undefined ? undefined : Number(n.anchorIndex);
      if (anchorIndex !== undefined && (!Number.isInteger(anchorIndex) || anchorIndex < 0 || anchorIndex >= i)) throw badRequest('anchorIndex must refer to an earlier new row.');
      if (n.anchorRowId !== undefined && typeof n.anchorRowId !== 'string') throw badRequest('anchorRowId must be a row id.');
      if (['above', 'below', 'child'].includes(position) && n.anchorRowId === undefined && anchorIndex === undefined) throw badRequest('An anchor is required for that position.');
      return { id: randomUUID(), cells: (n.cells ?? {}) as Record<string, unknown>, position, anchorRowId: n.anchorRowId as string | undefined, anchorIndex };
    });
    const canEditLocked = atLeast(role, 'admin');
    const result = await db.tx(async (q) => {
      const cols = await loadColumns(q, sheetId);
      const items: BulkRowUpdate[] = (updates as { rowId: string; cells: Record<string, unknown> }[]).map((u) => ({ rowId: u.rowId, updates: u.cells }));
      const changed = await bulkUpdateCells(q, { sheetId, items, userEmail: user.email, via: 'app', canEditLocked, columns: cols, restore: b.restore === true });
      const names = cols.map((c) => c.name);
      const colById = new Map(cols.map((c) => [c.id, c]));
      let tree = planned.length ? await treeRows(q, sheetId) : [];
      const known = new Set(tree.map((r) => r.id));
      // Appending at the end of a sibling list (the paste / import case) needs only the current last sort order.
      let lastSort = new Map<string | null, number>();
      const indexTails = () => {
        lastSort = new Map();
        for (const r of tree) {
          const key = r.parentId && known.has(r.parentId) ? r.parentId : null;
          lastSort.set(key, Math.max(lastSort.get(key) ?? -Infinity, r.sortOrder));
        }
      };
      if (planned.length) indexTails();
      const created: NewRow[] = [];
      const moved = new Map<string, RowPlacement>();
      const added: { rowId: string; cells: Record<string, CellRaw> }[] = [];
      for (const n of planned) {
        const cells: Record<string, CellRaw> = {};
        for (const [colId, v] of Object.entries(n.cells)) {
          const col = colById.get(colId);
          if (!col) throw badRequest(`Unknown column ${colId}`);
          const norm = normalizeCell(col, v, names);
          if (norm !== null) {
            if (col.options.locked && !canEditLocked) throw lockedColumnError(col.name);
            cells[colId] = norm;
          }
        }
        const anchorId = n.anchorIndex !== undefined ? planned[n.anchorIndex].id : n.anchorRowId ?? null;
        if (anchorId && !known.has(anchorId)) throw notFound('Anchor row not found');
        let mine: RowPlacement;
        if ((n.position === 'bottom' || !anchorId) && n.position !== 'top') {
          mine = { id: n.id, parentId: null, sortOrder: lastSort.has(null) ? lastSort.get(null)! + SORT_GAP : SORT_GAP };
        } else if (n.position === 'child' && anchorId) {
          mine = { id: n.id, parentId: anchorId, sortOrder: lastSort.has(anchorId) ? lastSort.get(anchorId)! + SORT_GAP : SORT_GAP };
        } else {
          const placements = planInsert(tree, n.position, anchorId, n.id);
          mine = placements.find((p) => p.id === n.id)!;
          for (const p of placements) if (p.id !== n.id) moved.set(p.id, p);
          tree = applyPlan([...tree, { id: n.id, parentId: mine.parentId, sortOrder: mine.sortOrder }], placements);
          known.add(n.id);
          created.push({ id: n.id, parentId: mine.parentId, sortOrder: mine.sortOrder, cells });
          indexTails();
          added.push({ rowId: n.id, cells });
          continue;
        }
        tree.push({ id: n.id, parentId: mine.parentId, sortOrder: mine.sortOrder });
        known.add(n.id);
        lastSort.set(mine.parentId, mine.sortOrder);
        created.push({ id: n.id, parentId: mine.parentId, sortOrder: mine.sortOrder, cells });
        added.push({ rowId: n.id, cells });
      }
      // Renumbered siblings can include rows created earlier in this request; fold those into their insert.
      const createdById = new Map(created.map((c) => [c.id, c]));
      const existingMoves: RowPlacement[] = [];
      for (const p of moved.values()) {
        const mineRow = createdById.get(p.id);
        if (mineRow) {
          mineRow.parentId = p.parentId;
          mineRow.sortOrder = p.sortOrder;
        } else existingMoves.push(p);
      }
      await insertRows(q, sheetId, created, user.email);
      await updatePlacements(q, sheetId, existingMoves, user.email);
      await writeAudit(
        q,
        added.flatMap((a) => [
          { sheetId, rowId: a.rowId, action: 'row.create', userEmail: user.email },
          ...Object.entries(a.cells).map(([columnId, v]) => ({ sheetId, rowId: a.rowId, columnId, action: 'cell.update', oldValue: null, newValue: v, userEmail: user.email })),
        ]),
      );
      if (added.length) await touch(q, sheetId);
      const edits = new Map<string, string[]>(changed.map((c) => [c.rowId, c.changes.map((x) => x.columnId)]));
      for (const a of added) edits.set(a.rowId, Object.keys(a.cells));
      await applySchedule(q, { sheetId, userEmail: user.email, via: 'schedule', canEditLocked, edits, structural: existingMoves.length > 0 || planned.some((n) => n.position !== 'bottom') });
      return { changed, added };
    });
    if (result.changed.length + result.added.length > 0 && (await ctx.automations.hasRowRules(sheetId))) {
      for (const c of result.changed) await ctx.automations.dispatch({ sheetId, rowId: c.rowId, kind: 'changed', changes: c.changes, actor: user.email });
      for (const a of result.added) {
        await ctx.automations.dispatch({ sheetId, rowId: a.rowId, kind: 'added', changes: Object.entries(a.cells).map(([columnId, to]) => ({ columnId, from: null, to })), actor: user.email });
      }
    }
    const delta = !planned.length && query<{ delta?: string }>(req).delta === '1'
      ? await loadRowsDelta(db, sheetId, { since, editedRowIds: result.changed.map((c) => c.rowId), editedColumnIds: [...new Set(result.changed.flatMap((c) => c.changes.map((x) => x.columnId)))] })
      : null;
    const changedCells = result.changed.reduce((n, c) => n + c.changes.length, 0);
    if (delta) return { delta, createdRowIds: [], changedCells };
    
    return {
      rows: await loadRows(db, sheetId),
      createdRowIds: result.added.map((a) => a.rowId),
      changedCells,
    };
  });

  const treeOp = (path: string, plan: (tree: TreeRow[], rowId: string, b: Record<string, unknown>) => RowPlacement[]) => {
    app.post(`/api/sheets/:sheetId/rows/:rowId/${path}`, async (req) => {
      const user = currentUser(req);
      const { sheetId, rowId } = params<RowParams>(req);
      const { role } = await requireSheet(db, user, sheetId, 'editRows');
      const b = body<Record<string, unknown>>(req);
      await db.tx(async (q) => {
        const tree = await treeRows(q, sheetId);
        if (!tree.some((r) => r.id === rowId)) throw notFound('Row not found');
        const locked = await q.query('SELECT 1 FROM sheet_rows WHERE id = $1 AND sheet_id = $2 AND locked', [rowId, sheetId]);
        if (locked.length && !atLeast(role, 'admin')) throw lockedError();
        let placements: RowPlacement[];
        try {
          placements = plan(tree, rowId, b);
        } catch (e) {
          if (e instanceof HierarchyError) throw badRequest(e.message);
          throw e;
        }
        await applyPlacements(q, sheetId, user, placements);
        if (placements.length) {
          await writeAudit(q, [{ sheetId, rowId, action: `row.${path}`, userEmail: user.email }]);
          await touch(q, sheetId);
          await applySchedule(q, { sheetId, userEmail: user.email, via: 'schedule', canEditLocked: atLeast(role, 'admin'), structural: true });
        }
      });
      return { rows: await loadRows(db, sheetId) };
    });
  };
  treeOp('indent', (t, id) => planIndent(t, id));
  treeOp('outdent', (t, id) => planOutdent(t, id));
  treeOp('move-up', (t, id) => planShift(t, id, -1));
  treeOp('move-down', (t, id) => planShift(t, id, 1));
  treeOp('move', (t, id, b) => {
    const parentId = (b.parentId as string | null | undefined) ?? null;
    if (parentId !== null && typeof parentId !== 'string') throw badRequest('parentId must be a row id or null');
    const index = Number(b.index ?? 0);
    if (!Number.isInteger(index) || index < 0) throw badRequest('index must be a non-negative integer');
    return planMove(t, id, parentId, index);
  });

  /**
   * "Apply sort permanently": reorders siblings in storage. Ordinary sorting is a client-side view
   * operation; this is the only route that changes stored row order from a sort.
   */
  app.post('/api/sheets/:sheetId/sort', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'editRows');
    const raw = body<{ keys: unknown }>(req).keys;
    if (!Array.isArray(raw) || raw.length === 0 || raw.length > MAX_SORT_KEYS) throw badRequest(`keys must list 1 to ${MAX_SORT_KEYS} sort levels.`);
    await db.tx(async (q) => {
      const cols = await loadColumns(q, sheetId);
      const keys: SortKey[] = raw.map((k: unknown) => {
        const key = (k ?? {}) as Partial<SortKey>;
        if (!cols.some((c) => c.id === key.columnId)) throw badRequest(`Unknown column ${String(key.columnId)}`);
        if (key.direction !== 'asc' && key.direction !== 'desc') throw badRequest('direction must be "asc" or "desc".');
        return { columnId: key.columnId!, direction: key.direction };
      });
      if (new Set(keys.map((k) => k.columnId)).size !== keys.length) throw badRequest('Each column can only be used once.');
      const rows = await loadRows(q, sheetId, cols);
      const contactIds = cols.filter((c) => c.type === 'contact').map((c) => c.id);
      const emails = [...new Set(rows.flatMap((r) => contactIds.map((id) => r.values[id]).filter((v): v is string => typeof v === 'string')))];
      const contactNames = new Map<string, string | null>();
      if (emails.length) {
        const ph = emails.map((_, i) => `$${i + 1}`).join(', ');
        for (const u of await q.query<{ email: string; display_name: string }>(`SELECT email, display_name FROM users WHERE email IN (${ph})`, emails)) {
          contactNames.set(u.email, u.display_name);
        }
      }
      const placements = planSort(rows, cols, keys, { contactNames });
      if (!placements.length) return;
      await applyPlacements(q, sheetId, user, placements);
      await writeAudit(q, [{ sheetId, action: 'rows.sort', newValue: keys, userEmail: user.email }]);
      await touch(q, sheetId);
      await applySchedule(q, { sheetId, userEmail: user.email, via: 'schedule', canEditLocked: true, structural: true });
    });
    return { rows: await loadRows(db, sheetId) };
  });

  /* ------------------------------ history ------------------------------ */

  app.get('/api/sheets/:sheetId/history', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'view');
    const { rowId, columnId, limit } = query<{ rowId?: string; columnId?: string; limit?: string }>(req);
    return listAudit(db, sheetId, { rowId, columnId, limit: limit ? Number(limit) : undefined });
  });

  /* --------------------------- summary fields -------------------------- */

  app.post('/api/sheets/:sheetId/summary-fields', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'editSummaryDefinitions');
    const b = body<{ name: string; type: ColumnType; options: ColumnOptions; value: unknown }>(req);
    const name = requireString(b.name, 'name', 100);
    const type = (b.type ?? 'text') as ColumnType;
    if (!COLUMN_TYPES.includes(type) || isCalculatedType(type)) throw badRequest('Invalid summary field type');
    const options = validateOptions(type, b.options);
    const value = summaryValue({ name, type, options }, b.value);
    const existing = await loadSummaryFields(db, sheetId);
    const id = randomUUID();
    await db.query('INSERT INTO summary_fields (id, sheet_id, name, type, options, value, position) VALUES ($1, $2, $3, $4, $5::jsonb, $6::jsonb, $7)', [
      id,
      sheetId,
      name,
      type,
      toJson(options),
      toJson(value),
      (existing.at(-1)?.position ?? 0) + 1024,
    ]);
    db.mutations?.emit([{ sheetId, columnId: id, action: 'summary.create', userEmail: user.email }]);
    return reply.code(201).send(await loadSummaryFields(db, sheetId));
  });

  app.patch('/api/sheets/:sheetId/summary-fields/:fieldId', async (req) => {
    const user = currentUser(req);
    const { sheetId, fieldId } = params<SheetParams & { fieldId: string }>(req);
    const b = body<{ name: string; type: ColumnType; options: ColumnOptions; value: unknown }>(req);
    const structural = b.name !== undefined || b.type !== undefined || b.options !== undefined;
    await requireSheet(db, user, sheetId, structural ? 'editSummaryDefinitions' : 'editCells');
    const field = (await loadSummaryFields(db, sheetId)).find((f) => f.id === fieldId);
    if (!field) throw notFound('Summary field not found');
    const name = b.name !== undefined ? requireString(b.name, 'name', 100) : field.name;
    const type = (b.type ?? field.type) as ColumnType;
    if (!COLUMN_TYPES.includes(type) || isCalculatedType(type)) throw badRequest('Invalid summary field type');
    const options = b.options !== undefined || b.type !== undefined ? validateOptions(type, b.options ?? field.options) : field.options;
    const value = b.value !== undefined ? summaryValue({ name, type, options }, b.value) : field.value;
    if (name !== field.name && /[\[\]]/.test(name)) throw badRequest('Summary field names cannot contain [ or ].');
    await db.tx(async (q) => {
      await q.query('UPDATE summary_fields SET name = $2, type = $3, options = $4::jsonb, value = $5::jsonb WHERE id = $1', [fieldId, name, type, toJson(options), toJson(value)]);
      if (name === field.name) return;
      // Keep formulas working: rewrite [Old Name]# references in column and cell formulas.
      const rename = (f: string) => renameSummaryInFormula(f, field.name, name);
      for (const c of await loadColumns(q, sheetId)) {
        if (c.formula && rename(c.formula) !== c.formula) await q.query('UPDATE sheet_columns SET formula = $2 WHERE id = $1', [c.id, rename(c.formula)]);
      }
      for (const r of await loadRawRows(q, sheetId)) {
        const cells = Object.fromEntries(Object.entries(r.cells).map(([k, v]) => [k, typeof v === 'string' && v.startsWith('=') ? rename(v) : v]));
        if (Object.keys(cells).some((k) => cells[k] !== r.cells[k])) await q.query('UPDATE sheet_rows SET cells = $2::jsonb WHERE id = $1', [r.id, toJson(cells)]);
      }
    });
    if (b.value !== undefined && value !== field.value) {
      await writeAudit(db, [{ sheetId, columnId: fieldId, action: 'summary.update', oldValue: field.value, newValue: value, userEmail: user.email }]);
    } else if (structural) {
      db.mutations?.emit([{ sheetId, columnId: fieldId, action: 'summary.define', userEmail: user.email }]);
    }
    return loadSummaryFields(db, sheetId);
  });

  app.delete('/api/sheets/:sheetId/summary-fields/:fieldId', async (req) => {
    const user = currentUser(req);
    const { sheetId, fieldId } = params<SheetParams & { fieldId: string }>(req);
    await requireSheet(db, user, sheetId, 'editSummaryDefinitions');
    await db.query('DELETE FROM summary_fields WHERE id = $1 AND sheet_id = $2', [fieldId, sheetId]);
    db.mutations?.emit([{ sheetId, columnId: fieldId, action: 'summary.delete', userEmail: user.email }]);
    return loadSummaryFields(db, sheetId);
  });

  /* ------------------------------ contacts ----------------------------- */

  app.get('/api/sheets/:sheetId/contacts', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    const { sheet } = await requireSheet(db, user, sheetId, 'view');
    const emails = new Set<string>();
    const shares = await db.query<{ email: string }>(
      `SELECT email FROM access_shares WHERE revoked_at IS NULL AND (sheet_id = $1 OR workspace_id = $2)`,
      [sheetId, sheet.workspaceId],
    );
    shares.forEach((s) => emails.add(s.email));
    const cols = (await loadColumns(db, sheetId)).filter((c) => c.type === 'contact');
    for (const r of await loadRawRows(db, sheetId)) {
      for (const c of cols) {
        const v = r.cells[c.id];
        if (typeof v === 'string' && v.includes('@')) emails.add(v);
      }
    }
    const list = [...emails];
    const names = new Map<string, string>();
    if (list.length) {
      const ph = list.map((_, i) => `$${i + 1}`).join(', ');
      for (const u of await db.query<{ email: string; display_name: string }>(`SELECT email, display_name FROM users WHERE email IN (${ph})`, list)) {
        names.set(u.email, u.display_name);
      }
    }
    return list.sort().map((email) => ({ email, displayName: names.get(email) ?? null }));
  });
}

function summaryValue(field: { name: string; type: ColumnType; options: ColumnOptions }, value: unknown): CellRaw {
  if (typeof value === 'string' && value.startsWith('=')) throw badRequest('Summary field formulas are not supported yet.');
  return normalizeCell(field, value, []);
}
