import { useEffect, useRef, useState } from 'react';
import { describeDifferences, type SavedView } from '@gridworks/shared';
import type { SheetViewsApi } from '../views/useSheetViews';
import { ErrorNote, Modal } from './Modal';

interface Props {
  views: SheetViewsApi;
  meEmail: string;
  canShare: boolean;
  isAdmin: boolean;
  onMessage: (message: string) => void;
}

type Dialog = { kind: 'create' } | { kind: 'rename'; view: SavedView } | null;

export function ViewsMenu({ views, meEmail, canShare, isAdmin, onMessage }: Props) {
  const [open, setOpen] = useState(false);
  const [dialog, setDialog] = useState<Dialog>(null);
  const root = useRef<HTMLDivElement>(null);
  const { active, differences } = views;
  const modified = differences.length > 0;
  const mine = views.views.filter((v) => !v.shared);
  const shared = views.views.filter((v) => v.shared);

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
  const run = (fn: () => void | Promise<void>) => () => {
    setOpen(false);
    Promise.resolve(fn()).catch((e: Error) => onMessage(e.message));
  };
  const canManage = (v: SavedView) => (v.shared ? isAdmin || (v.ownerEmail === meEmail && canShare) : v.ownerEmail === meEmail);

  const copyLink = async (v: SavedView) => {
    const link = views.linkFor(v);
    try {
      await navigator.clipboard.writeText(link);
      onMessage('View link copied.');
    } catch {
      window.prompt('Copy this link', link);
    }
  };

  const section = (title: string, list: SavedView[]) =>
    list.length > 0 && (
      <div role="group" aria-label={title}>
        <div className="menu-heading">{title}</div>
        {list.map((v) => (
          <button key={v.id} role="menuitem" aria-current={v.id === active?.id} className={v.id === active?.id ? 'active' : ''} onClick={run(() => views.select(v))}>
            {v.id === active?.id ? '✓ ' : ''}
            {v.name}
            {v.id === views.defaultViewId && (
              <span className="view-default" title="Your default view">
                {' '}
                ★
              </span>
            )}
          </button>
        ))}
      </div>
    );

  const activeManageable = active ? canManage(active) : false;
  const isDefault = !!active && active.id === views.defaultViewId;

  return (
    <div className="menu-wrap" ref={root} onKeyDown={onKey}>
      <button className={`menu-trigger${active ? ' on' : ''}`} aria-haspopup="menu" aria-expanded={open} onClick={() => setOpen(!open)}>
        ◫ Views{active ? `: ${active.name}` : ''}
        {modified && (
          <span className="view-modified" role="status" title={`Differs from the saved view: ${describeDifferences(differences)}`}>
            {' '}
            • modified
          </span>
        )}
      </button>
      {open && (
        <div className="popover" role="menu" aria-label="Views">
          {active ? (
            <>
              {activeManageable && (
                <button role="menuitem" autoFocus disabled={!modified} onClick={run(async () => {
                  await views.update();
                  onMessage(`View "${active.name}" updated.`);
                })}>
                  Update view
                </button>
              )}
              {modified && (
                <button role="menuitem" onClick={run(views.revert)}>
                  Discard changes
                </button>
              )}
              <button role="menuitem" onClick={run(() => setDialog({ kind: 'create' }))}>
                Save as new view…
              </button>
              {activeManageable && (
                <button role="menuitem" onClick={run(() => setDialog({ kind: 'rename', view: active }))}>
                  Rename…
                </button>
              )}
              <button role="menuitem" onClick={run(() => views.setDefault(isDefault ? null : active.id))}>
                {isDefault ? 'Remove as my default' : 'Set as my default'}
              </button>
              <button role="menuitem" onClick={run(() => copyLink(active))}>
                Copy link to view
              </button>
              {activeManageable && (
                <button role="menuitem" onClick={run(async () => {
                  if (window.confirm(`Delete view "${active.name}"?`)) await views.remove(active);
                })}>
                  Delete view
                </button>
              )}
              <button role="menuitem" onClick={run(views.clear)}>
                Close view (show all)
              </button>
              {views.droppedRefs > 0 && <div className="menu-heading">{views.droppedRefs} setting(s) skipped: column deleted</div>}
            </>
          ) : (
            <button role="menuitem" autoFocus onClick={run(() => setDialog({ kind: 'create' }))}>
              Save current layout as view…
            </button>
          )}
          {section('My views', mine)}
          {section('Shared views', shared)}
          {!views.views.length && <div className="menu-heading">No saved views</div>}
        </div>
      )}
      {dialog && <ViewNameDialog dialog={dialog} views={views} canShare={canShare} onClose={() => setDialog(null)} />}
    </div>
  );
}

function ViewNameDialog({ dialog, views, canShare, onClose }: { dialog: NonNullable<Dialog>; views: SheetViewsApi; canShare: boolean; onClose: () => void }) {
  const renaming = dialog.kind === 'rename';
  const [name, setName] = useState(renaming ? dialog.view.name : '');
  const [shared, setShared] = useState(false);
  const [collapsed, setCollapsed] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!name.trim()) return setError('Give the view a name.');
    setBusy(true);
    setError(null);
    try {
      if (dialog.kind === 'rename') await views.rename(dialog.view, name.trim());
      else await views.create(name.trim(), shared, collapsed);
      onClose();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={renaming ? 'Rename view' : 'Save view'} onClose={onClose}>
      <form onSubmit={submit} className="view-form">
        <label>
          Name
          <input autoFocus value={name} maxLength={100} onChange={(e) => setName(e.target.value)} aria-label="View name" />
        </label>
        {!renaming && (
          <>
            <label className="menu-check">
              <input type="checkbox" checked={collapsed} onChange={(e) => setCollapsed(e.target.checked)} />
              Include which rows are collapsed
            </label>
            {canShare && (
              <label className="menu-check">
                <input type="checkbox" checked={shared} onChange={(e) => setShared(e.target.checked)} />
                Share with everyone who can open this sheet
              </label>
            )}
            <p className="muted">Saves the filter, sort, hidden and frozen columns, column order and view type. It never changes the sheet’s data or who can see it.</p>
          </>
        )}
        <ErrorNote error={error} />
        <div className="modal-actions">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={busy}>
            Save
          </button>
        </div>
      </form>
    </Modal>
  );
}
