import type { CellRaw, CellValue, ColumnType } from '../types.js';
import { FormulaSyntaxError, forEachNode, parseFormula, type Node } from './parser.js';

export type ErrorCode =
  | '#CIRCULAR'
  | '#ERROR'
  | '#DIV/0'
  | '#REF'
  | '#NAME?'
  | '#VALUE'
  | '#UNPARSEABLE'
  | '#INVALID REF'
  | '#CIRCULAR REFERENCE'
  | '#NO MATCH'
  | '#LIMIT';
export const ERROR_CODES: ErrorCode[] = [
  '#CIRCULAR',
  '#ERROR',
  '#DIV/0',
  '#REF',
  '#NAME?',
  '#VALUE',
  '#UNPARSEABLE',
  '#INVALID REF',
  '#CIRCULAR REFERENCE',
  '#NO MATCH',
  '#LIMIT',
];

export function isErrorValue(v: unknown): v is ErrorCode {
  return typeof v === 'string' && (ERROR_CODES as string[]).includes(v);
}

class FErr {
  constructor(public readonly code: ErrorCode) {}
}
type Scalar = number | string | boolean | null;
interface Range {
  range: (Scalar | FErr)[];
  /** Columns per row when the range is a table (row-major); 1 (or absent) for a single column. */
  cols?: number;
}
type Val = Scalar | FErr | Range;

const isRange = (v: Val): v is Range => typeof v === 'object' && v !== null && 'range' in v;
const isErr = (v: unknown): v is FErr => v instanceof FErr;

export interface EngineColumn {
  id: string;
  name: string;
  type: ColumnType;
  formula?: string | null;
}
export interface EngineRow {
  id: string;
  parentId: string | null;
  cells: Record<string, CellRaw | undefined>;
}

/** What a cross-sheet reference resolves to: a table of values (row-major) or an error. */
export type XRefResult = { cols: number; values: CellValue[] } | { error: ErrorCode };

/** State shared by every sheet evaluated in one pass, so cycles that cross sheets are detected. */
export interface EvalShared {
  /** Cells currently being evaluated -> cross-sheet depth at which evaluation of that cell started. */
  visiting: Map<string, number>;
  depth: number;
  /** Cell reads left for range scans (COLLECT/SUMIF/...); bounds the cost of one pass. */
  budget: number;
}
export const DEFAULT_EVAL_BUDGET = 20_000_000;
export function createEvalShared(budget = DEFAULT_EVAL_BUDGET): EvalShared {
  return { visiting: new Map(), depth: 0, budget };
}

export interface ComputeOptions {
  /** ISO date used for TODAY(); defaults to the current UTC date. */
  today?: string;
  /** Resolves {Reference Name} to values from another sheet. Without it every cross-sheet reference is #INVALID REF. */
  xref?: (name: string) => XRefResult | undefined;
  /** This sheet's summary fields, read by [Field Name]# references. */
  summary?: readonly { name: string; value?: CellRaw }[];
  /** Shared across sheets of one pass (cycle detection and cost budget). */
  shared?: EvalShared;
  /** Distinguishes this sheet's cells from other sheets' cells in `shared.visiting`. */
  scope?: string;
}

const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const isDate = (v: unknown): v is string => typeof v === 'string' && DATE_RE.test(v);
const DAY_MS = 86_400_000;
const dateToDays = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / DAY_MS;
const daysToDate = (n: number) => new Date(Math.round(n) * DAY_MS).toISOString().slice(0, 10);

function toNumber(v: Scalar): number | FErr {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v === null || v === '') return 0;
  const n = Number(v);
  return Number.isFinite(n) ? n : new FErr('#VALUE');
}
function toBool(v: Scalar): boolean {
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (v === null) return false;
  const s = v.trim().toLowerCase();
  return s !== '' && s !== 'false' && s !== '0';
}
function toText(v: Scalar): string {
  if (v === null) return '';
  if (typeof v === 'boolean') return v ? 'true' : 'false';
  return String(v);
}
function isBlank(v: Scalar | FErr): boolean {
  return v === null || v === '';
}
function numericLike(v: Scalar): boolean {
  return typeof v === 'number' || typeof v === 'boolean' || (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v)));
}

function compare(a: Scalar, b: Scalar): number {
  if (a === null && b === null) return 0;
  if (isDate(a) && isDate(b)) return a < b ? -1 : a > b ? 1 : 0;
  if (a === null) a = typeof b === 'number' ? 0 : typeof b === 'boolean' ? false : '';
  if (b === null) b = typeof a === 'number' ? 0 : typeof a === 'boolean' ? false : '';
  if (typeof a === 'boolean' && typeof b === 'boolean') return Number(a) - Number(b);
  if (numericLike(a) && numericLike(b) && typeof a !== 'boolean' && typeof b !== 'boolean') {
    return Math.sign(Number(a) - Number(b));
  }
  const sa = toText(a).toLowerCase();
  const sb = toText(b).toLowerCase();
  return sa < sb ? -1 : sa > sb ? 1 : 0;
}

/** Flatten arguments (scalars and ranges); returns the first error encountered. */
function flatten(args: Val[]): (Scalar)[] | FErr {
  const out: Scalar[] = [];
  for (const a of args) {
    if (isErr(a)) return a;
    if (isRange(a)) {
      for (const x of a.range) {
        if (isErr(x)) return x;
        out.push(x);
      }
    } else out.push(a);
  }
  return out;
}
const numbersOf = (vals: Scalar[]) =>
  vals.filter((v) => typeof v === 'number' || (typeof v === 'string' && numericLike(v) && !isDate(v))).map(Number);

function roundTo(n: number, digits: number): number {
  // Half away from zero (Excel/Smartsheet semantics), tolerant of binary representation (2.345 -> 2.35).
  const f = Math.pow(10, digits);
  const x = (Math.sign(n) * Math.round(parseFloat((Math.abs(n) * f).toPrecision(15)))) / f;
  return Object.is(x, -0) ? 0 : x;
}

export interface EvalContext {
  rowId: string;
  columnId: string;
  ref(rowId: string, columnName: string): Scalar | FErr;
  colIdByName(name: string): string | null;
  children(rowId: string): string[];
  parent(rowId: string): string | null;
  /** Rows sharing this row's parent (top-level rows are siblings of each other), excluding the row itself. */
  siblings(rowId: string): string[];
  valueById(rowId: string, columnId: string): Scalar | FErr;
  today: string;
  xref(name: string): Val;
  summary(name: string): Scalar | FErr;
  colRange(from: string, to: string): Val;
  rowRange(rowId: string, from: string, to: string): Val;
  /** Charge `n` cell reads against the pass budget; false when exhausted. */
  spend(n: number): boolean;
  /** Value bound to @cell while a criterion expression is tested. */
  cell?: Scalar | FErr;
}

