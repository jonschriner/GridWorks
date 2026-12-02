import type { CellChange, CellRaw } from '@gridworks/shared';
import { bool, json, toJson, type Queryable } from '../db/index.js';
import { badRequest, forbidden, notFound } from '../errors.js';
import { writeAudit, type AuditInput } from './audit.js';
import { loadColumns, normalizeCell } from './sheetData.js';

export const nowIso = () => new Date().toISOString();

export const touchSheet = (q: Queryable, sheetId: string) => q.query('UPDATE sheets SET updated_at = $2 WHERE id = $1', [sheetId, nowIso()]);

export const lockedError = () => forbidden('This row is locked. Only sheet admins can change it.');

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

/**
 * Shared by the grid PATCH endpoint, the public update-request form and automations.
 * Writes one audit entry per changed cell and returns the changes (empty when nothing changed).
 */
export async function updateCells(db: { tx: <T>(fn: (q: Queryable) => Promise<T>) => Promise<T> }, opts: UpdateCellsOptions): Promise<CellChange[]> {
  return db.tx(async (q) => {
    const rows = await q.query<{ cells: unknown; locked: unknown }>('SELECT cells, locked FROM sheet_rows WHERE id = $1 AND sheet_id = $2', [opts.rowId, opts.sheetId]);
    if (!rows.length) throw notFound('Row not found');
    if (bool(rows[0].locked) && !opts.canEditLocked) throw lockedError();
    const cells = { ...json<Record<string, CellRaw>>(rows[0].cells, {}) };
    const cols = await loadColumns(q, opts.sheetId);
    const names = cols.map((c) => c.name);
    const changes: CellChange[] = [];
    for (const [colId, value] of Object.entries(opts.updates)) {
      const col = cols.find((c) => c.id === colId);
      if (!col) throw badRequest(`Unknown column ${colId}`);
      if (opts.allowedColumnIds && !opts.allowedColumnIds.includes(colId)) throw badRequest(`Column "${col.name}" is not editable in this request.`);
      const next = normalizeCell(col, value, names);
      const prev = cells[colId] ?? null;
      if (prev === next) continue;
      if (next === null) delete cells[colId];
      else cells[colId] = next;
      changes.push({ columnId: colId, from: prev, to: next });
    }
    if (changes.length) {
      await q.query('UPDATE sheet_rows SET cells = $2::jsonb, updated_at = $3, updated_by = $4 WHERE id = $1', [opts.rowId, toJson(cells), nowIso(), opts.userEmail]);
      await writeAudit(
        q,
        changes.map((c) => ({ sheetId: opts.sheetId, rowId: opts.rowId, columnId: c.columnId, action: 'cell.update', oldValue: c.from, newValue: c.to, userEmail: opts.userEmail, via: opts.via })),
      );
      await touchSheet(q, opts.sheetId);
    }
    return changes;
  });
}
