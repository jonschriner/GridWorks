import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import {
  COLUMN_TYPES,
  HierarchyError,
  MAX_SORT_KEYS,
  planIndent,
  planInsert,
  planMove,
  planOutdent,
  planShift,
  planSort,
  renameColumnInFormula,
  validateFormula,
  descendantIds,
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
import type { AppContext } from '../context.js';
import { json, toJson, type Queryable } from '../db/index.js';
import { badRequest, conflict, notFound } from '../errors.js';
import { requireSheet } from '../services/access.js';
import { listAudit, writeAudit } from '../services/audit.js';
import { loadColumns, loadRawRows, loadRows, loadSheetPayload, loadSummaryFields, normalizeCell } from '../services/sheetData.js';
import { body, currentUser, nowIso, params, query, requireString } from './util.js';

type SheetParams = { sheetId: string };
type RowParams = SheetParams & { rowId: string };
type ColParams = SheetParams & { columnId: string };

const touch = (q: Queryable, sheetId: string) => q.query('UPDATE sheets SET updated_at = $2 WHERE id = $1', [sheetId, nowIso()]);

function validateOptions(type: ColumnType, options: unknown): ColumnOptions {
  const o = (options && typeof options === 'object' ? options : {}) as ColumnOptions;
  const out: ColumnOptions = {};
  if (type === 'dropdown') {
    const choices = Array.isArray(o.choices) ? o.choices.map((c) => String(c).trim()).filter(Boolean) : [];
    if (new Set(choices.map((c) => c.toLowerCase())).size !== choices.length) throw badRequest('Dropdown options must be unique.');
    out.choices = choices;
  }
  if (type === 'formula' && o.format) {
    if (!['text', 'number', 'percent', 'date', 'currency'].includes(o.format)) throw badRequest('Invalid formula display format.');
    out.format = o.format;
  }
  if (type === 'number' && o.currency) out.currency = true;
  return out;
}

async function treeRows(q: Queryable, sheetId: string): Promise<TreeRow[]> {
  return (await loadRawRows(q, sheetId)).map((r) => ({ id: r.id, parentId: r.parentId, sortOrder: r.sortOrder }));
}

async function applyPlacements(q: Queryable, sheetId: string, user: AuthUser, placements: RowPlacement[], skipId?: string) {
  const now = nowIso();
  for (const p of placements) {
    if (p.id === skipId) continue;
    await q.query('UPDATE sheet_rows SET parent_id = $3, sort_order = $4, updated_at = $5, updated_by = $6 WHERE id = $1 AND sheet_id = $2', [
      p.id,
      sheetId,
      p.parentId,
      p.sortOrder,
      now,
      user.email,
    ]);
  }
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

  app.patch('/api/sheets/:sheetId', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    const b = body<{ name: string; settings: SheetSettings }>(req);
    if (b.name !== undefined) {
      await requireSheet(db, user, sheetId, 'renameSheet');
      await db.query('UPDATE sheets SET name = $2, updated_at = $3 WHERE id = $1', [sheetId, requireString(b.name, 'name', 200), nowIso()]);
    }
    if (b.settings !== undefined) {
      const { sheet } = await requireSheet(db, user, sheetId, 'editCells');
      const merged: SheetSettings = { ...sheet.settings, ...(b.settings as SheetSettings) };
      await db.query('UPDATE sheets SET settings = $2::jsonb WHERE id = $1', [sheetId, toJson(merged)]);
    }
    const { sheet } = await requireSheet(db, user, sheetId, 'view');
    return sheet;
  });

  app.delete('/api/sheets/:sheetId', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'deleteSheet');
    const files = await db.query<{ storage_key: string }>('SELECT storage_key FROM attachments WHERE sheet_id = $1', [sheetId]);
    await db.query('DELETE FROM sheets WHERE id = $1', [sheetId]);
    await writeAudit(db, [{ sheetId, action: 'sheet.delete', userEmail: user.email }]);
    for (const f of files) await ctx.storage.delete(f.storage_key).catch(() => undefined);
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
        const err = validateFormula(formula, [...cols.map((c) => c.name), name]);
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
        next.type = b.type;
      }
      if (b.options !== undefined || b.type !== undefined) next.options = validateOptions(next.type, b.options ?? col.options);
      if (next.type === 'formula') {
        next.formula = b.formula !== undefined ? requireString(b.formula, 'formula', 2000) : col.formula;
        if (!next.formula) throw badRequest('formula is required for formula columns');
      } else next.formula = null;
      if (b.isPrimary === true) next.isPrimary = true;
      if (next.isPrimary && (next.type === 'formula' || next.type === 'checkbox')) {
        throw badRequest('The primary column must be a text-like column (not formula or checkbox).');
      }
      const names = cols.map((c) => (c.id === columnId ? next.name : c.name));
      if (next.formula) {
        const err = validateFormula(next.formula, names);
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
      await q.query('DELETE FROM sheet_columns WHERE id = $1', [columnId]);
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
    await requireSheet(db, user, sheetId, 'editRows');
    const b = body<{ position: InsertPosition; anchorRowId: string | null; cells: Record<string, unknown> }>(req);
    const position = b.position ?? 'bottom';
    if (!['above', 'below', 'child', 'top', 'bottom'].includes(position)) throw badRequest('Invalid position');
    if (['above', 'below', 'child'].includes(position) && !b.anchorRowId) throw badRequest('anchorRowId is required for that position');
    const id = randomUUID();
    await db.tx(async (q) => {
      const cols = await loadColumns(q, sheetId);
      const names = cols.map((c) => c.name);
      const cells: Record<string, CellRaw> = {};
      for (const [colId, v] of Object.entries(b.cells ?? {})) {
        const col = cols.find((c) => c.id === colId);
        if (!col) throw badRequest(`Unknown column ${colId}`);
        const n = normalizeCell(col, v, names);
        if (n !== null) cells[colId] = n;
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
    });
    return reply.code(201).send({ rowId: id, rows: await loadRows(db, sheetId) });
  });

  app.patch('/api/sheets/:sheetId/rows/:rowId', async (req) => {
    const user = currentUser(req);
    const { sheetId, rowId } = params<RowParams>(req);
    await requireSheet(db, user, sheetId, 'editCells');
    const updates = body<{ cells: Record<string, unknown> }>(req).cells;
    if (!updates || typeof updates !== 'object') throw badRequest('cells object is required');
    await updateCells(db, { sheetId, rowId, updates, userEmail: user.email, via: 'app' });
    return { rows: await loadRows(db, sheetId) };
  });

  app.delete('/api/sheets/:sheetId/rows/:rowId', async (req) => {
    const user = currentUser(req);
    const { sheetId, rowId } = params<RowParams>(req);
    await requireSheet(db, user, sheetId, 'editRows');
    const keys = await db.tx(async (q) => {
      const tree = await treeRows(q, sheetId);
      if (!tree.some((r) => r.id === rowId)) throw notFound('Row not found');
      const ids = [rowId, ...descendantIds(tree, rowId)];
      const placeholders = ids.map((_, i) => `$${i + 2}`).join(', ');
      const files = await q.query<{ storage_key: string }>(`SELECT storage_key FROM attachments WHERE sheet_id = $1 AND row_id IN (${placeholders})`, [sheetId, ...ids]);
      const raw = (await loadRawRows(q, sheetId)).filter((r) => ids.includes(r.id));
      // Delete deepest first so self-referencing FKs never block.
      for (const id of [...ids].reverse()) await q.query('DELETE FROM sheet_rows WHERE id = $1 AND sheet_id = $2', [id, sheetId]);
      await writeAudit(q, raw.map((r) => ({ sheetId, rowId: r.id, action: 'row.delete', oldValue: r.cells, userEmail: user.email })));
      await touch(q, sheetId);
      return files.map((f) => f.storage_key);
    });
    for (const k of keys) await ctx.storage.delete(k).catch(() => undefined);
    return { rows: await loadRows(db, sheetId) };
  });

  const treeOp = (path: string, plan: (tree: TreeRow[], rowId: string, b: Record<string, unknown>) => RowPlacement[]) => {
    app.post(`/api/sheets/:sheetId/rows/:rowId/${path}`, async (req) => {
      const user = currentUser(req);
      const { sheetId, rowId } = params<RowParams>(req);
      await requireSheet(db, user, sheetId, 'editRows');
      const b = body<Record<string, unknown>>(req);
      await db.tx(async (q) => {
        const tree = await treeRows(q, sheetId);
        if (!tree.some((r) => r.id === rowId)) throw notFound('Row not found');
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
    if (!COLUMN_TYPES.includes(type) || type === 'formula') throw badRequest('Invalid summary field type');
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
    if (!COLUMN_TYPES.includes(type) || type === 'formula') throw badRequest('Invalid summary field type');
    const options = b.options !== undefined || b.type !== undefined ? validateOptions(type, b.options ?? field.options) : field.options;
    const value = b.value !== undefined ? summaryValue({ name, type, options }, b.value) : field.value;
    await db.query('UPDATE summary_fields SET name = $2, type = $3, options = $4::jsonb, value = $5::jsonb WHERE id = $1', [fieldId, name, type, toJson(options), toJson(value)]);
    if (b.value !== undefined && value !== field.value) {
      await writeAudit(db, [{ sheetId, columnId: fieldId, action: 'summary.update', oldValue: field.value, newValue: value, userEmail: user.email }]);
    }
    return loadSummaryFields(db, sheetId);
  });

  app.delete('/api/sheets/:sheetId/summary-fields/:fieldId', async (req) => {
    const user = currentUser(req);
    const { sheetId, fieldId } = params<SheetParams & { fieldId: string }>(req);
    await requireSheet(db, user, sheetId, 'editSummaryDefinitions');
    await db.query('DELETE FROM summary_fields WHERE id = $1 AND sheet_id = $2', [fieldId, sheetId]);
    return loadSummaryFields(db, sheetId);
  });

  /* ------------------------------ contacts ----------------------------- */

  app.get('/api/sheets/:sheetId/contacts', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    const { sheet } = await requireSheet(db, user, sheetId, 'view');
    const emails = new Set<string>();
    const shares = await db.query<{ email: string }>(
      `SELECT email FROM shares WHERE revoked_at IS NULL AND (sheet_id = $1 OR workspace_id = $2)`,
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

/** Shared by the grid PATCH endpoint and the public update-request form. Writes one audit entry per changed cell. */
export async function updateCells(
  db: { tx: <T>(fn: (q: Queryable) => Promise<T>) => Promise<T> },
  opts: { sheetId: string; rowId: string; updates: Record<string, unknown>; userEmail: string; via: 'app' | 'update_request'; allowedColumnIds?: string[] },
): Promise<number> {
  return db.tx(async (q) => {
    const rows = await q.query<{ cells: unknown }>('SELECT cells FROM sheet_rows WHERE id = $1 AND sheet_id = $2', [opts.rowId, opts.sheetId]);
    if (!rows.length) throw notFound('Row not found');
    const cells = { ...json<Record<string, CellRaw>>(rows[0].cells, {}) };
    const cols = await loadColumns(q, opts.sheetId);
    const names = cols.map((c) => c.name);
    const audit: Parameters<typeof writeAudit>[1] = [];
    for (const [colId, value] of Object.entries(opts.updates)) {
      const col = cols.find((c) => c.id === colId);
      if (!col) throw badRequest(`Unknown column ${colId}`);
      if (opts.allowedColumnIds && !opts.allowedColumnIds.includes(colId)) throw badRequest(`Column "${col.name}" is not editable in this request.`);
      const next = normalizeCell(col, value, names);
      const prev = cells[colId] ?? null;
      if (prev === next) continue;
      if (next === null) delete cells[colId];
      else cells[colId] = next;
      audit.push({ sheetId: opts.sheetId, rowId: opts.rowId, columnId: colId, action: 'cell.update', oldValue: prev, newValue: next, userEmail: opts.userEmail, via: opts.via });
    }
    if (audit.length) {
      const now = nowIso();
      await q.query('UPDATE sheet_rows SET cells = $2::jsonb, updated_at = $3, updated_by = $4 WHERE id = $1', [opts.rowId, toJson(cells), now, opts.userEmail]);
      await writeAudit(q, audit);
      await touch(q, opts.sheetId);
    }
    return audit.length;
  });
}

