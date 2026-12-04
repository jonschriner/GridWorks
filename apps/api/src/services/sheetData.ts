import {
  createEvaluator,
  orderTree,
  planDeltaColumns,
  validateFormula,
  type CellRaw,
  type CellValue,
  type Column,
  type ColumnOptions,
  type ColumnType,
  type Row,
  type RowDelta,
  type SheetPayload,
  type SummaryField,
  type Role,
  type UserType,
} from '@gridworks/shared';
import { bool, iso, json, jsonValue, num, type Queryable } from '../db/index.js';
import { badRequest } from '../errors.js';
import { loadCellFormats, loadCfRules } from './formatting.js';
import type { SheetRecord } from './access.js';
import { EMAIL_RE } from '../auth/index.js';
import { computeWithXRefs } from './xrefs.js';

export function mapColumn(r: Record<string, unknown>): Column {
  return {
    id: r.id as string,
    sheetId: r.sheet_id as string,
    name: r.name as string,
    type: r.type as ColumnType,
    options: json<ColumnOptions>(r.options, {}),
    formula: (r.formula as string | null) ?? null,
    position: num(r.position),
    width: num(r.width),
    isPrimary: bool(r.is_primary),
  };
}

export async function loadColumns(q: Queryable, sheetId: string): Promise<Column[]> {
  const rows = await q.query<Record<string, unknown>>('SELECT * FROM sheet_columns WHERE sheet_id = $1 ORDER BY position, id', [sheetId]);
  return rows.map(mapColumn);
}

export interface RawRow {
  id: string;
  parentId: string | null;
  sortOrder: number;
  cells: Record<string, CellRaw>;
  locked: boolean;
  updatedAt: string;
}

export async function loadRawRows(q: Queryable, sheetId: string): Promise<RawRow[]> {
  const rows = await q.query<Record<string, unknown>>('SELECT id, parent_id, sort_order, cells, locked, updated_at FROM sheet_rows WHERE sheet_id = $1', [sheetId]);
  return rows.map((r) => ({
    id: r.id as string,
    parentId: (r.parent_id as string | null) ?? null,
    sortOrder: num(r.sort_order),
    cells: json<Record<string, CellRaw>>(r.cells, {}),
    locked: bool(r.locked),
    updatedAt: iso(r.updated_at),
  }));
}

async function countsBy(q: Queryable, table: 'comments' | 'attachments', sheetId: string): Promise<Map<string, number>> {
  const rows = await q.query<{ row_id: string; n: unknown }>(`SELECT row_id, COUNT(*) AS n FROM ${table} WHERE sheet_id = $1 GROUP BY row_id`, [sheetId]);
  return new Map(rows.map((r) => [r.row_id, num(r.n)]));
}

/** Load rows in tree order with computed formula values. */
export async function loadRows(q: Queryable, sheetId: string, columns?: Column[]): Promise<Row[]> {
  const cols = columns ?? (await loadColumns(q, sheetId));
  const raw = await loadRawRows(q, sheetId);
  // Sequential on purpose: a PGlite transaction (or single pg client) must not interleave queries.
  const comments = await countsBy(q, 'comments', sheetId);
  const attachments = await countsBy(q, 'attachments', sheetId);
  const ordered = orderTree(raw);
  const values = await computeWithXRefs(q, sheetId, cols, ordered);
  return ordered.map((r) => ({
    id: r.id,
    sheetId,
    parentId: r.parentId,
    sortOrder: r.sortOrder,
    depth: r.depth,
    cells: r.cells,
    values: values.get(r.id) ?? {},
    commentCount: comments.get(r.id) ?? 0,
    attachmentCount: attachments.get(r.id) ?? 0,
    locked: r.locked,
    updatedAt: r.updatedAt,
  }));
}

/**
 * Values for the rows a cell edit touched, without loading the sheet. Returns null (caller sends every row)
 * when anything beyond the edited rows could have changed: other rows written in the meantime, schedule or
 * automation side effects, cell-level formulas, or an edit that reaches formulas reading other rows.
 */
