/**
 * Pure aggregation, grouping and chart-series building over rows of computed values. Used by report
 * summaries/grouping, dashboard metric and chart widgets, and the browser (same code both sides).
 */
import { columnKind, dayKey, isBlankValue } from './filter.js';
import { sortRows, type SortKey } from './sort.js';
import type { CellValue, Column } from './types.js';

export type AggFn = 'count' | 'countFilled' | 'countBlank' | 'countDistinct' | 'sum' | 'avg' | 'min' | 'max' | 'checked' | 'unchecked';

export const AGG_FNS: readonly AggFn[] = ['count', 'countFilled', 'countBlank', 'countDistinct', 'sum', 'avg', 'min', 'max', 'checked', 'unchecked'];

export const AGG_LABELS: Record<AggFn, string> = {
  count: 'Count of rows',
  countFilled: 'Count of filled',
  countBlank: 'Count of blank',
  countDistinct: 'Count of distinct',
  sum: 'Sum',
  avg: 'Average',
  min: 'Minimum',
  max: 'Maximum',
  checked: 'Count checked',
  unchecked: 'Count unchecked',
};

/** Aggregations that never need a value column. */
export const isRowCount = (fn: AggFn): boolean => fn === 'count';
export const isAggFn = (v: unknown): v is AggFn => typeof v === 'string' && (AGG_FNS as readonly string[]).includes(v);

type TypedColumn = Pick<Column, 'id' | 'type' | 'options'> & { name?: string };

/** Aggregations that make sense for a column. */
export function aggFnsFor(column: Pick<Column, 'type' | 'options'>): AggFn[] {
  switch (columnKind(column)) {
    case 'number':
      return ['count', 'sum', 'avg', 'min', 'max', 'countFilled', 'countBlank', 'countDistinct'];
    case 'date':
      return ['count', 'min', 'max', 'countFilled', 'countBlank'];
    case 'checkbox':
      return ['count', 'checked', 'unchecked'];
    default:
      return ['count', 'countFilled', 'countBlank', 'countDistinct'];
  }
}

export type AggResult = number | string | null;

const finite = (v: CellValue | undefined): v is number => typeof v === 'number' && Number.isFinite(v);

/**
 * Aggregate values. Numeric functions ignore non-numbers (blanks, formula errors); "min"/"max" of a
 * date column return the earliest/latest day key. `sum` of nothing is 0; avg/min/max of nothing is null.
 */
export function aggregate(fn: AggFn, values: readonly (CellValue | undefined)[], kind: 'number' | 'date' | 'other' = 'number'): AggResult {
  switch (fn) {
    case 'count':
      return values.length;
    case 'countFilled':
      return values.filter((v) => !isBlankValue(v)).length;
    case 'countBlank':
      return values.filter((v) => isBlankValue(v)).length;
    case 'countDistinct':
      return new Set(values.filter((v) => !isBlankValue(v)).map((v) => String(v).trim().toLowerCase())).size;
    case 'checked':
      return values.filter((v) => v === true).length;
    case 'unchecked':
      return values.filter((v) => v !== true).length;
    case 'min':
    case 'max': {
      if (kind === 'date') {
        const days = values.map(dayKey).filter((d): d is string => d !== null).sort();
        return days.length ? (fn === 'min' ? days[0] : days[days.length - 1]) : null;
      }
      const nums = values.filter(finite);
      if (!nums.length) return null;
      return fn === 'min' ? Math.min(...nums) : Math.max(...nums);
    }
    case 'sum':
      return round(values.filter(finite).reduce((a, b) => a + b, 0));
    case 'avg': {
      const nums = values.filter(finite);
      return nums.length ? round(nums.reduce((a, b) => a + b, 0) / nums.length) : null;
    }
  }
}

const round = (n: number) => Math.round(n * 1e9) / 1e9;

const kindOf = (column: Pick<Column, 'type' | 'options'> | undefined): 'number' | 'date' | 'other' => {
  const k = column ? columnKind(column) : 'other';
  return k === 'number' || k === 'date' ? k : 'other';
};

export interface ValueRow {
  values: Record<string, CellValue>;
}

/** Aggregate one column of a set of rows. */
export function aggregateColumn(rows: readonly ValueRow[], column: TypedColumn | undefined, fn: AggFn): AggResult {
  if (!column) return isRowCount(fn) ? rows.length : null;
  return aggregate(fn, rows.map((r) => r.values[column.id]), kindOf(column));
}

/** Per-column summary values, e.g. for a report footer or group subtotal. Unknown columns are skipped. */
export function summarize(rows: readonly ValueRow[], columns: readonly TypedColumn[], summaries: Record<string, AggFn>): Record<string, AggResult> {
  const out: Record<string, AggResult> = {};
  for (const col of columns) {
    const fn = summaries[col.id];
    if (fn) out[col.id] = aggregateColumn(rows, col, fn);
  }
  return out;
}

/* -------------------------------- grouping ------------------------------- */

