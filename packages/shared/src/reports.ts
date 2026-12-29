/**
 * Report model: a saved, cross-sheet query. Columns are defined once on the report and mapped to each
 * source sheet's columns by name (case-insensitive, with optional aliases for schema variants), so
 * filtering, sorting, grouping and conditional formatting all work on report column ids.
 */
import { aggFnsFor, isAggFn, type AggFn, type AggResult } from './aggregate.js';
import { MAX_FILTER_CONDITIONS, parseFilterDefinition, type FilterDefinition, type ParseResult } from './filter.js';
import { parseRuleDefinition } from './formatting/validate.js';
import type { CfRuleDefinition } from './formatting/types.js';
import { MAX_SORT_KEYS, type SortKey } from './sort.js';
import { COLUMN_TYPES, type CellRaw, type CellValue, type Column, type ColumnOptions, type ColumnType, type Role } from './types.js';

export type ReportSource = { type: 'sheet'; id: string } | { type: 'workspace'; id: string };

/** "column" maps by name; "sheet" and "workspace" are computed from where the row lives. */
export type ReportColumnSource = 'column' | 'sheet' | 'workspace';

export interface ReportColumn {
  id: string;
  name: string;
  type: ColumnType;
  options: ColumnOptions;
  source: ReportColumnSource;
  /** Other column names (in source sheets) that map to this column, tried after `name`. */
  aliases: string[];
  width?: number;
}

export interface ReportDefinition {
  sources: ReportSource[];
  columns: ReportColumn[];
  filter: FilterDefinition | null;
  sort: SortKey[];
  group: SortKey[];
  summaries: Record<string, AggFn>;
  cfRules: CfRuleDefinition[];
  /** Max rows returned (default and cap: MAX_REPORT_ROWS). */
  limit?: number;
}

export interface ReportRecord {
  id: string;
  workspaceId: string;
  name: string;
  ownerEmail: string;
  role: Role;
  definition: ReportDefinition;
  createdAt: string;
  updatedAt: string;
}

export interface ReportRow {
  /** Source row id (globally unique). */
  id: string;
  sheetId: string;
  sheetName: string;
  workspaceName: string;
  values: Record<string, CellValue>;
  /** Raw stored cells by report column id (formulas as text), for editing. */
  cells: Record<string, CellRaw>;
  /** The viewer may edit this row's mapped cells in the source sheet. */
  canEdit: boolean;
  /** Report columns that cannot be edited on this row (computed, unmapped or formula columns). */
  readOnly: string[];
  locked: boolean;
}

export interface ReportResult {
  columns: ReportColumn[];
  rows: ReportRow[];
  /** Rows matching before the row cap. */
  totalRows: number;
  truncated: boolean;
  /** Source sheets the viewer can see (never lists sheets they cannot access). */
  sheetCount: number;
  totals: Record<string, AggResult>;
  /** Display names for contact emails that appear in `rows`. */
  contactNames: Record<string, string>;
}

export const MAX_REPORT_ROWS = 10_000;
export const MAX_REPORT_COLUMNS = 400;
export const MAX_REPORT_SOURCES = 500;
export const MAX_REPORT_ALIASES = 10;
export const MAX_REPORT_RULES = 50;
export const MAX_GROUP_KEYS = 2;

export const normName = (s: string): string => s.trim().replace(/\s+/g, ' ').toLowerCase();

/** The sheet column a report column reads from, or null when the sheet has no matching column. */
export function matchSheetColumn(rc: Pick<ReportColumn, 'name' | 'aliases' | 'source'>, sheetColumns: readonly Column[]): Column | null {
  if (rc.source !== 'column') return null;
  for (const candidate of [rc.name, ...rc.aliases]) {
    const n = normName(candidate);
    const hit = sheetColumns.find((c) => normName(c.name) === n);
    if (hit) return hit;
  }
  return null;
}

/** Map every report column to a sheet column (null = this sheet does not have it). */
export function mapReportColumns(columns: readonly ReportColumn[], sheetColumns: readonly Column[]): Record<string, Column | null> {
  const out: Record<string, Column | null> = {};
  for (const rc of columns) out[rc.id] = matchSheetColumn(rc, sheetColumns);
  return out;
}

export interface ColumnSuggestion {
  name: string;
  type: ColumnType;
  options: ColumnOptions;
  /** In how many of the given sheets a column of this name exists. */
  sheets: number;
}

/**
 * Union of column names across sheets (matched case-insensitively), most common first, for the report
 * builder. The type and options are taken from the first sheet that has the column; dropdown choices of
 * later sheets are merged so one report column can show them all.
 */