const FUNCTIONS = new Set([
  'IF', 'IFERROR', 'AND', 'OR', 'NOT', 'ISBLANK', 'ISERROR', 'ROUND', 'ABS', 'INT',
  'SUM', 'AVG', 'AVERAGE', 'MIN', 'MAX', 'COUNT', 'CHILDREN', 'PARENT', 'CALCPERCENT',
  'NETDAYS', 'TODAY', 'DATE', 'LEN', 'UPPER', 'LOWER', 'HASCHILDREN',
  'INDEX', 'MATCH', 'VLOOKUP', 'COLLECT', 'COUNTIF', 'COUNTIFS', 'SUMIF', 'SUMIFS',
  'AVERAGEIF', 'AVERAGEIFS', 'JOIN', 'SUBSTITUTE',
  'ISEVEN', 'ISODD', 'ISNUMBER', 'ISTEXT', 'ISDATE', 'ISBOOLEAN', 'CONTAINS', 'HAS', 'COUNTM', 'VALUE',
  'DAY', 'MONTH', 'YEAR', 'WEEKDAY', 'WEEKNUMBER', 'YEARDAY', 'DATEONLY', 'NETWORKDAYS', 'WORKDAY',
  'LEFT', 'RIGHT', 'MID', 'FIND', 'SEARCH', 'PROPER', 'TRIM', 'CLEAN', 'CHAR', 'CODE', 'CONCATENATE', 'REPLACE', 'EXACT',
  'ROUNDUP', 'ROUNDDOWN', 'MOD', 'SQRT', 'POWER', 'LN', 'LOG', 'EXP', 'SIGN', 'CEILING', 'FLOOR',
  'MEDIAN', 'STDEV', 'STDEVP', 'PRODUCT', 'LARGE', 'SMALL', 'COUNTA',
  'ANCESTORS', 'SIBLINGS', 'DESCENDANTS',
]);
export const SUPPORTED_FUNCTIONS = [...FUNCTIONS].sort();

function evaluate(node: Node, ctx: EvalContext): Val {
  switch (node.k) {
    case 'num':
      return node.v;
    case 'str':
      return node.v;
    case 'bool':
      return node.v;
    case 'ref':
      return ctx.ref(ctx.rowId, node.name);
    case 'xref':
      return ctx.xref(node.name);
    case 'summary':
      return ctx.summary(node.name);
    case 'cell':
      return ctx.cell === undefined ? null : ctx.cell;
    case 'colrange':
      return ctx.colRange(node.from, node.to);
    case 'rowrange':
      return ctx.rowRange(ctx.rowId, node.from, node.to);
    case 'unary': {
      const v = scalar(evaluate(node.e, ctx));
      if (isErr(v)) return v;
      const n = toNumber(v);
      if (isErr(n)) return n;
      return node.op === '-' ? -n : n;
    }
    case 'bin':
      return binary(node.op, scalar(evaluate(node.l, ctx)), scalar(evaluate(node.r, ctx)));
    case 'call':
      return call(node.name, node.args, ctx);
  }
}

/** A range in a scalar position is an error (e.g. =CHILDREN()+1). */
function scalar(v: Val): Scalar | FErr {
  return isRange(v) ? new FErr('#ERROR') : v;
}

function binary(op: string, a: Scalar | FErr, b: Scalar | FErr): Val {
  if (isErr(a)) return a;
  if (isErr(b)) return b;
  const blankVsDate = (x: Scalar, y: Scalar) => (isBlank(x) && isDate(y)) || (isBlank(y) && isDate(x));
  switch (op) {
    case '&':
      return toText(a) + toText(b);
    case '=':
      return compare(a, b) === 0;
    case '<>':
      return compare(a, b) !== 0;
    case '<':
      if (blankVsDate(a, b)) return false;
      return compare(a, b) < 0;
    case '>':
      if (blankVsDate(a, b)) return false;
      return compare(a, b) > 0;
    case '<=':
      if (blankVsDate(a, b)) return false;
      return compare(a, b) <= 0;
    case '>=':
      if (blankVsDate(a, b)) return false;
      return compare(a, b) >= 0;
  }
  // A blank date compared or subtracted is blank/false, not 0 or "" (Smartsheet).
  if (op === '-' && blankVsDate(a, b)) return null;
  // Smartsheet: "+" joins text when either side is non-numeric text; blank +/- blank stays blank.
  if (op === '+' || op === '-') {
    if (isBlank(a) && isBlank(b)) return null;
    if (op === '+') {
      const isText = (v: Scalar) => typeof v === 'string' && v.trim() !== '' && !numericLike(v) && !isDate(v);
      if (isText(a) || isText(b)) return toText(a) + toText(b);
    }
  }
  // Date arithmetic: date - date = days; date +/- n = date.
  if (op === '-' && isDate(a) && isDate(b)) return dateToDays(a) - dateToDays(b);
  if ((op === '+' || op === '-') && isDate(a) && !isDate(b)) {
    const n = toNumber(b);
    if (isErr(n)) return n;
    return daysToDate(dateToDays(a) + (op === '+' ? n : -n));
  }
  if (op === '+' && isDate(b) && !isDate(a)) {
    const n = toNumber(a);
    if (isErr(n)) return n;
    return daysToDate(dateToDays(b) + n);
  }
  const x = toNumber(a);
  const y = toNumber(b);
  if (isErr(x)) return x;
  if (isErr(y)) return y;
  switch (op) {
    case '+':
      return x + y;
    case '-':
      return x - y;
    case '*':
      return x * y;
    case '/':
      return y === 0 ? new FErr('#DIV/0') : x / y;
    case '^':
      return Math.pow(x, y);
  }
  return new FErr('#ERROR');
}

