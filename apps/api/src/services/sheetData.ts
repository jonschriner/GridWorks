import {
  createEvaluator,
  MAX_MULTI_ITEMS,
  formatAutoNumber,
  isSystemType,
  joinMulti,
  orderTree,
  planDeltaColumns,
  splitMulti,
  validateFormula,
  type CellLinks,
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
  createdBy: string;
  createdAt: string;
  updatedBy: string | null;
  /** Position in the sheet's insertion order; drives auto-number columns. */
  seq: number;
}

export const ROW_COLUMNS = 'id, parent_id, sort_order, cells, locked, created_by, created_at, updated_by, updated_at, seq';

export function mapRawRow(r: Record<string, unknown>): RawRow {
  return {
    id: r.id as string,
    parentId: (r.parent_id as string | null) ?? null,
    sortOrder: num(r.sort_order),
    cells: json<Record<string, CellRaw>>(r.cells, {}),
    locked: bool(r.locked),
    updatedAt: iso(r.updated_at),
    createdBy: r.created_by as string,
    createdAt: iso(r.created_at),
    updatedBy: (r.updated_by as string | null) ?? null,
    seq: num(r.seq),
  };
}

/** The row's cells plus the values of its system columns (who, when, which number). Never write the result back. */
export function withSystemValues<R extends Pick<RawRow, 'cells' | 'createdBy' | 'createdAt' | 'updatedBy' | 'updatedAt' | 'seq'>>(cols: readonly Column[], r: R): Record<string, CellRaw> {
  const system = cols.filter((c) => isSystemType(c.type));
  if (!system.length) return r.cells;
  const cells = { ...r.cells };
  for (const c of system) {
    switch (c.type) {
      case 'autoNumber':
        cells[c.id] = formatAutoNumber(c.options.autoNumber, r.seq);
        break;
      case 'createdBy':
        cells[c.id] = r.createdBy;
        break;
      case 'createdAt':
        cells[c.id] = r.createdAt;
        break;
      case 'modifiedBy':
        cells[c.id] = r.updatedBy ?? r.createdBy;
        break;
      case 'modifiedAt':
        cells[c.id] = r.updatedAt;
        break;
    }
  }
  return cells;
}

/** Rows ready for formula evaluation: system columns filled in. */
export const withSystemCells = <R extends Pick<RawRow, 'cells' | 'createdBy' | 'createdAt' | 'updatedBy' | 'updatedAt' | 'seq'>>(cols: readonly Column[], rows: R[]): R[] =>
  cols.some((c) => isSystemType(c.type)) ? rows.map((r) => ({ ...r, cells: withSystemValues(cols, r) })) : rows;

export async function loadRawRows(q: Queryable, sheetId: string): Promise<RawRow[]> {
  const rows = await q.query<Record<string, unknown>>(`SELECT ${ROW_COLUMNS} FROM sheet_rows WHERE sheet_id = $1`, [sheetId]);
  return rows.map(mapRawRow);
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
  const values = await computeWithXRefs(q, sheetId, cols, withSystemCells(cols, ordered));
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
  // Modified By/Date change with every edit. Formulas may read them, so those sheets take the full refresh.
  const modified = cols.filter((c) => c.type === 'modifiedAt' || c.type === 'modifiedBy').map((c) => c.id);
  if (modified.length && cols.some((c) => c.type === 'formula')) return null;
  const written = o.since
    ? await q.query<Record<string, unknown>>(
        `SELECT ${ROW_COLUMNS} FROM sheet_rows WHERE sheet_id = $1 AND (updated_at >= $2::timestamptz OR id = ANY($3::text[]))`,
        [sheetId, o.since, o.editedRowIds],
      )
    : await q.query<Record<string, unknown>>(`SELECT ${ROW_COLUMNS} FROM sheet_rows WHERE sheet_id = $1 AND id = ANY($2::text[])`, [sheetId, o.editedRowIds]);
  const edited = new Set(o.editedRowIds);
  if (o.since ? written.length !== edited.size || written.some((r) => !edited.has(r.id as string)) : written.length !== edited.size) return null;
  const withFormulas = await q.query(`SELECT 1 FROM sheet_rows WHERE sheet_id = $1 AND cells::text LIKE '%": "=%' LIMIT 1`, [sheetId]);
  if (withFormulas.length) return null;
  const raw = written.map(mapRawRow);
  const rows = raw.map((r) => ({ id: r.id, parentId: null, cells: withSystemValues(cols, r) }));
  const ev = createEvaluator(cols, rows, { summary: await loadSummaryFields(q, sheetId) });
  return raw.map((r, i) => {
    const values: Record<string, CellValue> = {};
    for (const id of new Set([...plan.columnIds, ...modified])) values[id] = ev.value(rows[i].id, id);
    return { id: r.id, cells: r.cells, values, updatedAt: r.updatedAt };
  });
}

