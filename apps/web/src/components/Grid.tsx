import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef, type ColumnSizingState } from '@tanstack/react-table';
import { fillTarget, fullRange, idRange, inRange, rangeOf, stepPos, type CellPos, type CellRaw, type CellRange, type Column, type FillDir, type Row, type SortKey, isCalculatedType, isSystemType } from '@gridworks/shared';
import { CellEditor, type CommitMove } from './CellEditor';
import { CellView } from './CellView';

export interface Selection {
  rowId: string;
  colId: string;
}

export type RowCommand = 'indent' | 'outdent' | 'move-up' | 'move-down' | 'delete' | 'insert-above' | 'insert-below' | 'insert-child';

interface Props {
  columns: Column[];
  rows: Row[]; // visible rows in tree order
  rowNumbers: Map<string, number>;
  hasChildren: Set<string>;
  collapsed: Set<string>;
  onToggle: (rowId: string) => void;
  selected: Selection | null;
  onSelect: (s: Selection | null) => void;
  canEdit: boolean;
  /** Sheet admins can change cells in locked columns. */
  canEditLocked?: boolean;
  /** Hyperlinks by row id then column id. */
  links?: Record<string, Record<string, string>>;
  /** Ctrl+K: add, change or remove the link on the active cell. */
  onLink?: () => void;
  canEditColumns: boolean;
  contacts: { email: string; displayName: string | null }[];
  onCommit: (rowId: string, colId: string, value: unknown) => void;
  onRowCommand: (cmd: RowCommand, rowId: string) => void;
  onOpenRow: (rowId: string) => void;
  onColumnMenu: (colId: string, anchor: DOMRect) => void;
  onResizeColumn: (colId: string, width: number) => void;
  onDropRow: (draggedId: string, targetId: string) => void;
  onAddColumn: () => void;
  /** Incremented by the parent to move keyboard focus back into the grid (e.g. after toolbar actions). */
  focusToken: number;
  sortKeys: SortKey[];
  onSortColumn: (colId: string) => void;
  /** Rows shown only because a descendant matches the filter. */
  dimmedIds: Set<string>;
  /** Structural edits (drag, indent) are off while a view sort is active. */
  canRestructure: boolean;
  emptyText: string;
  findHits: Map<string, Set<string>>;
  findCurrent: Selection | null;
  /** Incremented to scroll the current find match into view. */
  revealToken: number;
  /** Resolves conditional + static cell formatting for a row; undefined when the sheet has none. */
  cellStyles?: (row: Row) => Record<string, CSSProperties> | undefined;
  /** Opposite corner of the selected cell range (the active cell is the other corner). */
  extent?: Selection | null;
  onExtent?: (s: Selection | null) => void;
  /** Rows selected through their row numbers (ctrl/shift+click). */
  selectedRows?: ReadonlySet<string>;
  onSelectRows?: (ids: Set<string>) => void;
  /** Ids of columns frozen at the left (a prefix of `columns`). */
  frozenIds?: ReadonlySet<string>;
  /** Text for the clipboard (cut clears the source afterwards); null when nothing is selected. */
  onCopy?: (cut: boolean) => string | null;
  onPaste?: (text: string) => void;
  onClear?: () => void;
  onFillKey?: (dir: 'down' | 'right') => void;
  onFillDrag?: (source: CellRange, target: CellRange, dir: FillDir) => void;
  onUndo?: () => void;
  onRedo?: () => void;
  /** Cells other collaborators have selected, keyed `rowId:columnId`. */
  presenceMarks?: ReadonlyMap<string, { color: string; label: string }>;
  /** Cells just changed by another collaborator, keyed `rowId:columnId` (briefly highlighted). */
  flashCells?: ReadonlySet<string>;
}

const ROW_H = 32;
const OVERSCAN = 12;
const ROWNUM_W = 84;

const isTextInput = (t: EventTarget | null) => t instanceof HTMLElement && (t.tagName === 'INPUT' || t.tagName === 'TEXTAREA' || t.tagName === 'SELECT' || t.isContentEditable);

