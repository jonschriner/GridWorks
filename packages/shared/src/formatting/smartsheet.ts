import type { ColumnType } from '../types.js';
import { isEmptyStyle, sanitizeStyle } from './style.js';
import type { CellStyle, CfCondition, CfGroup, CfOperator, CfRuleDefinition, CfScope, CfUnit } from './types.js';

/*
 * Converter from Smartsheet's conditional-format rule text (as captured from its UI) and format
 * descriptors into GridWorks' typed model.
 *
 * Rule grammar, as observed in real captures:
 *   rule      := "If " condition (" and " condition)* " then apply this format to " target
 *   condition := column operator
 *   operator  := "is" values | "is not" values | "contains" values | "does not contain" values
 *              | "is blank" | "is not blank" | "is today" | "is in the past" | "is in the future"
 *              | "is in the last N days" | "is in the next N days"
 *   values    := value (" or " value)*        value := 'quoted text' | bare token (number, Checked, Starred…)
 *   target    := "the entire row" | "the <column> column" | "the columns: a, b, c"
 * "and" joins conditions (all must hold); "or" only ever joins the values of one condition.
 */

export interface ConvertColumn {
  id: string;
  name: string;
  type: ColumnType;
}

export type ConvertFailureCode = 'unparsed' | 'unknown-column' | 'unsupported' | 'bad-value' | 'empty-style' | 'bad-style' | 'truncated';

export type ConvertResult = { ok: true; rule: CfRuleDefinition } | { ok: false; code: ConvertFailureCode; message: string };

const fail = (code: ConvertFailureCode, message: string): { ok: false; code: ConvertFailureCode; message: string } => ({ ok: false, code, message });

const THEN = ' then apply this format to ';
const CHECKED = new Set(['checked', 'starred', 'flagged']);
const UNCHECKED = new Set(['unchecked', 'unstarred', 'unflagged']);

interface Value {
  text: string;
  quoted: boolean;
}

interface Parsed<T> {
  value: T;
  end: number;
}

const isBoundary = (s: string, i: number) => i >= s.length || s.startsWith(' or ', i) || s.startsWith(' and ', i);

/** One value starting at `pos`. Quoted values end at the first closing quote that is followed by a boundary. */
function readValue(s: string, pos: number): Parsed<Value> | null {
  if (s[pos] === "'") {
    for (let i = pos + 1; i < s.length; i++) {
      if (s[i] === "'" && isBoundary(s, i + 1)) return { value: { text: s.slice(pos + 1, i), quoted: true }, end: i + 1 };
    }
    return null;
  }
  let i = pos;
  while (i < s.length && !s.startsWith(' or ', i) && !s.startsWith(' and ', i)) i++;
  return i > pos ? { value: { text: s.slice(pos, i), quoted: false }, end: i } : null;
}

function readValues(s: string, pos: number): Parsed<Value[]> | null {
  const values: Value[] = [];
  let p = pos;
  for (;;) {
    const v = readValue(s, p);
    if (!v) return null;
    values.push(v.value);
    p = v.end;
    if (!s.startsWith(' or ', p)) break;
    p += 4;
  }
  return { value: values, end: p };
}

interface RawCondition {
  columnName: string;
  op: string;
  values: Value[];
  amount?: number;
  unit?: CfUnit;
}

const FIXED_OPERATORS: [string, string][] = [
  ['is not blank', 'notBlank'],
  ['is blank', 'blank'],
  ['is a date', 'isDate'],
  ['is today', 'today'],
  ['is yesterday', 'yesterday'],
  ['is tomorrow', 'tomorrow'],
  ['is in the past', 'past'],
  ['is in the future', 'future'],
];
const VALUE_OPERATORS: [string, string][] = [
  ['is not', 'neq'],
  ['is greater than or equal to', 'gte'],
  ['is less than or equal to', 'lte'],
  ['is greater than', 'gt'],
  ['is less than', 'lt'],
  ['is after', 'gt'],
  ['is before', 'lt'],
  ['is', 'eq'],
  ['does not contain', 'notContains'],
  ['contains', 'contains'],
  ['starts with', 'startsWith'],
  ['ends with', 'endsWith'],
];
const RANGE_RE = /^is in the (last|next) (\d+) (day|week|month)s?/;

