/**
 * Saved sheet views: pure model, validation, reconciliation against the current columns, and diffing.
 * A view is display state only (filter, sort, columns, mode, collapsed rows). It never carries data and
 * never grants access: every view lives under a sheet and is only readable by people who can open it.
 */
import { parseFilterDefinition, type FilterDefinition, type ParseResult } from './filter.js';
import { MAX_SORT_KEYS, type SortKey } from './sort.js';
import { MAX_FROZEN_COLUMNS, type Column } from './types.js';

export type ViewMode = 'grid' | 'gantt' | 'card';
export const VIEW_MODES: readonly ViewMode[] = ['grid', 'gantt', 'card'];
export const MAX_VIEW_NAME = 100;
export const MAX_VIEW_IDS = 5000;

export interface ViewState {
  mode: ViewMode;
  /** Null = no filter. */
  filter: FilterDefinition | null;
  sort: SortKey[];
  hiddenColumns: string[];
  /** Column ids in display order; columns not listed follow in sheet order. Empty = sheet order. */
  columnOrder: string[];
  frozenColumns: number;
  /** Collapsed parent rows. Null = the view does not capture collapsed state. */
  collapsedRowIds: string[] | null;
}

export interface SavedView {
  id: string;
  sheetId: string;
  ownerEmail: string;
  name: string;
  shared: boolean;
  state: ViewState;
  createdAt: string;
  updatedAt: string;
}

export interface SheetViews {
  views: SavedView[];
  /** The calling user's default view (always one they can see), or null. */
  defaultViewId: string | null;
}

export const emptyViewState = (): ViewState => ({ mode: 'grid', filter: null, sort: [], hiddenColumns: [], columnOrder: [], frozenColumns: 0, collapsedRowIds: null });

const strings = (v: unknown, name: string, max: number): ParseResult<string[]> => {
  if (!Array.isArray(v) || v.length > max || !v.every((x) => typeof x === 'string' && x.length > 0 && x.length <= 100)) {
    return { ok: false, error: `${name} must be a list of ids.` };
  }
  return { ok: true, value: [...new Set(v as string[])] };
};

/** Validate untrusted input (API body, localStorage) into a normalised ViewState. Column existence is not checked. */
export function parseViewState(input: unknown): ParseResult<ViewState> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return { ok: false, error: 'View state must be an object.' };
  const o = input as Record<string, unknown>;
  const mode = o.mode ?? 'grid';
  if (!VIEW_MODES.includes(mode as ViewMode)) return { ok: false, error: 'mode must be grid, gantt or card.' };

  let filter: FilterDefinition | null = null;
  if (o.filter !== undefined && o.filter !== null) {
    const f = parseFilterDefinition(o.filter);
    if (!f.ok) return f;
    filter = f.value;
  }

  const sortRaw = o.sort ?? [];
  if (!Array.isArray(sortRaw) || sortRaw.length > MAX_SORT_KEYS) return { ok: false, error: `sort must be a list of at most ${MAX_SORT_KEYS} keys.` };
  const sort: SortKey[] = [];
  for (const k of sortRaw) {
    const key = k as Partial<SortKey> | null;
    if (typeof key !== 'object' || key === null || typeof key.columnId !== 'string' || !key.columnId || key.columnId.length > 100) return { ok: false, error: 'Each sort key needs a columnId.' };
    if (key.direction !== 'asc' && key.direction !== 'desc') return { ok: false, error: 'Sort direction must be asc or desc.' };
    sort.push({ columnId: key.columnId, direction: key.direction });
  }

  const hidden = strings(o.hiddenColumns ?? [], 'hiddenColumns', 500);
  if (!hidden.ok) return hidden;
  const order = strings(o.columnOrder ?? [], 'columnOrder', 500);
  if (!order.ok) return order;

  const frozen = o.frozenColumns ?? 0;
  if (typeof frozen !== 'number' || !Number.isInteger(frozen) || frozen < 0 || frozen > MAX_FROZEN_COLUMNS) {
    return { ok: false, error: `frozenColumns must be a whole number between 0 and ${MAX_FROZEN_COLUMNS}.` };
  }

  let collapsed: string[] | null = null;
  if (o.collapsedRowIds !== undefined && o.collapsedRowIds !== null) {
    const c = strings(o.collapsedRowIds, 'collapsedRowIds', MAX_VIEW_IDS);
    if (!c.ok) return c;
    collapsed = c.value;
  }
  return {
    ok: true,
    value: { mode: mode as ViewMode, filter, sort, hiddenColumns: hidden.value, columnOrder: order.value, frozenColumns: frozen, collapsedRowIds: collapsed },
  };
}

/** Column ids a state refers to (filter, sort, hidden, order), for save-time validation. */
export function viewColumnRefs(state: ViewState): string[] {
  return [...(state.filter?.conditions.map((c) => c.columnId) ?? []), ...state.sort.map((k) => k.columnId), ...state.hiddenColumns, ...state.columnOrder];
}

