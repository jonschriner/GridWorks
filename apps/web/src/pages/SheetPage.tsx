import { useCallback, useEffect, useMemo, useState } from 'react';
import {
  applyFilter,
  can,
  columnKind,
  emptyFilter,
  findMatches,
  hideCollapsed,
  localDayKey,
  parseFilterDefinition,
  sortRows,
  stepMatch,
  usableSortKeys,
  type CellStyle,
  type CellValue,
  type CfRule,
  type Column,
  type FilterDefinition,
  type Me,
  type Row,
  type SavedFilter,
  type SheetPayload,
  type SheetSettings,
  type SortKey,
} from '@gridworks/shared';
import { api, type Contact, type FormatPatch } from '../api';
import { AutomationDialog } from '../components/AutomationDialog';
import { CardView } from '../components/CardView';
import { ColumnDialog } from '../components/ColumnDialog';
import { FilterDialog, type FilterDraftSource } from '../components/FilterDialog';
import { FilterMenu } from '../components/FilterMenu';
import { FindBar } from '../components/FindBar';
import { FormBuilder } from '../components/FormBuilder';
import { ConditionalFormattingDialog } from '../components/ConditionalFormattingDialog';
import { FormatToolbar, type FormatScope } from '../components/FormatToolbar';
import { GanttView } from '../components/GanttView';
import { Grid, type RowCommand, type Selection } from '../components/Grid';
import { RowPanel } from '../components/RowPanel';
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
    load();
  }, [load, me.email]);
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
  const guard = async <T,>(fn: () => Promise<T>): Promise<T | undefined> => {
    try {
      return await fn();
    } catch (e) {
      flash((e as Error).message);
      return undefined;
    }
  };
  const setRows = (next: Row[] | ((prev: Row[]) => Row[])) =>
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
      setRevealToken((n) => n + 1);
    }
  };
  const stepFind = (dir: 1 | -1) => goToMatch(stepMatch(matches.length, findIndex, dir));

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

  const selectedRow = rows.find((r) => r.id === selected?.rowId) ?? null;
  const selectedCol = columns.find((c) => c.id === selected?.colId) ?? null;
  useEffect(() => {
    if (!selectedRow || !selectedCol) return setFormulaText('');
    setFormulaText(selectedCol.type === 'formula' ? `=${selectedCol.formula ?? ''}` : editorText(selectedCol, selectedRow.cells[selectedCol.id]));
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

  const commitCell = (rowId: string, colId: string, value: unknown) =>
    guard(async () => {
      const r = await api.updateRow(sheetId, rowId, { [colId]: value });
      setRows(r.rows);
      if (columns.find((c) => c.id === colId)?.type === 'contact') api.contacts(sheetId).then(setContacts, () => undefined);
    });

  const applyFormat = (patch: FormatPatch, scope: FormatScope) => {
    if (!selected) return;
    const target =
      scope === 'row' ? { rowIds: [selected.rowId] } : scope === 'column' ? { columnIds: [selected.colId] } : { cells: [{ rowId: selected.rowId, columnId: selected.colId }] };
    return guard(async () => {
      const { changes } = await api.setFormats(sheetId, target, patch);
      setData((d) => (d ? { ...d, cellFormats: applyFormatChanges(d.cellFormats, changes) } : d));
      refocus();
    });
  };

  const primaryId = columns.find((c) => c.isPrimary)?.id ?? columns[0]?.id;
  const rowCommand = (cmd: RowCommand, rowId: string) =>
    guard(async () => {
      if (cmd === 'delete') {
        const row = rows.find((r) => r.id === rowId);
        const kids = hasChildren.has(rowId) ? ' and all of its child rows' : '';
        if (!confirm(`Delete row "${row?.values[primaryId] ?? ''}"${kids}?`)) return;
        setRows((await api.deleteRow(sheetId, rowId)).rows);
        setSelected(null);
        if (panelRowId === rowId) setPanel(null);
        return;
      }
      if (cmd.startsWith('insert-')) {
        const position = cmd.slice(7);
        const r = await api.addRow(sheetId, position, rowId);
        setRows(r.rows);
        if (position === 'child') setCollapsed((c) => new Set([...c].filter((x) => x !== rowId)));
        setSelected({ rowId: r.rowId, colId: primaryId });
        refocus();
        return;
      }
      if (viewSorted) {
        flash('Clear the sort to move or indent rows — the view is sorted, so row positions are not the sheet’s real order.');
        return;
      }
      setRows((await api.rowOp(sheetId, rowId, cmd as 'indent' | 'outdent' | 'move-up' | 'move-down')).rows);
      refocus();
    });

  const addRow = () =>
    guard(async () => {
      const r = selected ? await api.addRow(sheetId, 'below', selected.rowId) : await api.addRow(sheetId, 'bottom', null);
      setRows(r.rows);
      setSelected({ rowId: r.rowId, colId: primaryId });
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

  const openRow = (rowId: string) => {
    setPanelRowId(rowId);
    setPanel('row');
    if (selected?.rowId !== rowId) setSelected({ rowId, colId: selected?.colId ?? primaryId });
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

      <div className="view-controls">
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
          <button onClick={addRow} disabled={!perm.editRows} title="Add row below the selection (or at the bottom)">
            + Row
          </button>
          <button onClick={() => selRowId && rowCommand('insert-above', selRowId)} disabled={!perm.editRows || !selRowId}>
            Insert above
          </button>
          <button onClick={() => selRowId && rowCommand('insert-child', selRowId)} disabled={!perm.editRows || !selRowId}>
            Add child
          </button>
          <span className="divider" />
          <button onClick={() => selRowId && rowCommand('outdent', selRowId)} disabled={!perm.editRows || !selRowId || viewSorted} title="Outdent (Shift+Tab)">
            ⇤ Outdent
          </button>
          <button onClick={() => selRowId && rowCommand('indent', selRowId)} disabled={!perm.editRows || !selRowId || viewSorted} title="Indent (Tab)">
            Indent ⇥
          </button>
          <button onClick={() => selRowId && rowCommand('move-up', selRowId)} disabled={!perm.editRows || !selRowId || viewSorted} title="Move up">
            ↑
          </button>
          <button onClick={() => selRowId && rowCommand('move-down', selRowId)} disabled={!perm.editRows || !selRowId || viewSorted} title="Move down">
            ↓
          </button>
          <button className="danger" onClick={() => selRowId && rowCommand('delete', selRowId)} disabled={!perm.editRows || !selRowId}>
            Delete row
          </button>
          <span className="divider" />
          <button onClick={() => setCollapsed(new Set())}>Expand all</button>
          <button onClick={() => setCollapsed(new Set(hasChildren))}>Collapse all</button>
          <span className="divider" />
          <FormatToolbar
            current={(selected && data.cellFormats[selected.rowId]?.[selected.colId]) || NO_STYLE}
            disabled={!perm.editCells || !selected}
            onApply={applyFormat}
          />
          <button onClick={() => setCfOpen(true)} title="Highlight rows and cells automatically based on their values">
            Conditional formatting
          </button>
          <span className="divider" />
          <button onClick={() => selRowId && openRow(selRowId)} disabled={!selRowId}>
            Row details
          </button>
          {perm.editColumns && <button onClick={() => setColumnDialog({ column: null })}>+ Column</button>}
        </div>
      )}
      {view === 'grid' && (
        <div className="formula-bar">
          <span className="fx">ƒx</span>
          <span className="cell-ref">{selectedCol ? `${selectedCol.name}${selected ? ` · row ${rowNumbers.get(selected.rowId)}` : ''}` : ''}</span>
          <input
            value={formulaText}
            disabled={!selectedCol || !selectedRow || selectedCol.type === 'formula' || !perm.editCells}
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
        </div>
      )}

      <div className="sheet-body">
        <div className="view-area">
          {view === 'grid' && (
            <Grid
              columns={columns}
              rows={visibleRows}
              rowNumbers={rowNumbers}
              hasChildren={hasVisibleChildren}
              collapsed={collapsed}
              onToggle={(id) => setCollapsed((c) => (c.has(id) ? new Set([...c].filter((x) => x !== id)) : new Set([...c, id])))}
              selected={selected}
              onSelect={setSelected}
              canEdit={perm.editCells}
              canEditColumns={perm.editColumns}
              contacts={contacts}
              onCommit={commitCell}
              onRowCommand={rowCommand}
              onOpenRow={openRow}
              onColumnMenu={(colId) => setColumnDialog({ column: columns.find((c) => c.id === colId) ?? null })}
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
            onFields={(f) => setData((d) => (d ? { ...d, summaryFields: f } : d))}
            onClose={() => setPanel(null)}
          />
        )}
      </div>

      {toast && (
        <div className="toast" role="alert" onClick={() => setToast(null)}>
          {toast}
        </div>
      )}
      {formsOpen && can(role, userType, 'manageForms') && <FormBuilder sheetId={sheetId} columns={columns} onClose={() => setFormsOpen(false)} />}
      {columnDialog && (
        <ColumnDialog
          column={columnDialog.column}
          columns={columns}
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
