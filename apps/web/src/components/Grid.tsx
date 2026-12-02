import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { flexRender, getCoreRowModel, useReactTable, type ColumnDef, type ColumnSizingState } from '@tanstack/react-table';
import type { CellRaw, Column, Row, SortKey } from '@gridworks/shared';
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
  canEditColumns: boolean;
  contacts: { email: string; displayName: string | null }[];
  onCommit: (rowId: string, colId: string, value: unknown) => void;
  onRowCommand: (cmd: RowCommand, rowId: string) => void;
  onOpenRow: (rowId: string) => void;
  onColumnMenu: (colId: string) => void;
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
}

const ROW_H = 32;
const OVERSCAN = 12;
const ROWNUM_W = 64;

export function Grid(props: Props) {
  const { columns, rows, selected, onSelect, canEdit } = props;
  const scrollRef = useRef<HTMLDivElement | null>(null);
  const [editing, setEditing] = useState<{ rowId: string; colId: string; initialText?: string } | null>(null);
  const [scrollTop, setScrollTop] = useState(0);
  const [viewportH, setViewportH] = useState(600);
  const [sizing, setSizing] = useState<ColumnSizingState>({});
  const [dragId, setDragId] = useState<string | null>(null);
  const [dropTarget, setDropTarget] = useState<string | null>(null);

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

  const move = useCallback(
    (dr: number, dc: number) => {
      if (!rows.length || !columns.length) return;
      const r = selected ? rowIndex.get(selected.rowId) ?? 0 : 0;
      const c = selected ? colIndex.get(selected.colId) ?? 0 : 0;
      const nr = Math.max(0, Math.min(rows.length - 1, r + dr));
      const nc = Math.max(0, Math.min(columns.length - 1, c + dc));
      const sel = { rowId: rows[nr].id, colId: columns[nc].id };
      onSelect(sel);
      ensureVisible(sel.rowId);
    },
    [rows, columns, selected, rowIndex, colIndex, onSelect, ensureVisible],
  );

  const editable = (col: Column) => canEdit && col.type !== 'formula';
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
    if (editing) return;
    const sel = selected;
    switch (e.key) {
      case 'ArrowUp':
        e.preventDefault();
        return move(-1, 0);
      case 'ArrowDown':
        e.preventDefault();
        return move(1, 0);
      case 'ArrowLeft':
        e.preventDefault();
        return move(0, -1);
      case 'ArrowRight':
        e.preventDefault();
        return move(0, 1);
      case 'Tab':
        if (!sel) return;
        e.preventDefault();
        if (canEdit && props.canRestructure) props.onRowCommand(e.shiftKey ? 'outdent' : 'indent', sel.rowId);
        return;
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
        if (!sel) return;
        const col = columns[colIndex.get(sel.colId) ?? -1];
        if (col && editable(col)) {
          e.preventDefault();
          props.onCommit(sel.rowId, sel.colId, col.type === 'checkbox' ? false : null);
        }
        return;
      }
      case 'Escape':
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

  return (
    <div className="grid-scroll" ref={scrollRef} tabIndex={0} onKeyDown={onKeyDown} onScroll={(e) => setScrollTop(e.currentTarget.scrollTop)}>
      <div className="grid" style={{ width: totalWidth, height: (tableRows.length + 1) * ROW_H + 80 }}>
        <div className="grid-header" style={{ height: ROW_H }}>
          <div className="grid-rownum grid-corner" style={{ width: ROWNUM_W }} />
          {headers.map((h) => {
            const col = h.column.columnDef.meta as Column;
            const level = props.sortKeys.findIndex((k) => k.columnId === col.id);
            const dir = level >= 0 ? props.sortKeys[level].direction : null;
            return (
              <div
                key={h.id}
                className={`grid-th${col.isPrimary ? ' primary' : ''}`}
                style={{ width: h.getSize() }}
                title={col.formula ? `=${col.formula}` : col.type}
                aria-sort={dir === 'asc' ? 'ascending' : dir === 'desc' ? 'descending' : 'none'}
              >
                <button className="th-label th-sort" onClick={() => props.onSortColumn(col.id)} aria-label={`Sort by ${col.name}`} title="Click to sort: ascending, descending, none">
                  {col.type === 'formula' && <span className="fx">ƒx</span>}
                  {flexRender(h.column.columnDef.header, h.getContext())}
                  {dir && (
                    <span className="sort-ind" aria-hidden="true">
                      {dir === 'asc' ? '▲' : '▼'}
                      {props.sortKeys.length > 1 && <sub>{level + 1}</sub>}
                    </span>
                  )}
                </button>
                <button className="th-menu" onClick={() => props.onColumnMenu(col.id)} title="Column options" aria-label={`Column options for ${col.name}`}>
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
          const formats = props.cellStyles?.(row);
          return (
            <div
              key={row.id}
              className={`grid-row${rowSelected ? ' selected' : ''}${isParent ? ' parent' : ''}${props.dimmedIds.has(row.id) ? ' dimmed' : ''}${dropTarget === row.id ? ' drop-target' : ''}`}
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
                onClick={() => props.onOpenRow(row.id)}
                title={canEdit && props.canRestructure ? 'Drag to move · click for comments, attachments & history' : 'Comments, attachments & history'}
              >
                <span className="rownum">{props.rowNumbers.get(row.id)}</span>
                {row.commentCount > 0 && <span className="badge" title={`${row.commentCount} comment(s)`}>💬{row.commentCount}</span>}
                {row.attachmentCount > 0 && <span className="badge" title={`${row.attachmentCount} attachment(s)`}>📎{row.attachmentCount}</span>}
              </div>
              {tr.getVisibleCells().map((cell) => {
                const col = cell.column.columnDef.meta as Column;
                const isSel = rowSelected && selected?.colId === col.id;
                const isEditing = editing?.rowId === row.id && editing.colId === col.id;
                const raw = row.cells[col.id];
                const hasCellFormula = typeof raw === 'string' && raw.startsWith('=');
                const isHit = props.findHits.get(row.id)?.has(col.id) ?? false;
                const isCurrentHit = props.findCurrent?.rowId === row.id && props.findCurrent.colId === col.id;
                return (
                  <div
                    key={cell.id}
                    className={`grid-td${isSel ? ' active' : ''}${isHit ? ' find-hit' : ''}${isCurrentHit ? ' find-current' : ''}${col.type === 'formula' || hasCellFormula ? ' computed' : ''}${col.type === 'number' || col.type === 'percent' || (col.type === 'formula' && col.options.format !== 'text') ? ' num' : ''}`}
                    style={{ width: cell.column.getSize(), ...formats?.[col.id] }}
                    onMouseDown={() => {
                      if (!isSel) onSelect({ rowId: row.id, colId: col.id });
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
                          readOnly={!editable(col)}
                          onToggleCheckbox={() => props.onCommit(row.id, col.id, !(raw === true))}
                        />
                      </span>
                    )}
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