/** Operator and operands at `pos` (just after the column name and a space). */
function readOperator(s: string, pos: number): Parsed<Omit<RawCondition, 'columnName'>> | null {
  const rest = s.slice(pos);
  for (const [phrase, op] of FIXED_OPERATORS) {
    if (rest.startsWith(phrase) && isBoundary(s, pos + phrase.length)) return { value: { op, values: [] }, end: pos + phrase.length };
  }
  const range = RANGE_RE.exec(rest);
  if (range && isBoundary(s, pos + range[0].length)) {
    return {
      value: { op: range[1] === 'last' ? 'inLast' : 'inNext', values: [], amount: Number(range[2]), unit: range[3] as CfUnit },
      end: pos + range[0].length,
    };
  }
  for (const [phrase, op] of VALUE_OPERATORS) {
    if (!rest.startsWith(phrase + ' ')) continue;
    const vals = readValues(s, pos + phrase.length + 1);
    if (vals) return { value: { op, values: vals.value }, end: vals.end };
  }
  return null;
}

/** Parse "A is x and B is blank …", resolving column names against the sheet (names may contain " and "). */
function readConditions(s: string, pos: number, names: readonly string[]): RawCondition[] | null {
  for (const name of names) {
    if (!s.startsWith(name + ' ', pos)) continue;
    const op = readOperator(s, pos + name.length + 1);
    if (!op) continue;
    const cond: RawCondition = { columnName: name, ...op.value };
    if (op.end === s.length) return [cond];
    if (!s.startsWith(' and ', op.end)) continue;
    const more = readConditions(s, op.end + 5, names);
    if (more) return [cond, ...more];
  }
  return null;
}

/** Comma-separated column names where names may themselves contain commas. */
function readColumnList(s: string, pos: number, names: readonly string[]): string[] | null {
  if (pos >= s.length) return [];
  for (const name of names) {
    if (!s.startsWith(name, pos)) continue;
    const end = pos + name.length;
    if (end === s.length) return [name];
    if (!s.startsWith(', ', end)) continue;
    const rest = readColumnList(s, end + 2, names);
    if (rest) return [name, ...rest];
  }
  return null;
}

const MONTHS = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'];

/** Smartsheet UI date text (MM/DD/YY[YY], "Jan 5, 2026", ISO) to YYYY-MM-DD. */
export function parseUiDate(t: string): string | null {
  const s = t.trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{2}|\d{4})$/.exec(s);
  const long = /^([A-Za-z]{3})[a-z]*\.? (\d{1,2}),? (\d{4})$/.exec(s);
  let y: number, m: number, d: number;
  if (iso) [y, m, d] = [+iso[1]!, +iso[2]!, +iso[3]!];
  else if (us) [y, m, d] = [us[3]!.length === 2 ? 2000 + +us[3]! : +us[3]!, +us[1]!, +us[2]!];
  else if (long && MONTHS.includes(long[1]!.toLowerCase())) [y, m, d] = [+long[3]!, MONTHS.indexOf(long[1]!.toLowerCase()) + 1, +long[2]!];
  else return null;
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return dt.toISOString().slice(0, 10);
}

function typedValue(v: Value, col: ConvertColumn): string | number | null {
  if (col.type === 'date') return parseUiDate(v.text);
  if (col.type === 'percent') {
    const m = /^(-?\d+(?:\.\d+)?)%$/.exec(v.text.trim());
    if (m) return Number(m[1]) / 100;
  }
  if (!v.quoted && /^-?\d+(?:\.\d+)?$/.test(v.text.trim())) return Number(v.text);
  return v.text;
}

function toCondition(raw: RawCondition, col: ConvertColumn): CfCondition | { error: ConvertResult & { ok: false } } {
  const base = { type: 'condition' as const, columnId: col.id };
  const lower = raw.values.map((v) => v.text.trim().toLowerCase());

  if (raw.op === 'isDate') {
    return col.type === 'date' ? { ...base, op: 'notBlank' } : { error: fail('unsupported', '"is a date" is only supported on date columns.') };
  }

  if (col.type === 'checkbox' && raw.values.length > 0) {
    const allChecked = lower.every((t) => CHECKED.has(t));
    const allUnchecked = lower.every((t) => UNCHECKED.has(t));
    if ((allChecked || allUnchecked) && (raw.op === 'eq' || raw.op === 'neq')) {
      const wantChecked = (raw.op === 'eq') === allChecked;
      return { ...base, op: wantChecked ? 'checked' : 'unchecked' };
    }
    return { error: fail('unsupported', `Unsupported checkbox condition "${raw.op}".`) };
  }

  const cond: CfCondition = { ...base, op: raw.op as CfOperator };
  if (raw.amount !== undefined) {
    cond.amount = raw.amount;
    cond.unit = raw.unit;
  }
  if (raw.values.length > 0) {
    const values: (string | number)[] = [];
    for (const v of raw.values) {
      const t = typedValue(v, col);
      if (t === null) return { error: fail('bad-value', `Cannot read "${v.text}" as a ${col.type} value.`) };
      values.push(t);
    }
    cond.values = values;
  }
  return cond;
}

