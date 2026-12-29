/**
 * Pure, framework-free filter model and evaluation. Conditions are evaluated against computed
 * row values (formulas already evaluated). Dates are day keys ("YYYY-MM-DD"); "today" and the
 * current user are supplied by the caller so evaluation stays deterministic.
 */
import type { CellValue, Column } from './types.js';

export type FilterKind = 'text' | 'number' | 'date' | 'checkbox' | 'contact';

export type FilterOperator =
  | 'is'
  | 'isNot'
  | 'contains'
  | 'notContains'
  | 'startsWith'
  | 'isBlank'
  | 'isNotBlank'
  | 'greaterThan'
  | 'lessThan'
  | 'between'
  | 'before'
  | 'after'
  | 'today'
  | 'past'
  | 'future'
  | 'lastNDays'
  | 'nextNDays'
  | 'thisWeek'
  | 'thisMonth'
  | 'isChecked'
  | 'isUnchecked'
  | 'isMe'
  | 'isNotMe';

export const FILTER_OPERATORS: readonly FilterOperator[] = [
  'is',
  'isNot',
  'contains',
  'notContains',
  'startsWith',
  'isBlank',
  'isNotBlank',
  'greaterThan',
  'lessThan',
  'between',
  'before',
  'after',
  'today',
  'past',
  'future',
  'lastNDays',
  'nextNDays',
  'thisWeek',
  'thisMonth',
  'isChecked',
  'isUnchecked',
  'isMe',
  'isNotMe',
];

export interface FilterCondition {
  columnId: string;
  operator: FilterOperator;
  value?: string | number;
  /** Upper bound for "between". */
  value2?: string | number;
}
export interface FilterGroup {
  match: 'all' | 'any';
  conditions: FilterItem[];
}
export type FilterItem = FilterCondition | FilterGroup;

export interface FilterDefinition extends FilterGroup {
  /** Keep the ancestors of matching rows visible (Smartsheet's "Show parent rows of matches"). */
  showParents: boolean;
}
export const isFilterGroup = (item: FilterItem): item is FilterGroup => Array.isArray((item as FilterGroup).conditions);

export interface SavedFilter {
  id: string;
  sheetId: string;
  ownerEmail: string;
  name: string;
  shared: boolean;
  definition: FilterDefinition;
  createdAt: string;
}

export interface FilterContext {
  /** Today as a day key in the viewer's time zone. */
  today: string;
  /** Email of the current user, for "contact is me". */
  me: string;
  /** Display names by contact email, so contact conditions can match what the user sees. */
  contactNames?: ReadonlyMap<string, string | null>;
}

export const MAX_FILTER_CONDITIONS = 100;
const MAX_TEXT = 500;
const MAX_DAYS = 3650;

export const emptyFilter = (): FilterDefinition => ({ match: 'all', conditions: [], showParents: true });

/** How a column's values are compared. Formula columns follow their display format. */
export function columnKind(column: Pick<Column, 'type' | 'options'>): FilterKind {
  switch (column.type) {
    case 'number':
    case 'percent':
      return 'number';
    case 'date':
    case 'checkbox':
    case 'contact':
      return column.type;
    case 'createdBy':
    case 'modifiedBy':
      return 'contact';
    case 'createdAt':
    case 'modifiedAt':
      return 'date';
    case 'autoNumber': {
      const f = column.options.autoNumber;
      return f?.prefix || f?.suffix || f?.digits ? 'text' : 'number';
    }
    case 'formula': {
      const f = column.options.format;
      if (f === 'number' || f === 'percent' || f === 'currency') return 'number';
      return f === 'date' ? 'date' : 'text';
    }
    default:
      return 'text';
  }
}

const OPERATORS_BY_KIND: Record<FilterKind, readonly FilterOperator[]> = {
  text: ['is', 'isNot', 'contains', 'notContains', 'startsWith', 'isBlank', 'isNotBlank'],
  number: ['is', 'isNot', 'greaterThan', 'lessThan', 'between', 'isBlank', 'isNotBlank'],
  date: ['is', 'isNot', 'before', 'after', 'between', 'today', 'past', 'future', 'lastNDays', 'nextNDays', 'thisWeek', 'thisMonth', 'isBlank', 'isNotBlank'],
  checkbox: ['isChecked', 'isUnchecked'],
  contact: ['is', 'isNot', 'contains', 'notContains', 'isMe', 'isNotMe', 'isBlank', 'isNotBlank'],
};

export const operatorsFor = (kind: FilterKind): readonly FilterOperator[] => OPERATORS_BY_KIND[kind];

