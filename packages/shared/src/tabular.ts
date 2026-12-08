/**
 * Pure helpers shared by spreadsheet import and export: header-row detection, per-column type
 * inference, lenient value coercion, outline levels -> parent rows, and Excel formula translation.
 */
import { parseFormula, type Node } from './formula/parser.js';
import { joinMulti, splitMulti } from './multi.js';
import type { CellRaw, Column, ColumnOptions, ColumnType } from './types.js';

export type ImportCell = string | number | boolean | null;

/** Types an imported column can take (formula columns cannot be filled from a file). */
export type ImportColumnType = Exclude<ColumnType, 'formula'>;

export const MAX_IMPORT_ROWS = 50_000;
export const MAX_IMPORT_COLUMNS = 200;
export const MAX_IMPORT_CELLS = 2_000_000;
export const MAX_DROPDOWN_CHOICES = 50;

const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;

export const isBlankCell = (v: ImportCell | undefined): boolean => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');

/* ------------------------------ dates ------------------------------ */

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

export type DateOrder = 'mdy' | 'dmy';

function validYmd(y: number, m: number, d: number): string | null {
  if (m < 1 || m > 12 || d < 1 || d > 31 || y < 1000 || y > 9999) return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

const fullYear = (y: string) => (y.length === 2 ? (Number(y) < 70 ? 2000 : 1900) + Number(y) : Number(y));

/** Parse a date written as text into YYYY-MM-DD, or null. Time-of-day is dropped. */
export function parseImportDate(input: string, order: DateOrder = 'mdy'): string | null {
  const s = input.trim();
  let m = /^(\d{4})[-/.](\d{1,2})[-/.](\d{1,2})(?:[T ].*)?$/.exec(s);
  if (m) return validYmd(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(s);
  if (m) {
    const [a, b] = [Number(m[1]), Number(m[2])];
    return order === 'mdy' ? validYmd(fullYear(m[3]!), a, b) : validYmd(fullYear(m[3]!), b, a);
  }
  m = /^(\d{1,2})[ -]([A-Za-z]{3,9})\.?,?[ -](\d{2}|\d{4})$/.exec(s);
  if (m) {
    const mi = MONTHS.indexOf(m[2]!.slice(0, 3).toLowerCase());
    return mi < 0 ? null : validYmd(fullYear(m[3]!), mi + 1, Number(m[1]));
  }
  m = /^([A-Za-z]{3,9})\.? (\d{1,2}),? (\d{4})$/.exec(s);
  if (m) {
    const mi = MONTHS.indexOf(m[1]!.slice(0, 3).toLowerCase());
    return mi < 0 ? null : validYmd(Number(m[3]), mi + 1, Number(m[2]));
  }
  return null;
}

/** Day-first if any slash date has a first part above 12; otherwise month-first. */
export function detectDateOrder(values: readonly ImportCell[]): DateOrder {
  let dmy = false;
  let mdy = false;
  for (const v of values) {
    if (typeof v !== 'string') continue;
    const m = /^(\d{1,2})[-/.](\d{1,2})[-/.](\d{2}|\d{4})$/.exec(v.trim());
    if (!m) continue;
    if (Number(m[1]) > 12) dmy = true;
    if (Number(m[2]) > 12) mdy = true;
  }
  return dmy && !mdy ? 'dmy' : 'mdy';
}

/* ----------------------------- numbers ----------------------------- */

/** Parse "1,234.5", "$12", "(3)", "-0.5" into a number; null for anything else (ids with leading zeros stay text). */
export function parseNumberText(input: string): number | null {
  let s = input.trim();
  if (!s) return null;
  let negative = false;
  if (/^\(.*\)$/.test(s)) {
    negative = true;
    s = s.slice(1, -1).trim();
  }
  s = s.replace(/^([-+]?)\s*[$€£]\s*/, '$1');
  if (/^[-+]?\d{1,3}(,\d{3})+(\.\d+)?$/.test(s)) s = s.replace(/,/g, '');
  if (!/^[-+]?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?$/.test(s)) return null;
  if (/^[-+]?0\d/.test(s)) return null;
  if (s.replace(/\D/g, '').length > 15) return null;
  const n = Number(s);
  if (!Number.isFinite(n)) return null;
  return negative ? -n : n;
}

/** "12.5%" -> 0.125. */
export function parsePercentText(input: string): number | null {
  const m = /^\s*(-?(?:\d+\.?\d*|\.\d+))\s*%\s*$/.exec(input);
  return m ? Number(m[1]) / 100 : null;
}

const TRUE_WORDS = new Set(['true', 'yes', 'y', 'checked', 'x', '✓', '✔']);
const FALSE_WORDS = new Set(['false', 'no', 'n', 'unchecked']);

export function parseBooleanText(input: string): boolean | null {
  const s = input.trim().toLowerCase();
  if (TRUE_WORDS.has(s)) return true;
  if (FALSE_WORDS.has(s)) return false;
  return null;
}

export function extractEmail(input: string): string | null {
  const t = input.trim();
  const angle = /<([^<>\s]+@[^<>\s]+)>\s*$/.exec(t);
  const candidate = (angle ? angle[1]! : t).toLowerCase();
  return EMAIL.test(candidate) ? candidate : null;
}

/* ------------------------- header detection ------------------------- */

const nonBlank = (row: readonly ImportCell[]) => row.filter((c) => !isBlankCell(c)).length;

function looksLikeLabel(v: ImportCell): boolean {
  if (typeof v !== 'string') return false;
  const s = v.trim();
  if (!s) return true;
  return parseNumberText(s) === null && parseImportDate(s) === null && parsePercentText(s) === null && parseBooleanText(s) === null;
}

/**
 * 1-based index of the header row, or 0 when the data has no recognisable header. Skips blank rows and
 * title rows (a single cell above a wider table); the header must be all text labels, mostly filled.
 */
export function detectHeaderRow(rows: readonly (readonly ImportCell[])[], scan = 30): number {
  const limit = Math.min(rows.length, scan);
  for (let r = 0; r < limit; r++) {
    const row = rows[r]!;
    const filled = nonBlank(row);
    if (filled === 0) continue;
    if (!row.every(looksLikeLabel)) return 0;
    const below = rows.slice(r + 1, r + 11);
    const width = Math.max(filled, ...below.map(nonBlank));
    if (below.length === 0) return width > 1 ? r + 1 : 0;
    if (filled < Math.max(1, Math.ceil(width * 0.6)) || (width > 1 && filled === 1)) continue;
    return r + 1;
  }
  return 0;
}

/** Unique, trimmed column names; blanks become "Column N"; brackets are removed (they break formulas). */
export function normalizeHeaderNames(header: readonly ImportCell[], width: number): string[] {
  const used = new Set<string>();
  const out: string[] = [];
  for (let i = 0; i < width; i++) {
    const raw = header[i];
    let name = isBlankCell(raw) ? `Column ${i + 1}` : String(raw).replace(/[[\]]/g, '').replace(/\s+/g, ' ').trim().slice(0, 100);
    if (!name) name = `Column ${i + 1}`;
    let candidate = name;
    for (let n = 2; used.has(candidate.toLowerCase()); n++) candidate = `${name.slice(0, 94)} (${n})`;
    used.add(candidate.toLowerCase());
    out.push(candidate);
  }
  return out;
}

/* --------------------------- type inference --------------------------- */

export interface InferredType {
  type: ImportColumnType;
  options: ColumnOptions;
}

/** Columns named like identifiers (Project Number, Doc ID, Job No.) look wrong with thousands separators. */
export function defaultNoSeparators(name: string): boolean {
  const n = name.trim();
  return /number\s*$/i.test(n) || /(^|[^a-z])(id|no|num)\.?\s*$/i.test(n) || /[a-z]ID\s*$/.test(n) || /#\s*$/.test(n);
}

const isCurrencyFormat = (fmt?: string | null) => !!fmt && /[$€£]/.test(fmt);
const isPercentFormat = (fmt?: string | null) => !!fmt && fmt.includes('%');

/** Pick the narrowest type every non-blank value fits. `format` is the column's dominant Excel number format. */
export function inferColumnType(values: readonly ImportCell[], format?: string | null): InferredType {
  const data = values.filter((v) => !isBlankCell(v));
  if (data.length === 0) return { type: 'text', options: {} };
  if (data.every((v) => typeof v === 'boolean' || (typeof v === 'string' && parseBooleanText(v) !== null && !/^(x|y|n)$/i.test(v.trim())))) {
    return { type: 'checkbox', options: {} };
  }
  const order = detectDateOrder(data);
  if (data.every((v) => typeof v === 'string' && parseImportDate(v, order) !== null)) return { type: 'date', options: {} };
  if (data.every((v) => typeof v === 'string' && parsePercentText(v) !== null)) return { type: 'percent', options: {} };
  const numeric = data.every((v) => typeof v === 'number' || (typeof v === 'string' && parseNumberText(v) !== null));
  if (numeric) {
    if (isPercentFormat(format)) return { type: 'percent', options: {} };
    const currency = isCurrencyFormat(format) || data.some((v) => typeof v === 'string' && /[$€£]/.test(v));
    return { type: 'number', options: currency ? { currency: true } : {} };
  }
  if (data.every((v) => typeof v === 'string' && extractEmail(v) !== null)) return { type: 'contact', options: {} };
  const texts = data.map((v) => String(v).trim());
  const distinct = [...new Set(texts)];
  const byLower = new Set(texts.map((t) => t.toLowerCase()));
  if (data.length >= 8 && byLower.size >= 2 && byLower.size <= 10 && byLower.size <= data.length / 3 && distinct.every((t) => t.length <= 40)) {
    const seen = new Map<string, string>();
    for (const t of texts) if (!seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
    return { type: 'dropdown', options: { choices: [...seen.values()].sort((a, b) => a.localeCompare(b)) } };
  }
  return { type: 'text', options: {} };
}

/** Distinct values (first-seen casing), for turning a text column into a dropdown. */
export function distinctChoices(values: readonly ImportCell[], max = MAX_DROPDOWN_CHOICES): string[] {
  const seen = new Map<string, string>();
  for (const v of values) {
    if (isBlankCell(v)) continue;
    const t = String(v).trim();
    if (!seen.has(t.toLowerCase())) seen.set(t.toLowerCase(), t);
    if (seen.size > max) break;
  }
  return [...seen.values()].slice(0, max).sort((a, b) => a.localeCompare(b));
}

/** Whether percent-column numbers are fractions (0.25) or whole percents (25). */
export function percentScale(values: readonly ImportCell[], format?: string | null): 'fraction' | 'whole' {
  if (isPercentFormat(format)) return 'fraction';
  const nums = values.filter((v): v is number => typeof v === 'number');
  return nums.some((n) => Math.abs(n) > 1) ? 'whole' : 'fraction';
}

/* ------------------------------ coercion ------------------------------ */

export interface CoerceContext {
  dateOrder?: DateOrder;
  percentScale?: 'fraction' | 'whole';
  choices?: readonly string[];
  /** Dropdown/contact column that holds several values. */
  multi?: boolean;
  /** False lets a dropdown take values outside its list. */
  restrict?: boolean;
}

export type Coerced = { ok: true; value: CellRaw } | { ok: false; error: string };

const ok = (value: CellRaw): Coerced => ({ ok: true, value });
const fail = (error: string): Coerced => ({ ok: false, error });

/** Convert a raw file value for a column of `type`. Blank -> null. Never throws. */
export function coerceImportValue(type: ColumnType, raw: ImportCell | undefined, ctx: CoerceContext = {}): Coerced {
  if (isBlankCell(raw)) return ok(null);
  const v = raw as string | number | boolean;
  const str = String(v).trim();
  switch (type) {
    case 'text':
      // Undo the apostrophe our CSV export adds to stop spreadsheet apps evaluating text as a formula.
      return ok(typeof v === 'string' && /^'[=+\-@]/.test(v) ? v.slice(1) : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : String(v));
    case 'number': {
      if (typeof v === 'number') return ok(v);
      const n = parseNumberText(str);
      return n === null ? fail('is not a number') : ok(n);
    }
    case 'percent': {
      if (typeof v === 'number') return ok(ctx.percentScale === 'whole' ? v / 100 : v);
      const p = parsePercentText(str);
      if (p !== null) return ok(p);
      const n = parseNumberText(str);
      return n === null ? fail('is not a percentage') : ok(ctx.percentScale === 'whole' ? n / 100 : n);
    }
    case 'date': {
      const d = typeof v === 'string' ? parseImportDate(str, ctx.dateOrder ?? 'mdy') : null;
      return d ? ok(d) : fail('is not a date');
    }
    case 'checkbox': {
      if (typeof v === 'boolean') return ok(v);
      if (v === 1 || str === '1') return ok(true);
      if (v === 0 || str === '0') return ok(false);
      const b = parseBooleanText(str);
      return b === null ? fail('is not a checkbox value (true/false)') : ok(b);
    }
    case 'dropdown': {
      const choices = ctx.choices ?? [];
      const free = choices.length === 0 || ctx.restrict === false;
      const notOne = () => fail(`is not one of the options (${choices.slice(0, 5).join(', ')}${choices.length > 5 ? ', …' : ''})`);
      if (ctx.multi) {
        const items = splitMulti(str);
        if (!items.length) return ok(null);
        if (free) return ok(joinMulti(items));
        const hits = items.map((i) => choices.find((c) => c.toLowerCase() === i.toLowerCase()));
        return hits.every((h): h is string => h !== undefined) ? ok(joinMulti(hits)) : notOne();
      }
      if (free) return ok(str);
      const hit = choices.find((c) => c.toLowerCase() === str.toLowerCase());
      return hit ? ok(hit) : notOne();
    }
    case 'contact': {
      if (ctx.multi) {
        const emails = [...new Set((str.match(/[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+/g) ?? []).map((e) => e.toLowerCase()))];
        return emails.length ? ok(joinMulti(emails)) : fail('has no email address');
      }
      const e = extractEmail(str);
      return e ? ok(e) : fail('is not an email address');
    }
    case 'formula':
      return fail('is a formula column and cannot be imported into');
    case 'autoNumber':
    case 'createdBy':
    case 'createdAt':
    case 'modifiedBy':
    case 'modifiedAt':
      return fail('is a system column and cannot be imported into');
  }
}

/* --------------------------- outline levels --------------------------- */

/**
 * Turn per-row outline levels into parent indexes (-1 = top level). A level can be at most one deeper
 * than the previous row, so a file that jumps from 0 to 3 still yields a valid tree.
 */
export function levelsToParents(levels: readonly number[]): { parents: number[]; depths: number[] } {
  const parents: number[] = [];
  const depths: number[] = [];
  const stack: number[] = [];
  for (let i = 0; i < levels.length; i++) {
    const level = Math.max(0, Math.min(Math.floor(levels[i] ?? 0), stack.length));
    stack.length = level;
    parents.push(level === 0 ? -1 : stack[level - 1]!);
    depths.push(level);
    stack.push(i);
  }
  return { parents, depths };
}

/** Leading whitespace of a CSV cell as an outline level (two spaces or one tab per level). */
export function leadingIndentLevel(v: ImportCell | undefined): number {
  if (typeof v !== 'string') return 0;
  const m = /^[ \t]*/.exec(v)![0];
  return Math.floor((m.replace(/\t/g, '  ').length) / 2);
}

/* ------------------------------ export ------------------------------ */

/** Excel number format for a column, or undefined for General. */
export function excelNumberFormat(col: Pick<Column, 'type' | 'options'>): string | undefined {
  const t = col.type === 'formula' ? col.options.format : col.type;
  if (t === 'date') return 'yyyy-mm-dd';
  if (t === 'percent') return '0.0%';
  if (t === 'currency' || (t === 'number' && col.options.currency)) return col.options.noSeparators ? '"$"0.00' : '"$"#,##0.00';
  return undefined;
}

export const MAX_EXCEL_INDENT = 15;
export const MAX_EXCEL_OUTLINE = 7;

/** Column letters: 0 -> A, 26 -> AA. */
export function excelColumnLetter(index: number): string {
  let s = '';
  for (let n = index + 1; n > 0; n = Math.floor((n - 1) / 26)) s = String.fromCharCode(65 + ((n - 1) % 26)) + s;
  return s;
}

const EXCEL_FUNCTIONS: Record<string, string> = {
  IF: 'IF', IFERROR: 'IFERROR', ISERROR: 'ISERROR', SUM: 'SUM', AVG: 'AVERAGE', AVERAGE: 'AVERAGE', MIN: 'MIN', MAX: 'MAX', COUNT: 'COUNT',
  AND: 'AND', OR: 'OR', NOT: 'NOT', ISBLANK: 'ISBLANK', ROUND: 'ROUND', ABS: 'ABS', INT: 'INT', TODAY: 'TODAY', LEN: 'LEN', UPPER: 'UPPER',
  LOWER: 'LOWER', DATE: 'DATE',
};

/**
 * Translate a GridWorks formula into Excel syntax for the given sheet row (same-row column references
 * only). Returns null when it uses anything Excel can't express (e.g. CHILDREN, NETDAYS, unknown columns).
 */
export function toExcelFormula(formula: string, letters: ReadonlyMap<string, string>, excelRow: number): string | null {
  let ast: Node;
  try {
    ast = parseFormula(formula.startsWith('=') ? formula.slice(1) : formula);
  } catch {
    return null;
  }
  const emit = (n: Node): string => {
    switch (n.k) {
      case 'num':
        return String(n.v);
      case 'str':
        return `"${n.v.replace(/"/g, '""')}"`;
      case 'bool':
        return n.v ? 'TRUE' : 'FALSE';
      case 'ref': {
        const letter = letters.get(n.name.toLowerCase());
        if (!letter) throw new Error('unknown column');
        return `${letter}${excelRow}`;
      }
      case 'unary':
        return `${n.op}(${emit(n.e)})`;
      case 'bin':
        return `(${emit(n.l)}${n.op}${emit(n.r)})`;
      case 'call': {
        const fn = EXCEL_FUNCTIONS[n.name.toUpperCase()];
        if (!fn) throw new Error('unsupported function');
        return `${fn}(${n.args.map(emit).join(',')})`;
      }
      default:
        throw new Error('unsupported expression');
    }
  };
  try {
    return emit(ast);
  } catch {
    return null;
  }
}