const STYLE_DEFAULT_BACKGROUND = '#FFFFFF';
const STYLE_DEFAULT_COLOR = '#000000';

/**
 * The captured style is the browser's computed style of the rule's preview, so unset properties show
 * up as defaults (white fill, black text, not bold). Defaults are treated as unset so lower-priority
 * rules still show through; if that leaves nothing, the explicit colours are kept.
 */
export function convertCapturedStyle(raw: unknown): CellStyle | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const pick = (k: string) => (typeof o[k] === 'string' ? (o[k] as string).toUpperCase() : undefined);
  const flags = { bold: o.bold === true, italic: o.italic === true, underline: o.underline === true, strikethrough: o.strikethrough === true };
  const candidate = (keepDefaults: boolean) =>
    sanitizeStyle({
      background: keepDefaults || pick('background') !== STYLE_DEFAULT_BACKGROUND ? pick('background') : undefined,
      color: keepDefaults || pick('color') !== STYLE_DEFAULT_COLOR ? pick('color') : undefined,
      ...flags,
    });
  const style = candidate(false);
  if (style && !isEmptyStyle(style)) return style;
  const explicit = candidate(true);
  return explicit && !isEmptyStyle(explicit) ? explicit : null;
}

export interface SmartsheetRuleSource {
  text: string;
  /** Column titles the UI listed for the rule's target, when captured as a list. */
  formatColumns?: string[];
  /** The capture cut the target column list short, so the columns are unrecoverable. */
  truncated?: boolean;
}

/** Convert one rule. `style` is the captured style at the same index (see convertCapturedStyle). */
export function convertSmartsheetRule(source: SmartsheetRuleSource, rawStyle: unknown, columns: readonly ConvertColumn[]): ConvertResult {
  const text = source.text.trim();
  const split = text.lastIndexOf(THEN);
  if (!text.startsWith('If ') || split < 0) return fail('unparsed', 'Rule text does not match "If … then apply this format to …".');
  const body = text.slice(3, split);
  const targetText = text.slice(split + THEN.length);

  // Longest names first so "Project Name and Number" wins over "Project Name".
  const names = [...new Set(columns.map((c) => c.name))].sort((a, b) => b.length - a.length);
  const byName = new Map(columns.map((c) => [c.name, c]));

  const raws = readConditions(body, 0, names);
  if (!raws) {
    const known = names.some((n) => body.startsWith(n + ' '));
    return known ? fail('unsupported', 'A condition uses an operator or value form that is not supported.') : fail('unknown-column', 'The condition refers to a column that is not in the sheet.');
  }

  let scope: CfScope;
  if (targetText === 'the entire row') scope = { type: 'row' };
  else if (source.truncated && /^the columns:\s*$/.test(targetText)) return fail('truncated', 'The captured column list was cut off.');
  else {
    let targetNames: string[] | null = null;
    if (targetText.startsWith('the columns: ')) {
      const listText = targetText.slice('the columns: '.length);
      targetNames = source.formatColumns && source.formatColumns.join(', ') === listText ? source.formatColumns : readColumnList(listText, 0, names);
    } else if (targetText.startsWith('the ') && targetText.endsWith(' column')) {
      const one = targetText.slice(4, -7);
      targetNames = byName.has(one) ? [one] : null;
    } else return fail('unparsed', 'Unrecognised rule target.');
    if (!targetNames || targetNames.length === 0 || targetNames.some((n) => !byName.has(n))) return fail('unknown-column', 'The rule formats a column that is not in the sheet.');
    scope = { type: 'columns', columnIds: [...new Set(targetNames.map((n) => byName.get(n)!.id))] };
  }

  const items: CfCondition[] = [];
  for (const raw of raws) {
    const c = toCondition(raw, byName.get(raw.columnName)!);
    if ('error' in c) return c.error;
    items.push(c);
  }
  const condition: CfGroup = { type: 'group', op: 'and', items };

  const style = convertCapturedStyle(rawStyle);
  if (rawStyle === undefined || rawStyle === null) return fail('bad-style', 'No captured style for this rule.');
  if (!style) return fail('empty-style', 'The captured style has no visible formatting.');
  return { ok: true, rule: { name: null, enabled: true, condition, scope, style } };
}

