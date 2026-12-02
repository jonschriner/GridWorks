import { useEffect, useRef, useState } from 'react';
import type { Column } from '@gridworks/shared';

/** Closes a popover on outside mousedown or Escape. */
function useDismiss(open: boolean, onClose: () => void, root: React.RefObject<HTMLElement>) {
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !root.current?.contains(e.target as Node) && onClose();
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && onClose();
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open, onClose, root]);
}

interface HeaderMenuProps {
  column: Column;
  anchor: DOMRect;
  frozen: boolean;
  /** True when this column is the last frozen one, so the command becomes "Unfreeze". */
  isFreezeEdge: boolean;
  canHide: boolean;
  onEdit: () => void;
  onFreeze: () => void;
  onHide: () => void;
  /** Only while a saved view is open: reorder columns for that view without touching the sheet. */
  onMoveInView?: (dir: -1 | 1) => void;
  sortDir?: 'asc' | 'desc' | null;
  onSort?: (dir: 'asc' | 'desc' | null) => void;
  onClose: () => void;
}

export function ColumnHeaderMenu({ column, anchor, isFreezeEdge, canHide, onEdit, onFreeze, onHide, onMoveInView, sortDir, onSort, onClose }: HeaderMenuProps) {
  const root = useRef<HTMLDivElement>(null);
  useDismiss(true, onClose, root);
  const run = (fn: () => void) => () => {
    onClose();
    fn();
  };
  const left = Math.max(4, Math.min(anchor.left, window.innerWidth - 220));
  return (
    <div className="popover col-menu" role="menu" aria-label={`Column ${column.name}`} ref={root} style={{ position: 'fixed', top: anchor.bottom + 2, left }}>
      <button role="menuitem" autoFocus onClick={run(onEdit)}>
        Edit column…
      </button>
      {onSort && (
        <>
          <button role="menuitem" className={sortDir === 'asc' ? 'active' : ''} onClick={run(() => onSort('asc'))}>
            Sort ascending ▲
          </button>
          <button role="menuitem" className={sortDir === 'desc' ? 'active' : ''} onClick={run(() => onSort('desc'))}>
            Sort descending ▼
          </button>
          {sortDir && (
            <button role="menuitem" onClick={run(() => onSort(null))}>
              Clear sort
            </button>
          )}
        </>
      )}
      <button role="menuitem" onClick={run(onFreeze)}>
        {isFreezeEdge ? 'Unfreeze columns' : 'Freeze up to this column'}
      </button>
      <button role="menuitem" onClick={run(onHide)} disabled={!canHide}>
        Hide column
      </button>
      {onMoveInView && (
        <>
          <button role="menuitem" onClick={run(() => onMoveInView(-1))}>
            Move left (this view)
          </button>
          <button role="menuitem" onClick={run(() => onMoveInView(1))}>
            Move right (this view)
          </button>
        </>
      )}
    </div>
  );
}

interface HiddenProps {
  columns: Column[];
  hidden: ReadonlySet<string>;
  /** Where the choice is stored, shown to the user. */
  scopeLabel: string;
  onToggle: (id: string, hide: boolean) => void;
  onShowAll: () => void;
}

export function HiddenColumnsMenu({ columns, hidden, scopeLabel, onToggle, onShowAll }: HiddenProps) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  useDismiss(open, () => setOpen(false), root);
  const count = columns.filter((c) => hidden.has(c.id) && !c.isPrimary).length;
  return (
    <div className="menu-wrap" ref={root}>
      <button className={`menu-trigger${count ? ' on' : ''}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        Hidden columns{count ? ` (${count})` : ''}
      </button>
      {open && (
        <div className="popover" role="menu" aria-label="Hidden columns">
          <div className="menu-heading">Show columns · {scopeLabel}</div>
          {columns.map((c) => (
            <label key={c.id} className="menu-check">
              <input type="checkbox" checked={c.isPrimary || !hidden.has(c.id)} disabled={c.isPrimary} onChange={(e) => onToggle(c.id, !e.target.checked)} />
              {c.name}
            </label>
          ))}
          <button role="menuitem" onClick={onShowAll} disabled={!count}>
            Show all columns
          </button>
        </div>
      )}
    </div>
  );
}