export interface GroupNode<T extends ValueRow> {
  columnId: string;
  /** Raw value (stringified); stable id of the group within its parent. */
  key: string;
  label: string;
  depth: number;
  /** All rows in this group, including those of nested groups. */
  rows: T[];
  children: GroupNode<T>[];
  summary: Record<string, AggResult>;
}

export const BLANK_LABEL = '(blank)';

export function displayLabel(v: CellValue | undefined, contactNames?: ReadonlyMap<string, string | null>): string {
  if (isBlankValue(v)) return BLANK_LABEL;
  if (v === true) return 'Yes';
  if (v === false) return 'No';
  if (typeof v === 'string') return contactNames?.get(v) || v;
  return String(v);
}

/**
 * Group rows by up to N columns. Groups are ordered by the group value in the given direction (blank
 * last); rows keep their incoming order inside each group.
 */
export function groupRows<T extends ValueRow>(
  rows: readonly T[],
  columns: readonly TypedColumn[],
  group: readonly SortKey[],
  summaries: Record<string, AggFn> = {},
  contactNames?: ReadonlyMap<string, string | null>,
  depth = 0,
): GroupNode<T>[] {
  const known = new Map(columns.map((c) => [c.id, c]));
  const [first, ...rest] = group.filter((g) => known.has(g.columnId));
  if (!first) return [];
  const col = known.get(first.columnId)!;
  const buckets = new Map<string, { value: CellValue; rows: T[] }>();
  for (const r of rows) {
    const v = r.values[first.columnId] ?? null;
    const key = isBlankValue(v) ? '' : String(v);
    const b = buckets.get(key) ?? { value: v, rows: [] };
    b.rows.push(r);
    buckets.set(key, b);
  }
  const pseudo = [...buckets.entries()].map(([key, b]) => ({ id: key, parentId: null, values: { [col.id]: b.value } as Record<string, CellValue> }));
  const ordered = sortRows(pseudo, [col], [first], { contactNames });
  return ordered.map((p) => {
    const b = buckets.get(p.id)!;
    return {
      columnId: col.id,
      key: p.id,
      label: displayLabel(b.value, col.type === 'contact' || col.type === 'createdBy' || col.type === 'modifiedBy' ? contactNames : undefined),
      depth,
      rows: b.rows,
      children: rest.length ? groupRows(b.rows, columns, rest, summaries, contactNames, depth + 1) : [],
      summary: summarize(b.rows, columns, summaries),
    };
  });
}

/* --------------------------------- charts -------------------------------- */

export type DateBucket = 'day' | 'week' | 'month' | 'quarter' | 'year';
export const DATE_BUCKETS: readonly DateBucket[] = ['day', 'week', 'month', 'quarter', 'year'];

export type ChartSort = 'natural' | 'category' | 'value' | 'valueDesc';
export const CHART_SORTS: readonly ChartSort[] = ['natural', 'category', 'value', 'valueDesc'];

export interface ChartSpec {
  categoryColumnId: string;
  /** Optional second dimension: one series per distinct value (stacked/grouped bars, multi-line). */
  seriesColumnId?: string;
  /** Column to aggregate; not needed for "count". */
  valueColumnId?: string;
  agg: AggFn;
  /** Bucket for date categories; defaults to month. */
  dateBucket?: DateBucket;
  /** Default: chronological for dates, largest first otherwise. */
  sort?: ChartSort;
  /** Keep the first N categories; additive aggregations lump the rest into "Other". */
  limit?: number;
}

export interface ChartSeries {
  name: string;
  values: (number | null)[];
}

export interface ChartData {
  categories: string[];
  series: ChartSeries[];
  /** Sum of all plotted values (null-safe); used for pie percentages. */
  total: number;
}

export const MAX_SERIES = 12;
export const MAX_CHART_CATEGORIES = 200;
export const OTHER_LABEL = 'Other';

const ADDITIVE: readonly AggFn[] = ['count', 'countFilled', 'countBlank', 'sum', 'checked', 'unchecked'];

/** Label for a date in a bucket. Weeks are labelled by their Monday. */
export function bucketDate(day: string, bucket: DateBucket): string {
  const y = +day.slice(0, 4);
  const m = +day.slice(5, 7);
  switch (bucket) {
    case 'year':
      return String(y);
    case 'quarter':
      return `${y}-Q${Math.floor((m - 1) / 3) + 1}`;
    case 'month':
      return day.slice(0, 7);
    case 'week': {
      const d = new Date(Date.UTC(y, m - 1, +day.slice(8, 10)));
      d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7));
      return d.toISOString().slice(0, 10);
    }
    default:
      return day;
  }
}

/** Why a chart spec cannot be drawn, or null when it is fine. */
export function chartSpecError(spec: ChartSpec, columns: readonly TypedColumn[]): string | null {
  const byId = new Map(columns.map((c) => [c.id, c]));
  if (!byId.has(spec.categoryColumnId)) return 'The category column no longer exists.';
  if (spec.seriesColumnId && !byId.has(spec.seriesColumnId)) return 'The series column no longer exists.';
  if (!isAggFn(spec.agg)) return 'Unknown aggregation.';
  if (!isRowCount(spec.agg)) {
    const v = spec.valueColumnId ? byId.get(spec.valueColumnId) : undefined;
    if (!v) return spec.valueColumnId ? 'The value column no longer exists.' : 'Choose a value column.';
    if (!aggFnsFor(v).includes(spec.agg)) return `"${AGG_LABELS[spec.agg]}" cannot be applied to that column.`;
  }
  return null;
}