function call(name: string, argNodes: Node[], ctx: EvalContext): Val {
  if (!FUNCTIONS.has(name)) return new FErr('#NAME?');
  const arity = (min: number, max: number) => argNodes.length >= min && argNodes.length <= max;

  // Lazily evaluated / hierarchy functions first.
  switch (name) {
    case 'COLLECT':
    case 'COUNTIF':
    case 'COUNTIFS':
    case 'SUMIF':
    case 'SUMIFS':
    case 'AVERAGEIF':
    case 'AVERAGEIFS':
      return conditional(name, argNodes, ctx);
    case 'IF': {
      if (!arity(2, 3)) return new FErr('#ERROR');
      const c = scalar(evaluate(argNodes[0], ctx));
      if (isErr(c)) return c;
      if (toBool(c)) return evaluate(argNodes[1], ctx);
      return argNodes[2] ? evaluate(argNodes[2], ctx) : null;
    }
    case 'IFERROR': {
      if (!arity(2, 2)) return new FErr('#ERROR');
      const v = evaluate(argNodes[0], ctx);
      return isErr(v) ? evaluate(argNodes[1], ctx) : v;
    }
    case 'ISERROR': {
      if (!arity(1, 1)) return new FErr('#ERROR');
      return isErr(evaluate(argNodes[0], ctx));
    }
    case 'ANCESTORS':
    case 'SIBLINGS':
    case 'DESCENDANTS': {
      if (!arity(0, 1)) return new FErr('#ERROR');
      let colId = ctx.columnId;
      if (argNodes.length === 1) {
        const a = argNodes[0];
        if (a.k !== 'ref') return new FErr('#ERROR');
        const id = ctx.colIdByName(a.name);
        if (!id) return new FErr('#REF');
        colId = id;
      }
      const ids: string[] = [];
      if (name === 'SIBLINGS') ids.push(...ctx.siblings(ctx.rowId));
      else if (name === 'ANCESTORS') {
        for (let p = ctx.parent(ctx.rowId); p && ids.length < 1000; p = ctx.parent(p)) ids.push(p);
      } else {
        const stack = [...ctx.children(ctx.rowId)].reverse();
        while (stack.length && ids.length < 100_000) {
          const id = stack.pop()!;
          ids.push(id);
          stack.push(...[...ctx.children(id)].reverse());
        }
      }
      return { range: ids.map((id) => ctx.valueById(id, colId)) };
    }
    case 'CHILDREN':
    case 'PARENT': {
      if (!arity(0, 1)) return new FErr('#ERROR');
      let colId = ctx.columnId;
      if (argNodes.length === 1) {
        const a = argNodes[0];
        if (a.k !== 'ref') return new FErr('#ERROR');
        const id = ctx.colIdByName(a.name);
        if (!id) return new FErr('#REF');
        colId = id;
      }
      if (name === 'CHILDREN') {
        return { range: ctx.children(ctx.rowId).map((cid) => ctx.valueById(cid, colId)) };
      }
      const pid = ctx.parent(ctx.rowId);
      return pid ? ctx.valueById(pid, colId) : null;
    }
    case 'HASCHILDREN':
      return ctx.children(ctx.rowId).length > 0;
    case 'TODAY': {
      if (argNodes.length === 0) return ctx.today;
      if (argNodes.length > 1) return new FErr('#ERROR');
      // TODAY(n) is n days from today.
      const n = toNumber(scalar(evaluate(argNodes[0], ctx)) as Scalar);
      return isErr(n) ? n : daysToDate(dateToDays(ctx.today) + n);
    }
  }

  const raw = argNodes.map((n) => evaluate(n, ctx));

  switch (name) {
    case 'INDEX': {
      if (!arity(2, 3)) return new FErr('#ERROR');
      const src = raw[0];
      if (isErr(src)) return src;
      const rng: Range = isRange(src) ? src : { range: [src] };
      const cols = rng.cols ?? 1;
      const rows = Math.floor(rng.range.length / cols);
      const ri = intArg(raw[1]);
      if (isErr(ri)) return ri;
      const ci = raw.length > 2 ? intArg(raw[2]) : 1;
      if (isErr(ci)) return ci;
      if (rows === 0) return new FErr('#NO MATCH');
      if (ri < 1 || ri > rows || ci < 1 || ci > cols) return new FErr('#INVALID REF');
      return rng.range[(ri - 1) * cols + (ci - 1)] ?? null;
    }
    case 'MATCH': {
      if (!arity(2, 3)) return new FErr('#ERROR');
      const s = scalar(raw[0]);
      if (isErr(s)) return s;
      const r = raw[1];
      if (isErr(r)) return r;
      const mt = raw.length > 2 ? intArg(raw[2]) : 0;
      if (isErr(mt)) return mt;
      const idx = mt === 0 ? exactIndex(s, isRange(r) ? r.range : [r], 1) : lookupIndex(s, isRange(r) ? r.range : [r], mt);
      return idx < 0 ? new FErr('#NO MATCH') : idx + 1;
    }
    case 'VLOOKUP': {
      if (!arity(3, 4)) return new FErr('#ERROR');
      const s = scalar(raw[0]);
      if (isErr(s)) return s;
      const t = raw[1];
      if (isErr(t)) return t;
      const table: Range = isRange(t) ? t : { range: [t] };
      const cols = table.cols ?? 1;
      const ci = intArg(raw[2]);
      if (isErr(ci)) return ci;
      if (ci < 1 || ci > cols) return new FErr('#INVALID REF');
      let approx = false;
      if (raw.length > 3) {
        const m = scalar(raw[3]);
        if (isErr(m)) return m;
        approx = toBool(m);
      }
      let idx: number;
      if (approx) {
        const firstCol: (Scalar | FErr)[] = [];
        for (let i = 0; i + cols <= table.range.length; i += cols) firstCol.push(table.range[i]);
        idx = lookupIndex(s, firstCol, 1);
      } else idx = exactIndex(s, table.range, cols);
      return idx < 0 ? new FErr('#NO MATCH') : (table.range[idx * cols + (ci - 1)] ?? null);
    }
    case 'CONTAINS': {
      if (!arity(2, 99)) return new FErr('#ERROR');
      const needles = flatten([raw[0]]);
      if (isErr(needles)) return needles;
      const hay = flatten(raw.slice(1));
      if (isErr(hay)) return hay;
      const texts = hay.map((x) => toText(x).toLowerCase());
      return needles.some((n) => !isBlank(n) && texts.some((t) => t.includes(toText(n).toLowerCase())));
    }
    case 'HAS': {
      if (!arity(2, 2)) return new FErr('#ERROR');
      const items = flatten([raw[0]]);
      if (isErr(items)) return items;
      const want = scalar(raw[1]);
      if (isErr(want)) return want;
      const w = toText(want).trim().toLowerCase();
      return items.some((x) => splitItems(x).some((i) => i.toLowerCase() === w) || (!isBlank(x) && toText(x).trim().toLowerCase() === w));
    }
    case 'COUNTM': {
      const v = flatten(raw);
      if (isErr(v)) return v;
      return v.reduce<number>((n, x) => n + splitItems(x).length, 0);
    }
    case 'COUNTA': {
      const v = flatten(raw);
      if (isErr(v)) return v;
      return v.filter((x) => !isBlank(x)).length;
    }
    case 'MEDIAN': {
      const v = flatten(raw);
      if (isErr(v)) return v;
      const nums = numbersOf(v).sort((a, b) => a - b);
      if (!nums.length) return new FErr('#VALUE');
      const m = nums.length >> 1;
      return nums.length % 2 ? nums[m] : (nums[m - 1] + nums[m]) / 2;
    }
    case 'STDEV':
    case 'STDEVP': {
      const v = flatten(raw);
      if (isErr(v)) return v;
      const nums = numbersOf(v);
      const dof = name === 'STDEV' ? nums.length - 1 : nums.length;
      if (dof < 1) return new FErr('#DIV/0');
      const mean = nums.reduce((s, n) => s + n, 0) / nums.length;
      return Math.sqrt(nums.reduce((s, n) => s + (n - mean) ** 2, 0) / dof);
    }
    case 'PRODUCT': {
      const v = flatten(raw);
      if (isErr(v)) return v;
      const nums = numbersOf(v);
      return nums.length ? nums.reduce((p, n) => p * n, 1) : 0;
    }
    case 'LARGE':
    case 'SMALL': {
      if (!arity(2, 2)) return new FErr('#ERROR');
      const v = flatten([raw[0]]);
      if (isErr(v)) return v;
      const k = intArg(raw[1]);
      if (isErr(k)) return k;
      const nums = numbersOf(v).sort((a, b) => (name === 'LARGE' ? b - a : a - b));
      return k < 1 || k > nums.length ? new FErr('#VALUE') : nums[k - 1];
    }
    case 'NETWORKDAYS':
    case 'WORKDAY': {
      if (!arity(2, 3)) return new FErr('#ERROR');
      const start = scalar(raw[0]);
      const second = scalar(raw[1]);
      if (isErr(start)) return start;
      if (isErr(second)) return second;
      const s = dateArg(start);
      if (s === null) return null;
      if (isErr(s)) return s;
      const holidays = new Set<number>();
      if (raw.length > 2) {
        const h = flatten([raw[2]]);
        if (isErr(h)) return h;
        for (const x of h) {
          const d = dateArg(x);
          if (typeof d === 'string') holidays.add(dateToDays(d));
        }
      }
      const isWork = (day: number) => {
        const dow = ((day + 4) % 7 + 7) % 7;
        return dow !== 0 && dow !== 6 && !holidays.has(day);
      };
      const from = dateToDays(s);
      if (name === 'NETWORKDAYS') {
        const e = dateArg(second);
        if (e === null) return null;
        if (isErr(e)) return e;
        const to = dateToDays(e);
        if (Math.abs(to - from) > 200_000) return new FErr('#VALUE');
        let n = 0;
        for (let d = Math.min(from, to); d <= Math.max(from, to); d++) if (isWork(d)) n++;
        return to >= from ? n : -n;
      }
      const steps = toNumber(second);
      if (isErr(steps)) return steps;
      const dir = steps < 0 ? -1 : 1;
      let left = Math.abs(Math.trunc(steps));
      if (left > 100_000) return new FErr('#VALUE');
      let day = from;
      while (left > 0) {
        day += dir;
        if (isWork(day)) left--;
      }
      return daysToDate(day);
    }
    case 'JOIN': {
      if (!arity(1, 2)) return new FErr('#ERROR');
      const items = flatten([raw[0]]);
      if (isErr(items)) return items;
      let delim = ', ';
      if (raw.length > 1) {
        const d = scalar(raw[1]);
        if (isErr(d)) return d;
        delim = toText(d);
      }
      return items.filter((x) => !isBlank(x)).map(toText).join(delim);
    }

    case 'SUM': {
      const v = flatten(raw);
      if (isErr(v)) return v;
      return numbersOf(v).reduce((s, n) => s + n, 0);
    }
    case 'AVG':
    case 'AVERAGE': {
      const v = flatten(raw);
      if (isErr(v)) return v;
      const nums = numbersOf(v);
      return nums.length ? nums.reduce((s, n) => s + n, 0) / nums.length : new FErr('#DIV/0');
    }
    case 'MIN':
    case 'MAX': {
      const v = flatten(raw);
      if (isErr(v)) return v;
      const present = v.filter((x) => !isBlank(x));
      if (present.length === 0) return null;
      if (present.every(isDate)) {
        const sorted = [...(present as string[])].sort();
        return name === 'MIN' ? sorted[0] : sorted[sorted.length - 1];
      }
      const nums = numbersOf(present);
      if (nums.length === 0) return null;
      return name === 'MIN' ? Math.min(...nums) : Math.max(...nums);
    }
    case 'COUNT': {
      const v = flatten(raw);
      if (isErr(v)) return v;
      return v.filter((x) => !isBlank(x) && x !== false).length;
    }
    case 'CALCPERCENT': {
      // Weighted completion: sum(pct_i * w_i) / sum(w_i). Without weights (or all-zero weights) → simple average.
      if (!arity(1, 2)) return new FErr('#ERROR');
      const pctsV = raw[0];
      const pcts = isRange(pctsV) ? pctsV.range : [scalar(pctsV)];
      const wV = raw[1];
      const weights = wV === undefined ? null : isRange(wV) ? wV.range : [scalar(wV)];
      if (pcts.length === 0) return null;
      let num = 0;
      let den = 0;
      let simple = 0;
      for (let i = 0; i < pcts.length; i++) {
        const p = pcts[i];
        if (isErr(p)) return p;
        const pn = toNumber(p);
        if (isErr(pn)) return pn;
        simple += pn;
        let w = 1;
        if (weights) {
          const wi = weights[i] ?? null;
          if (isErr(wi)) return wi;
          const wn = toNumber(wi);
          if (isErr(wn)) return wn;
          w = Math.max(0, wn);
        }
        num += pn * w;
        den += w;
      }
      return den > 0 ? num / den : simple / pcts.length;
    }
  }

  // Scalar functions
  const args: Scalar[] = [];
  for (const a of raw) {
    const s = scalar(a);
    if (isErr(s)) {
      if (ERROR_TOLERANT.has(name)) return false;
      return s;
    }
    args.push(s);
  }
  switch (name) {
    case 'AND':
      return args.length ? args.every(toBool) : new FErr('#ERROR');
    case 'OR':
      return args.length ? args.some(toBool) : new FErr('#ERROR');
    case 'NOT':
      return args.length === 1 ? !toBool(args[0]) : new FErr('#ERROR');
    case 'ISBLANK':
      return args.length === 1 ? isBlank(args[0]) : new FErr('#ERROR');
    case 'ROUND': {
      if (!arity(1, 2)) return new FErr('#ERROR');
      const n = toNumber(args[0]);
      if (isErr(n)) return n;
      const d = args.length > 1 ? toNumber(args[1]) : 0;
      if (isErr(d)) return d;
      return roundTo(n, Math.trunc(d));
    }
    case 'ABS':
    case 'INT': {
      if (args.length !== 1) return new FErr('#ERROR');
      const n = toNumber(args[0]);
      if (isErr(n)) return n;
      return name === 'ABS' ? Math.abs(n) : Math.floor(n);
    }
    case 'NETDAYS': {
      // Calendar days between two dates, inclusive (Smartsheet NETDAYS semantics).
      if (args.length !== 2) return new FErr('#ERROR');
      const [s, e] = args;
      if (isBlank(s) || isBlank(e)) return null;
      if (!isDate(s) || !isDate(e)) return new FErr('#VALUE');
      const d = dateToDays(e) - dateToDays(s);
      return d >= 0 ? d + 1 : d - 1;
    }
    case 'DATE': {
      if (args.length !== 3) return new FErr('#ERROR');
      const nums = args.map(toNumber);
      for (const n of nums) if (isErr(n)) return n;
      const [y, m, d] = nums as number[];
      return new Date(Date.UTC(y, m - 1, d)).toISOString().slice(0, 10);
    }
    case 'LEN':
      return args.length === 1 ? toText(args[0]).length : new FErr('#ERROR');
    case 'UPPER':
      return args.length === 1 ? toText(args[0]).toUpperCase() : new FErr('#ERROR');
    case 'LOWER':
      return args.length === 1 ? toText(args[0]).toLowerCase() : new FErr('#ERROR');
    case 'ISNUMBER':
      return args.length === 1 ? typeof args[0] !== 'boolean' && !isBlank(args[0]) && !isDate(args[0]) && numericLike(args[0]) : new FErr('#ERROR');
    case 'ISTEXT':
      return args.length === 1 ? typeof args[0] === 'string' && args[0].trim() !== '' && !numericLike(args[0]) && !isDate(args[0]) : new FErr('#ERROR');
    case 'ISDATE':
      return args.length === 1 ? isDate(args[0]) : new FErr('#ERROR');
    case 'ISBOOLEAN':
      return args.length === 1 ? typeof args[0] === 'boolean' : new FErr('#ERROR');
    case 'ISEVEN':
    case 'ISODD': {
      if (args.length !== 1) return new FErr('#ERROR');
      const n = toNumber(args[0]);
      if (isErr(n)) return n;
      const odd = Math.abs(Math.trunc(n)) % 2 === 1;
      return name === 'ISODD' ? odd : !odd;
    }
    case 'VALUE': {
      if (args.length !== 1) return new FErr('#ERROR');
      return parseValue(args[0]);
    }
    case 'DAY':
    case 'MONTH':
    case 'YEAR':
    case 'WEEKDAY':
    case 'WEEKNUMBER':
    case 'YEARDAY':
    case 'DATEONLY': {
      if (name === 'WEEKDAY' ? !arity(1, 2) : args.length !== 1) return new FErr('#ERROR');
      const d = dateArg(args[0]);
      if (d === null) return null;
      if (isErr(d)) return d;
      const days = dateToDays(d);
      const jan1 = dateToDays(`${d.slice(0, 4)}-01-01`);
      const dow = ((days + 4) % 7 + 7) % 7; // 0 = Sunday
      switch (name) {
        case 'DAY':
          return +d.slice(8, 10);
        case 'MONTH':
          return +d.slice(5, 7);
        case 'YEAR':
          return +d.slice(0, 4);
        case 'YEARDAY':
          return days - jan1 + 1;
        case 'WEEKNUMBER':
          return Math.floor((days - jan1 + (((jan1 + 4) % 7) + 7) % 7) / 7) + 1;
        case 'DATEONLY':
          return d;
        default: {
          const type = args.length > 1 ? toNumber(args[1]) : 1;
          if (isErr(type)) return type;
          if (type === 1) return dow + 1;
          if (type === 2) return ((dow + 6) % 7) + 1;
          if (type === 3) return (dow + 6) % 7;
          return new FErr('#VALUE');
        }
      }
    }
    case 'LEFT':
    case 'RIGHT': {
      if (!arity(1, 2)) return new FErr('#ERROR');
      const t = toText(args[0]);
      const n = args.length > 1 ? toNumber(args[1]) : 1;
      if (isErr(n)) return n;
      if (n < 0) return new FErr('#VALUE');
      const k = Math.trunc(n);
      return name === 'LEFT' ? t.slice(0, k) : k === 0 ? '' : t.slice(-k);
    }
    case 'MID': {
      if (args.length !== 3) return new FErr('#ERROR');
      const start = toNumber(args[1]);
      const len = toNumber(args[2]);
      if (isErr(start)) return start;
      if (isErr(len)) return len;
      if (start < 1 || len < 0) return new FErr('#VALUE');
      return toText(args[0]).substr(Math.trunc(start) - 1, Math.trunc(len));
    }
    case 'FIND':
    case 'SEARCH': {
      if (!arity(2, 3)) return new FErr('#ERROR');
      const needle = toText(args[0]);
      const text = toText(args[1]);
      const from = args.length > 2 ? toNumber(args[2]) : 1;
      if (isErr(from)) return from;
      if (from < 1 || from > text.length + 1) return new FErr('#VALUE');
      const offset = Math.trunc(from) - 1;
      if (name === 'FIND') return text.indexOf(needle, offset) + 1;
      if (/[*?]/.test(needle)) {
        const re = new RegExp(wildcardRegExp(needle).source.slice(1, -1), 'i');
        const m = re.exec(text.slice(offset));
        return m ? offset + m.index + 1 : 0;
      }
      return text.toLowerCase().indexOf(needle.toLowerCase(), offset) + 1;
    }
    case 'PROPER':
      return args.length === 1
        ? toText(args[0]).replace(/\p{L}+/gu, (w) => w[0].toUpperCase() + w.slice(1).toLowerCase())
        : new FErr('#ERROR');
    case 'TRIM':
      return args.length === 1 ? toText(args[0]).trim().replace(/ {2,}/g, ' ') : new FErr('#ERROR');
    case 'CLEAN':
      // eslint-disable-next-line no-control-regex
      return args.length === 1 ? toText(args[0]).replace(/[\x00-\x1f]/g, '') : new FErr('#ERROR');
    case 'CHAR': {
      if (args.length !== 1) return new FErr('#ERROR');
      const n = toNumber(args[0]);
      if (isErr(n)) return n;
      return n < 1 || n > 255 ? new FErr('#VALUE') : String.fromCharCode(Math.trunc(n));
    }
    case 'CODE': {
      if (args.length !== 1) return new FErr('#ERROR');
      const t = toText(args[0]);
      return t === '' ? new FErr('#VALUE') : t.charCodeAt(0);
    }
    case 'CONCATENATE':
      return args.length ? args.map(toText).join('') : new FErr('#ERROR');
    case 'EXACT':
      return args.length === 2 ? toText(args[0]) === toText(args[1]) : new FErr('#ERROR');
    case 'REPLACE': {
      if (args.length !== 4) return new FErr('#ERROR');
      const start = toNumber(args[1]);
      const len = toNumber(args[2]);
      if (isErr(start)) return start;
      if (isErr(len)) return len;
      if (start < 1 || len < 0) return new FErr('#VALUE');
      const t = toText(args[0]);
      const at = Math.trunc(start) - 1;
      return t.slice(0, at) + toText(args[3]) + t.slice(at + Math.trunc(len));
    }
    case 'ROUNDUP':
    case 'ROUNDDOWN': {
      if (!arity(1, 2)) return new FErr('#ERROR');
      const n = toNumber(args[0]);
      if (isErr(n)) return n;
      const d = args.length > 1 ? toNumber(args[1]) : 0;
      if (isErr(d)) return d;
      const f = Math.pow(10, Math.trunc(d));
      const scaled = parseFloat((Math.abs(n) * f).toPrecision(15));
      const x = (Math.sign(n) * (name === 'ROUNDUP' ? Math.ceil(scaled) : Math.floor(scaled))) / f;
      return Object.is(x, -0) ? 0 : x;
    }
    case 'MOD':
    case 'POWER':
    case 'LOG':
    case 'CEILING':
    case 'FLOOR': {
      if (!arity(name === 'LOG' || name === 'CEILING' || name === 'FLOOR' ? 1 : 2, 2)) return new FErr('#ERROR');
      const a = toNumber(args[0]);
      if (isErr(a)) return a;
      const defaults: Record<string, number> = { LOG: 10, CEILING: 1, FLOOR: 1 };
      const b = args.length > 1 ? toNumber(args[1]) : defaults[name];
      if (isErr(b)) return b;
      switch (name) {
        case 'MOD':
          return b === 0 ? new FErr('#DIV/0') : a - b * Math.floor(a / b);
        case 'POWER':
          return Math.pow(a, b);
        case 'LOG':
          return a <= 0 || b <= 0 || b === 1 ? new FErr('#VALUE') : Math.log(a) / Math.log(b);
        default: {
          if (b === 0) return 0;
          const q = parseFloat((a / b).toPrecision(15));
          return (name === 'CEILING' ? Math.ceil(q) : Math.floor(q)) * b;
        }
      }
    }
    case 'SQRT':
    case 'LN':
    case 'EXP':
    case 'SIGN': {
      if (args.length !== 1) return new FErr('#ERROR');
      const n = toNumber(args[0]);
      if (isErr(n)) return n;
      if (name === 'SQRT') return n < 0 ? new FErr('#VALUE') : Math.sqrt(n);
      if (name === 'LN') return n <= 0 ? new FErr('#VALUE') : Math.log(n);
      return name === 'EXP' ? Math.exp(n) : Math.sign(n);
    }
    case 'SUBSTITUTE': {
      if (args.length < 3 || args.length > 4) return new FErr('#ERROR');
      const text = toText(args[0]);
      const from = toText(args[1]);
      const to = toText(args[2]);
      if (from === '') return text;
      if (args.length === 3) return text.split(from).join(to);
      const nth = toNumber(args[3]);
      if (isErr(nth)) return nth;
      let at = -1;
      for (let k = 0; k < Math.trunc(nth); k++) {
        at = text.indexOf(from, at + 1);
        if (at < 0) return text;
      }
      return Math.trunc(nth) < 1 ? new FErr('#VALUE') : text.slice(0, at) + to + text.slice(at + from.length);
    }
  }
  return new FErr('#NAME?');
}

