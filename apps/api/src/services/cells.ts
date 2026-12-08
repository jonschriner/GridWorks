import type { CellChange, CellRaw, Column } from '@gridworks/shared';
import { bool, json, toJson, type Queryable } from '../db/index.js';
import { badRequest, forbidden, notFound } from '../errors.js';
import { writeAudit, type AuditInput } from './audit.js';
import { loadColumns, loadRawRows, normalizeCell } from './sheetData.js';
import { updateRowCells } from './rowBatch.js';
import { assertNoCrossSheetCycle } from './xrefs.js';
import { applySchedule } from './schedule.js';

export const nowIso = () => new Date().toISOString();

export const touchSheet = (q: Queryable, sheetId: string) => q.query('UPDATE sheets SET updated_at = $2 WHERE id = $1', [sheetId, nowIso()]);

export const lockedError = () => forbidden('This row is locked. Only sheet admins can change it.');

export const lockedColumnError = (name: string) => forbidden(`The column "${name}" is locked. Only sheet admins can change it.`);

export interface UpdateCellsOptions {
  sheetId: string;
  rowId: string;
  updates: Record<string, unknown>;
  userEmail: string;
  via: NonNullable<AuditInput['via']>;
  allowedColumnIds?: string[];
  /** Admins and automations may change locked rows; everyone else gets a 403. */
  canEditLocked: boolean;
}

type Db = { tx: <T>(fn: (q: Queryable) => Promise<T>) => Promise<T> };

/** Validate `updates` against the columns and merge them into `current`; returns the new cells and the changes. */
function mergeCells(cols: Column[], current: Record<string, CellRaw>, updates: Record<string, unknown>, canEditLocked: boolean, allowedColumnIds?: string[], lenientChoices = false) {
  const names = cols.map((c) => c.name);
  const cells = { ...current };
  const changes: CellChange[] = [];
  for (const [colId, value] of Object.entries(updates)) {
    const col = cols.find((c) => c.id === colId);
    if (!col) throw badRequest(`Unknown column ${colId}`);
    if (allowedColumnIds && !allowedColumnIds.includes(colId)) throw badRequest(`Column "${col.name}" is not editable in this request.`);
    const next = normalizeCell(col, value, names, { lenientChoices });
    const prev = cells[colId] ?? null;
    if (prev === next) continue;
    if (col.options.locked && !canEditLocked) throw lockedColumnError(col.name);
    if (next === null) delete cells[colId];
    else cells[colId] = next;
    changes.push({ columnId: colId, from: prev, to: next });
  }
  return { cells, changes };
}

/**
 * Shared by the grid PATCH endpoint, the public update-request form and automations.
 * Writes one audit entry per changed cell and returns the changes (empty when nothing changed).
 */
export async function updateCells(db: Db, opts: UpdateCellsOptions): Promise<CellChange[]> {
  return db.tx(async (q) => {
    const rows = await q.query<{ cells: unknown; locked: unknown }>('SELECT cells, locked FROM sheet_rows WHERE id = $1 AND sheet_id = $2', [opts.rowId, opts.sheetId]);
    if (!rows.length) throw notFound('Row not found');
    if (bool(rows[0].locked) && !opts.canEditLocked) throw lockedError();
    const cols = await loadColumns(q, opts.sheetId);
    const { cells, changes } = mergeCells(cols, json<Record<string, CellRaw>>(rows[0].cells, {}), opts.updates, opts.canEditLocked, opts.allowedColumnIds);
    if (changes.length) {
      await q.query('UPDATE sheet_rows SET cells = $2::jsonb, updated_at = $3, updated_by = $4 WHERE id = $1', [opts.rowId, toJson(cells), nowIso(), opts.userEmail]);
      await writeAudit(
        q,
        changes.map((c) => ({ sheetId: opts.sheetId, rowId: opts.rowId, columnId: c.columnId, action: 'cell.update', oldValue: c.from, newValue: c.to, userEmail: opts.userEmail, via: opts.via })),
      );
      await touchSheet(q, opts.sheetId);
      await applySchedule(q, { sheetId: opts.sheetId, userEmail: opts.userEmail, via: opts.via, canEditLocked: opts.canEditLocked, edits: new Map([[opts.rowId, changes.map((c) => c.columnId)]]) }); 
      const formulaCols = changes.filter((c) => typeof c.to === 'string' && c.to.startsWith('=') && c.to.includes('{')).map((c) => ({ columnId: c.columnId, rowId: opts.rowId }));
      await assertNoCrossSheetCycle(q, opts.sheetId, formulaCols);
    }
    return changes;
  });
}

export interface BulkRowUpdate {
  rowId: string;
  updates: Record<string, unknown>;
}

/**
 * Apply many row updates inside the caller's transaction (all or nothing). Every target row must exist
 * and, unless `canEditLocked`, be unlocked. Returns the changes per row (rows without changes omitted).
 */
export async function bulkUpdateCells(
  q: Queryable,
  opts: { sheetId: string; items: BulkRowUpdate[]; userEmail: string; via: NonNullable<AuditInput['via']>; canEditLocked: boolean; columns: Column[]; /** Undo/redo restores values that predate the current dropdown choices. */ restore?: boolean },
): Promise<{ rowId: string; changes: CellChange[] }[]> {
  const byId = new Map((await loadRawRows(q, opts.sheetId)).map((r) => [r.id, r]));
  const merged = new Map<string, Record<string, unknown>>();
  for (const it of opts.items) merged.set(it.rowId, { ...merged.get(it.rowId), ...it.updates });
  const out: { rowId: string; changes: CellChange[] }[] = [];
  const writes: { id: string; cells: Record<string, CellRaw> }[] = [];
  const audits: AuditInput[] = [];
  for (const [rowId, updates] of merged) {
    const row = byId.get(rowId);
    if (!row) throw notFound('Row not found');
    if (row.locked && !opts.canEditLocked) throw lockedError();
    const { cells, changes } = mergeCells(opts.columns, row.cells, updates, opts.canEditLocked, undefined, opts.restore);
    if (!changes.length) continue;
    writes.push({ id: rowId, cells });
    for (const c of changes) audits.push({ sheetId: opts.sheetId, rowId, columnId: c.columnId, action: 'cell.update', oldValue: c.from, newValue: c.to, userEmail: opts.userEmail, via: opts.via });
    out.push({ rowId, changes });
  }
  await updateRowCells(q, opts.sheetId, writes, opts.userEmail);
  await writeAudit(q, audits);
  if (out.length) await touchSheet(q, opts.sheetId);
  await assertNoCrossSheetCycle(
    q,
    opts.sheetId,
    out.flatMap((o) => o.changes.filter((c) => typeof c.to === 'string' && c.to.startsWith('=') && c.to.includes('{')).map((c) => ({ columnId: c.columnId, rowId: o.rowId }))),
  );
  return out;
}
