import { useEffect, useState, type ReactNode } from 'react';
import type { BrowseItem, HomeData, Me, Workspace } from '@gridworks/shared';
import { roleRank } from '@gridworks/shared';
import { api } from '../api';
import { ErrorNote } from '../components/Modal';
import { FavoriteStar } from '../components/FavoriteStar';
import { ImportDialog } from '../components/ImportDialog';
import { LifecycleDialog, type LifecycleAction } from '../components/LifecycleDialogs';
import { ShareDialog } from '../components/ShareDialog';
import { relTime } from '../format';
import { Link, navigate } from '../router';

const COLLAPSED_KEY = 'gridworks.collapsedFolders';
const loadCollapsed = (): Set<string> => {
  try {
    return new Set(JSON.parse(localStorage.getItem(COLLAPSED_KEY) ?? '[]') as string[]);
  } catch {
    return new Set();
  }
};

const hrefOf = (i: BrowseItem) => (i.kind === 'sheet' ? `/sheets/${i.id}` : i.kind === 'report' ? `/reports/${i.id}` : i.kind === 'dashboard' ? `/dashboards/${i.id}` : null);
const ICON = { sheet: '▦', report: '▤', dashboard: '◧', workspace: '📁' } as const;

/** A short list of items (favorites, recents, shared with me) shown above the workspaces. */
function QuickList({ title, items, empty, meta }: { title: string; items: BrowseItem[]; empty?: string; meta?: (i: BrowseItem) => ReactNode }) {
  if (items.length === 0 && !empty) return null;
  return (
    <section className="quick">
      <h2>{title}</h2>
      {items.length === 0 ? (
        <p className="muted">{empty}</p>
      ) : (
        <ul>
          {items.map((i) => {
            const href = hrefOf(i);
            return (
              <li key={`${i.kind}-${i.id}`}>
                {i.kind !== 'workspace' && <FavoriteStar kind={i.kind} id={i.id} name={i.name} />}
                {href ? (
                  <Link to={href}>
                    {ICON[i.kind]} {i.name}
                  </Link>
                ) : (
                  <span>
                    {ICON[i.kind]} {i.name}
                  </span>
                )}
                <span className="muted">
                  {i.workspaceName ? `${i.workspaceName}${i.path ? ` / ${i.path}` : ''}` : i.kind === 'workspace' ? 'Workspace' : ''}
                  {meta ? meta(i) : ''}
                </span>
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

export function Home({ me, internalDomains }: { me: Me; internalDomains: string[] }) {
  const [workspaces, setWorkspaces] = useState<Workspace[] | null>(null);
  const [home, setHome] = useState<HomeData | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sharing, setSharing] = useState<Workspace | null>(null);
  const [importTo, setImportTo] = useState<string | null>(null);
  const [lifecycle, setLifecycle] = useState<LifecycleAction | null>(null);
  const [collapsed, setCollapsed] = useState<Set<string>>(loadCollapsed);
  const load = () => api.workspaces().then(setWorkspaces, (e) => setError(e.message));
  const loadHome = () => api.home().then(setHome, () => undefined);
  useEffect(() => {
    void load();
    void loadHome();
  }, [me.email]);

  const toggleFolder = (id: string) => {
    const next = new Set(collapsed);
    if (!next.delete(id)) next.add(id);
    setCollapsed(next);
    localStorage.setItem(COLLAPSED_KEY, JSON.stringify([...next]));
  };

  const guard = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await Promise.all([load(), loadHome()]);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const internal = me.userType === 'internal';

  const renderLevel = (w: Workspace, parentId: string | null, depth: number): ReactNode[] => {
    const canEdit = internal && roleRank(w.role) >= roleRank('editor');
    const folders = (w.folders ?? []).filter((f) => (f.parentId ?? null) === parentId).sort((a, b) => a.name.localeCompare(b.name));
    const rows: ReactNode[] = [];
    for (const f of folders) {
      const closed = collapsed.has(f.id);
      rows.push(
        <tr key={`f-${f.id}`} className="folder-row">
          <td style={{ paddingLeft: 14 + depth * 20 }}>
            <button className="link folder-toggle" onClick={() => toggleFolder(f.id)} aria-expanded={!closed} aria-label={`${closed ? 'Expand' : 'Collapse'} folder ${f.name}`}>
              {closed ? '▸' : '▾'}
            </button>
            <strong>📂 {f.name}</strong>
          </td>
          <td colSpan={2} className="muted">
            {w.sheets.filter((s) => s.folderId === f.id).length} sheet{w.sheets.filter((s) => s.folderId === f.id).length === 1 ? '' : 's'}
          </td>
          <td className="row-actions">
            {canEdit && (
              <>
                <button
                  className="link"
                  onClick={() => {
                    const name = prompt('New sheet name');
                    if (name) guard(async () => navigate(`/sheets/${(await api.createSheet(w.id, name, f.id)).id}`));
                  }}
                >
                  + Sheet
                </button>
                <button
                  className="link"
                  onClick={() => {
                    const name = prompt(`New folder inside "${f.name}"`);
                    if (name) guard(() => api.createFolder(w.id, name, f.id));
                  }}
                >
                  + Folder
                </button>
                <button
                  className="link"
                  onClick={() => {
                    const name = prompt('Rename folder', f.name);
                    if (name && name !== f.name) guard(() => api.updateFolder(f.id, { name }));
                  }}
                >
                  Rename
                </button>
                <button
                  className="link danger"
                  onClick={() => {
                    if (confirm(`Delete the folder "${f.name}"? Its sheets and subfolders are kept and move up one level.`)) guard(() => api.deleteFolder(f.id));
                  }}
                >
                  Delete
                </button>
              </>
            )}
          </td>
        </tr>,
      );
      if (!closed) rows.push(...renderLevel(w, f.id, depth + 1));
    }
    for (const s of w.sheets.filter((x) => (x.folderId ?? null) === parentId)) {
      rows.push(
        <tr key={s.id}>
          <td style={{ paddingLeft: 14 + depth * 20 }}>
            <FavoriteStar kind="sheet" id={s.id} name={s.name} />
            <Link to={`/sheets/${s.id}`}>▦ {s.name}</Link>
            {s.isTemplate && <span className="tag template">Template</span>}
          </td>
          <td>{s.role}</td>
          <td>{relTime(s.updatedAt)}</td>
          <td className="row-actions">
            {canEdit && (
              <button className="link" onClick={() => setLifecycle({ kind: 'copy-sheet', sheetId: s.id, name: s.name, workspaceId: w.id })}>
                Copy
              </button>
            )}
            {internal && roleRank(s.role) >= roleRank('admin') && (
              <button className="link" onClick={() => setLifecycle({ kind: 'move-sheet', sheetId: s.id, name: s.name, workspaceId: w.id, folderId: s.folderId ?? null })}>
                Move
              </button>
            )}
            {internal && roleRank(s.role) >= roleRank('admin') && (
              <button className="link" onClick={() => guard(() => api.setSheetTemplate(s.id, !s.isTemplate))}>
                {s.isTemplate ? 'Not a template' : 'Make template'}
              </button>
            )}
            {internal && roleRank(s.role) >= roleRank('admin') && (
              <button
                className="link"
                onClick={() => {
                  const name = prompt('Rename sheet', s.name);
                  if (name && name !== s.name) guard(() => api.updateSheet(s.id, { name }));
                }}
              >
                Rename
              </button>
            )}
            {internal && s.role === 'owner' && (
              <button
                className="link danger"
                onClick={() => {
                  if (confirm(`Move sheet "${s.name}" to the trash? You can restore it from Trash for a while.`)) guard(() => api.deleteSheet(s.id));
                }}
              >
                Delete
              </button>
            )}
          </td>
        </tr>,
      );
    }
    return rows;
  };

  return (
    <div className="home">
      <div className="home-head">
        <h1>Sheets</h1>
        {internal && (
          <span className="home-actions">
            <button
              className="primary"
              onClick={() => {
                const name = prompt('Sheet name');
                if (name)
                  guard(async () => {
                    const s = await api.createMySheet(name);
                    navigate(`/sheets/${s.id}`);
                  });
              }}
            >
              + New sheet
            </button>{' '}
            <button
              onClick={() => {
                const name = prompt('Workspace name');
                if (name) guard(() => api.createWorkspace(name));
              }}
            >
              + New workspace
            </button>{' '}
            <button onClick={() => setLifecycle({ kind: 'from-template' })}>New from template…</button>
          </span>
        )}
      </div>
      {me.userType === 'external' && (
        <div className="banner">You are signed in as an outside collaborator. You can only see sheets that were shared with you, and you cannot share them further.</div>
      )}
      <ErrorNote error={error} />
      {importTo && <ImportDialog target={{ kind: 'new', workspaceId: importTo }} onClose={() => setImportTo(null)} onDone={(id) => navigate(`/sheets/${id}`)} />}

      {home && (
        <div className="quick-grid">
          <QuickList title="Favorites" items={home.favorites} empty="Star a sheet, report or dashboard to keep it here." />
          <QuickList title="Recent" items={home.recents} />
          <QuickList title="Shared with me" items={home.sharedWithMe} meta={(i) => ` · from ${(i as BrowseItem & { sharedBy: string }).sharedBy}`} />
        </div>
      )}

      {workspaces === null && <p className="muted">Loading…</p>}
      {workspaces?.length === 0 && <p className="muted">Nothing has been shared with you yet.</p>}
      {workspaces?.map((w) => (
        <section key={w.id} className="workspace">
          <header>
            <h2>📁 {w.name}</h2>
            {w.role && <span className="tag">{w.role}</span>}
            {w.isTemplate && <span className="tag template">Template</span>}
            <span className="spacer" />
            {internal && roleRank(w.role) >= roleRank('editor') && (
              <button
                onClick={() => {
                  const name = prompt('Sheet name');
                  if (name)
                    guard(async () => {
                      const s = await api.createSheet(w.id, name);
                      navigate(`/sheets/${s.id}`);
                    });
                }}
              >
                + New sheet
              </button>
            )}
            {internal && roleRank(w.role) >= roleRank('editor') && (
              <button
                onClick={() => {
                  const name = prompt('Folder name');
                  if (name) guard(() => api.createFolder(w.id, name, null));
                }}
              >
                + Folder
              </button>
            )}
            {internal && roleRank(w.role) >= roleRank('editor') && <button onClick={() => setImportTo(w.id)}>Import file…</button>}
            {internal && roleRank(w.role) >= roleRank('admin') && <button onClick={() => setSharing(w)}>Share workspace</button>}
            {internal && <button onClick={() => setLifecycle({ kind: 'copy-workspace', workspaceId: w.id, name: w.name })}>Copy…</button>}
            {internal && roleRank(w.role) >= roleRank('admin') && (
              <button onClick={() => guard(() => api.setWorkspaceTemplate(w.id, !w.isTemplate))} title="Templates can be copied by anyone who can open them, from New from template">
                {w.isTemplate ? 'Not a template' : 'Make template'}
              </button>
            )}
            {internal && w.role === 'owner' && (
              <button
                className="danger"
                onClick={() => {
                  if (confirm(`Move workspace "${w.name}" and all of its sheets to the trash? You can restore it from Trash for a while.`)) guard(() => api.deleteWorkspace(w.id));
                }}
              >
                Delete
              </button>
            )}
          </header>
          <table className="sheet-list">
            <thead>
              <tr>
                <th>Name</th>
                <th>Your access</th>
                <th>Modified</th>
                <th />
              </tr>
            </thead>
            <tbody>
              {renderLevel(w, null, 0)}
              {w.sheets.length === 0 && (w.folders ?? []).length === 0 && (
                <tr>
                  <td colSpan={4} className="muted">
                    No sheets.
                  </td>
                </tr>
              )}
            </tbody>
          </table>
        </section>
      ))}
      {lifecycle && workspaces && (
        <LifecycleDialog
          action={lifecycle}
          workspaces={workspaces}
          onClose={() => setLifecycle(null)}
          onDone={(r) => {
            if (r.kind === 'sheet' && lifecycle.kind !== 'move-sheet') navigate(`/sheets/${r.id}`);
            else void Promise.all([load(), loadHome()]);
          }}
        />
      )}
      {sharing && (
        <ShareDialog
          scope="workspace"
          id={sharing.id}
          name={sharing.name}
          myRole={sharing.role}
          myType={me.userType}
          internalDomains={internalDomains}
          onClose={() => setSharing(null)}
        />
      )}
    </div>
  );
}