export function suggestReportColumns(sheets: readonly { columns: readonly Pick<Column, 'name' | 'type' | 'options'>[] }[]): ColumnSuggestion[] {
  const map = new Map<string, ColumnSuggestion>();
  for (const s of sheets) {
    const seen = new Set<string>();
    for (const c of s.columns) {
      const key = normName(c.name);
      if (seen.has(key)) continue;
      seen.add(key);
      const cur = map.get(key);
      if (!cur) {
        map.set(key, { name: c.name, type: c.type, options: { ...c.options, ...(c.options.choices ? { choices: [...c.options.choices] } : {}) }, sheets: 1 });
        continue;
      }
      cur.sheets++;
      if (cur.type === c.type && c.options.choices) {
        const merged = new Set([...(cur.options.choices ?? []), ...c.options.choices]);
        cur.options = { ...cur.options, choices: [...merged] };
      }
    }
  }
  return [...map.values()].sort((a, b) => b.sheets - a.sheets || a.name.localeCompare(b.name));
}

export const emptyReportDefinition = (): ReportDefinition => ({ sources: [], columns: [], filter: null, sort: [], group: [], summaries: {}, cfRules: [] });

/* ------------------------------- validation ------------------------------ */

const fail = <T>(error: string): ParseResult<T> => ({ ok: false, error });
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const ID_RE = /^[\w-]{1,64}$/;

function parseSortKeys(input: unknown, name: string, max: number, known: ReadonlySet<string>): ParseResult<SortKey[]> {
  if (input === undefined || input === null) return { ok: true, value: [] };
  if (!Array.isArray(input)) return fail(`${name} must be a list.`);
  if (input.length > max) return fail(`${name} can have at most ${max} entries.`);
  const out: SortKey[] = [];
  for (const k of input) {
    if (!isObj(k) || typeof k.columnId !== 'string') return fail(`${name} entries need a columnId.`);
    if (!known.has(k.columnId)) return fail(`${name} refers to an unknown column.`);
    if (k.direction !== undefined && k.direction !== 'asc' && k.direction !== 'desc') return fail(`${name} direction must be "asc" or "desc".`);
    out.push({ columnId: k.columnId, direction: k.direction === 'desc' ? 'desc' : 'asc' });
  }
  return { ok: true, value: out };
}

export function parseReportColumn(raw: unknown): ParseResult<ReportColumn> {
  if (!isObj(raw)) return fail('Each column must be an object.');
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) return fail('Each report column needs an id (letters, digits, - or _).');
  if (typeof raw.name !== 'string' || !raw.name.trim() || raw.name.length > 200) return fail('Each report column needs a name (max 200 characters).');
  const source = (raw.source ?? 'column') as ReportColumnSource;
  if (source !== 'column' && source !== 'sheet' && source !== 'workspace') return fail('Unknown column source.');
  let type: ColumnType = 'text';
  if (source === 'column') {
    if (typeof raw.type !== 'string' || !(COLUMN_TYPES as string[]).includes(raw.type)) return fail(`Column "${raw.name}" has an unknown type.`);
    type = raw.type as ColumnType;
  }
  const options: ColumnOptions = {};
  if (isObj(raw.options)) {
    if (Array.isArray(raw.options.choices)) options.choices = raw.options.choices.filter((c): c is string => typeof c === 'string').slice(0, 500);
    if (['text', 'number', 'percent', 'date', 'currency'].includes(raw.options.format as string)) options.format = raw.options.format as ColumnOptions['format'];
    if (raw.options.currency === true) options.currency = true;
    if (raw.options.noSeparators === true) options.noSeparators = true;
  }
  let aliases: string[] = [];
  if (raw.aliases !== undefined) {
    if (!Array.isArray(raw.aliases) || raw.aliases.length > MAX_REPORT_ALIASES || raw.aliases.some((a) => typeof a !== 'string' || a.length > 200)) {
      return fail(`Aliases must be a list of at most ${MAX_REPORT_ALIASES} names.`);
    }
    aliases = (raw.aliases as string[]).map((a) => a.trim()).filter(Boolean);
  }
  const col: ReportColumn = { id: raw.id, name: raw.name.trim(), type, options, source, aliases };
  if (typeof raw.width === 'number' && raw.width >= 40 && raw.width <= 1000) col.width = Math.round(raw.width);
  return { ok: true, value: col };
}

