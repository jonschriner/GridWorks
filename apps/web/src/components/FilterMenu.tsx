import { useEffect, useRef, useState } from 'react';
import type { SavedFilter } from '@gridworks/shared';

interface Props {
  filters: SavedFilter[];
  activeId: string | null;
  hasActive: boolean;
  meEmail: string;
  canShare: boolean;
  isAdmin: boolean;
  onNew: () => void;
  onEditActive: () => void;
  onApply: (f: SavedFilter) => void;
  onEdit: (f: SavedFilter) => void;
  onDelete: (f: SavedFilter) => void;
  onClear: () => void;
}

export function FilterMenu({ filters, activeId, hasActive, meEmail, canShare, isAdmin, onNew, onEditActive, onApply, onEdit, onDelete, onClear }: Props) {
  const [open, setOpen] = useState(false);
  const root = useRef<HTMLDivElement>(null);
  const mine = filters.filter((f) => !f.shared);
  const shared = filters.filter((f) => f.shared);

  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !root.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', away);
    return () => document.removeEventListener('mousedown', away);
  }, [open]);

  const items = () => Array.from(root.current?.querySelectorAll<HTMLButtonElement>('[role="menuitem"]:not(:disabled)') ?? []);
  const onKey = (e: React.KeyboardEvent) => {
    if (e.key === 'Escape') {
      setOpen(false);
      root.current?.querySelector<HTMLButtonElement>('.menu-trigger')?.focus();
      return;
    }
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    e.preventDefault();
    const list = items();
    const i = list.indexOf(document.activeElement as HTMLButtonElement);
    list[(i + (e.key === 'ArrowDown' ? 1 : -1) + list.length) % list.length]?.focus();
  };
  const run = (fn: () => void) => () => {
    setOpen(false);
    fn();
  };
  const canManage = (f: SavedFilter) => (f.shared ? isAdmin || (f.ownerEmail === meEmail && canShare) : f.ownerEmail === meEmail);

  const section = (title: string, list: SavedFilter[]) =>
    list.length > 0 && (
      <div role="group" aria-label={title}>
        <div className="menu-heading">{title}</div>
        {list.map((f) => (
          <div className="menu-row" key={f.id}>
            <button role="menuitem" className={f.id === activeId ? 'active' : ''} onClick={run(() => onApply(f))}>
              {f.id === activeId ? '✓ ' : ''}
              {f.name}
            </button>
            {canManage(f) && (
              <>
                <button role="menuitem" className="icon-btn" aria-label={`Edit filter ${f.name}`} title="Edit" onClick={run(() => onEdit(f))}>
                  ✎
                </button>
                <button
                  role="menuitem"
                  className="icon-btn"
                  aria-label={`Delete filter ${f.name}`}
                  title="Delete"
                  onClick={run(() => window.confirm(`Delete filter "${f.name}"?`) && onDelete(f))}
                >
                  🗑
                </button>
              </>
            )}
          </div>
        ))}
      </div>
    );

  return (
    <div className="menu-wrap" ref={root} onKeyDown={onKey}>
      <button className={`menu-trigger${hasActive ? ' on' : ''}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        ⏷ Filter
      </button>
      {open && (
        <div className="popover" role="menu" aria-label="Filter">
          <button role="menuitem" autoFocus onClick={run(onNew)}>
            New filter…
          </button>
          {hasActive && (
            <>
              <button role="menuitem" onClick={run(onEditActive)}>
                Edit current filter…
              </button>
              <button role="menuitem" onClick={run(onClear)}>
                Clear filter
              </button>
            </>
          )}
          {section('My filters', mine)}
          {section('Shared filters', shared)}
          {!filters.length && <div className="menu-heading">No saved filters</div>}
        </div>
      )}
    </div>
  );
}