type Matcher = ((v: Scalar | FErr) => boolean) & {
  /** Set when the criterion is a plain equality (no wildcard / @cell), so an index can narrow the scan. */
  eq?: Scalar;
};

const hasCellNode = (n: Node): boolean => {
  let found = false;
  forEachNode(n, (x) => {
    if (x.k === 'cell') found = true;
  });
  return found;
};

const ERROR_TOLERANT = new Set(['ISBLANK', 'ISNUMBER', 'ISTEXT', 'ISDATE', 'ISBOOLEAN']);

/** Items of a multi-value (multi-select / contact list) cell. */
function splitItems(v: Scalar | FErr): string[] {
  if (isErr(v) || isBlank(v)) return [];
  return toText(v).split(',').map((s) => s.trim()).filter(Boolean);
}

/** ISO date from a date value (or ISO datetime / m/d/yyyy text); null for blank, #VALUE otherwise. */
function dateArg(v: Scalar | FErr): string | null | FErr {
  if (isErr(v)) return v;
  if (isBlank(v)) return null;
  if (typeof v !== 'string') return new FErr('#VALUE');
  const t = v.trim();
  if (DATE_RE.test(t)) return t;
  if (/^\d{4}-\d{2}-\d{2}T/.test(t)) return t.slice(0, 10);
  const us = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(t);
  if (us && +us[1] >= 1 && +us[1] <= 12 && +us[2] >= 1 && +us[2] <= 31) {
    return `${us[3]}-${us[1].padStart(2, '0')}-${us[2].padStart(2, '0')}`;
  }
  return new FErr('#VALUE');
}

