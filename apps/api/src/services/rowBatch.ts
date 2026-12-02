import type { CellRaw, RowPlacement } from '@gridworks/shared';
import { toJson, type Queryable } from '../db/index.js';

/**
 * Set-based row writes. Each statement carries a whole chunk of rows as one JSON parameter and unpacks it
 * with jsonb_to_recordset, so N rows cost N/CHUNK round trips instead of N (the dominant cost on PGlite,
 * and well under Postgres' 65k bind-parameter limit).
 */
const CHUNK = 500;

export interface NewRow {
  id: string;
  parentId: string | null;
  sortOrder: number;
  cells: Record<string, CellRaw>;
}

function* chunks<T>(items: readonly T[], size = CHUNK): Generator<T[]> {
  for (let i = 0; i < items.length; i += size) yield items.slice(i, i + size);
}

/** Insert rows in the given order (parents before children is not required: one statement checks FKs at its end, but chunks are applied in order). */
export async function insertRows(q: Queryable, sheetId: string, rows: readonly NewRow[], userEmail: string, now = new Date().toISOString()): Promise<void> {
  for (const part of chunks(rows)) {
    await q.query(
      `INSERT INTO sheet_rows (id, sheet_id, parent_id, sort_order, cells, created_by, created_at, updated_by, updated_at)
       SELECT x.id, $2, x.parent_id, x.sort_order, x.cells, $3, $4::timestamptz, $3, $4::timestamptz
         FROM jsonb_to_recordset($1::jsonb) AS x(id text, parent_id text, sort_order double precision, cells jsonb)`,
      [toJson(part.map((r) => ({ id: r.id, parent_id: r.parentId, sort_order: r.sortOrder, cells: r.cells }))), sheetId, userEmail, now],
    );
  }
}

/** Move existing rows (parent / sort order) in bulk. */
export async function updatePlacements(q: Queryable, sheetId: string, placements: readonly RowPlacement[], userEmail: string, now = new Date().toISOString()): Promise<void> {
  for (const part of chunks(placements)) {
    await q.query(
      `UPDATE sheet_rows r SET parent_id = x.parent_id, sort_order = x.sort_order, updated_at = $3::timestamptz, updated_by = $4
         FROM jsonb_to_recordset($1::jsonb) AS x(id text, parent_id text, sort_order double precision)
        WHERE r.id = x.id AND r.sheet_id = $2`,
      [toJson(part.map((p) => ({ id: p.id, parent_id: p.parentId, sort_order: p.sortOrder }))), sheetId, now, userEmail],
    );
  }
}

/** Replace the stored cells of existing rows in bulk. */
export async function updateRowCells(q: Queryable, sheetId: string, items: readonly { id: string; cells: Record<string, CellRaw> }[], userEmail: string, now = new Date().toISOString()): Promise<void> {
  for (const part of chunks(items)) {
    await q.query(
      `UPDATE sheet_rows r SET cells = x.cells, updated_at = $3::timestamptz, updated_by = $4
         FROM jsonb_to_recordset($1::jsonb) AS x(id text, cells jsonb)
        WHERE r.id = x.id AND r.sheet_id = $2`,
      [toJson(part), sheetId, now, userEmail],
    );
  }
}