export function Grid(props: Props) {
  const { columns, rows, selected, onSelect, canEdit } = props;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [editing, setEditing] = useState<{ rowId: string; colId: string; initialText?: string } | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(600);
  const [sizing, setSizing] = useState<ColumnSizingState>({});
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);
  const [fillPreview, setFillPreview] = useState<CellRange | null>(null);
  const rowAnchor = useRef<string | null>(null);
  const extent = props.extent ?? null;
  const selectedRows = props.selectedRows;

  const contactNames = useMemo(() => new Map(props.contacts.map((c) => [c.email, c.displayName])), [props.contacts]);

  const columnDefs = useMemo<ColumnDef<Row>[]>(
    () =>
      columns.map((c) => ({
        id: c.id,
        header: c.name,
        size: c.width,
        minSize: 60,
        maxSize: 800,
        accessorFn: (r: Row) => r.values[c.id],
        meta: c,
      })),
    [columns],
  );

  const table = useReactTable({
    data: rows,
    columns: columnDefs,
    getCoreRowModel: getCoreRowModel(),
    getRowId: (r) => r.id,
    columnResizeMode: 'onEnd',
    enableColumnResizing: true,
    state: { columnSizing: sizing },
    onColumnSizingChange: (updater) => {
      const next = typeof updater === 'function' ? updater(sizing) : updater;
      for (const [k, w] of Object.entries(next)) if (sizing[k] !== w) props.onResizeColumn(k, Math.round(w));
      setSizing(next);
    },
  });

  useEffect(() => setSizing({}), [columns]);

  useEffect(() => {
    const el = scrollRef.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setViewportH(el.clientHeight));
    ro.observe(el);
    setViewportH(el.clientHeight);
    return () => ro.disconnect();
  }, []);

  const rowIndex = useMemo(() => new Map(rows.map((r, i) => [r.id, i])), [rows]);
  const colIndex = useMemo(() => new Map(columns.map((c, i) => [c.id, i])), [columns]);
  const tableRows = table.getRowModel().rows;
  const start = Math.max(0, Math.floor(scrollTop / ROW_H) - OVERSCAN);
  const end = Math.min(tableRows.length, Math.ceil((scrollTop + viewportH) / ROW_H) + OVERSCAN);
  const headers = table.getHeaderGroups()[0]?.headers ?? [];
  const totalWidth = ROWNUM_W + headers.reduce((s, h) => s + h.getSize(), 0) + 48;

  const focusGrid = () => scrollRef.current?.focus({ preventScroll: true });

  const ensureVisible = useCallback(
    (rowId: string) => {
      const el = scrollRef.current;
      const i = rowIndex.get(rowId);
      if (!el || i === undefined) return;
      const top = i * ROW_H;
      const headerH = ROW_H;
      if (top < el.scrollTop) el.scrollTop = top;
      else if (top + ROW_H + headerH > el.scrollTop + el.clientHeight) el.scrollTop = top + ROW_H + headerH - el.clientHeight;
    },
    [rowIndex],
  );

  useEffect(() => {
    if (props.focusToken === 0) return;
    focusGrid();
    if (selected) ensureVisible(selected.rowId);
  }, [props.focusToken]);

  useEffect(() => {
    const el = scrollRef.current;
    const cur = props.findCurrent;
    if (props.revealToken === 0 || !el || !cur) return;
    ensureVisible(cur.rowId);
    const i = colIndex.get(cur.colId);
    if (i === undefined) return;
    const left = ROWNUM_W + columns.slice(0, i).reduce((s, c) => s + (sizing[c.id] ?? c.width), 0);
    const width = sizing[cur.colId] ?? columns[i].width;
    if (left < el.scrollLeft + ROWNUM_W) el.scrollLeft = left - ROWNUM_W;
    else if (left + width > el.scrollLeft + el.clientWidth) el.scrollLeft = left + width - el.clientWidth;
  }, [props.revealToken]);

  const colWidth = (i: number) => sizing[columns[i].id] ?? columns[i].width;
  const frozenLeft = useMemo(() => {
    const lefts = new Map<string, number>();
    let x = ROWNUM_W;
    for (const c of columns) {
      if (!props.frozenIds?.has(c.id)) break;
      lefts.set(c.id, x);
      x += sizing[c.id] ?? c.width;
    }
    return { lefts, width: x };
  }, [columns, sizing, props.frozenIds]);
  const lastFrozenId = useMemo(() => [...frozenLeft.lefts.keys()].pop() ?? null, [frozenLeft]);

  const ensureCol = (ci: number) => {
    const el = scrollRef.current;
    if (!el || ci < 0 || ci >= columns.length || frozenLeft.lefts.has(columns[ci].id)) return;
    let left = ROWNUM_W;
    for (let i = 0; i < ci; i++) left += colWidth(i);
    const width = colWidth(ci);
    if (left < el.scrollLeft + frozenLeft.width) el.scrollLeft = left - frozenLeft.width;
    else if (left + width > el.scrollLeft + el.clientWidth) el.scrollLeft = left + width - el.clientWidth;
  };

  const posOf = (s: Selection | null | undefined): CellPos | null => {
    if (!s) return null;
    const r = rowIndex.get(s.rowId);
    const c = colIndex.get(s.colId);
    return r === undefined || c === undefined ? null : { r, c };
  };
  const selOf = (p: CellPos): Selection => ({ rowId: rows[p.r].id, colId: columns[p.c].id });
  const anchorPos = posOf(selected);
  const extentPos = posOf(extent);
  const range: CellRange | null = anchorPos ? rangeOf(anchorPos, extentPos ?? anchorPos) : null;
  const multi = !!range && (range.r1 !== range.r2 || range.c1 !== range.c2);
  const hasRowSel = !!selectedRows && selectedRows.size > 0;
  const showFillHandle = canEdit && !!range && !editing && !hasRowSel && !!props.onFillDrag;

  const clearRows = () => {
    if (selectedRows?.size) props.onSelectRows?.(new Set());
  };
  const pick = (sel: Selection, ext: Selection | null = null) => {
    onSelect(sel);
    props.onExtent?.(ext);
    clearRows();
  };

  const move = useCallback(
    (dr: number, dc: number, extend = false) => {
      if (!rows.length || !columns.length) return;
      const base = extend ? extentPos ?? anchorPos : anchorPos;
      const r = base?.r ?? 0;
      const c = base?.c ?? 0;
      const nr = Math.max(0, Math.min(rows.length - 1, r + dr));
      const nc = Math.max(0, Math.min(columns.length - 1, c + dc));
      const sel = { rowId: rows[nr].id, colId: columns[nc].id };
      if (extend && anchorPos) {
        props.onExtent?.(sel);
        clearRows();
      } else pick(sel);
      ensureVisible(sel.rowId);
      ensureCol(nc);
    },
    // eslint-disable-next-line react-hooks/exhaustive-deps
    [rows, columns, selected, extent, rowIndex, colIndex, onSelect, ensureVisible, frozenLeft, sizing, selectedRows],
  );

  const selectAll = () => {
    if (!rows.length || !columns.length) return;
    pick({ rowId: rows[0].id, colId: columns[0].id }, { rowId: rows[rows.length - 1].id, colId: columns[columns.length - 1].id });
  };

  const selectColumn = (colId: string, extend: boolean) => {
    if (!rows.length) return;
    const last = rows[rows.length - 1].id;
    const anchorCol = extend && selected ? selected.colId : colId;
    pick({ rowId: rows[0].id, colId: anchorCol }, { rowId: last, colId });
    focusGrid();
  };

  // Pointer -> cell position, honouring scroll and clamping to the grid.
  const posAt = (clientX: number, clientY: number): CellPos => {
    const el = scrollRef.current!;
    const rect = el.getBoundingClientRect();
    const y = clientY - rect.top + el.scrollTop - ROW_H;
    const x = clientX - rect.left + el.scrollLeft - ROWNUM_W;
    const r = Math.max(0, Math.min(rows.length - 1, Math.floor(y / ROW_H)));
    let c = 0;
    let acc = 0;
    for (let i = 0; i < columns.length; i++) {
      acc += colWidth(i);
      c = i;
      if (x < acc) break;
    }
    return { r, c };
  };

  // Click-drag selection and the fill handle share one window-level drag loop.
  const startDrag = (kind: 'select' | 'fill', source: CellRange | null) => {
    const el = scrollRef.current;
    if (!el) return;
    let last = { x: 0, y: 0 };
    let timer = 0;
    const apply = () => {
      const p = posAt(last.x, last.y);
      if (kind === 'select') {
        props.onExtent?.(selOf(p));
      } else if (source) {
        const f = fillTarget(source, p);
        setFillPreview(f ? { r1: Math.min(f.target.r1, source.r1), r2: Math.max(f.target.r2, source.r2), c1: Math.min(f.target.c1, source.c1), c2: Math.max(f.target.c2, source.c2) } : null);
      }
    };
    const onMove = (e: MouseEvent) => {
      last = { x: e.clientX, y: e.clientY };
      const rect = el.getBoundingClientRect();
      if (timer) window.clearInterval(timer);
      timer = 0;
      const dy = e.clientY < rect.top + ROW_H * 1.5 ? -24 : e.clientY > rect.bottom - 20 ? 24 : 0;
      const dx = e.clientX < rect.left + frozenLeft.width + 20 ? -24 : e.clientX > rect.right - 20 ? 24 : 0;
      if (dx || dy) {
        timer = window.setInterval(() => {
          el.scrollTop += dy;
          el.scrollLeft += dx;
          apply();
        }, 40);
      }
      apply();
    };
    const onUp = (e: MouseEvent) => {
      window.removeEventListener('mousemove', onMove);
      window.removeEventListener('mouseup', onUp);
      if (timer) window.clearInterval(timer);
      if (kind === 'fill' && source) {
        const f = fillTarget(source, posAt(e.clientX, e.clientY));
        setFillPreview(null);
        if (f) {
          props.onFillDrag?.(source, f.target, f.dir);
          const t = f.target;
          props.onSelect(selOf({ r: Math.min(t.r1, source.r1), c: Math.min(t.c1, source.c1) }));
          props.onExtent?.(selOf({ r: Math.max(t.r2, source.r2), c: Math.max(t.c2, source.c2) }));
        }
      }
      focusGrid();
    };
    window.addEventListener('mousemove', onMove);
    window.addEventListener('mouseup', onUp);
  };

  const onRowNumClick = (e: React.MouseEvent, row: Row) => {
    const ids = rows.map((r) => r.id);
    const next = new Set(selectedRows ?? []);
    if (e.shiftKey && (rowAnchor.current || selected)) {
      const from = rowAnchor.current ?? selected!.rowId;
      next.clear();
      idRange(ids, from, row.id).forEach((id) => next.add(id));
    } else if (e.ctrlKey || e.metaKey) {
      if (next.has(row.id)) next.delete(row.id);
      else next.add(row.id);
      rowAnchor.current = row.id;
    } else {
      next.clear();
      next.add(row.id);
      rowAnchor.current = row.id;
    }
    props.onSelectRows?.(next);
    onSelect({ rowId: row.id, colId: selected?.colId ?? columns[0]?.id ?? '' });
    props.onExtent?.(null);
    focusGrid();
  };

  const editable = (col: Column) => canEdit && !isCalculatedType(col.type) && (!col.options.locked || !!props.canEditLocked);
  const rawOf = (rowId: string, colId: string): CellRaw | undefined => rows[rowIndex.get(rowId) ?? -1]?.cells[colId];

  const startEdit = (sel: Selection, initialText?: string) => {
    const col = columns[colIndex.get(sel.colId) ?? -1];
    if (!col || !editable(col)) return;
    if (col.type === 'checkbox' && initialText === undefined) {
      props.onCommit(sel.rowId, sel.colId, !(rawOf(sel.rowId, sel.colId) === true));
      return;
    }
    setEditing({ ...sel, initialText });
  };

  const onKeyDown = (e: React.KeyboardEvent) => {
    if (editing || isTextInput(e.target)) return;
    const sel = selected;
    const mod = e.ctrlKey || e.metaKey;
    if (mod && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === 'a') {
        e.preventDefault();
        return selectAll();
      }
      if (k === 'k' && props.onLink) {
        e.preventDefault();
        return props.onLink();
      }
      if (k === 'z') {
        e.preventDefault();
        return e.shiftKey ? props.onRedo?.() : props.onUndo?.();
      }
      if (k === 'y') {
        e.preventDefault();
        return props.onRedo?.();
      }
      if ((k === 'd' || k === 'r') && canEdit) {
        e.preventDefault();
        return props.onFillKey?.(k === 'd' ? 'down' : 'right');
      }
      if ((e.key === ']' || e.key === '[') && sel && canEdit && props.canRestructure) {
        e.preventDefault();
        return props.onRowCommand(e.key === ']' ? 'indent' : 'outdent', sel.rowId);
      }
      // Ctrl+C/X/V are handled by the native clipboard events below.
      return;
    }
    switch (e.key) {
      case 'ArrowUp':
        e.preventDefault();
        return move(-1, 0, e.shiftKey);
      case 'ArrowDown':
        e.preventDefault();
        return move(1, 0, e.shiftKey);
      case 'ArrowLeft':
        e.preventDefault();
        return move(0, -1, e.shiftKey);
      case 'ArrowRight':
        e.preventDefault();
        return move(0, 1, e.shiftKey);
      case 'Tab':
        if (!sel) return;
        e.preventDefault();
        return move(0, e.shiftKey ? -1 : 1);
      case 'Enter':
      case 'F2':
        if (!sel) return;
        e.preventDefault();
        return startEdit(sel);
      case ' ':
        if (sel && columns[colIndex.get(sel.colId) ?? -1]?.type === 'checkbox') {
          e.preventDefault();
          startEdit(sel);
        }
        return;
      case 'Delete':
      case 'Backspace': {
        if (!sel || !canEdit) return;
        e.preventDefault();
        props.onClear?.();
        return;
      }
      case 'Escape':
        if (multi || hasRowSel) {
          clearRows();
          props.onExtent?.(null);
          return;
        }
        return onSelect(null);
    }
    if (sel && e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const col = columns[colIndex.get(sel.colId) ?? -1];
      if (col && editable(col) && col.type !== 'checkbox' && col.type !== 'dropdown') {
        e.preventDefault();
        startEdit(sel, e.key);
      } else if (col && editable(col) && col.type === 'dropdown') {
        e.preventDefault();
        startEdit(sel);
      }
    }
  };

  const onCommitEdit = (value: unknown, moveDir: CommitMove) => {
    if (!editing) return;
    const prev = rawOf(editing.rowId, editing.colId) ?? null;
    if (value !== prev) props.onCommit(editing.rowId, editing.colId, value);
    setEditing(null);
    focusGrid();
    if (moveDir === 'down') move(1, 0);
    else if (moveDir === 'right') move(0, 1);
    else if (moveDir === 'left') move(0, -1);
  };

  const onClipboard = (e: React.ClipboardEvent, kind: 'copy' | 'cut' | 'paste') => {
    if (editing || isTextInput(e.target)) return;
    if (kind === 'paste') {
      const text = e.clipboardData.getData('text/plain');
      if (!canEdit || !text) return;
      e.preventDefault();
      props.onPaste?.(text);
      return;
    }
    const text = props.onCopy?.(kind === 'cut' && canEdit);
    if (text === null || text === undefined) return;
    e.preventDefault();
    e.clipboardData.setData('text/plain', text);
  };

  return (
    <div
      className="grid-scroll"
      ref={scrollRef}
      tabIndex={0}
      onKeyDown={onKeyDown}
      onCopy={(e) => onClipboard(e, 'copy')}
      onCut={(e) => onClipboard(e, 'cut')}
      onPaste={(e) => onClipboard(e, 'paste')}
      onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}
    >
      <div className="grid" style={{ width: totalWidth, height: (tableRows.length + 1) * ROW_H + 80 }}>
        <div className="grid-header" style={{ height: ROW_H }}>
          <div className="grid-rownum grid-corner" style={{ width: ROWNUM_W }} onClick={selectAll} title="Select all" />
          {headers.map((h) => {
            const col = h.column.columnDef.meta as Column;
            const level = props.sortKeys.findIndex((k) => k.columnId === col.id);
            const dir = level >= 0 ? props.sortKeys[level].direction : null;
            const fl = frozenLeft.lefts.get(col.id);
            return (
              <div
                key={h.id}
                className={`grid-th${col.isPrimary ? ' primary' : ''}${fl !== undefined ? ' frozen' : ''}${col.id === lastFrozenId ? ' frozen-last' : ''}`}
                style={{ width: h.getSize(), ...(fl !== undefined ? { left: fl } : null) }}
                title={col.formula ? `=${col.formula}` : col.type}
                aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}
              >
                <button
                  className="th-label th-select"
                  onClick={(e) => selectColumn(col.id, e.shiftKey)}
                  aria-label={`Select column ${col.name}`}
                  title="Click to select the column · shift+click to extend"
                >
                  {col.type === 'formula' && <span className="fx">ƒx</span>}
                  {isSystemType(col.type) && <span className="col-badge" title="System column: filled in automatically">⚙</span>}
                  {col.options.locked && (
                    <svg className="col-badge" width="11" height="11" viewBox="0 0 16 16" role="img" aria-label="Locked column">
                      <title>Locked: only sheet admins can change this column</title>
                      <path fill="currentColor" d="M4 7V5a4 4 0 0 1 8 0v2h1v7H3V7h1zm2 0h4V5a2 2 0 0 0-4 0v2z" />
                    </svg>
                  )}
                  {flexRender(h.column.columnDef.header, h.getContext())}
                </button>
                <button
                  className={`th-sortbtn${dir ? ' active' : ''}`}
                  onClick={() => props.onSortColumn(col.id)}
                  aria-label={`Sort by ${col.name}`}
                  title="Sort: ascending, descending, none"
                >
                  {dir ? (dir === 'asc' ? '▲' : '▼') : '⇅'}
                  {dir && props.sortKeys.length > 1 && <sub>{level + 1}</sub>}
                </button>
                <button className="th-menu" onClick={(e) => props.onColumnMenu(col.id, e.currentTarget.getBoundingClientRect())} title="Column options" aria-label={`Column options for ${col.name}`}>
                  ▾
                </button>
                <div
                  className={`resizer${h.column.getIsResizing() ? ' active' : ''}`}
                  onMouseDown={h.getResizeHandler()}
                  onTouchStart={h.getResizeHandler()}
                  style={h.column.getIsResizing() ? { transform: `translateX(${table.getState().columnSizingInfo.deltaOffset ?? 0}px)` } : undefined}
                />
              </div>
            );
          })}
          {props.canEditColumns && (
            <button className="grid-th add-col" onClick={props.onAddColumn} title="Add column">
              +
            </button>
          )}
        </div>
        <div style={{ height: start * ROW_H }} />
        {tableRows.slice(start, end).map((tr) => {
          const row = tr.original;
          const isParent = props.hasChildren.has(row.id);
          const rowSelected = selected?.rowId === row.id;
          const rowPicked = !!selectedRows?.has(row.id);
          const ri = tr.index;
          const formats = props.cellStyles?.(row);
          return (
            <div
              key={row.id}
              className={`grid-row${rowSelected ? ' selected' : ''}${rowPicked ? ' row-picked' : ''}${isParent ? ' parent' : ''}${props.dimmedIds.has(row.id) ? ' dimmed' : ''}${dropTarget === row.id ? ' drop-target' : ''}`}
              style={{ height: ROW_H }}
              onDragOver={(e) => {
                if (dragId && dragId !== row.id) {
                  e.preventDefault();
                  setDropTarget(row.id);
                }
              }}
              onDragLeave={() => setDropTarget((t) => (t === row.id ? null : t))}
              onDrop={(e) => {
                e.preventDefault();
                if (dragId && dragId !== row.id) props.onDropRow(dragId, row.id);
                setDragId(null);
                setDropTarget(null);
              }}
            >
              <div
                className="grid-rownum"
                style={{ width: ROWNUM_W }}
                draggable={canEdit && props.canRestructure}
                onDragStart={(e) => {
                  setDragId(row.id);
                  e.dataTransfer.effectAllowed = 'move';
                  e.dataTransfer.setData('text/plain', row.id);
                }}
                onDragEnd={() => {
                  setDragId(null);
                  setDropTarget(null);
                }}
                onClick={(e) => onRowNumClick(e, row)}
                onDoubleClick={() => props.onOpenRow(row.id)}
                title={canEdit && props.canRestructure ? 'Click to select · ctrl/shift+click for more · drag to move · double-click for comments, attachments & history' : 'Click to select · double-click for comments, attachments & history'}
              >
                <span className="rownum">{props.rowNumbers.get(row.id)}</span>
                {row.commentCount > 0 && (
                  <span className="badge" title={`${row.commentCount} comment(s)`} onClick={(e) => { e.stopPropagation(); props.onOpenRow(row.id); }}>
                    💬{row.commentCount}
                  </span>
                )}
                {row.attachmentCount > 0 && (
                  <span className="badge" title={`${row.attachmentCount} attachment(s)`} onClick={(e) => { e.stopPropagation(); props.onOpenRow(row.id); }}>
                    📎{row.attachmentCount}
                  </span>
                )}
              </div>
              {tr.getVisibleCells().map((cell, ci) => {
                const col = cell.column.columnDef.meta as Column;
                const isSel = rowSelected && selected?.colId === col.id;
                const inSel = !!range && multi && inRange(range, ri, ci);
                const inFill = !!fillPreview && inRange(fillPreview, ri, ci) && !(range && inRange(range, ri, ci));
                const isCorner = showFillHandle && range!.r2 === ri && range!.c2 === ci;
                const fl = frozenLeft.lefts.get(col.id);
                const isEditing = editing?.rowId === row.id && editing.colId === col.id;
                const raw = row.cells[col.id];
                const hasCellFormula = typeof raw === 'string' && raw.startsWith('=');
                const isHit = props.findHits.get(row.id)?.has(col.id) ?? false;
                const isCurrentHit = props.findCurrent?.rowId === row.id && props.findCurrent.colId === col.id;
                const mark = props.presenceMarks?.get(`${row.id}:${col.id}`);
                const flashed = props.flashCells?.has(`${row.id}:${col.id}`);
                return (
                  <div
                    key={cell.id}
                    className={`grid-td${isSel ? ' active' : ''}${inSel ? ' in-range' : ''}${inFill ? ' in-fill' : ''}${fl !== undefined ? ' frozen' : ''}${col.id === lastFrozenId ? ' frozen-last' : ''}${isHit ? ' find-hit' : ''}${isCurrentHit ? ' find-current' : ''}${flashed ? ' remote-flash' : ''}${mark ? ' remote-sel' : ''}${col.type === 'formula' || hasCellFormula ? ' computed' : ''}${col.type === 'number' || col.type === 'percent' || (col.type === 'formula' && (col.options.format ? ['number', 'percent', 'currency'].includes(col.options.format as string) : typeof row.values[col.id] === 'number')) ? ' num' : ''}`}
                    style={{ width: cell.column.getSize(), ...formats?.[col.id], ...(fl !== undefined ? { left: fl } : null), ...(mark ? ({ '--remote-color': mark.color } as CSSProperties) : null) }}
                    title={mark ? `${mark.label} is here` : undefined}
                    onMouseDown={(e) => {
                      if (e.button !== 0 || isEditing) return;
                      const target = { rowId: row.id, colId: col.id };
                      if (e.shiftKey && selected) {
                        e.preventDefault();
                        props.onExtent?.(target);
                        clearRows();
                        startDrag('select', null);
                        return;
                      }
                      if (!isSel || extent || hasRowSel) pick(target);
                      startDrag('select', null);
                    }}
                    onDoubleClick={() => startEdit({ rowId: row.id, colId: col.id })}
                  >
                    {col.isPrimary && (
                      <span className="indent" style={{ width: row.depth * 18 + 18 }}>
                        {isParent && (
                          <button
                            className="toggle"
                            onClick={(e) => {
                              e.stopPropagation();
                              props.onToggle(row.id);
                            }}
                            aria-label={props.collapsed.has(row.id) ? 'Expand' : 'Collapse'}
                          >
                            {props.collapsed.has(row.id) ? '▸' : '▾'}
                          </button>
                        )}
                      </span>
                    )}
                    {isEditing ? (
                      <CellEditor
                        column={col}
                        raw={raw}
                        initialText={editing?.initialText}
                        contacts={props.contacts}
                        onCommit={onCommitEdit}
                        onCancel={() => {
                          setEditing(null);
                          focusGrid();
                        }}
                      />
                    ) : (
                      <span className="cell-content">
                        <CellView
                          column={col}
                          value={row.values[col.id] ?? null}
                          contactName={typeof row.values[col.id] === 'string' ? contactNames.get(row.values[col.id] as string) : null}
                          nameOf={(email) => contactNames.get(email)}
                          href={props.links?.[row.id]?.[col.id]}
                          readOnly={!editable(col)}
                          onToggleCheckbox={() => props.onCommit(row.id, col.id, !(raw === true))}
                        />
                      </span>
                    )}
                    {isCorner && <span className="fill-handle" onMouseDown={(e) => { e.stopPropagation(); e.preventDefault(); startDrag('fill', range); }} title="Drag to fill" />}
                  </div>
                );
              })}
            </div>
          );
        })}
        <div style={{ height: (tableRows.length - end) * ROW_H }} />
        {rows.length === 0 && <div className="grid-empty">{props.emptyText}</div>}
      </div>
    </div>
  );
}