/** VALUE(): text -> number (currency, thousands separators, percent, parentheses negatives) or date. */
function parseValue(v: Scalar): Scalar | FErr {
  if (typeof v === 'number') return v;
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (v === null || v === '') return null;
  if (typeof v !== 'string') return new FErr('#VALUE');
  const t = v.trim();
  const d = dateArg(t);
  if (typeof d === 'string') return d;
  let s = t.replace(/^\(([^()]*)\)$/, '-$1').replace(/^([-+]?)\$/, '$1').replace(/,/g, '');
  let pct = false;
  if (s.endsWith('%')) {
    pct = true;
    s = s.slice(0, -1);
  }
  if (s.trim() === '' || !Number.isFinite(Number(s))) return new FErr('#VALUE');
  return pct ? Number(s) / 100 : Number(s);
}

/** Normalised equality key matching compare() === 0 (case-insensitive text, numeric-like text equals numbers). */
function keyOf(x: Scalar): string {
  if (isBlank(x)) return '\0';
  return typeof x !== 'boolean' && numericLike(x) ? 'n' + Number(x) : 't' + toText(x).toLowerCase();
}

type KeyIndex = Map<string, number[]>;
const indexCache = new WeakMap<object, Map<number, KeyIndex>>();
const INDEX_MIN_ROWS = 32;