/** Number of operands the operator needs from the user (0, 1 or 2). */
export function operandCount(op: FilterOperator): 0 | 1 | 2 {
  switch (op) {
    case 'between':
      return 2;
    case 'is':
    case 'isNot':
    case 'contains':
    case 'notContains':
    case 'startsWith':
    case 'greaterThan':
    case 'lessThan':
    case 'before':
    case 'after':
    case 'lastNDays':
    case 'nextNDays':
      return 1;
    default:
      return 0;
  }
}

/* ------------------------------- helpers ------------------------------- */

export const isBlankValue = (v: CellValue | undefined): boolean => v === null || v === undefined || (typeof v === 'string' && v.trim() === '');

/** Day key for a local-time Date. */
export function localDayKey(d: Date): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

/** Normalise a value to a real calendar day key, or null. Accepts date-times ("2026-01-05T10:00Z"). */
export function dayKey(v: unknown): string | null {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v)) return null;
  const key = v.slice(0, 10);
  const [y, m, d] = key.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d));
  return t.getUTCFullYear() === y && t.getUTCMonth() === m - 1 && t.getUTCDate() === d ? key : null;
}

export function addDays(key: string, days: number): string {
  const [y, m, d] = key.split('-').map(Number);
  return new Date(Date.UTC(y, m - 1, d + days)).toISOString().slice(0, 10);
}

const weekStart = (key: string): string => {
  const [y, m, d] = key.split('-').map(Number);
  return addDays(key, -new Date(Date.UTC(y, m - 1, d)).getUTCDay());
};