/** Columns in a view's display order. Unknown ids are ignored and unlisted columns keep sheet order at the end. */
export function orderColumns<T extends Pick<Column, 'id'>>(columns: readonly T[], order: readonly string[]): T[] {
  if (!order.length) return [...columns];
  const byId = new Map(columns.map((c) => [c.id, c]));
  const out: T[] = [];
  const seen = new Set<string>();
  for (const id of order) {
    const c = byId.get(id);
    if (c && !seen.has(id)) {
      seen.add(id);
      out.push(c);
    }
  }
  for (const c of columns) if (!seen.has(c.id)) out.push(c);
  return out;
}

export interface ReconciledView {
  state: ViewState;
  /** How many settings pointed at columns that no longer exist and were dropped. */
  droppedRefs: number;
}

/**
 * Make a stored state safe to apply to the sheet as it is now: references to deleted columns are dropped,
 * the primary column is never hidden, the column order lists every current column, and frozen is clamped.
 */
export function reconcileViewState(state: ViewState, columns: readonly Pick<Column, 'id' | 'isPrimary'>[]): ReconciledView {
  const known = new Set(columns.map((c) => c.id));
  const primary = new Set(columns.filter((c) => c.isPrimary).map((c) => c.id));
  let dropped = 0;
  const keep = (id: string) => (known.has(id) ? true : (dropped++, false));

  let filter: FilterDefinition | null = null;
  if (state.filter) {
    const conditions = state.filter.conditions.filter((c) => keep(c.columnId));
    filter = conditions.length ? { ...state.filter, conditions } : null;
  }
  const seen = new Set<string>();
  const sort = state.sort.filter((k) => keep(k.columnId) && !seen.has(k.columnId) && !!seen.add(k.columnId));
  const hiddenColumns = state.hiddenColumns.filter((id) => keep(id) && !primary.has(id));
  const columnOrder = state.columnOrder.length ? orderColumns(columns, state.columnOrder.filter((id) => keep(id))).map((c) => c.id) : [];
  return {
    droppedRefs: dropped,
    state: { ...state, filter, sort, hiddenColumns, columnOrder, frozenColumns: Math.max(0, Math.min(state.frozenColumns, MAX_FROZEN_COLUMNS, columns.length)) },
  };
}

export type ViewDifference = 'mode' | 'filter' | 'sort' | 'columns' | 'order' | 'frozen' | 'collapsed';

const sameJson = (a: unknown, b: unknown) => JSON.stringify(a) === JSON.stringify(b);
const sorted = (a: readonly string[]) => [...a].sort();

/** Filters with no conditions are the same as no filter. */
const filterKey = (f: FilterDefinition | null) => (f && f.conditions.length ? f : null);

/**
 * What differs between a view and the current state, after reconciling both against the current columns
 * (so a deleted column never makes a view look modified). The collapsed state is only compared when the view captures it.
 */
export function diffViewState(view: ViewState, current: ViewState, columns: readonly Pick<Column, 'id' | 'isPrimary'>[]): ViewDifference[] {
  const a = reconcileViewState(view, columns).state;
  const b = reconcileViewState(current, columns).state;
  const full = (s: ViewState) => orderColumns(columns, s.columnOrder).map((c) => c.id);
  const out: ViewDifference[] = [];
  if (a.mode !== b.mode) out.push('mode');
  if (!sameJson(filterKey(a.filter), filterKey(b.filter))) out.push('filter');
  if (!sameJson(a.sort, b.sort)) out.push('sort');
  if (!sameJson(sorted(a.hiddenColumns), sorted(b.hiddenColumns))) out.push('columns');
  if (!sameJson(full(a), full(b))) out.push('order');
  if (a.frozenColumns !== b.frozenColumns) out.push('frozen');
  if (a.collapsedRowIds && !sameJson(sorted(a.collapsedRowIds), sorted(b.collapsedRowIds ?? []))) out.push('collapsed');
  return out;
}

export const isViewModified = (view: ViewState, current: ViewState, columns: readonly Pick<Column, 'id' | 'isPrimary'>[]): boolean =>
  diffViewState(view, current, columns).length > 0;

/** Plain-language summary of the differences, for the "modified" indicator tooltip. */
export function describeDifferences(diff: readonly ViewDifference[]): string {
  const label: Record<ViewDifference, string> = {
    mode: 'view type',
    filter: 'filter',
    sort: 'sort',
    columns: 'hidden columns',
    order: 'column order',
    frozen: 'frozen columns',
    collapsed: 'collapsed rows',
  };
  return diff.map((d) => label[d]).join(', ');
}

/** Rows to keep collapsed: ids that are not parents any more are dropped. */
export function reconcileCollapsed(collapsed: readonly string[], parentIds: ReadonlySet<string>): string[] {
  return collapsed.filter((id) => parentIds.has(id));
}