/** Build chart series from rows. Throws nothing; call chartSpecError first to explain problems. */
export function buildChartData(rows: readonly ValueRow[], columns: readonly TypedColumn[], spec: ChartSpec, contactNames?: ReadonlyMap<string, string | null>): ChartData {
  const byId = new Map(columns.map((c) => [c.id, c]));
  const cat = byId.get(spec.categoryColumnId);
  if (!cat) return { categories: [], series: [], total: 0 };
  const catKind = columnKind(cat);
  const bucket = spec.dateBucket ?? 'month';
  const valueCol = spec.valueColumnId ? byId.get(spec.valueColumnId) : undefined;
  const seriesCol = spec.seriesColumnId ? byId.get(spec.seriesColumnId) : undefined;

  const label = (col: TypedColumn, v: CellValue | undefined): string => {
    if (columnKind(col) === 'date') {
      const d = dayKey(v);
      return d ? (col === cat ? bucketDate(d, bucket) : d) : BLANK_LABEL;
    }
    return displayLabel(v, col.type === 'contact' || col.type === 'createdBy' || col.type === 'modifiedBy' ? contactNames : undefined);
  };

  const categories: string[] = [];
  const seriesNames: string[] = [];
  const cells = new Map<string, ValueRow[]>();
  for (const r of rows) {
    const c = label(cat, r.values[cat.id]);
    const s = seriesCol ? label(seriesCol, r.values[seriesCol.id]) : '';
    if (!categories.includes(c)) categories.push(c);
    if (!seriesNames.includes(s)) seriesNames.push(s);
    const k = `${c}\u0000${s}`;
    const list = cells.get(k) ?? [];
    list.push(r);
    cells.set(k, list);
  }

  const calc = (list: readonly ValueRow[] | undefined): number | null => {
    if (!list?.length) return null;
    const v = isRowCount(spec.agg) ? list.length : aggregateColumn(list, valueCol, spec.agg);
    return typeof v === 'number' ? v : null;
  };
  const valueOf = (c: string, s: string) => calc(cells.get(`${c}\u0000${s}`));
  const totalOf = (c: string) => seriesNames.reduce((a, s) => a + (valueOf(c, s) ?? 0), 0);

  const sort = spec.sort ?? (catKind === 'date' ? 'category' : 'valueDesc');
  const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });
  let ordered = [...categories];
  if (sort === 'category') {
    ordered.sort((a, b) => (a === BLANK_LABEL ? 1 : b === BLANK_LABEL ? -1 : collator.compare(a, b)));
  } else if (sort === 'value' || sort === 'valueDesc') {
    const sign = sort === 'value' ? 1 : -1;
    const idx = new Map(categories.map((c, i) => [c, i]));
    ordered.sort((a, b) => sign * (totalOf(a) - totalOf(b)) || idx.get(a)! - idx.get(b)!);
  }

  const additive = ADDITIVE.includes(spec.agg);
  const limit = Math.max(1, Math.min(spec.limit ?? MAX_CHART_CATEGORIES, MAX_CHART_CATEGORIES));
  let lumped: string[] = [];
  if (ordered.length > limit) {
    lumped = additive ? ordered.slice(limit - 1) : [];
    ordered = additive ? ordered.slice(0, limit - 1) : ordered.slice(0, limit);
  }

  let names = seriesCol ? [...seriesNames] : [''];
  if (seriesCol && names.length > MAX_SERIES) {
    const tot = new Map(names.map((n) => [n, categories.reduce((a, c) => a + (valueOf(c, n) ?? 0), 0)]));
    names = names.sort((a, b) => tot.get(b)! - tot.get(a)!).slice(0, MAX_SERIES);
  }

  const series: ChartSeries[] = names.map((n) => {
    const values = ordered.map((c) => valueOf(c, n));
    if (lumped.length) {
      const rowsInOther = lumped.flatMap((c) => cells.get(`${c}\u0000${n}`) ?? []);
      values.push(calc(rowsInOther));
    }
    return { name: seriesCol ? n : valueCol ? `${AGG_LABELS[spec.agg]} of ${valueCol.name ?? valueCol.id}` : AGG_LABELS[spec.agg], values };
  });
  const outCategories = lumped.length ? [...ordered, OTHER_LABEL] : ordered;
  const total = series.reduce((a, s) => a + s.values.reduce<number>((x, v) => x + (v ?? 0), 0), 0);
  return { categories: outCategories, series, total: round(total) };
}

/** Single number for a metric widget. */
export function metricValue(rows: readonly ValueRow[], columns: readonly TypedColumn[], agg: AggFn, columnId?: string): AggResult {
  if (isRowCount(agg)) return rows.length;
  const col = columnId ? columns.find((c) => c.id === columnId) : undefined;
  return col ? aggregateColumn(rows, col, agg) : null;
}