/** Positions (row numbers) per equality key of a column (every `stride`th value), built once per array. */
function indexFor(list: (Scalar | FErr)[], stride: number): { index: KeyIndex; fresh: boolean } {
  let byStride = indexCache.get(list);
  if (!byStride) indexCache.set(list, (byStride = new Map()));
  const hit = byStride.get(stride);
  if (hit) return { index: hit, fresh: false };
  const index: KeyIndex = new Map();
  for (let i = 0, row = 0; i < list.length; i += stride, row++) {
    const x = list[i];
    if (isErr(x)) continue;
    const k = keyOf(x);
    const at = index.get(k);
    if (at) at.push(row);
    else index.set(k, [row]);
  }
  byStride.set(stride, index);
  return { index, fresh: true };
}

/** Row number of the first exact match, using a cached hash index on larger lists. */
function exactIndex(search: Scalar, list: (Scalar | FErr)[], stride: number): number {
  if (list.length / stride < INDEX_MIN_ROWS) {
    const col: (Scalar | FErr)[] = [];
    for (let i = 0; i + stride <= list.length; i += stride) col.push(list[i]);
    return lookupIndex(search, col, 0);
  }
  return indexFor(list, stride).index.get(keyOf(search))?.[0] ?? -1;
}

function intArg(v: Val): number | FErr {
  const s = scalar(v);
  if (isErr(s)) return s;
  const n = toNumber(s);
  return isErr(n) ? n : Math.trunc(n);
}

/** Index of the match for `search` in `list`: exact (0), largest <= (1) or smallest >= (-1). -1 when none. */
function lookupIndex(search: Scalar, list: (Scalar | FErr)[], type: number): number {
  const same = (x: Scalar) => (isBlank(x) || isBlank(search) ? isBlank(x) && isBlank(search) : compare(x, search) === 0);
  if (type === 0) return list.findIndex((x) => !isErr(x) && same(x));
  let best = -1;
  for (let i = 0; i < list.length; i++) {
    const x = list[i];
    if (isErr(x) || isBlank(x)) continue;
    const c = compare(x, search);
    if (type > 0 ? c > 0 : c < 0) continue;
    if (best < 0 || (type > 0 ? compare(x, list[best] as Scalar) > 0 : compare(x, list[best] as Scalar) < 0)) best = i;
  }
  return best;
}

/** A SUMIF-style criterion: ">5", "<>x", "=a*", a plain value, or an expression using @cell. */
function matcherFromValue(c: Scalar): Matcher {
  let op = '=';
  let operand: Scalar = c;
  if (typeof c === 'string') {
    const m = /^(>=|<=|<>|>|<|=)?([\s\S]*)$/.exec(c)!;
    op = m[1] ?? '=';
    operand = m[2].trim() !== '' && Number.isFinite(Number(m[2])) ? Number(m[2]) : m[2];
  }
  if (operand === null || operand === '') {
    return (v) => (op === '<>' ? !isErr(v) && !isBlank(v) : op === '=' ? !isErr(v) && isBlank(v) : false);
  }
  if (typeof operand === 'boolean') operand = operand ? 1 : 0;
  if (op === '=' || op === '<>') {
    const wild = typeof operand === 'string' && /[*?]/.test(operand) ? wildcardRegExp(operand) : null;
    // A checked box counts as 1 and an unchecked one as 0, so COUNTIF([Done]:[Done], 1) works.
    const boolLike = operand === 0 || operand === 1;
    const m: Matcher = (v) => {
      if (isErr(v)) return false;
      const x = boolLike && typeof v === 'boolean' ? (v ? 1 : 0) : v;
      const eq = wild ? wild.test(toText(v)) : !isBlank(x) && compare(x, operand) === 0;
      return op === '=' ? eq : !eq;
    };
    if (op === '=' && !wild && !boolLike) m.eq = operand;
    return m;
  }
  const target = operand;
  return (v) => {
    if (isErr(v) || isBlank(v)) return false;
    const vNum = typeof v !== 'boolean' && numericLike(v);
    const comparable =
      typeof target === 'number' ? vNum : isDate(target) ? isDate(v) : !vNum && !isDate(v) && typeof v === 'string';
    if (!comparable) return false;
    const d = compare(v, target);
    return op === '>' ? d > 0 : op === '<' ? d < 0 : op === '>=' ? d >= 0 : d <= 0;
  };
}

function wildcardRegExp(pattern: string): RegExp {
  const body = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '[\\s\\S]*').replace(/\?/g, '[\\s\\S]');
  return new RegExp(`^${body}$`, 'i');
}

