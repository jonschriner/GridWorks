import { useEffect, useState } from 'react';
import { roleRank, type TrashItem, type Workspace } from '@gridworks/shared';
import { api } from '../api';
import { ErrorNote } from '../components/Modal';
import { relTime } from '../format';

const KIND_LABEL = { sheet: 'Sheet', workspace: 'Workspace', report: 'Report', dashboard: 'Dashboard' } as const;

const daysLeft = (purgeAt: string) => Math.max(0, Math.ceil((Date.parse(purgeAt) - Date.now()) / 86_400_000));

/** Recycle bin: deleted sheets, workspaces, reports and dashboards can be restored until they expire. */
export function TrashPage() {
  const [items, setItems] = useState<TrashItem[] | null>(null);
  const [retention, setRetention] = useState(30);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [target, setTarget] = useState<Record<string, string>>({});

  const load = async () => {
    try {
      const [t, w] = await Promise.all([api.trash(), api.workspaces()]);
      setItems(t.items);
      setRetention(t.retentionDays);
      setWorkspaces(w.filter((x) => roleRank(x.role) >= roleRank('editor')));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  useEffect(() => {
    void load();
  }, []);

  const guard = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="home">
      <div className="home-head">
        <h1>Trash</h1>
      </div>
      <p className="muted">
        Deleted items stay here for {retention} days and can be restored, then they are removed for good. You see items you deleted or own; system administrators see everything.
      </p>
      <ErrorNote error={error} />
      {items === null && <p className="muted">Loading…</p>}
      {items?.length === 0 && <p className="muted">The trash is empty.</p>}
      {items && items.length > 0 && (
        <table className="sheet-list">
          <thead>
            <tr>
              <th>Name</th>
              <th>Type</th>
              <th>Was in</th>
              <th>Deleted</th>
              <th>Removed in</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {items.map((i) => {
              const key = `${i.kind}-${i.id}`;
              return (
                <tr key={key}>
                  <td>{i.name}</td>
                  <td>{KIND_LABEL[i.kind]}</td>
                  <td>{i.kind === 'workspace' ? '' : `${i.workspaceName ?? ''}${i.workspaceDeleted ? ' (in the trash)' : ''}`}</td>
                  <td>
                    {relTime(i.deletedAt)}
                    {i.deletedBy ? ` by ${i.deletedBy}` : ''}
                  </td>
                  <td>{daysLeft(i.purgeAt)} days</td>
                  <td className="row-actions">
                    {i.workspaceDeleted && (
                      <select aria-label={`Restore ${i.name} into`} value={target[key] ?? ''} onChange={(e) => setTarget({ ...target, [key]: e.target.value })}>
                        <option value="">Choose a workspace…</option>
                        {workspaces.map((w) => (
                          <option key={w.id} value={w.id}>
                            {w.name}
                          </option>
                        ))}
                      </select>
                    )}
                    <button className="link" disabled={i.workspaceDeleted && !target[key]} onClick={() => guard(() => api.restoreTrash(i.kind, i.id, i.workspaceDeleted ? target[key] : undefined))}>
                      Restore
                    </button>
                    <button
                      className="link danger"
                      onClick={() => {
                        if (confirm(`Delete "${i.name}" forever? This cannot be undone.`)) guard(() => api.deleteTrash(i.kind, i.id));
                      }}
                    >
                      Delete forever
                    </button>
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
    </div>
  );
}
