import { randomUUID } from 'node:crypto';
import {
  sanitizeStyle,
  withoutColumn,
  type CellFormatChange,
  type CellFormats,
  type CellStyle,
  type CfRule,
  type CfRuleDefinition,
} from '@gridworks/shared';
import { json, num, toJson, type Queryable } from '../db/index.js';

export type RuleSource = 'app' | 'smartsheet-import';

export function mapRule(r: Record<string, unknown>): CfRule {
  return { ...json<CfRuleDefinition>(r.definition, null as never), id: r.id as string, sheetId: r.sheet_id as string, position: num(r.position) };
}

export async function loadCfRules(q: Queryable, sheetId: string): Promise<CfRule[]> {
  const rows = await q.query<Record<string, unknown>>('SELECT id, sheet_id, position, definition FROM sheet_cf_rules WHERE sheet_id = $1 ORDER BY position, id', [sheetId]);
  return rows.map(mapRule);
}

export async function loadCellFormats(q: Queryable, sheetId: string): Promise<CellFormats> {
  // One result row per sheet row: hundreds of thousands of per-cell rows in a single result set crash PGlite's WASM heap.
  const rows = await q.query<{ row_id: string; formats: unknown }>(
    'SELECT row_id, jsonb_object_agg(column_id, format) AS formats FROM sheet_cell_formats WHERE sheet_id = $1 GROUP BY row_id',
    [sheetId],
  );
  const out: CellFormats = {};
  for (const r of rows) {
    for (const [columnId, raw] of Object.entries(json<Record<string, unknown>>(r.formats, {}))) {
      const style = sanitizeStyle(raw);
      if (style) (out[r.row_id] ??= {})[columnId] = style;
    }
  }
  return out;
}

export async function insertRule(q: Queryable, sheetId: string, def: CfRuleDefinition, position: number, userEmail: string, source: RuleSource = 'app'): Promise<string> {
  const id = randomUUID();
  await q.query(
    `INSERT INTO sheet_cf_rules (id, sheet_id, position, definition, source, created_by, updated_by, updated_at)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6, $6, $7)`,
    [id, sheetId, position, toJson(def), source, userEmail, new Date().toISOString()],
  );
  return id;
}

export async function nextRulePosition(q: Queryable, sheetId: string): Promise<number> {
  const [row] = await q.query<{ p: unknown }>('SELECT MAX(position) AS p FROM sheet_cf_rules WHERE sheet_id = $1', [sheetId]);
  return (row?.p === null || row?.p === undefined ? 0 : num(row.p)) + 1024;
}

/** After a column is deleted, strip it from rules; rules that cannot survive without it are removed. Returns affected rule ids. */
export async function pruneRulesForColumn(q: Queryable, sheetId: string, columnId: string): Promise<string[]> {
  const touched: string[] = [];
  for (const rule of await loadCfRules(q, sheetId)) {
    const { id, sheetId: _s, position: _p, ...def } = rule;
    if (!JSON.stringify(def).includes(columnId)) continue;
    const next = withoutColumn(def, columnId);
    if (next) await q.query('UPDATE sheet_cf_rules SET definition = $2::jsonb, updated_at = $3 WHERE id = $1', [id, toJson(next), new Date().toISOString()]);
    else await q.query('DELETE FROM sheet_cf_rules WHERE id = $1', [id]);
    touched.push(id);
  }
  return touched;
}

export interface FormatPatch {
  background?: string | null;
  color?: string | null;
  bold?: boolean | null;
  italic?: boolean | null;
  underline?: boolean | null;
  strikethrough?: boolean | null;
}

/** Apply a patch (null/false clears a property) to the given cells; returns the cells that actually changed. */
export async function patchCellFormats(
  q: Queryable,
  sheetId: string,
  cells: { rowId: string; columnId: string }[],
  patch: FormatPatch,
  userEmail: string,
): Promise<CellFormatChange[]> {
  const existing = await loadCellFormats(q, sheetId);
  const now = new Date().toISOString();
  const changes: CellFormatChange[] = [];
  for (const { rowId, columnId } of cells) {
    const before = existing[rowId]?.[columnId];
    const next: CellStyle = { ...before };
    for (const key of Object.keys(patch) as (keyof FormatPatch)[]) {
      const v = patch[key];
      if (v === null || v === false) delete next[key];
      else if (v !== undefined) Object.assign(next, { [key]: v });
    }
    if (JSON.stringify(sortKeys(before ?? {})) === JSON.stringify(sortKeys(next))) continue;
    if (Object.keys(next).length === 0) {
      await q.query('DELETE FROM sheet_cell_formats WHERE row_id = $1 AND column_id = $2', [rowId, columnId]);
      changes.push({ rowId, columnId, style: null });
    } else {
      await q.query(
        `INSERT INTO sheet_cell_formats (sheet_id, row_id, column_id, format, updated_by, updated_at) VALUES ($1, $2, $3, $4::jsonb, $5, $6)
         ON CONFLICT (row_id, column_id) DO UPDATE SET format = EXCLUDED.format, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
        [sheetId, rowId, columnId, toJson(next), userEmail, now],
      );
      changes.push({ rowId, columnId, style: next });
    }
  }
  return changes;
}

const sortKeys = (s: CellStyle) => Object.fromEntries(Object.entries(s).sort(([a], [b]) => a.localeCompare(b)));