function makeCriterion(node: Node, ctx: EvalContext): Matcher | FErr {
  if (hasCellNode(node)) {
    return (v) => {
      const r = scalar(evaluate(node, { ...ctx, cell: v }));
      return !isErr(r) && toBool(r);
    };
  }
  const c = scalar(evaluate(node, ctx));
  return isErr(c) ? c : matcherFromValue(c);
}

function criteriaRange(node: Node, ctx: EvalContext): (Scalar | FErr)[] | FErr {
  const v = evaluate(node, ctx);
  if (isErr(v)) return v;
  if (!isRange(v)) return [v];
  return (v.cols ?? 1) > 1 ? new FErr('#ERROR') : v.range;
}

/** COLLECT / COUNTIF(S) / SUMIF(S) / AVERAGEIF(S): rows where every (range, criterion) pair matches. */
function conditional(name: string, argNodes: Node[], ctx: EvalContext): Val {
  const n = argNodes.length;
  const bad = new FErr('#ERROR');
  let target: Node | null;
  let pairFrom: number;
  switch (name) {
    case 'COUNTIF':
      if (n !== 2) return bad;
      target = null;
      pairFrom = 0;
      break;
    case 'COUNTIFS':
      if (n < 2 || n % 2) return bad;
      target = null;
      pairFrom = 0;
      break;
    case 'SUMIF':
    case 'AVERAGEIF':
      if (n < 2 || n > 3) return bad;
      target = n === 3 ? argNodes[2] : argNodes[0];
      pairFrom = 0;
      break;
    default:
      // SUMIFS, AVERAGEIFS, COLLECT: (target, range1, criterion1, ...)
      if (n < 3 || n % 2 === 0) return bad;
      target = argNodes[0];
      pairFrom = 1;
  }
  const tests: { rng: (Scalar | FErr)[]; match: Matcher }[] = [];
  for (let i = pairFrom; i + 1 < n; i += 2) {
    const rng = criteriaRange(argNodes[i], ctx);
    if (isErr(rng)) return rng;
    const match = makeCriterion(argNodes[i + 1], ctx);
    if (isErr(match)) return match;
    tests.push({ rng, match });
  }
  const len = tests[0].rng.length;
  if (tests.some((t) => t.rng.length !== len)) return bad;
  let targetVals: (Scalar | FErr)[] | null = null;
  if (target) {
    const t = criteriaRange(target, ctx);
    if (isErr(t)) return t;
    if (t.length !== len) return bad;
    targetVals = t;
  }
  let positions: number[] | null = null;
  const driver = len >= INDEX_MIN_ROWS ? tests.find((t) => t.match.eq !== undefined) : undefined;
  if (driver) {
    const { index, fresh } = indexFor(driver.rng, 1);
    if (fresh && !ctx.spend(len)) return new FErr('#LIMIT');
    positions = index.get(keyOf(driver.match.eq as Scalar)) ?? [];
  }
  const scanned = positions ? positions.length : len;
  if (!ctx.spend(scanned * tests.length)) return new FErr('#LIMIT');
  const hits: (Scalar | FErr)[] = [];
  let count = 0;
  for (let p = 0; p < scanned; p++) {
    const i = positions ? positions[p] : p;
    if (!tests.every((t) => t.match(t.rng[i]))) continue;
    count++;
    if (targetVals) hits.push(targetVals[i]);
  }
  if (name === 'COUNTIF' || name === 'COUNTIFS') return count;
  if (name === 'COLLECT') return { range: hits };
  const flat = flatten(hits);
  if (isErr(flat)) return flat;
  const nums = numbersOf(flat);
  const sum = nums.reduce((s, x) => s + x, 0);
  if (name.startsWith('SUM')) return sum;
  return nums.length ? sum / nums.length : new FErr('#DIV/0');
}

function finalize(v: Val): CellValue {
  if (isErr(v)) return v.code;
  if (isRange(v)) return '#ERROR';
  if (typeof v === 'number') {
    if (Number.isNaN(v)) return '#ERROR';
    if (!Number.isFinite(v)) return '#DIV/0';
    // Trim binary floating-point noise (0.1 + 0.2 → 0.3).
    return parseFloat(v.toPrecision(12));
  }
  // Smartsheet trims leading/trailing whitespace on text results.
  if (typeof v === 'string') return v.trim();
  return v;
}

/** Returns the formula that applies to a cell, if any. */
export function formulaFor(column: EngineColumn, raw: CellRaw | undefined): string | null {
  if (column.type === 'formula') return column.formula ?? null;
  if (typeof raw === 'string' && raw.startsWith('=') && raw.length > 1) return raw;
  return null;
}

/**
 * Validate a formula. Returns an error message or null.
 * `xrefNames` are the cross-sheet reference names defined on the sheet; when omitted, {references} are not checked.
 */
export function validateFormula(formula: string, columnNames: string[], xrefNames?: string[], summaryNames?: string[]): string | null {
  let node: Node;
  try {
    node = parseFormula(formula);
  } catch (e) {
    return e instanceof FormulaSyntaxError ? e.message : 'Unparseable formula';
  }
  const known = new Set(columnNames.map((n) => n.toLowerCase()));
  const knownRefs = xrefNames ? new Set(xrefNames.map((n) => n.toLowerCase())) : null;
  const knownFields = summaryNames ? new Set(summaryNames.map((n) => n.trim().toLowerCase())) : null;
  let problem: string | null = null;
  forEachNode(node, (n) => {
    if (problem) return;
    if (n.k === 'ref' && !known.has(n.name.toLowerCase())) problem = `Unknown column [${n.name}]`;
    else if ((n.k === 'colrange' || n.k === 'rowrange') && ![n.from, n.to].every((x) => known.has(x.toLowerCase()))) {
      problem = `Unknown column in range [${n.from}]:[${n.to}]`;
    } else if (n.k === 'xref' && knownRefs && !knownRefs.has(n.name.toLowerCase())) problem = `Unknown cross-sheet reference {${n.name}}`;
    else if (n.k === 'summary' && knownFields && !knownFields.has(n.name.toLowerCase())) problem = `Unknown summary field [${n.name}]#`;
    else if (n.k === 'call' && !FUNCTIONS.has(n.name)) problem = `Unknown function ${n.name}()`;
  });
  return problem;
}

export interface SheetEvaluator {
  /** Row ids in the order given to the evaluator. */
  rowIds: string[];
  /** Display value (errors are "#..." strings), computed lazily and memoized. */
  value(rowId: string, columnId: string): CellValue;
}

/**
 * Lazy per-cell evaluator for one sheet. Several evaluators that share `options.shared` can reference
 * each other through `options.xref`; a cell that depends on itself through other sheets yields
 * "#CIRCULAR REFERENCE" (within one sheet it stays "#CIRCULAR").
 */
