import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  applyFilter,
  can,
  columnKind,
  copyGrid,
  describeSkips,
  emptyFilter,
  findMatches,
  formatGroups,
  hideCollapsed,
  HistoryStack,
  localDayKey,
  MAX_FROZEN_COLUMNS,
  orderColumns,
  parseFilterDefinition,
  parseTsv,
  planClear,
  planFill,
  planFillKey,
  planPaste,
  planRestore,
  planTreeRestore,
  rangeOf,
  rangeTarget,
  remapRowIds,
  resolveColumnView,
  rowsTarget,
  serializeTsv,
  snapshotRows,
  sortRows,
  stepMatch,
  usableSortKeys,
  applyRowDeltas,
  withDescendants,
  type CellRange,
  type CellRaw,
  type CellStyle,
  type CellValue,
  type CfRule,
  type Column,
  type EditPlan,
  type FillDir,
  type FilterDefinition,
  type HistoryEntry,
  type Me,
  type Row,
  type RowSnapshot,
  type SavedFilter,
  type SelectionTarget,
  type SheetPayload,
  type SheetSettings,
  type SortKey,
  type StylePatch,
  type ViewState, isCalculatedType, isSystemType } from '@gridworks/shared';
import { api, type Contact, type FormatPatch, type RowsOrDelta } from '../api';

type RowsUpdate = Row[] | ((prev: Row[]) => Row[]);
const chain = (a: RowsUpdate | null, b: RowsUpdate): RowsUpdate => (a === null ? b : (prev) => (typeof b === 'function' ? b(typeof a === 'function' ? a(prev) : a) : b));
import { ViewsMenu } from '../components/ViewsMenu';
import { useSheetViews } from '../views/useSheetViews';
import { AutomationDialog } from '../components/AutomationDialog';
import { CardView } from '../components/CardView';
import { ColumnDialog } from '../components/ColumnDialog';
import { ColumnHeaderMenu, HiddenColumnsMenu } from '../components/ColumnMenus';
import { FilterDialog, type FilterDraftSource } from '../components/FilterDialog';
import { FilterMenu } from '../components/FilterMenu';
import { FindBar } from '../components/FindBar';
import { FormBuilder } from '../components/FormBuilder';
import { ConditionalFormattingDialog } from '../components/ConditionalFormattingDialog';
import { ExportMenu } from '../components/ExportMenu';
import { MenuButton } from '../components/MenuButton';
import { ImportDialog } from '../components/ImportDialog';
import { FormatToolbar, type FormatScope } from '../components/FormatToolbar';
import { PresenceBar } from '../components/PresenceBar';
import { useSheetRealtime } from '../realtime/useSheetRealtime';
import { GanttView } from '../components/GanttView';
import { Grid, type RowCommand, type Selection } from '../components/Grid';
import { RowPanel } from '../components/RowPanel';
import { FavoriteStar } from '../components/FavoriteStar';
import { ShareDialog } from '../components/ShareDialog';
import { SortDialog } from '../components/SortDialog';
import { SummaryPanel } from '../components/SummaryPanel';
import { editorText, formatValue, parseEditorText } from '../format';
import { applyFormatChanges, useCellStyles } from '../formatting/cellStyles';
import { Link } from '../router';

type View = 'grid' | 'gantt' | 'card';
const NO_STYLE: CellStyle = {};

interface ActiveFilter {
  savedId: string | null;
  name: string;
  definition: FilterDefinition;
}

/** Column layout owned by the active saved view; it replaces the sheet's own settings while a view is open. */
interface ColOverride {
  frozenColumns: number;
  hiddenColumns: string[];
  columnOrder: string[];
}

function parseColOverride(raw: unknown): ColOverride | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Partial<ColOverride>;
  const ids = (v: unknown) => Array.isArray(v) && v.every((x) => typeof x === 'string');
  if (!ids(o.hiddenColumns) || !ids(o.columnOrder) || typeof o.frozenColumns !== 'number') return null;
  return { frozenColumns: o.frozenColumns, hiddenColumns: o.hiddenColumns!, columnOrder: o.columnOrder! };
}

const NO_FINDS: Map<string, Set<string>> = new Map();

function readStored<T>(key: string, parse: (raw: unknown) => T | null): T | null {
  try {
    const text = localStorage.getItem(key);
    return text ? parse(JSON.parse(text)) : null;
  } catch {
    return null;
  }
}

function parseSortKeys(raw: unknown): SortKey[] | null {
  if (!Array.isArray(raw)) return null;
  const keys = raw.filter(
    (k): k is SortKey => typeof k === 'object' && k !== null && typeof (k as SortKey).columnId === 'string' && ((k as SortKey).direction === 'asc' || (k as SortKey).direction === 'desc'),
  );
  return keys.slice(0, 3);
}

function parseActiveFilter(raw: unknown): ActiveFilter | null {
  if (typeof raw !== 'object' || raw === null) return null;
  const o = raw as Record<string, unknown>;
  const def = parseFilterDefinition(o.definition);
  if (!def.ok || typeof o.name !== 'string') return null;
  return { savedId: typeof o.savedId === 'string' ? o.savedId : null, name: o.name, definition: def.value };
}