export interface ConvertedRule {
  /** Index of the rule in the source list (the order shown in Smartsheet). */
  index: number;
  rule: CfRuleDefinition;
}
export interface ConversionFailure {
  index: number;
  code: ConvertFailureCode;
  message: string;
}
export interface ConversionReport {
  total: number;
  converted: ConvertedRule[];
  failures: ConversionFailure[];
}

/** Convert a `conditional_formatting` import artifact payload ({rules, styles}). Index i of styles belongs to rule i. */
export function convertSmartsheetArtifact(payload: unknown, columns: readonly ConvertColumn[]): ConversionReport {
  const p = (typeof payload === 'object' && payload !== null ? payload : {}) as { rules?: unknown; styles?: unknown };
  const rules = Array.isArray(p.rules) ? (p.rules as unknown[]) : [];
  const styles = Array.isArray(p.styles) ? (p.styles as unknown[]) : [];
  const report: ConversionReport = { total: rules.length, converted: [], failures: [] };
  rules.forEach((r, index) => {
    let source: SmartsheetRuleSource | null = null;
    if (typeof r === 'string') source = { text: r };
    else if (typeof r === 'object' && r !== null && typeof (r as { rule?: unknown }).rule === 'string') {
      const o = r as { rule: string; format_columns?: unknown; was_truncated?: unknown };
      source = { text: o.rule, formatColumns: Array.isArray(o.format_columns) ? o.format_columns.filter((x): x is string => typeof x === 'string') : undefined, truncated: o.was_truncated === true };
    }
    const res = source ? convertSmartsheetRule(source, styles[index], columns) : fail('unparsed', 'Rule entry is not text.');
    if (res.ok) report.converted.push({ index, rule: res.rule });
    else report.failures.push({ index, code: res.code, message: res.message });
  });
  return report;
}

/* ------------------------------ static cell formats ------------------------------ */

/** Smartsheet's fixed colour table (colorForeground / colorBackground share it); index 0 is "none". */
export const SMARTSHEET_COLORS: readonly (string | null)[] = [
  null, '#000000', '#FFFFFF', null, '#FFEBEE', '#FFF3DF', '#FFFEE6', '#E7F5E9', '#E2F2FE', '#F4E4F5', '#F2E8DE',
  '#FFCCD2', '#FFE1AF', '#FEFF85', '#C6E7C8', '#B9DDFC', '#EBC7EF', '#EEDCCA', '#E5E5E5', '#F87E7D', '#FFCD7A',
  '#FEFF00', '#7ED085', '#5FB3F9', '#D190DA', '#D0AF8F', '#BDBDBD', '#EA352E', '#FF8D00', '#FFED00', '#40B14B',
  '#1061C3', '#9210AD', '#974C00', '#757575', '#991310', '#EA5000', '#EBC700', '#237F2E', '#0B347D', '#61058B', '#592C00',
];

/**
 * Decode a Smartsheet cell format descriptor (",,1,1,,,,,,8,…": bold, italic, underline, strikethrough
 * at positions 2-5, text colour 8, fill 9). Returns null when it only sets defaults or properties
 * GridWorks does not model (font, size, alignment, number formats).
 */
export function decodeCellFormat(descriptor: string): CellStyle | null {
  const f = descriptor.split(',');
  const on = (i: number) => f[i] === '1';
  const colour = (i: number, defaultHex: string) => {
    const hex = SMARTSHEET_COLORS[Number(f[i])];
    return hex && hex !== defaultHex ? hex : undefined;
  };
  const style = sanitizeStyle({
    background: colour(9, '#FFFFFF'),
    color: colour(8, '#000000'),
    bold: on(2),
    italic: on(3),
    underline: on(4),
    strikethrough: on(5),
  });
  return style && !isEmptyStyle(style) ? style : null;
}