export async function loadRowsDelta(
  q: Queryable,
  sheetId: string,
  o: { since?: string; editedRowIds: string[]; editedColumnIds: string[] },
): Promise<RowDelta[] | null> {
  if (!o.editedRowIds.length) return [];
  const cols = await loadColumns(q, sheetId);
  const plan = planDeltaColumns(cols, o.editedColumnIds);
  if (!plan.ok) return null;
  const written = o.since
    ? await q.query<Record<string, unknown>>(
        'SELECT id, parent_id, sort_order, cells, locked, updated_at FROM sheet_rows WHERE sheet_id = $1 AND (updated_at >= $2::timestamptz OR id = ANY($3::text[]))',
        [sheetId, o.since, o.editedRowIds],
      )
    : await q.query<Record<string, unknown>>('SELECT id, parent_id, sort_order, cells, locked, updated_at FROM sheet_rows WHERE sheet_id = $1 AND id = ANY($2::text[])', [sheetId, o.editedRowIds]);
  const edited = new Set(o.editedRowIds);
  if (o.since ? written.length !== edited.size || written.some((r) => !edited.has(r.id as string)) : written.length !== edited.size) return null;
  const withFormulas = await q.query(`SELECT 1 FROM sheet_rows WHERE sheet_id = $1 AND cells::text LIKE '%": "=%' LIMIT 1`, [sheetId]);
  if (withFormulas.length) return null;
  const rows = written.map((r) => ({ id: r.id as string, parentId: null, cells: json<Record<string, CellRaw>>(r.cells, {}) }));
  const ev = createEvaluator(cols, rows);
  return written.map((r, i) => {
    const values: Record<string, CellValue> = {};
    for (const id of plan.columnIds) values[id] = ev.value(rows[i].id, id);
    return { id: rows[i].id, cells: rows[i].cells, values, updatedAt: iso(r.updated_at) };
  });
}

export async function loadSummaryFields(q: Queryable, sheetId: string): Promise<SummaryField[]> {
  const rows = await q.query<Record<string, unknown>>('SELECT id, sheet_id, name, type, options, value::text AS value, position FROM summary_fields WHERE sheet_id = $1 ORDER BY position, id', [sheetId]);
  return rows.map((r) => ({
    id: r.id as string,
    sheetId: r.sheet_id as string,
    name: r.name as string,
    type: r.type as SummaryField['type'],
    options: json<ColumnOptions>(r.options, {}),
    value: jsonValue(r.value) as CellRaw,
    position: num(r.position),
  }));
}

export async function loadSheetPayload(q: Queryable, sheet: SheetRecord, role: Role, userType: UserType): Promise<SheetPayload> {
  const columns = await loadColumns(q, sheet.id);
  const rows = await loadRows(q, sheet.id, columns);
  const summaryFields = await loadSummaryFields(q, sheet.id);
  const cfRules = await loadCfRules(q, sheet.id);
  const cellFormats = await loadCellFormats(q, sheet.id);
  return { sheet, role, userType, columns, rows, summaryFields, cfRules, cellFormats };
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;

/**
 * Validate and normalise a value for a column type. Strings starting with "=" are cell formulas
 * (allowed in every non-formula, non-checkbox column) and are syntax-checked against the sheet's columns.
 */
export function normalizeCell(
  col: Pick<Column, 'name' | 'type' | 'options'>,
  value: unknown,
  columnNames: string[],
  opts: { lenientChoices?: boolean } = {},
): CellRaw {
  if (col.type === 'formula') throw badRequest(`"${col.name}" is a formula column and cannot be edited directly.`);
  // Postgres JSON cannot store NUL characters
  if (typeof value === 'string' && value.includes('\u0000')) value = value.replace(/\u0000/g, '');
  if (value === undefined || value === null || value === '') return null;
  if (typeof value === 'string' && value.startsWith('=') && value.length > 1 && col.type !== 'checkbox') {
    const err = validateFormula(value, columnNames);
    if (err) throw badRequest(`Invalid formula in "${col.name}": ${err}`);
    return value;
  }
  switch (col.type) {
    case 'text':
      return String(value);
    case 'number':
    case 'percent': {
      let v: unknown = value;
      if (col.type === 'percent' && typeof v === 'string' && v.trim().endsWith('%')) v = Number(v.trim().slice(0, -1)) / 100;
      const n = typeof v === 'number' ? v : Number(String(v).replace(/[,$\s]/g, ''));
      if (!Number.isFinite(n)) throw badRequest(`"${col.name}" expects a number.`);
      return n;
    }
    case 'date': {
      const s = String(value).slice(0, 10);
      if (!DATE_RE.test(s) || Number.isNaN(Date.parse(s))) throw badRequest(`"${col.name}" expects a date (YYYY-MM-DD).`);
      return s;
    }
    case 'checkbox':
      if (typeof value === 'boolean') return value;
      if (value === 'true' || value === 1) return true;
      if (value === 'false' || value === 0) return false;
      throw badRequest(`"${col.name}" expects true or false.`);
    case 'dropdown': {
      const s = String(value);
      const choices = col.options.choices ?? [];
      if (choices.length === 0) return s;
      const match = choices.find((c) => c.toLowerCase() === s.toLowerCase());
      if (!match && opts.lenientChoices) return typeof value === 'number' ? value : s;
      if (!match) throw badRequest(`"${s}" is not an option for "${col.name}". Options: ${choices.join(', ')}.`);
      return match;
    }
    case 'contact': {
      const s = String(value).trim().toLowerCase();
      if (!EMAIL_RE.test(s)) throw badRequest(`"${col.name}" expects an email address.`);
      return s;
    }
  }
  return null;
}