export function SheetPage({ sheetId, me, internalDomains }: { sheetId: string; me: Me; internalDomains: string[] }) {
  const sortStorageKey = `gridworks.sort.${sheetId}`;
  const filterStorageKey = `gridworks.filter.${me.email}.${sheetId}`;
  const [data, setData] = useState<SheetPayload | null>(null);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [toast, setToast] = useState<string | null>(null);
  const [view, setView] = useState<View>(() => (localStorage.getItem(`gridworks.view.${sheetId}`) as View) || 'grid');
  const [collapsed, setCollapsed] = useState<Set<string>>(new Set());
  const [selected, setSelected] = useState<Selection | null>(null);
  const [extent, setExtent] = useState<Selection | null>(null);
  const [selectedRows, setSelectedRows] = useState<Set<string>>(new Set());
  const history = useRef(new HistoryStack<HistoryEntry>());
  const historyBusy = useRef(false);
  const [, setHistoryTick] = useState(0);
  const touchHistory = () => setHistoryTick((n) => n + 1);
  const colViewKey = `gridworks.cols.${me.email}.${sheetId}`;
  const [localView, setLocalView] = useState<{ frozenColumns?: number; hiddenColumns?: string[] }>(() => readStored(colViewKey, (o) => (typeof o === 'object' && o !== null ? (o as { frozenColumns?: number; hiddenColumns?: string[] }) : null)) ?? {});
  const [colMenu, setColMenu] = useState<{ colId: string; anchor: DOMRect } | null>(null);
  const overrideKey = `gridworks.viewcols.${me.email}.${sheetId}`;
  const [colOverride, setColOverrideState] = useState<ColOverride | null>(() => readStored(overrideKey, parseColOverride));
  const setColOverride = (next: ColOverride | null) => {
    setColOverrideState(next);
    if (next) localStorage.setItem(overrideKey, JSON.stringify(next));
    else localStorage.removeItem(overrideKey);
  };
  const [panel, setPanel] = useState<'row' | 'summary' | null>(null);
  const [panelRowId, setPanelRowId] = useState<string | null>(null);
  const [columnDialog, setColumnDialog] = useState<{ column: Column | null } | null>(null);
  const [formsOpen, setFormsOpen] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [automating, setAutomating] = useState(false);
  const [cfOpen, setCfOpen] = useState(false);
  const [contacts, setContacts] = useState<Contact[]>([]);
  const [formulaText, setFormulaText] = useState('');
  const [focusToken, setFocusToken] = useState(0);
  const refocus = () => setFocusToken((n) => n + 1);
  const [sortKeys, setSortKeys] = useState<SortKey[]>(() => readStored(sortStorageKey, parseSortKeys) ?? []);
  const [activeFilter, setActiveFilterState] = useState<ActiveFilter | null>(null);
  const [savedFilters, setSavedFilters] = useState<SavedFilter[]>([]);
  const [filterDialog, setFilterDialog] = useState<FilterDraftSource | null>(null);
  const [sortDialog, setSortDialog] = useState(false);
  const [importing, setImporting] = useState(false);
  const [find, setFind] = useState<{ open: boolean; query: string; caseSensitive: boolean; index: number; focus: number }>({ open: false, query: '', caseSensitive: false, index: 0, focus: 0 });
  const [revealToken, setRevealToken] = useState(0);

  const load = useCallback(async () => {
    try {
      setData(await api.sheet(sheetId));
      setLoadError(null);
      api.contacts(sheetId).then(setContacts, () => undefined);
    } catch (e) {
      setLoadError((e as Error).message);
    }
  }, [sheetId]);
  useEffect(() => {
    setData(null);
    setSelected(null);
    setExtent(null);
    setSelectedRows(new Set());
    history.current.clear();
    touchHistory();
    load();
  }, [load, me.email]);
  const live = useSheetRealtime({
    sheetId,
    me: me.email,
    refresh: async (stillValid, changed) => {
      if (changed) {
        const { delta } = await api.rowsDelta(sheetId, changed.rowIds, changed.columnIds);
        if (delta) {
          if (stillValid()) setData((d) => (d ? { ...d, rows: applyRowDeltas(d.rows, delta) } : d));
          return;
        }
      }
      const next = await api.sheet(sheetId);
      if (stillValid()) setData(next);
    },
  });
  useEffect(() => {
    live.setMyCell(selected ? { rowId: selected.rowId, columnId: selected.colId } : null);
  }, [selected?.rowId, selected?.colId]);
  // Notification links look like /sheets/<id>?row=<rowId>
  const hasData = data !== null;
  useEffect(() => {
    const open = () => {
      const id = new URLSearchParams(window.location.search).get('row');
      if (id) {
        setPanelRowId(id);
        setPanel('row');
      }
    };
    if (hasData) open();
    window.addEventListener('popstate', open);
    return () => window.removeEventListener('popstate', open);
  }, [hasData]);
  const presenceMarks = useMemo(() => {
    const m = new Map<string, { color: string; label: string }>();
    for (const u of live.others) if (u.cell) m.set(`${u.cell.rowId}:${u.cell.columnId}`, { color: u.color, label: u.displayName || u.email });
    return m;
  }, [live.others]);
  useEffect(() => localStorage.setItem(`gridworks.view.${sheetId}`, view), [view, sheetId]);
  useEffect(() => {
    setActiveFilterState(readStored(filterStorageKey, parseActiveFilter));
    api.filters(sheetId).then(setSavedFilters, () => undefined);
  }, [sheetId, filterStorageKey]);

  const setActiveFilter = (next: ActiveFilter | null) => {
    setActiveFilterState(next);
    if (next) localStorage.setItem(filterStorageKey, JSON.stringify(next));
    else localStorage.removeItem(filterStorageKey);
  };
  const changeSort = (keys: SortKey[]) => {
    setSortKeys(keys);
    if (keys.length) localStorage.setItem(sortStorageKey, JSON.stringify(keys));
    else localStorage.removeItem(sortStorageKey);
  };

  const flash = (msg: string) => {
    setToast(msg);
    setTimeout(() => setToast((t) => (t === msg ? null : t)), 6000);
  };
  const editLink = async () => {
    if (!data || !selected || !perm.editCells) return;
    const col = data.columns.find((c) => c.id === selected.colId);
    if (!col || !['text', 'number', 'date'].includes(col.type)) return flash('Links can be added to text, number and date cells.');
    const current = data.cellLinks?.[selected.rowId]?.[selected.colId] ?? '';
    const next = window.prompt('Link address (https://, or an email address). Leave empty to remove the link.', current);
    if (next === null || next.trim() === current) return;
    const r = await guard(() => api.setCellLink(sheetId, selected.rowId, selected.colId, next.trim() === '' ? null : next));
    if (!r) return;
    setData((d) => {
      if (!d) return d;
      const links = { ...(d.cellLinks ?? {}) };
      const forRow = { ...(links[r.rowId] ?? {}) };
      if (r.url) forRow[r.columnId] = r.url;
      else delete forRow[r.columnId];
      if (Object.keys(forRow).length) links[r.rowId] = forRow;
      else delete links[r.rowId];
      return { ...d, cellLinks: links };
    });
  };
  const guard = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (e) {
      flash((e as Error).message);
      return undefined;
    }
  };
  const toUpdate = (r: RowsOrDelta): RowsUpdate => r.rows ?? ((prev: Row[]) => applyRowDeltas(prev, r.delta));
  const setRows = (next: RowsUpdate) =>
    setData((d) => (d ? { ...d, rows: typeof next === 'function' ? next(d.rows) : next } : d));

  const rows = data?.rows ?? [];
  const columns = data?.columns ?? [];
  const contactNames = useMemo(() => new Map(contacts.map((c) => [c.email, c.displayName])), [contacts]);
  const hasChildren = useMemo(() => {
    const s = new Set<string>();
    rows.forEach((r, i) => {
      if (rows[i + 1] && rows[i + 1].depth > r.depth) s.add(r.id);
    });
    return s;
  }, [rows]);
  const activeSort = useMemo(() => usableSortKeys(sortKeys, columns), [sortKeys, columns]);
  const sortedRows = useMemo(() => sortRows(rows, columns, activeSort, { contactNames }), [rows, columns, activeSort, contactNames]);
  const filtered = useMemo(
    () => applyFilter(sortedRows, columns, activeFilter?.definition ?? null, { today: localDayKey(new Date()), me: me.email, contactNames }),
    [sortedRows, columns, activeFilter, me.email, contactNames],
  );
  const visibleRows = useMemo(() => hideCollapsed(filtered.rows, collapsed, sortedRows), [filtered, collapsed, sortedRows]);
  const hasVisibleChildren = useMemo(() => new Set(filtered.rows.flatMap((r) => (r.parentId ? [r.parentId] : []))), [filtered]);
  const dimmedIds = useMemo(() => new Set(filtered.active ? filtered.rows.filter((r) => !filtered.matchIds.has(r.id)).map((r) => r.id) : []), [filtered]);
  const cellStyles = useCellStyles(columns, data?.cfRules, data?.cellFormats);
  const rowNumbers = useMemo(() => new Map(rows.map((r, i) => [r.id, i + 1])), [rows]);
  const visibleIndex = useMemo(() => new Map(visibleRows.map((r, i) => [r.id, i])), [visibleRows]);
  const viewSorted = activeSort.length > 0;

  const findDisplay = useCallback(
    (columnId: string, value: CellValue | undefined): string => {
      const col = columns.find((c) => c.id === columnId);
      if (!col || value === null || value === undefined) return '';
      const kind = columnKind(col);
      if (kind === 'checkbox') return '';
      if (kind === 'contact' && typeof value === 'string') return contactNames.get(value) ?? value;
      return formatValue(col, value);
    },
    [columns, contactNames],
  );
  const matches = useMemo(
    () => (find.open && view === 'grid' ? findMatches(visibleRows, columns, find.query, findDisplay, { caseSensitive: find.caseSensitive }) : []),
    [find.open, find.query, find.caseSensitive, view, visibleRows, columns, findDisplay],
  );
  const findHits = useMemo(() => {
    if (!matches.length) return NO_FINDS;
    const m = new Map<string, Set<string>>();
    for (const x of matches) m.set(x.rowId, (m.get(x.rowId) ?? new Set<string>()).add(x.columnId));
    return m;
  }, [matches]);
  const findIndex = matches.length ? Math.min(find.index, matches.length - 1) : -1;
  const findCurrent = findIndex >= 0 ? { rowId: matches[findIndex].rowId, colId: matches[findIndex].columnId } : null;

  const goToMatch = (index: number) => {
    setFind((f) => ({ ...f, index }));
    const m = matches[index];
    if (m) {
      setSelected({ rowId: m.rowId, colId: m.columnId });
      setExtent(null);
      setSelectedRows((r) => (r.size ? new Set() : r));
      setRevealToken((n) => n + 1);
    }
  };
  const stepFind = (dir: 1 | -1) => goToMatch(stepMatch(matches.length, findIndex, dir));

  // Deep link from reports/dashboards: /sheets/:id?row=:rowId selects and reveals that row once data is loaded.
  const deepLinked = useRef<string | null>(null);
  useEffect(() => {
    const rowId = new URLSearchParams(window.location.search).get('row');
    if (!data || !rowId || deepLinked.current === `${sheetId}:${rowId}`) return;
    const target = data.rows.find((r) => r.id === rowId);
    if (!target) return;
    deepLinked.current = `${sheetId}:${rowId}`;
    setView('grid');
    setSelected({ rowId, colId: (data.columns.find((c) => c.isPrimary) ?? data.columns[0]).id });
    setRevealToken((n) => n + 1);
  }, [data, sheetId]);

  useEffect(() => {
    if (view !== 'grid') return;
    const h = (e: KeyboardEvent) => {
      if ((e.ctrlKey || e.metaKey) && !e.altKey && e.key.toLowerCase() === 'f' && !document.querySelector('.modal-backdrop')) {
        e.preventDefault();
        setFind((f) => ({ ...f, open: true, focus: f.focus + 1 }));
      }
    };
    window.addEventListener('keydown', h);
    return () => window.removeEventListener('keydown', h);
  }, [view]);

  const role = data?.role ?? null;
  const userType = data?.userType ?? me.userType;
  const perm = {
    editCells: can(role, userType, 'editCells'),
    editRows: can(role, userType, 'editRows'),
    comment: can(role, userType, 'comment'),
    attach: can(role, userType, 'attach'),
    editColumns: can(role, userType, 'editColumns'),
    share: can(role, userType, 'share'),
    rename: can(role, userType, 'renameSheet'),
    request: can(role, userType, 'sendUpdateRequest'),
    defineSummary: can(role, userType, 'editSummaryDefinitions'),
  };

  const settings = data?.sheet.settings;
  const effView = colOverride
    ? { frozenColumns: colOverride.frozenColumns, hiddenColumns: colOverride.hiddenColumns }
    : perm.editCells
      ? { frozenColumns: settings?.frozenColumns, hiddenColumns: settings?.hiddenColumns }
      : { frozenColumns: localView.frozenColumns ?? settings?.frozenColumns, hiddenColumns: localView.hiddenColumns ?? settings?.hiddenColumns };
  const ocols = useMemo(() => orderColumns(columns, colOverride?.columnOrder ?? []), [columns, colOverride?.columnOrder]);
  const colView = useMemo(() => resolveColumnView(ocols, effView.frozenColumns, effView.hiddenColumns), [ocols, effView.frozenColumns, effView.hiddenColumns]);
  const vcols = colView.visible;
  const vcolIndex = useMemo(() => new Map(vcols.map((c, i) => [c.id, i])), [vcols]);

  const currentViewState = useMemo<ViewState>(
    () => ({
      mode: view,
      filter: activeFilter?.definition ?? null,
      sort: activeSort,
      hiddenColumns: effView.hiddenColumns ?? [],
      columnOrder: colOverride?.columnOrder ?? [],
      frozenColumns: effView.frozenColumns ?? 0,
      collapsedRowIds: [...collapsed],
    }),
    [view, activeFilter, activeSort, effView.hiddenColumns, effView.frozenColumns, colOverride?.columnOrder, collapsed],
  );
  const parentIds = useMemo(() => new Set(rows.flatMap((r) => (r.parentId ? [r.parentId] : []))), [rows]);
  const savedViews = useSheetViews({
    sheetId,
    email: me.email,
    ready: data !== null,
    columns,
    parentIds,
    current: currentViewState,
    notify: flash,
    apply: (s, v) => {
      setView(s.mode);
      setActiveFilter(s.filter ? { savedId: null, name: v.name, definition: s.filter } : null);
      changeSort(s.sort);
      setColOverride({ frozenColumns: s.frozenColumns, hiddenColumns: s.hiddenColumns, columnOrder: s.columnOrder });
      if (s.collapsedRowIds) setCollapsed(new Set(s.collapsedRowIds));
    },
    reset: () => {
      setView('grid');
      setActiveFilter(null);
      changeSort([]);
      setColOverride(null);
    },
  });
  // A column layout only belongs to an open view; drop a leftover one (e.g. the view was deleted).
  useEffect(() => {
    if (savedViews.loaded && !savedViews.active && colOverride) setColOverride(null);
  }, [savedViews.loaded, savedViews.active]);

  const selectedRow = rows.find((r) => r.id === selected?.rowId) ?? null;
  const selectedCol = columns.find((c) => c.id === selected?.colId) ?? null;
  useEffect(() => {
    if (!selectedRow || !selectedCol) return setFormulaText('');
    setFormulaText(selectedCol.type === 'formula' ? `=${selectedCol.formula ?? ''}` : isSystemType(selectedCol.type) ? String(selectedRow.values[selectedCol.id] ?? '') : editorText(selectedCol, selectedRow.cells[selectedCol.id]));
  }, [selectedRow, selectedCol]);

  if (loadError) {
    return (
      <div className="page-error">
        <h2>Can’t open this sheet</h2>
        <p>{loadError}</p>
        <Link to="/">← Back to sheets</Link>
      </div>
    );
  }
  if (!data) return <div className="loading">Loading sheet…</div>;

  const pickCell = (s: Selection | null) => {
    setSelected(s);
    setExtent(null);
    setSelectedRows((r) => (r.size ? new Set() : r));
  };

  const record = (e: HistoryEntry) => {
    history.current.push(e);
    touchHistory();
  };
  const groupDeltas = (deltas: { rowId: string; columnId: string; before: unknown; after: unknown }[], side: 'before' | 'after') => {
    const by = new Map<string, Record<string, unknown>>();
    for (const d of deltas) by.set(d.rowId, { ...by.get(d.rowId), [d.columnId]: d[side] });
    return [...by].map(([rowId, cells]) => ({ rowId, cells }));
  };
  const posOf = (s: Selection | null) => {
    if (!s) return null;
    const r = visibleIndex.get(s.rowId);
    const c = vcolIndex.get(s.colId);
    return r === undefined || c === undefined ? null : { r, c };
  };
  const currentRange = (): CellRange | null => {
    const a = posOf(selected);
    return a ? rangeOf(a, posOf(extent) ?? a) : null;
  };
  const currentTarget = (): SelectionTarget | null => {
    if (selectedRows.size) {
      const idx: number[] = [];
      visibleRows.forEach((r, i) => selectedRows.has(r.id) && idx.push(i));
      return idx.length ? rowsTarget(idx, vcols.length) : null;
    }
    const r = currentRange();
    return r ? rangeTarget(r) : null;
  };

  const commitCell = (rowId: string, colId: string, value: unknown) =>
    guard(async () => {
      const before = rows.find((r) => r.id === rowId)?.cells[colId] ?? null;
      const r = await api.updateRow(sheetId, rowId, { [colId]: value });
      setRows(toUpdate(r));
      record({ kind: 'cells', label: 'Edit cell', deltas: [{ rowId, columnId: colId, before, after: value as CellRaw }], created: [] });
      if (columns.find((c) => c.id === colId)?.type === 'contact') api.contacts(sheetId).then(setContacts, () => undefined);
    });

  // Paste, fill and clear all go through one atomic bulk request, recorded as a single undo step.
  const applyPlan = async (plan: EditPlan, label: string) => {
    const skipped = describeSkips(plan.skipped);
    if (!plan.deltas.length && !plan.newRows.length) {
      flash(skipped || 'Nothing to change.');
      return;
    }
    const r = await guard(() =>
      api.bulkCells(sheetId, {
        updates: groupDeltas(plan.deltas, 'after'),
        newRows: plan.newRows.length ? plan.newRows.map((n) => ({ cells: n.cells, position: 'bottom' })) : undefined,
      }),
    );
    if (!r) return;
    setRows(toUpdate(r));
    record({ kind: 'cells', label, deltas: plan.deltas, created: r.rows ? snapshotRows(r.rows, r.createdRowIds) : [] });
    if (skipped) flash(skipped);
  };

  const copySelection = (cut: boolean): string | null => {
    const t = currentTarget();
    if (!t) return null;
    const text = serializeTsv(copyGrid(visibleRows, vcols, t));
    if (cut) applyPlan(planClear(visibleRows, vcols, t, perm.share), 'Cut');
    return text;
  };
  const clearSelection = () => {
    const t = currentTarget();
    if (t) applyPlan(planClear(visibleRows, vcols, t, perm.share), 'Clear');
  };
  const pasteText = (text: string) => {
    const t = currentTarget();
    const grid = parseTsv(text);
    if (t && grid.length) applyPlan(planPaste({ rows: visibleRows, columns: vcols, target: t, grid, canAddRows: perm.editRows, canEditLocked: perm.share }), 'Paste');
  };
  const fillKey = (dir: 'down' | 'right') => {
    const r = currentRange();
    if (r) applyPlan(planFillKey(visibleRows, vcols, r, dir, perm.share), dir === 'down' ? 'Fill down' : 'Fill right');
  };
  const fillDrag = (source: CellRange, target: CellRange, dir: FillDir) => applyPlan(planFill(visibleRows, vcols, source, target, dir, perm.share), 'Fill');

  const sendFormat = async (cells: { rowId: string; columnId: string }[], style: StylePatch) => {
    const { changes } = await api.setFormats(sheetId, { cells }, style as FormatPatch);
    setData((d) => (d ? { ...d, cellFormats: applyFormatChanges(d.cellFormats, changes) } : d));
  };
  const recreate = async (snaps: RowSnapshot[], updates: ReturnType<typeof groupDeltas>) => {
    const planned = planRestore(snaps, new Set(rows.map((r) => r.id)));
    const r = await api.bulkCells(sheetId, { updates, newRows: planned.map((p) => ({ cells: p.cells, position: p.position, anchorRowId: p.anchorRowId, anchorIndex: p.anchorIndex })) });
    history.current.mapAll((e) => remapRowIds(e, new Map(snaps.map((s, i) => [s.id, r.createdRowIds[i]]))));
    return toUpdate(r);
  };
  // Each returns the sheet's rows afterwards, or null when only formats changed.
  const revert = async (e: HistoryEntry): Promise<RowsUpdate | null> => {
    switch (e.kind) {
      case 'cells': {
        let latest: RowsUpdate | null = null;
        if (e.created.length) latest = (await api.deleteRows(sheetId, e.created.map((s) => s.id))).rows;
        if (e.deltas.length) latest = chain(latest, toUpdate(await api.bulkCells(sheetId, { updates: groupDeltas(e.deltas, 'before'), restore: true })));
        return latest;
      }
      case 'rows-deleted':
        return recreate(e.rows, []);
      case 'tree': {
        let latest: RowsUpdate | null = null;
        for (const s of e.restore) latest = (await api.moveRow(sheetId, s.rowId, s.parentId, s.index)).rows;
        return latest;
      }
      case 'format':
        for (const g of e.groups) await sendFormat(g.cells, g.before);
        return null;
    }
  };
  const reapply = async (e: HistoryEntry): Promise<RowsUpdate | null> => {
    switch (e.kind) {
      case 'cells':
        if (e.created.length) return recreate(e.created, groupDeltas(e.deltas, 'after'));
        return e.deltas.length ? toUpdate(await api.bulkCells(sheetId, { updates: groupDeltas(e.deltas, 'after'), restore: true })) : null;
      case 'rows-deleted':
        return (await api.deleteRows(sheetId, e.rows.map((s) => s.id))).rows;
      case 'tree':
        return (await api.rowOp(sheetId, e.rowId, e.op)).rows;
      case 'format':
        for (const g of e.groups) await sendFormat(g.cells, g.after);
        return null;
    }
  };
  const stepHistory = async (dir: 'undo' | 'redo') => {
    const h = history.current;
    const entry = dir === 'undo' ? h.peekUndo() : h.peekRedo();
    if (!entry || historyBusy.current) return;
    historyBusy.current = true;
    try {
      const next = dir === 'undo' ? await revert(entry) : await reapply(entry);
      if (next) setRows(next);
      if (dir === 'undo') h.settleUndo();
      else h.settleRedo();
    } catch (err) {
      if (dir === 'undo') h.dropUndo();
      else h.dropRedo();
      flash(`Couldn’t ${dir} “${entry.label}”: ${(err as Error).message} It was removed from the history.`);
      load();
    } finally {
      historyBusy.current = false;
      touchHistory();
      refocus();
    }
  };

  const applyFormat = (patch: FormatPatch, scope: FormatScope) => {
    const t = currentTarget();
    if (!t) return;
    const tr = t.rows.map((i) => visibleRows[i]);
    const tc = vcols.slice(t.c1, t.c2 + 1);
    const target = scope === 'row' ? { rowIds: tr.map((r) => r.id) } : scope === 'column' ? { columnIds: tc.map((c) => c.id) } : undefined;
    const cells =
      scope === 'row'
        ? tr.flatMap((r) => columns.map((c) => ({ rowId: r.id, columnId: c.id })))
        : scope === 'column'
          ? rows.flatMap((r) => tc.map((c) => ({ rowId: r.id, columnId: c.id })))
          : tr.flatMap((r) => tc.map((c) => ({ rowId: r.id, columnId: c.id })));
    return guard(async () => {
      const { changes } = await api.setFormats(sheetId, target ?? { cells }, patch);
      setData((d) => (d ? { ...d, cellFormats: applyFormatChanges(d.cellFormats, changes) } : d));
      const groups = formatGroups(cells, (r, c) => data.cellFormats[r]?.[c] as Record<string, unknown> | undefined, patch as StylePatch);
      if (groups.length) record({ kind: 'format', label: 'Format', groups });
      refocus();
    });
  };

  const primaryId = columns.find((c) => c.isPrimary)?.id ?? columns[0]?.id;
  const rowCommand = (cmd: RowCommand, rowId: string) =>
    guard(async () => {
      if (cmd === 'delete') {
        const ids = selectedRows.has(rowId) && selectedRows.size > 1 ? [...selectedRows] : [rowId];
        const all = withDescendants(rows, ids);
        const row = rows.find((r) => r.id === rowId);
        const kids = all.length > ids.length ? ' and their child rows' : '';
        const what = ids.length > 1 ? `${ids.length} rows` : `row "${row?.values[primaryId] ?? ''}"`;
        if (!confirm(`Delete ${what}${kids}?`)) return;
        const snaps = snapshotRows(rows, all);
        setRows((ids.length > 1 ? await api.deleteRows(sheetId, ids) : await api.deleteRow(sheetId, rowId)).rows);
        record({ kind: 'rows-deleted', label: ids.length > 1 ? 'Delete rows' : 'Delete row', rows: snaps });
        pickCell(null);
        if (panelRowId && all.includes(panelRowId)) setPanel(null);
        return;
      }
      if (cmd.startsWith('insert-')) {
        const position = cmd.slice(7);
        const r = await api.addRow(sheetId, position, rowId);
        setRows(r.rows);
        record({ kind: 'cells', label: 'Insert row', deltas: [], created: snapshotRows(r.rows, [r.rowId]) });
        if (position === 'child') setCollapsed((c) => new Set([...c].filter((x) => x !== rowId)));
        pickCell({ rowId: r.rowId, colId: primaryId });
        refocus();
        return;
      }
      if (viewSorted) {
        flash('Clear the sort to move or indent rows — the view is sorted, so row positions are not the sheet’s real order.');
        return;
      }
      const op = cmd as 'indent' | 'outdent' | 'move-up' | 'move-down';
      const restore = planTreeRestore(rows, rowId, op);
      setRows((await api.rowOp(sheetId, rowId, op)).rows);
      record({ kind: 'tree', label: op === 'indent' ? 'Indent' : op === 'outdent' ? 'Outdent' : 'Move row', op, rowId, restore });
      refocus();
    });

  const addRow = () =>
    guard(async () => {
      const r = selected ? await api.addRow(sheetId, 'below', selected.rowId) : await api.addRow(sheetId, 'bottom', null);
      setRows(r.rows);
      record({ kind: 'cells', label: 'Add row', deltas: [], created: snapshotRows(r.rows, [r.rowId]) });
      pickCell({ rowId: r.rowId, colId: primaryId });
      refocus();
    });

  const dropRow = (draggedId: string, targetId: string) =>
    guard(async () => {
      if (viewSorted) return;
      const target = rows.find((r) => r.id === targetId);
      if (!target) return;
      const siblings = rows.filter((r) => r.parentId === target.parentId && r.id !== draggedId);
      const index = siblings.findIndex((r) => r.id === targetId);
      setRows((await api.moveRow(sheetId, draggedId, target.parentId, index)).rows);
    });

  const saveSettings = (patch: SheetSettings) => {
    setData((d) => (d ? { ...d, sheet: { ...d.sheet, settings: { ...d.sheet.settings, ...patch } } } : d));
    if (perm.editCells) guard(() => api.updateSheet(sheetId, { settings: patch }));
  };

  const updateView = (patch: { frozenColumns?: number; hiddenColumns?: string[] }) => {
    if (colOverride) setColOverride({ ...colOverride, ...patch });
    else if (perm.editCells) saveSettings(patch);
    else
      setLocalView((v) => {
        const n = { ...v, ...patch };
        localStorage.setItem(colViewKey, JSON.stringify(n));
        return n;
      });
  };
  const hiddenSet = new Set(effView.hiddenColumns ?? []);
  const toggleHidden = (id: string, hide: boolean) => updateView({ hiddenColumns: hide ? [...hiddenSet, id] : [...hiddenSet].filter((x) => x !== id) });
  const freezeUpTo = (colId: string) => {
    const n = ocols.findIndex((c) => c.id === colId) + 1;
    updateView({ frozenColumns: (effView.frozenColumns ?? 0) === n ? 0 : Math.min(n, MAX_FROZEN_COLUMNS) });
  };
  const moveInView = (colId: string, dir: -1 | 1) => {
    if (!colOverride) return;
    const ids = ocols.map((c) => c.id);
    const i = ids.indexOf(colId);
    const j = i + dir;
    if (i < 0 || j < 0 || j >= ids.length) return;
    [ids[i], ids[j]] = [ids[j], ids[i]];
    setColOverride({ ...colOverride, columnOrder: ids });
  };

  const openRow = (rowId: string) => {
    setPanelRowId(rowId);
    setPanel('row');
    if (selected?.rowId !== rowId) pickCell({ rowId, colId: selected?.colId ?? primaryId });
  };

  const panelRow = rows.find((r) => r.id === (panel === 'row' ? panelRowId ?? selected?.rowId : null)) ?? null;
  const selRowId = selected?.rowId ?? null;

  const canShareFilter = perm.editCells;
  const startNewFilter = () => setFilterDialog({ id: null, name: '', shared: false, definition: emptyFilter() });
  const toggleHeaderSort = (colId: string) => {
    const cur = activeSort.length === 1 && activeSort[0].columnId === colId ? activeSort[0] : null;
    changeSort(!cur ? [{ columnId: colId, direction: 'asc' }] : cur.direction === 'asc' ? [{ columnId: colId, direction: 'desc' }] : []);
  };
  const applySaved = (f: SavedFilter) => setActiveFilter({ savedId: f.id, name: f.name, definition: f.definition });
  const editSaved = (f: SavedFilter) => setFilterDialog({ id: f.id, name: f.name, shared: f.shared, definition: f.definition });
  const editActive = () =>
    activeFilter &&
    setFilterDialog({
      id: null,
      name: activeFilter.savedId ? '' : activeFilter.name,
      shared: false,
      definition: activeFilter.definition,
    });
  const saveFilter = async (name: string, shared: boolean, definition: FilterDefinition) => {
    const editing = filterDialog?.id ?? null;
    const saved = editing ? await api.updateFilter(sheetId, editing, { name, shared, definition }) : await api.createFilter(sheetId, { name, shared, definition });
    setSavedFilters((list) => [...list.filter((f) => f.id !== saved.id), saved].sort((a, b) => a.name.localeCompare(b.name)));
    setActiveFilter({ savedId: saved.id, name: saved.name, definition: saved.definition });
  };
  const removeFilter = (f: SavedFilter) =>
    guard(async () => {
      await api.deleteFilter(sheetId, f.id);
      setSavedFilters((list) => list.filter((x) => x.id !== f.id));
      if (activeFilter?.savedId === f.id) setActiveFilter(null);
    });
  const sortSummary = activeSort.map((k) => `${columns.find((c) => c.id === k.columnId)?.name ?? ''} ${k.direction === 'asc' ? '▲' : '▼'}`).join(', then ');

  return (
    <div className="sheet-page">
      <div className="sheet-head">
        <Link to="/" className="crumb">
          Sheets
        </Link>
        <span className="crumb-sep">/</span>
        <FavoriteStar kind="sheet" id={sheetId} name={data.sheet.name} />
        <h1
          className={perm.rename ? 'editable' : ''}
          title={perm.rename ? 'Click to rename' : undefined}
          onClick={() => {
            if (!perm.rename) return;
            const name = prompt('Rename sheet', data.sheet.name);
            if (name && name !== data.sheet.name) guard(async () => setData({ ...data, sheet: await api.updateSheet(sheetId, { name }) }));
          }}
        >
          {data.sheet.name}
        </h1>
        <span className={`tag ${userType}`}>{userType === 'external' ? 'External' : 'HDR'}</span>
        <PresenceBar users={live.others} status={live.status} />
        <span className="tag">{role}</span>
        <span className="spacer" />
        <div className="seg">
          {(['grid', 'gantt', 'card'] as View[]).map((v) => (
            <button key={v} className={view === v ? 'on' : ''} onClick={() => setView(v)}>
              {v === 'grid' ? '▦ Grid' : v === 'gantt' ? '▤ Gantt' : '▥ Card'}
            </button>
          ))}
        </div>
        {can(role, userType, 'manageForms') && <button onClick={() => setFormsOpen(true)}>Forms</button>}
        <button onClick={() => setPanel(panel === 'summary' ? null : 'summary')}>Summary</button>
        {perm.request && <button onClick={() => setAutomating(true)}>Automation</button>}
        <button className="primary" onClick={() => setSharing(true)}>
          Share
        </button>
      </div>

      <div className="toolrow">
      <div className="view-controls">
        <ViewsMenu views={savedViews} meEmail={me.email} canShare={perm.editCells} isAdmin={perm.share} onMessage={flash} />
        <FilterMenu
          filters={savedFilters}
          activeId={activeFilter?.savedId ?? null}
          hasActive={!!activeFilter}
          meEmail={me.email}
          canShare={canShareFilter}
          isAdmin={perm.share}
          onNew={startNewFilter}
          onEditActive={editActive}
          onApply={applySaved}
          onEdit={editSaved}
          onDelete={removeFilter}
          onClear={() => setActiveFilter(null)}
        />
        <button className={viewSorted ? 'on' : ''} onClick={() => setSortDialog(true)} aria-haspopup="dialog">
          ⇅ Sort
        </button>
        <ExportMenu
          sheetId={sheetId}
          filter={activeFilter?.definition ?? null}
          columnIds={columns.filter((c) => !hiddenSet.has(c.id)).map((c) => c.id)}
          onError={flash}
          onImport={perm.editRows && userType === 'internal' ? () => setImporting(true) : undefined}
        />
        {view === 'grid' && (
          <HiddenColumnsMenu
            columns={ocols}
            hidden={hiddenSet}
            scopeLabel={colOverride ? 'saved with the view' : perm.editCells ? 'saved for everyone' : 'only for you'}
            onToggle={toggleHidden}
            onShowAll={() => updateView({ hiddenColumns: [] })}
          />
        )}
        {view === 'grid' && (
          <button
            className={find.open ? 'on' : ''}
            aria-pressed={find.open}
            title="Find (Ctrl+F)"
            onClick={() => setFind((f) => ({ ...f, open: !f.open, focus: f.focus + 1 }))}
          >
            ⌕ Find
          </button>
        )}
        {filtered.active && (
          <span className="filter-pill" role="status">
            <span>
              Filter: <strong>{activeFilter?.name || 'Custom'}</strong>
            </span>
            <span className="filter-count">
              {filtered.matchIds.size} of {rows.length} rows
            </span>
            <button className="link" onClick={() => setActiveFilter(null)} aria-label="Clear filter">
              Clear filter ✕
            </button>
          </span>
        )}
        {viewSorted && (
          <span className="filter-pill sort-pill">
            <span>
              Sorted: <strong>{sortSummary}</strong>
            </span>
            <button className="link" onClick={() => changeSort([])} aria-label="Clear sort">
              Clear sort ✕
            </button>
          </span>
        )}
        {find.open && view === 'grid' && (
          <FindBar
            query={find.query}
            caseSensitive={find.caseSensitive}
            index={findIndex}
            count={matches.length}
            focusToken={find.focus}
            onQuery={(query) => setFind((f) => ({ ...f, query, index: 0 }))}
            onCase={(caseSensitive) => setFind((f) => ({ ...f, caseSensitive, index: 0 }))}
            onStep={stepFind}
            onClose={() => {
              setFind((f) => ({ ...f, open: false }));
              refocus();
            }}
          />
        )}
      </div>

      {view === 'grid' && (
        <div className="toolbar">
          <button onClick={() => stepHistory('undo')} disabled={!history.current.canUndo} title={history.current.canUndo ? `Undo ${history.current.peekUndo()?.label} (Ctrl+Z)` : 'Nothing to undo'} aria-label="Undo">
            ↶ Undo
          </button>
          <button onClick={() => stepHistory('redo')} disabled={!history.current.canRedo} title={history.current.canRedo ? `Redo ${history.current.peekRedo()?.label} (Ctrl+Shift+Z)` : 'Nothing to redo'} aria-label="Redo">
            ↷ Redo
          </button>
          <span className="divider" />
          <button onClick={addRow} disabled={!perm.editRows} title="Add row below the selection (or at the bottom)">
            + Row
          </button>
          <MenuButton
            label="Row"
            title="Row commands"
            items={[
              { label: 'Insert row above', onSelect: () => selRowId && rowCommand('insert-above', selRowId), disabled: !perm.editRows || !selRowId },
              { label: 'Add child row', onSelect: () => selRowId && rowCommand('insert-child', selRowId), disabled: !perm.editRows || !selRowId },
              { label: 'Indent  (Ctrl+])', onSelect: () => selRowId && rowCommand('indent', selRowId), disabled: !perm.editRows || !selRowId || viewSorted, divider: true },
              { label: 'Outdent  (Ctrl+[)', onSelect: () => selRowId && rowCommand('outdent', selRowId), disabled: !perm.editRows || !selRowId || viewSorted },
              { label: 'Move up', onSelect: () => selRowId && rowCommand('move-up', selRowId), disabled: !perm.editRows || !selRowId || viewSorted },
              { label: 'Move down', onSelect: () => selRowId && rowCommand('move-down', selRowId), disabled: !perm.editRows || !selRowId || viewSorted },
              { label: 'Expand all', onSelect: () => setCollapsed(new Set()), divider: true },
              { label: 'Collapse all', onSelect: () => setCollapsed(new Set(hasChildren)) },
              { label: 'Row details (comments, files, history)', onSelect: () => selRowId && openRow(selRowId), disabled: !selRowId, divider: true },
              { label: selectedRows.size > 1 ? `Delete ${selectedRows.size} rows` : 'Delete row', onSelect: () => selRowId && rowCommand('delete', selRowId), disabled: !perm.editRows || !selRowId, danger: true, divider: true },
            ]}
          />
          <span className="divider" />
          <FormatToolbar
            current={(selected && data.cellFormats[selected.rowId]?.[selected.colId]) || NO_STYLE}
            disabled={!perm.editCells || !selected}
            onApply={applyFormat}
          />
          <button onClick={editLink} disabled={!perm.editCells || !selected} title="Add, change or remove a hyperlink on the selected cell (Ctrl+K)">
            Link
          </button>
          <button onClick={() => setCfOpen(true)} title="Highlight rows and cells automatically based on their values">
            Conditional formatting
          </button>
          {perm.editColumns && <button onClick={() => setColumnDialog({ column: null })}>+ Column</button>}
        </div>
      )}
      </div>
      {view === 'grid' && (
        <div className="formula-bar">
          <span className="fx">ƒx</span>
          <span className="cell-ref">{selectedCol ? `${selectedCol.name}${selected ? ` · row ${rowNumbers.get(selected.rowId)}` : ''}` : ''}</span>
          <input
            value={formulaText}
            disabled={!selectedCol || !selectedRow || isCalculatedType(selectedCol.type) || !perm.editCells || (!!selectedCol.options.locked && !perm.editColumns)}
            placeholder={selectedCol?.type === 'formula' ? '' : 'Select a cell. Type a value or a formula like =SUM(CHILDREN())'}
            onChange={(e) => setFormulaText(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === 'Enter' && selectedRow && selectedCol) {
                commitCell(selectedRow.id, selectedCol.id, parseEditorText(selectedCol, formulaText));
              }
            }}
            aria-label="Formula bar"
          />
          {selectedCol?.type === 'formula' && <span className="muted small">column formula</span>}
          {selectedCol && isSystemType(selectedCol.type) && <span className="muted small">system column</span>}
          {selectedCol?.options.locked && <span className="muted small">locked column</span>}
        </div>
      )}

      <div className="sheet-body">
        <div className="view-area">
          {view === 'grid' && (
            <Grid
              columns={vcols}
              rows={visibleRows}
              rowNumbers={rowNumbers}
              hasChildren={hasVisibleChildren}
              collapsed={collapsed}
              onToggle={(id) => setCollapsed((c) => (c.has(id) ? new Set([...c].filter((x) => x !== id)) : new Set([...c, id])))}
              selected={selected}
              onSelect={setSelected}
              extent={extent}
              onExtent={setExtent}
              selectedRows={selectedRows}
              onSelectRows={setSelectedRows}
              frozenIds={colView.frozenIds}
              onCopy={copySelection}
              onPaste={pasteText}
              onClear={clearSelection}
              onFillKey={fillKey}
              onFillDrag={fillDrag}
              onUndo={() => stepHistory('undo')}
              onRedo={() => stepHistory('redo')}
              canEdit={perm.editCells}
              canEditLocked={perm.editColumns}
              links={data.cellLinks}
              onLink={editLink}
              canEditColumns={perm.editColumns}
              contacts={contacts}
              onCommit={commitCell}
              onRowCommand={rowCommand}
              onOpenRow={openRow}
              presenceMarks={presenceMarks}
              flashCells={live.flash}
              onColumnMenu={(colId, anchor) => setColMenu({ colId, anchor })}
              onResizeColumn={(colId, width) => {
                setData((d) => (d ? { ...d, columns: d.columns.map((c) => (c.id === colId ? { ...c, width } : c)) } : d));
                if (perm.editCells) guard(() => api.updateColumn(sheetId, colId, { width }));
              }}
              onDropRow={dropRow}
              onAddColumn={() => setColumnDialog({ column: null })}
              focusToken={focusToken}
              sortKeys={activeSort}
              onSortColumn={toggleHeaderSort}
              dimmedIds={dimmedIds}
              canRestructure={!viewSorted}
              emptyText={filtered.active ? 'No rows match this filter.' : 'No rows yet. Use “+ Row” to add one.'}
              findHits={findHits}
              findCurrent={findCurrent}
              revealToken={revealToken}
              cellStyles={cellStyles}
            />
          )}
          {view === 'gantt' && (
            <GanttView
              columns={columns}
              rows={visibleRows}
              hasChildren={hasVisibleChildren}
              collapsed={collapsed}
              onToggle={(id) => setCollapsed((c) => (c.has(id) ? new Set([...c].filter((x) => x !== id)) : new Set([...c, id])))}
              settings={data.sheet.settings.gantt}
              onSettings={(g) => saveSettings({ gantt: g })}
              selectedRowId={selRowId}
              onSelectRow={(id) => openRow(id)}
              allRows={rows}
              schedule={data.sheet.settings.schedule}
              canEdit={perm.editCells}
              canEditColumns={perm.editColumns}
              canEditLocked={perm.share}
              onUpdateRow={async (rowId, cells) => setRows(toUpdate(await api.updateRow(sheetId, rowId, cells)))}
              onSaveSchedule={async (schedule) => {
                await api.updateSheet(sheetId, { settings: { schedule } });
                setData(await api.sheet(sheetId));
              }}
              onCreateColumn={async (name, type) => {
                const r = await api.addColumn(sheetId, { name, type });
                return r.columns.find((c) => c.name.startsWith(name) && !columns.some((o) => o.id === c.id))?.id;
              }}
            />
          )}
          {view === 'card' && (
            <CardView
              columns={columns}
              rows={filtered.rows}
              hasChildren={hasChildren}
              settings={data.sheet.settings.card}
              onSettings={(c) => saveSettings({ card: c })}
              canEdit={perm.editCells}
              onCommit={commitCell}
              onOpenRow={openRow}
              contacts={contacts}
            />
          )}
        </div>
        {panel === 'row' && panelRow && (
          <RowPanel
            key={panelRow.id}
            sheetId={sheetId}
            row={panelRow}
            columns={columns}
            selectedColumnId={selected?.rowId === panelRow.id ? selected.colId : null}
            canComment={perm.comment}
            canAttach={perm.attach}
            canRequestUpdate={perm.request}
            isExternal={userType === 'external'}
            isAdmin={perm.share}
            me={me.email}
            onChanged={load}
            onClose={() => setPanel(null)}
          />
        )}
        {panel === 'summary' && (
          <SummaryPanel
            sheetId={sheetId}
            fields={data.summaryFields}
            canEdit={perm.editCells}
            canDefine={perm.defineSummary}
            onFields={(f) => {
              setData((d) => (d ? { ...d, summaryFields: f } : d));
              void load(); // formulas may read summary fields
            }}
            onClose={() => setPanel(null)}
          />
        )}
      </div>

      {colMenu && columns.find((c) => c.id === colMenu.colId) && (
        <ColumnHeaderMenu
          column={columns.find((c) => c.id === colMenu.colId)!}
          anchor={colMenu.anchor}
          frozen={colView.frozenIds.has(colMenu.colId)}
          isFreezeEdge={(effView.frozenColumns ?? 0) === ocols.findIndex((c) => c.id === colMenu.colId) + 1}
          canHide={!columns.find((c) => c.id === colMenu.colId)!.isPrimary}
          onEdit={() => setColumnDialog({ column: columns.find((c) => c.id === colMenu.colId) ?? null })}
          onFreeze={() => freezeUpTo(colMenu.colId)}
          onHide={() => toggleHidden(colMenu.colId, true)}
          onMoveInView={colOverride ? (dir) => moveInView(colMenu.colId, dir) : undefined}
          sortDir={activeSort.length === 1 && activeSort[0].columnId === colMenu.colId ? activeSort[0].direction : null}
          onSort={(dir) => changeSort(dir ? [{ columnId: colMenu.colId, direction: dir }] : [])}
          onClose={() => setColMenu(null)}
        />
      )}
      {toast && (
        <div className="toast" role="alert" onClick={() => setToast(null)}>
          {toast}
        </div>
      )}
      {importing && (
        <ImportDialog
          target={{ kind: 'existing', sheetId }}
          onClose={() => setImporting(false)}
          onDone={() => {
            setImporting(false);
            load();
          }}
        />
      )}
      {formsOpen && can(role, userType, 'manageForms') && <FormBuilder sheetId={sheetId} columns={columns} onClose={() => setFormsOpen(false)} />}
      {columnDialog && (
        <ColumnDialog
          column={columnDialog.column}
          columns={columns}
          sheetId={sheetId}
          canEdit={perm.editColumns}
          onClose={() => setColumnDialog(null)}
          onSave={async (patch) => {
            const r = columnDialog.column
              ? await api.updateColumn(sheetId, columnDialog.column.id, patch)
              : await api.addColumn(sheetId, { ...patch, afterColumnId: selected?.colId });
            setData((d) => (d ? { ...d, columns: r.columns, rows: r.rows } : d));
          }}
          onDelete={
            columnDialog.column
              ? async () => {
                  const r = await api.deleteColumn(sheetId, columnDialog.column!.id);
                  setData((d) => (d ? { ...d, columns: r.columns, rows: r.rows } : d));
                }
              : undefined
          }
          onMove={
            columnDialog.column
              ? async (dir) => {
                  const ids = columns.map((c) => c.id);
                  const i = ids.indexOf(columnDialog.column!.id);
                  const j = i + dir;
                  if (j < 0 || j >= ids.length) return;
                  [ids[i], ids[j]] = [ids[j], ids[i]];
                  const r = await api.reorderColumns(sheetId, ids);
                  setData((d) => (d ? { ...d, columns: r.columns } : d));
                }
              : undefined
          }
        />
      )}
      {filterDialog && (
        <FilterDialog
          columns={columns}
          contacts={contacts}
          initial={filterDialog}
          canShare={canShareFilter}
          onClose={() => setFilterDialog(null)}
          onApply={(definition) => setActiveFilter({ savedId: null, name: '', definition })}
          onSave={saveFilter}
        />
      )}
      {sortDialog && (
        <SortDialog
          columns={columns}
          keys={activeSort}
          canReorder={perm.editRows}
          onClose={() => setSortDialog(false)}
          onApply={changeSort}
          onApplyPermanently={async (keys) => {
            setRows((await api.sortRowsPermanently(sheetId, keys)).rows);
            changeSort([]);
          }}
        />
      )}
      {automating && <AutomationDialog sheetId={sheetId} columns={data.columns} onClose={() => setAutomating(false)} />}
      {cfOpen && (
        <ConditionalFormattingDialog
          sheetId={sheetId}
          rules={data.cfRules}
          columns={columns}
          rows={rows}
          canEdit={perm.editCells}
          onRules={(cfRules: CfRule[]) => setData((d) => (d ? { ...d, cfRules } : d))}
          onClose={() => setCfOpen(false)}
        />
      )}
      {sharing && (
        <ShareDialog
          scope="sheet"
          id={sheetId}
          name={data.sheet.name}
          myRole={role}
          myType={userType}
          internalDomains={internalDomains}
          onClose={() => setSharing(false)}
        />
      )}
    </div>
  );
}
