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
  valueById(rowId: string, columnId: string): Scalar | FErr;
  today: string;
  xref(name: string): Val;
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
      const idx = lookupIndex(s, isRange(r) ? r.range : [r], mt);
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
      const firstCol: (Scalar | FErr)[] = [];
      for (let i = 0; i + cols <= table.range.length; i += cols) firstCol.push(table.range[i]);
      const idx = lookupIndex(s, firstCol, approx ? 1 : 0);
      return idx < 0 ? new FErr('#NO MATCH') : (table.range[idx * cols + (ci - 1)] ?? null);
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
      if (name === 'ISBLANK') return false;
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

type Matcher = (v: Scalar | FErr) => boolean;

const hasCellNode = (n: Node): boolean => {
  let found = false;
  forEachNode(n, (x) => {
    if (x.k === 'cell') found = true;
  });
  return found;
};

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
  if (op === '=' || op === '<>') {
    const wild = typeof operand === 'string' && /[*?]/.test(operand) ? wildcardRegExp(operand) : null;
    return (v) => {
      if (isErr(v)) return false;
      const eq = wild ? wild.test(toText(v)) : !isBlank(v) && compare(v, operand) === 0;
      return op === '=' ? eq : !eq;
    };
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
  if (!ctx.spend(len * tests.length)) return new FErr('#LIMIT');
  const hits: (Scalar | FErr)[] = [];
  let count = 0;
  for (let i = 0; i < len; i++) {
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
export function validateFormula(formula: string, columnNames: string[], xrefNames?: string[]): string | null {
  let node: Node;
  try {
    node = parseFormula(formula);
  } catch (e) {
    return e instanceof FormulaSyntaxError ? e.message : 'Unparseable formula';
  }
  const known = new Set(columnNames.map((n) => n.toLowerCase()));
  const knownRefs = xrefNames ? new Set(xrefNames.map((n) => n.toLowerCase())) : null;
  let problem: string | null = null;
  forEachNode(node, (n) => {
    if (problem) return;
    if (n.k === 'ref' && !known.has(n.name.toLowerCase())) problem = `Unknown column [${n.name}]`;
    else if ((n.k === 'colrange' || n.k === 'rowrange') && ![n.from, n.to].every((x) => known.has(x.toLowerCase()))) {
      problem = `Unknown column in range [${n.from}]:[${n.to}]`;
    } else if (n.k === 'xref' && knownRefs && !knownRefs.has(n.name.toLowerCase())) problem = `Unknown cross-sheet reference {${n.name}}`;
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
  const memo = new Map<string, Scalar | FErr>();
  const xrefCache = new Map<string, Val>();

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
    valueById,
    xref: resolveXRef,
    colRange: (from, to) => {
      const span = columnSpan(from, to);
      if (!span) return new FErr('#REF');
      const out: (Scalar | FErr)[] = [];
      for (const r of rows) for (const c of span) out.push(valueById(r.id, c.id));
      return { range: out, cols: span.length };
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
