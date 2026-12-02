/**
 * Hierarchy-aware sorting: siblings are ordered within their parent and every subtree stays
 * attached to its parent. Blank values always sort last, whatever the direction.
 */
import { columnKind, dayKey, isBlankValue, type FilterKind } from './filter.js';
import { SORT_GAP, type RowPlacement } from './hierarchy.js';
import type { CellValue, Column } from './types.js';

export type SortDirection = 'asc' | 'desc';

export interface SortKey {
  columnId: string;
  direction: SortDirection;
}

export const MAX_SORT_KEYS = 3;

export interface SortableRow {
  id: string;
  parentId: string | null;
  values: Record<string, CellValue>;
}

export interface SortOptions {
  /** Display names by contact email; contact columns sort by name when known, else by email. */
  contactNames?: ReadonlyMap<string, string | null>;
}

type SortColumn = Pick<Column, 'id' | 'type' | 'options'>;

const collator = new Intl.Collator('en', { numeric: true, sensitivity: 'base' });

/** Keys that refer to an existing column, first occurrence of each column only, capped at MAX_SORT_KEYS. */
export function usableSortKeys(keys: readonly SortKey[], columns: readonly SortColumn[]): SortKey[] {
  const ids = new Set(columns.map((c) => c.id));
  const seen = new Set<string>();
  const out: SortKey[] = [];
  for (const k of keys) {
    if (!ids.has(k.columnId) || seen.has(k.columnId)) continue;
    seen.add(k.columnId);
    out.push(k);
  }
  return out.slice(0, MAX_SORT_KEYS);
}

/** Order of cell classes within a column: proper values, then values of the wrong type, then blanks. */
interface Ranked {
  rank: 0 | 1 | 2;
  num: number;
  text: string;
}

function rankValue(kind: FilterKind, v: CellValue | undefined, opts: SortOptions): Ranked {
  if (kind === 'checkbox') return { rank: 0, num: v === true ? 1 : 0, text: '' };
  if (isBlankValue(v)) return { rank: 2, num: 0, text: '' };
  switch (kind) {
    case 'number':
      return typeof v === 'number' && Number.isFinite(v) ? { rank: 0, num: v, text: '' } : { rank: 1, num: 0, text: String(v) };
    case 'date': {
      const d = dayKey(v);
      return d ? { rank: 0, num: 0, text: d } : { rank: 1, num: 0, text: String(v) };
    }
    case 'contact': {
      const email = String(v);
      return { rank: 0, num: 0, text: opts.contactNames?.get(email) || email };
    }
    default:
      return { rank: 0, num: 0, text: String(v) };
  }
}

function compareRanked(a: Ranked, b: Ranked, kind: FilterKind): number {
  if (a.rank !== b.rank) return a.rank - b.rank;
  if (a.rank === 2) return 0;
  if (a.rank === 0 && (kind === 'number' || kind === 'checkbox')) return a.num - b.num;
  if (a.rank === 0 && kind === 'date') return a.text < b.text ? -1 : a.text > b.text ? 1 : 0;
  return collator.compare(a.text, b.text);
}

/**
 * Sort rows given in tree order. Returns the rows in new tree order; ties keep their input order.
 * Rows whose parent is not in the list are treated as top-level.
 */
export function sortRows<T extends SortableRow>(rows: readonly T[], columns: readonly SortColumn[], keys: readonly SortKey[], opts: SortOptions = {}): T[] {
  const usable = usableSortKeys(keys, columns);
  if (usable.length === 0) return [...rows];

  const byId = new Map(columns.map((c) => [c.id, c]));
  const plan = usable.map((k) => ({ columnId: k.columnId, kind: columnKind(byId.get(k.columnId)!), sign: k.direction === 'desc' ? -1 : 1 }));
  const index = new Map(rows.map((r, i) => [r.id, i]));
  const ranked = new Map<string, Ranked[]>(rows.map((r) => [r.id, plan.map((p) => rankValue(p.kind, r.values[p.columnId], opts))]));

  const compare = (a: T, b: T): number => {
    const ra = ranked.get(a.id)!;
    const rb = ranked.get(b.id)!;
    for (let i = 0; i < plan.length; i++) {
      const sign = ra[i].rank === 0 && rb[i].rank === 0 ? plan[i].sign : 1;
      const c = compareRanked(ra[i], rb[i], plan[i].kind) * sign;
      if (c !== 0) return c;
    }
    return index.get(a.id)! - index.get(b.id)!;
  };

  const children = new Map<string | null, T[]>();
  for (const r of rows) {
    const key = r.parentId && index.has(r.parentId) ? r.parentId : null;
    const list = children.get(key) ?? [];
    list.push(r);
    children.set(key, list);
  }
  for (const list of children.values()) list.sort(compare);

  const out: T[] = [];
  const seen = new Set<string>();
  const visit = (parent: string | null) => {
    for (const r of children.get(parent) ?? []) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      out.push(r);
      visit(r.id);
    }
  };
  visit(null);
  for (const r of rows) if (!seen.has(r.id)) out.push(r);
  return out;
}

/**
 * Placements that make the stored order equal the sorted order. Only sibling groups whose order
 * actually changes are renumbered, so an already-sorted sheet produces no updates.
 */
export function planSort<T extends SortableRow & { sortOrder: number }>(rows: readonly T[], columns: readonly SortColumn[], keys: readonly SortKey[], opts: SortOptions = {}): RowPlacement[] {
  const ids = new Set(rows.map((r) => r.id));
  const groupKey = (r: T) => (r.parentId && ids.has(r.parentId) ? r.parentId : null);
  const current = new Map<string | null, T[]>();
  for (const r of rows) {
    const list = current.get(groupKey(r)) ?? [];
    list.push(r);
    current.set(groupKey(r), list);
  }
  const sorted = new Map<string | null, T[]>();
  for (const r of sortRows(rows, columns, keys, opts)) {
    const list = sorted.get(groupKey(r)) ?? [];
    list.push(r);
    sorted.set(groupKey(r), list);
  }

  const placements: RowPlacement[] = [];
  for (const [key, after] of sorted) {
    const before = [...(current.get(key) ?? [])].sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : 1));
    if (before.every((r, i) => r.id === after[i].id)) continue;
    after.forEach((r, i) => placements.push({ id: r.id, parentId: r.parentId, sortOrder: (i + 1) * SORT_GAP }));
  }
  return placements;
}
