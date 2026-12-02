import type { CellValue, ColumnType } from '../types.js';
import { isErrorValue } from '../formula/engine.js';
import { mergeStyles, isEmptyStyle } from './style.js';
import type { CellStyle, CfCondition, CfNode, CfRuleDefinition, CfUnit } from './types.js';

export interface CfColumn {
  id: string;
  type: ColumnType;
}

export interface CfEvalContext {
  /** Today as YYYY-MM-DD in the viewer's time zone; passed in so evaluation stays pure. */
  today: string;
}

type Cell = CellValue | undefined;

const DATE_RE = /^\d{4}-\d{2}-\d{2}(?:[T ].*)?$/;
const DAY_MS = 86_400_000;

const dateOf = (v: unknown): string | null => (typeof v === 'string' && DATE_RE.test(v) ? v.slice(0, 10) : null);
const dayNumber = (d: string) => Date.UTC(+d.slice(0, 4), +d.slice(5, 7) - 1, +d.slice(8, 10)) / DAY_MS;

function numberOf(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v !== 'string' || v.trim() === '') return null;
  const n = Number(v.replace(/[,$\s]/g, ''));
  return Number.isFinite(n) ? n : null;
}

const text = (v: unknown) => String(v).trim().toLowerCase();

export function addUnits(date: string, amount: number, unit: CfUnit): string {
  if (unit === 'month') {
    const d = new Date(`${date}T00:00:00Z`);
    const day = d.getUTCDate();
    d.setUTCDate(1);
    d.setUTCMonth(d.getUTCMonth() + amount);
    const last = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 0)).getUTCDate();
    d.setUTCDate(Math.min(day, last));
    return d.toISOString().slice(0, 10);
  }
  return new Date((dayNumber(date) + amount * (unit === 'week' ? 7 : 1)) * DAY_MS).toISOString().slice(0, 10);
}

function isBlank(v: Cell, col: CfColumn | undefined): boolean {
  // An unticked checkbox counts as blank, as in Smartsheet.
  if (col?.type === 'checkbox') return v !== true;
  return v === null || v === undefined || (typeof v === 'string' && v.trim() === '');
}

function equalsOne(cell: NonNullable<Cell>, operand: string | number): boolean {
  const a = numberOf(cell);
  const b = numberOf(operand);
  if (typeof cell !== 'boolean' && a !== null && b !== null) return a === b;
  const da = dateOf(cell);
  const db = dateOf(operand);
  if (da && db) return da === db;
  return text(cell) === text(operand);
}

/** Ordering of cell vs operand when both are numbers or both are dates; null when not comparable. */
function compare(cell: NonNullable<Cell>, operand: string | number | undefined): number | null {
  if (operand === undefined) return null;
  const a = numberOf(cell);
  const b = numberOf(operand);
  if (typeof cell !== 'boolean' && a !== null && b !== null) return a - b;
  const da = dateOf(cell);
  const db = dateOf(operand);
  if (da && db) return dayNumber(da) - dayNumber(db);
  return null;
}

function evalCondition(c: CfCondition, values: Record<string, Cell>, columns: ReadonlyMap<string, CfColumn>, ctx: CfEvalContext): boolean {
  const col = columns.get(c.columnId);
  if (!col) return false;
  const v = values[c.columnId];
  if (isErrorValue(v)) return false;
  const operands = c.values ?? [];

  switch (c.op) {
    case 'blank':
      return isBlank(v, col);
    case 'notBlank':
      return !isBlank(v, col);
    case 'checked':
      return v === true;
    case 'unchecked':
      return v !== true;
  }

  const blank = isBlank(v, col);
  switch (c.op) {
    case 'eq':
      return !blank && operands.some((o) => equalsOne(v!, o));
    case 'neq':
      return blank || !operands.some((o) => equalsOne(v!, o));
    case 'contains':
      return !blank && operands.some((o) => text(v).includes(text(o)));
    case 'notContains':
      return blank || !operands.some((o) => text(v).includes(text(o)));
    case 'startsWith':
      return !blank && operands.some((o) => text(v).startsWith(text(o)));
    case 'endsWith':
      return !blank && operands.some((o) => text(v).endsWith(text(o)));
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte': {
      if (blank) return false;
      const d = compare(v!, operands[0]);
      if (d === null) return false;
      return c.op === 'gt' ? d > 0 : c.op === 'gte' ? d >= 0 : c.op === 'lt' ? d < 0 : d <= 0;
    }
  }

  const d = dateOf(v);
  if (!d) return false;
  const delta = dayNumber(d) - dayNumber(ctx.today);
  switch (c.op) {
    case 'today':
      return delta === 0;
    case 'yesterday':
      return delta === -1;
    case 'tomorrow':
      return delta === 1;
    case 'past':
      return delta < 0;
    case 'future':
      return delta > 0;
    case 'inLast':
      return d <= ctx.today && d >= addUnits(ctx.today, -(c.amount ?? 0), c.unit ?? 'day');
    case 'inNext':
      return d >= ctx.today && d <= addUnits(ctx.today, c.amount ?? 0, c.unit ?? 'day');
  }
  return false;
}

export function evalCondNode(node: CfNode, values: Record<string, Cell>, columns: ReadonlyMap<string, CfColumn>, ctx: CfEvalContext): boolean {
  if (node.type === 'condition') return evalCondition(node, values, columns, ctx);
  // An empty group matches nothing, so a half-built rule never paints the whole sheet.
  if (node.items.length === 0) return false;
  return node.op === 'and'
    ? node.items.every((n) => evalCondNode(n, values, columns, ctx))
    : node.items.some((n) => evalCondNode(n, values, columns, ctx));
}

/** Rules that can ever paint, in priority order (lowest position first). Call once per sheet, not per row. */
export function prepareRules<T extends CfRuleDefinition & { position: number }>(rules: readonly T[]): T[] {
  return rules.filter((r) => r.enabled).sort((a, b) => a.position - b.position);
}

export interface ResolveInput {
  /** Output of prepareRules. */
  rules: readonly CfRuleDefinition[];
  columns: readonly CfColumn[];
  /** Computed (display) values by column id; formulas must already be evaluated. */
  values: Record<string, Cell>;
  ctx: CfEvalContext;
  /** Static per-cell formats for this row, by column id. */
  staticFormats?: Record<string, CellStyle>;
}

/**
 * Resolve the style of every cell in one row.
 *
 * Precedence, property by property: a matching rule higher in the list beats one below it, and any rule
 * beats the cell's static format. Properties a winning rule leaves unset fall through to lower rules.
 * Only cells with a non-empty style appear in the result.
 */
export function resolveRowStyles(input: ResolveInput): Record<string, CellStyle> {
  const { rules, columns, values, ctx, staticFormats } = input;
  const byId = new Map(columns.map((c) => [c.id, c]));
  const fromRules: Record<string, CellStyle> = {};
  for (const rule of rules) {
    if (!evalCondNode(rule.condition, values, byId, ctx)) continue;
    const targets = rule.scope.type === 'row' ? columns.map((c) => c.id) : rule.scope.columnIds;
    for (const id of targets) {
      if (!byId.has(id)) continue;
      fromRules[id] = mergeStyles(rule.style, fromRules[id]);
    }
  }
  const out: Record<string, CellStyle> = {};
  for (const id of new Set([...Object.keys(fromRules), ...Object.keys(staticFormats ?? {})])) {
    const style = mergeStyles(staticFormats?.[id], fromRules[id]);
    if (!isEmptyStyle(style)) out[id] = style;
  }
  return out;
}