/** Validate untrusted input and return a normalised definition. Source ids are checked by the API. */
export function parseReportDefinition(input: unknown): ParseResult<ReportDefinition> {
  if (!isObj(input)) return fail('Report definition must be an object.');
  if (!Array.isArray(input.sources) || input.sources.length === 0) return fail('Choose at least one source sheet or workspace.');
  if (input.sources.length > MAX_REPORT_SOURCES) return fail(`A report can have at most ${MAX_REPORT_SOURCES} sources.`);
  const sources: ReportSource[] = [];
  for (const s of input.sources) {
    if (!isObj(s) || (s.type !== 'sheet' && s.type !== 'workspace') || typeof s.id !== 'string' || !s.id || s.id.length > 100) return fail('Each source needs a type (sheet or workspace) and an id.');
    if (!sources.some((x) => x.type === s.type && x.id === s.id)) sources.push({ type: s.type, id: s.id });
  }
  if (!Array.isArray(input.columns) || input.columns.length === 0) return fail('Choose at least one column.');
  if (input.columns.length > MAX_REPORT_COLUMNS) return fail(`A report can have at most ${MAX_REPORT_COLUMNS} columns.`);
  const columns: ReportColumn[] = [];
  for (const raw of input.columns) {
    const c = parseReportColumn(raw);
    if (!c.ok) return c;
    if (columns.some((x) => x.id === c.value.id)) return fail('Report column ids must be unique.');
    if (columns.some((x) => normName(x.name) === normName(c.value.name))) return fail(`Duplicate column name "${c.value.name}".`);
    columns.push(c.value);
  }
  const known = new Set(columns.map((c) => c.id));

  let filter: FilterDefinition | null = null;
  if (input.filter !== undefined && input.filter !== null) {
    const f = parseFilterDefinition(input.filter);
    if (!f.ok) return f;
    if (f.value.conditions.length > MAX_FILTER_CONDITIONS) return fail('Too many filter conditions.');
    const columnIds: string[] = [];
    const collect = (items: typeof f.value.conditions) => {
      for (const item of items) {
        if ('conditions' in item) collect(item.conditions);
        else columnIds.push(item.columnId);
      }
    };
    collect(f.value.conditions);
    if (columnIds.some((id) => !known.has(id))) return fail('The filter refers to an unknown column.');
    filter = { ...f.value, showParents: false };
  }
  const sort = parseSortKeys(input.sort, 'sort', MAX_SORT_KEYS, known);
  if (!sort.ok) return sort;
  const group = parseSortKeys(input.group, 'group', MAX_GROUP_KEYS, known);
  if (!group.ok) return group;

  const summaries: Record<string, AggFn> = {};
  if (input.summaries !== undefined && input.summaries !== null) {
    if (!isObj(input.summaries)) return fail('summaries must be an object.');
    for (const [id, fn] of Object.entries(input.summaries)) {
      const col = columns.find((c) => c.id === id);
      if (!col) return fail('summaries refers to an unknown column.');
      if (!isAggFn(fn) || !aggFnsFor(col).includes(fn)) return fail(`"${String(fn)}" cannot summarize "${col.name}".`);
      summaries[id] = fn;
    }
  }

  const cfRules: CfRuleDefinition[] = [];
  if (input.cfRules !== undefined && input.cfRules !== null) {
    if (!Array.isArray(input.cfRules) || input.cfRules.length > MAX_REPORT_RULES) return fail(`A report can have at most ${MAX_REPORT_RULES} formatting rules.`);
    for (const r of input.cfRules) {
      const p = parseRuleDefinition(r, known);
      if (!p.ok) return fail(p.error);
      cfRules.push(p.value);
    }
  }

  const def: ReportDefinition = { sources, columns, filter, sort: sort.value, group: group.value, summaries, cfRules };
  if (input.limit !== undefined && input.limit !== null) {
    if (typeof input.limit !== 'number' || !Number.isInteger(input.limit) || input.limit < 1) return fail('limit must be a positive whole number.');
    def.limit = Math.min(input.limit, MAX_REPORT_ROWS);
  }
  return { ok: true, value: def };
}

/* --------------------------------- export -------------------------------- */

/** Cells starting with these are spreadsheet formulas when opened in Excel; neutralise them. */
const FORMULA_START = /^[=+\-@\t\r]/;

export function csvCell(v: CellValue | undefined): string {
  if (v === null || v === undefined) return '';
  let s = typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v);
  if (typeof v === 'string' && FORMULA_START.test(s)) s = `'${s}`;
  return /[",\r\n]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s;
}

export function reportToCsv(header: readonly string[], rows: readonly (readonly (CellValue | undefined)[])[]): string {
  const head = header.map((h) => csvCell(h)).join(',');
  return [head, ...rows.map((r) => r.map(csvCell).join(','))].join('\r\n') + '\r\n';
}