export function createEvaluator(columns: EngineColumn[], rows: EngineRow[], options: ComputeOptions = {}): SheetEvaluator {
  const today = options.today ?? new Date().toISOString().slice(0, 10);
  const shared = options.shared ?? createEvalShared();
  const scope = options.scope ?? '';
  const colById = new Map(columns.map((c) => [c.id, c]));
  const colByName = new Map(columns.map((c) => [c.name.trim().toLowerCase(), c]));
  const colIndex = new Map(columns.map((c, i) => [c.id, i]));
  const rowById = new Map(rows.map((r) => [r.id, r]));
  const childrenOf = new Map<string, string[]>();
  for (const r of rows) {
    if (r.parentId && rowById.has(r.parentId)) {
      const list = childrenOf.get(r.parentId) ?? [];
      list.push(r.id);
      childrenOf.set(r.parentId, list);
    }
  }
  const parsed = new Map<string, Node | FErr>();
  const rootIds = rows.filter((r) => !r.parentId || !rowById.has(r.parentId)).map((r) => r.id);
  const rangeCache = new Map<string, Range>();
  const plainColumn = new Map<string, boolean>();
  const isPlainColumn = (c: EngineColumn): boolean => {
    let plain = plainColumn.get(c.id);
    if (plain === undefined) {
      plain = c.type !== 'formula' && !rows.some((r) => typeof r.cells[c.id] === 'string' && (r.cells[c.id] as string).startsWith('='));
      plainColumn.set(c.id, plain);
    }
    return plain;
  };
  const memo = new Map<string, Scalar | FErr>();
  const xrefCache = new Map<string, Val>();
  const summaryByName = new Map((options.summary ?? []).map((f) => [f.name.trim().toLowerCase(), f.value]));

  const parse = (f: string): Node | FErr => {
    let n = parsed.get(f);
    if (!n) {
      try {
        n = parseFormula(f);
      } catch {
        n = new FErr('#UNPARSEABLE');
      }
      parsed.set(f, n);
    }
    return n;
  };

  const valueById = (rowId: string, columnId: string): Scalar | FErr => {
    const row = rowById.get(rowId);
    const col = colById.get(columnId);
    if (!row || !col) return new FErr('#REF');
    const raw = row.cells[columnId];
    const formula = formulaFor(col, raw);
    if (formula === null) {
      if (raw === undefined || raw === '') return null;
      return raw as Scalar;
    }
    const key = scope + '\u0001' + rowId + '\u0000' + columnId;
    const cached = memo.get(key);
    if (cached !== undefined) return cached;
    const startedAt = shared.visiting.get(key);
    if (startedAt !== undefined) return new FErr(shared.depth > startedAt ? '#CIRCULAR REFERENCE' : '#CIRCULAR');
    shared.visiting.set(key, shared.depth);
    let result: Scalar | FErr;
    try {
      const node = parse(formula);
      if (isErr(node)) result = node;
      else {
        const v = evaluate(node, ctxFor(rowId, columnId));
        result = isRange(v) ? new FErr('#ERROR') : v;
      }
    } catch {
      result = new FErr('#ERROR');
    } finally {
      shared.visiting.delete(key);
    }
    memo.set(key, result);
    return result;
  };

  const asErr = (v: CellValue): Scalar | FErr => (isErrorValue(v) ? new FErr(v) : v);

  const resolveXRef = (name: string): Val => {
    const k = name.trim().toLowerCase();
    const hit = xrefCache.get(k);
    if (hit !== undefined) return hit;
    let out: Val;
    shared.depth++;
    try {
      const r = options.xref?.(name);
      if (!r) out = new FErr('#INVALID REF');
      else if ('error' in r) out = new FErr(r.error);
      else out = { range: r.values.map(asErr), cols: r.cols };
    } catch {
      out = new FErr('#ERROR');
    } finally {
      shared.depth--;
    }
    xrefCache.set(k, out);
    return out;
  };

  const columnSpan = (from: string, to: string): EngineColumn[] | null => {
    const a = colByName.get(from.trim().toLowerCase());
    const b = colByName.get(to.trim().toLowerCase());
    if (!a || !b) return null;
    const i = colIndex.get(a.id)!;
    const j = colIndex.get(b.id)!;
    return columns.slice(Math.min(i, j), Math.max(i, j) + 1);
  };

  const ctxFor = (rowId: string, columnId: string): EvalContext => ({
    rowId,
    columnId,
    today,
    ref: (rid, name) => {
      const col = colByName.get(name.trim().toLowerCase());
      return col ? valueById(rid, col.id) : new FErr('#REF');
    },
    colIdByName: (name) => colByName.get(name.trim().toLowerCase())?.id ?? null,
    children: (rid) => childrenOf.get(rid) ?? [],
    parent: (rid) => {
      const p = rowById.get(rid)?.parentId ?? null;
      return p && rowById.has(p) ? p : null;
    },
    siblings: (rid) => {
      const p = rowById.get(rid)?.parentId ?? null;
      const list = p && rowById.has(p) ? (childrenOf.get(p) ?? []) : rootIds;
      return list.filter((id) => id !== rid);
    },
    valueById,
    xref: resolveXRef,
    summary: (name) => {
      const k = name.trim().toLowerCase();
      if (!summaryByName.has(k)) return new FErr('#UNPARSEABLE');
      const v = summaryByName.get(k);
      return v === undefined || v === '' ? null : asErr(v as CellValue);
    },
    colRange: (from, to) => {
      const span = columnSpan(from, to);
      if (!span) return new FErr('#REF');
      const cacheKey = span.map((c) => c.id).join('\u0000');
      const cached = rangeCache.get(cacheKey);
      if (cached) return cached;
      const out: (Scalar | FErr)[] = [];
      for (const r of rows) for (const c of span) out.push(valueById(r.id, c.id));
      const range: Range = { range: out, cols: span.length };
      // Only ranges of plain values are shared: formula cells may see a different cycle state per caller.
      if (span.every(isPlainColumn)) rangeCache.set(cacheKey, range);
      return range;
    },
    rowRange: (rid, from, to) => {
      const span = columnSpan(from, to);
      return span ? { range: span.map((c) => valueById(rid, c.id)) } : new FErr('#REF');
    },
    spend: (n) => {
      shared.budget -= n;
      return shared.budget >= 0;
    },
  });

  return {
    rowIds: rows.map((r) => r.id),
    value: (rowId, columnId) => finalize(valueById(rowId, columnId)),
  };
}

/**
 * Evaluate every formula cell in a sheet.
 * Returns display values for every row/column (non-formula cells pass through).
 * Evaluation is lazy + memoized per cell, so dependency order across rows (CHILDREN/PARENT)
 * is resolved automatically; cycles yield "#CIRCULAR" instead of recursing forever.
 */
export function computeSheet(
  columns: EngineColumn[],
  rows: EngineRow[],
  options: ComputeOptions = {},
): Map<string, Record<string, CellValue>> {
  const ev = createEvaluator(columns, rows, options);
  const out = new Map<string, Record<string, CellValue>>();
  for (const r of rows) {
    const vals: Record<string, CellValue> = {};
    for (const c of columns) vals[c.id] = ev.value(r.id, c.id);
    out.set(r.id, vals);
  }
  return out;
}

/** Convenience: evaluate a single formula against one row's named values (no hierarchy). */
export function evaluateFormula(formula: string, values: Record<string, CellRaw> = {}, options: ComputeOptions = {}): CellValue {
  const columns: EngineColumn[] = Object.keys(values).map((name, i) => ({ id: `c${i}`, name, type: 'text' }));
  columns.push({ id: '__f', name: '__formula__', type: 'formula', formula });
  const cells: Record<string, CellRaw> = {};
  Object.values(values).forEach((v, i) => (cells[`c${i}`] = v));
  return computeSheet(columns, [{ id: 'r', parentId: null, cells }], options).get('r')!['__f'];
}
