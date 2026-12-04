import { useEffect, useState } from 'react';
import type { Me, Workspace } from '@gridworks/shared';
import { roleRank } from '@gridworks/shared';
import { api } from '../api';
import { ErrorNote } from '../components/Modal';
import { ImportDialog } from '../components/ImportDialog';
import { ShareDialog } from '../components/ShareDialog';
import { relTime } from '../format';
import { Link, navigate } from '../router';

export function Home({ me, internalDomains }: { me: Me; internalDomains: string[] }) {
  const [workspaces, setWorkspaces] = useState<Workspace[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sharing, setSharing] = useState<Workspace | null>(null);
  const [importTo, setImportTo] = useState<string | null>(null);
  const load = () => api.workspaces().then(setWorkspaces, (e) => setError(e.message));
  useEffect(() => {
    load();
  }, [me.email]);

  const guard = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const internal = me.userType === 'internal';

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
            </button>
          </span>
        )}
      </div>
      {me.userType === 'external' && (
        <div className="banner">You are signed in as an outside collaborator. You can only see sheets that were shared with you, and you cannot share them further.</div>
      )}
      <ErrorNote error={error} />
      {importTo && <ImportDialog target={{ kind: 'new', workspaceId: importTo }} onClose={() => setImportTo(null)} onDone={(id) => navigate(`/sheets/${id}`)} />}
      {workspaces === null && <p className="muted">Loading…</p>}
      {workspaces?.length === 0 && <p className="muted">Nothing has been shared with you yet.</p>}
      {workspaces?.map((w) => (
        <section key={w.id} className="workspace">
          <header>
            <h2>📁 {w.name}</h2>
            {w.role && <span className="tag">{w.role}</span>}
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
            {internal && roleRank(w.role) >= roleRank('editor') && <button onClick={() => setImportTo(w.id)}>Import file…</button>}
            {internal && roleRank(w.role) >= roleRank('admin') && <button onClick={() => setSharing(w)}>Share workspace</button>}
            {internal && w.role === 'owner' && (
              <button
                className="danger"
                onClick={() => {
                  if (confirm(`Delete workspace "${w.name}" and all of its sheets?`)) guard(() => api.deleteWorkspace(w.id));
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
              {w.sheets.map((s) => (
                <tr key={s.id}>
                  <td>
                    <Link to={`/sheets/${s.id}`}>▦ {s.name}</Link>
                  </td>
                  <td>{s.role}</td>
                  <td>{relTime(s.updatedAt)}</td>
                  <td className="row-actions">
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
                          if (confirm(`Delete sheet "${s.name}"?`)) guard(() => api.deleteSheet(s.id));
                        }}
                      >
                        Delete
                      </button>
                    )}
                  </td>
                </tr>
              ))}
              {w.sheets.length === 0 && (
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