/** One result row per sheet row: a result set with a row per linked cell can exhaust PGlite's memory on big sheets. */
export async function loadCellLinks(q: Queryable, sheetId: string): Promise<CellLinks> {
  const rows = await q.query<{ row_id: string; links: unknown }>('SELECT row_id, jsonb_object_agg(column_id, url) AS links FROM cell_links WHERE sheet_id = $1 GROUP BY row_id', [sheetId]);
  const out: CellLinks = {};
  for (const r of rows) out[r.row_id] = json<Record<string, string>>(r.links, {});
  return out;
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
  const cellLinks = await loadCellLinks(q, sheet.id);
  return { sheet, role, userType, columns, rows, summaryFields, cfRules, cellFormats, cellLinks };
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
  if (isSystemType(col.type)) throw badRequest(`"${col.name}" is a system column and cannot be edited.`);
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
      const choices = col.options.choices ?? [];
      const free = choices.length === 0 || col.options.restrict === false;
      const notOption = (v: string) => badRequest(`"${v}" is not an option for "${col.name}". Options: ${choices.join(', ')}.`);
      if (col.options.multi) {
        const items = splitMulti(value);
        if (!items.length) return null;
        if (items.length > MAX_MULTI_ITEMS) throw badRequest(`"${col.name}" can hold at most ${MAX_MULTI_ITEMS} values.`);
        if (choices.length === 0) return joinMulti(items);
        return joinMulti(
          items.map((item) => {
            const hit = choices.find((c) => c.toLowerCase() === item.toLowerCase());
            if (hit) return hit;
            if (free || opts.lenientChoices) return item;
            throw notOption(item);
          }),
        );
      }
      const s = String(value);
      if (choices.length === 0) return s;
      const match = choices.find((c) => c.toLowerCase() === s.toLowerCase());
      if (match) return match;
      if (free || opts.lenientChoices) return typeof value === 'number' ? value : s;
      throw notOption(s);
    }
    case 'contact': {
      const allowed = col.options.restrict !== false && col.options.contactChoices?.length ? new Set(col.options.contactChoices.map((e) => e.toLowerCase())) : null;
      const check = (email: string) => {
        if (!EMAIL_RE.test(email)) throw badRequest(`"${col.name}" expects ${col.options.multi ? 'email addresses separated by commas' : 'an email address'}.`);
        if (allowed && !allowed.has(email) && !opts.lenientChoices) throw badRequest(`${email} is not in the contact list for "${col.name}".`);
        return email;
      };
      if (col.options.multi) {
        const emails = [...new Set(String(value).split(/[,;\n]+/).map((t) => (/<([^>]+)>/.exec(t)?.[1] ?? t).trim().toLowerCase()).filter(Boolean))];
        if (!emails.length) return null;
        if (emails.length > MAX_MULTI_ITEMS) throw badRequest(`"${col.name}" can hold at most ${MAX_MULTI_ITEMS} people.`);
        return joinMulti(emails.map(check));
      }
      return check(String(value).trim().toLowerCase());
    }
  }
  return null;
}