function finiteNumber(v: unknown): number | null {
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  if (typeof v === 'string' && v.trim() !== '') {
    const n = Number(v.replace(/[,$\s]/g, ''));
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

const norm = (v: unknown): string => String(v ?? '').trim().toLowerCase();

/* ------------------------------ evaluation ----------------------------- */

/** False when an operand the operator needs is missing or malformed; such conditions are ignored. */
export function isConditionComplete(cond: FilterCondition, kind: FilterKind): boolean {
  if (!operatorsFor(kind).includes(cond.operator)) return false;
  switch (cond.operator) {
    case 'is':
    case 'isNot':
      if (kind === 'number') return finiteNumber(cond.value) !== null;
      if (kind === 'date') return dayKey(cond.value) !== null;
      return norm(cond.value) !== '';
    case 'contains':
    case 'notContains':
    case 'startsWith':
      return norm(cond.value) !== '';
    case 'greaterThan':
    case 'lessThan':
      return finiteNumber(cond.value) !== null;
    case 'before':
    case 'after':
      return dayKey(cond.value) !== null;
    case 'between':
      return kind === 'date'
        ? dayKey(cond.value) !== null && dayKey(cond.value2) !== null
        : finiteNumber(cond.value) !== null && finiteNumber(cond.value2) !== null;
    case 'lastNDays':
    case 'nextNDays': {
      const n = finiteNumber(cond.value);
      return n !== null && Number.isInteger(n) && n >= 0 && n <= MAX_DAYS;
    }
    default:
      return true;
  }
}

function matchesNumber(v: CellValue | undefined, cond: FilterCondition): boolean {
  const n = typeof v === 'number' && Number.isFinite(v) ? v : null;
  const a = finiteNumber(cond.value);
  switch (cond.operator) {
    case 'is':
      return n !== null && n === a;
    case 'isNot':
      return !(n !== null && n === a);
    case 'greaterThan':
      return n !== null && a !== null && n > a;
    case 'lessThan':
      return n !== null && a !== null && n < a;
    case 'between': {
      const b = finiteNumber(cond.value2);
      if (n === null || a === null || b === null) return false;
      return n >= Math.min(a, b) && n <= Math.max(a, b);
    }
    default:
      return false;
  }
}

function matchesDate(v: CellValue | undefined, cond: FilterCondition, ctx: FilterContext): boolean {
  const d = dayKey(v);
  const a = dayKey(cond.value);
  const { today } = ctx;
  switch (cond.operator) {
    case 'is':
      return d !== null && d === a;
    case 'isNot':
      return !(d !== null && d === a);
    case 'before':
      return d !== null && a !== null && d < a;
    case 'after':
      return d !== null && a !== null && d > a;
    case 'between': {
      const b = dayKey(cond.value2);
      if (d === null || a === null || b === null) return false;
      return d >= (a < b ? a : b) && d <= (a < b ? b : a);
    }
    case 'today':
      return d === today;
    case 'past':
      return d !== null && d < today;
    case 'future':
      return d !== null && d > today;
    case 'lastNDays': {
      const n = finiteNumber(cond.value);
      return d !== null && n !== null && d >= addDays(today, -n) && d <= today;
    }
    case 'nextNDays': {
      const n = finiteNumber(cond.value);
      return d !== null && n !== null && d >= today && d <= addDays(today, n);
    }
    case 'thisWeek': {
      const start = weekStart(today);
      return d !== null && d >= start && d <= addDays(start, 6);
    }
    case 'thisMonth':
      return d !== null && d.slice(0, 7) === today.slice(0, 7);
    default:
      return false;
  }
}

function matchesText(cond: FilterCondition, haystacks: string[]): boolean {
  const needle = norm(cond.value);
  switch (cond.operator) {
    case 'is':
      return haystacks.some((h) => h === needle);
    case 'isNot':
      return !haystacks.some((h) => h === needle);
    case 'contains':
      return haystacks.some((h) => h.includes(needle));
    case 'notContains':
      return !haystacks.some((h) => h.includes(needle));
    case 'startsWith':
      return haystacks.some((h) => h.startsWith(needle));
    default:
      return false;
  }
}

/** Does one cell value satisfy one condition? Conditions that are not complete never reach here. */
export function matchesCondition(column: Pick<Column, 'type' | 'options'>, value: CellValue | undefined, cond: FilterCondition, ctx: FilterContext): boolean {
  const kind = columnKind(column);
  if (kind === 'checkbox') return cond.operator === 'isChecked' ? value === true : value !== true;
  if (cond.operator === 'isBlank') return isBlankValue(value);
  if (cond.operator === 'isNotBlank') return !isBlankValue(value);
  switch (kind) {
    case 'number':
      return matchesNumber(value, cond);
    case 'date':
      return matchesDate(value, cond, ctx);
    case 'contact': {
      const email = norm(value);
      if (cond.operator === 'isMe') return email !== '' && email === norm(ctx.me);
      if (cond.operator === 'isNotMe') return email === '' || email !== norm(ctx.me);
      const name = typeof value === 'string' ? norm(ctx.contactNames?.get(value)) : '';
      return matchesText(cond, email === '' ? [] : [email, name].filter(Boolean));
    }
    default:
      return matchesText(cond, isBlankValue(value) ? [] : [norm(value)]);
  }
}

export interface FilterableRow {
  id: string;
  parentId: string | null;
  values: Record<string, CellValue>;
}

export interface FilterResult<T> {
  /** Rows to show, in their original order. */
  rows: T[];
  /** Rows that satisfy the conditions; the others in `rows` are only shown as parents. */
  matchIds: Set<string>;
  /** False when the definition has no usable conditions, in which case nothing is filtered. */
  active: boolean;
}

/** Conditions that refer to an existing column and have all their operands. */
export function usableConditions(def: FilterDefinition, columns: readonly Pick<Column, 'id' | 'type' | 'options'>[]): FilterCondition[] {
  const byId = new Map(columns.map((c) => [c.id, c]));
  const flatten = (items: readonly FilterItem[]): FilterCondition[] => items.reduce<FilterCondition[]>((out, item) => {
    if (isFilterGroup(item)) out.push(...flatten(item.conditions));
    else out.push(item);
    return out;
  }, []);
  return flatten(def.conditions).filter((c) => {
    const col = byId.get(c.columnId);
    return col !== undefined && isConditionComplete(c, columnKind(col));
  });
}

export function filterColumnIds(def: FilterDefinition): string[] {
  const visit = (items: readonly FilterItem[]): string[] =>
    items.flatMap((item) => isFilterGroup(item) ? visit(item.conditions) : [item.columnId]);
  return visit(def.conditions);
}

export function pruneFilterColumns(def: FilterDefinition, keep: (id: string) => boolean): FilterDefinition | null {
  const visit = (items: readonly FilterItem[]): FilterItem[] => items.reduce<FilterItem[]>((out, item) => {
    if (!isFilterGroup(item)) {
      if (keep(item.columnId)) out.push(item);
      return out;
    }
    const conditions = visit(item.conditions);
    if (conditions.length) out.push({ ...item, conditions });
    return out;
  }, []);
  const conditions = visit(def.conditions);
  return conditions.length ? { ...def, conditions } : null;
}

function usableNode(item: FilterItem, byId: Map<string, Pick<Column, 'id' | 'type' | 'options'>>): FilterItem | null {
  if (!isFilterGroup(item)) {
    const col = byId.get(item.columnId);
    return col && isConditionComplete(item, columnKind(col)) ? item : null;
  }
  const conditions = item.conditions.map((child) => usableNode(child, byId)).filter((child): child is FilterItem => child !== null);
  return conditions.length ? { ...item, conditions } : null;
}

/**
 * Filter rows given in tree order. With `showParents`, every ancestor of a matching row is kept so the
 * hierarchy stays readable; children are only shown when they match themselves.
 */
export function applyFilter<T extends FilterableRow>(
  rows: readonly T[],
  columns: readonly Pick<Column, 'id' | 'type' | 'options'>[],
  def: FilterDefinition | null,
  ctx: FilterContext,
): FilterResult<T> {
  if (!def) return { rows: [...rows], matchIds: new Set(rows.map((r) => r.id)), active: false };

  const byId = new Map(columns.map((c) => [c.id, c]));
  const root = usableNode(def, byId);
  if (!root) return { rows: [...rows], matchIds: new Set(rows.map((r) => r.id)), active: false };
  const test = (row: T, c: FilterCondition) => matchesCondition(byId.get(c.columnId)!, row.values[c.columnId], c, ctx);
  const matches = (row: T, item: FilterItem): boolean => isFilterGroup(item)
    ? (item.match === 'any' ? item.conditions.some((child) => matches(row, child)) : item.conditions.every((child) => matches(row, child)))
    : test(row, item);
  const matchIds = new Set<string>();
  for (const row of rows) {
    if (matches(row, root)) matchIds.add(row.id);
  }

  const keep = new Set(matchIds);
  if (def.showParents) {
    const rowById = new Map(rows.map((r) => [r.id, r]));
    const ancestors = new Set<string>();
    for (const id of matchIds) {
      let parent = rowById.get(id)?.parentId ?? null;
      while (parent && !ancestors.has(parent) && rowById.has(parent)) {
        ancestors.add(parent);
        parent = rowById.get(parent)!.parentId;
      }
    }
    for (const id of ancestors) keep.add(id);
  }
  return { rows: rows.filter((r) => keep.has(r.id)), matchIds, active: true };
}

/* ------------------------------ validation ----------------------------- */

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

const isOperator = (v: unknown): v is FilterOperator => typeof v === 'string' && (FILTER_OPERATORS as readonly string[]).includes(v);

function operand(v: unknown, name: string): ParseResult<string | number | undefined> {
  if (v === undefined || v === null) return { ok: true, value: undefined };
  if (typeof v === 'number' && Number.isFinite(v)) return { ok: true, value: v };
  if (typeof v === 'string' && v.length <= MAX_TEXT) return { ok: true, value: v };
  return { ok: false, error: `${name} must be a short string or a number.` };
}

/** Validate untrusted input (API body, localStorage) and return a normalised definition. */
const MAX_FILTER_DEPTH = 5;

export function parseFilterDefinition(input: unknown): ParseResult<FilterDefinition> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { ok: false, error: 'Filter definition must be an object.' };
  const o = input as Record<string, unknown>;
  const match = o.match ?? 'all';
  if (match !== 'all' && match !== 'any') return { ok: false, error: 'match must be "all" or "any".' };
  const showParents = o.showParents ?? true;
  if (typeof showParents !== 'boolean') return { ok: false, error: 'showParents must be true or false.' };
  if (!Array.isArray(o.conditions)) return { ok: false, error: 'conditions must be an array.' };
  if (o.conditions.length > MAX_FILTER_CONDITIONS) return { ok: false, error: `A filter can have at most ${MAX_FILTER_CONDITIONS} conditions.` };
  let conditionCount = 0;
  const parseItem = (raw: unknown, depth: number): ParseResult<FilterItem> => {
    if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) return { ok: false, error: 'Each condition must be an object.' };
    const c = raw as Record<string, unknown>;
    if (Array.isArray(c.conditions)) {
      if (depth >= MAX_FILTER_DEPTH) return { ok: false, error: `Filter groups can be nested at most ${MAX_FILTER_DEPTH} levels.` };
      const match = c.match ?? 'all';
      if (match !== 'all' && match !== 'any') return { ok: false, error: 'Group match must be "all" or "any".' };
      const children: FilterItem[] = [];
      for (const child of c.conditions) {
        const parsed = parseItem(child, depth + 1);
        if (!parsed.ok) return parsed;
        children.push(parsed.value);
      }
      return { ok: true, value: { match, conditions: children } };
    }
    conditionCount++;
    if (typeof c.columnId !== 'string' || !c.columnId || c.columnId.length > 100) return { ok: false, error: 'Each condition needs a columnId.' };
    if (!isOperator(c.operator)) return { ok: false, error: `Unknown operator "${String(c.operator)}".` };
    const value = operand(c.value, 'value');
    if (!value.ok) return value;
    const value2 = operand(c.value2, 'value2');
    if (!value2.ok) return value2;
    const cond: FilterCondition = { columnId: c.columnId, operator: c.operator };
    if (value.value !== undefined) cond.value = value.value;
    if (value2.value !== undefined) cond.value2 = value2.value;
    return { ok: true, value: cond };
  };
  const conditions: FilterItem[] = [];
  for (const raw of o.conditions) {
    const parsed = parseItem(raw, 0);
    if (!parsed.ok) return parsed;
    conditions.push(parsed.value);
  }
  if (conditionCount > MAX_FILTER_CONDITIONS) return { ok: false, error: `A filter can have at most ${MAX_FILTER_CONDITIONS} conditions.` };
  return { ok: true, value: { match, showParents, conditions } };
}
