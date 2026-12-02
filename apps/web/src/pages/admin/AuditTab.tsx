import { useState } from 'react';
import { adminApi, downloadCsv } from '../../adminApi';
import { ErrorNote } from '../../components/Modal';
import { Header, Pager, useDebounced, useLoad, when } from './common';

const PAGE = 50;

export function AuditTab() {
  const [f, setF] = useState({ q: '', user: '', action: '', source: '', from: '', to: '' });
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const dq = useDebounced(f.q);
  const dUser = useDebounced(f.user);
  const dAction = useDebounced(f.action);
  const params = { ...f, q: dq, user: dUser, action: dAction };
  const { data, error: loadError, reload } = useLoad(() => adminApi.audit({ ...params, limit: PAGE, offset }), [JSON.stringify(params), offset]);
  const set = (k: keyof typeof f, v: string) => (setF({ ...f, [k]: v }), setOffset(0));

  const purge = async () => {
    setError(null);
    setNotice(null);
    try {
      const dry = await adminApi.purge(true);
      const n = dry.deleted.data + dry.deleted.admin;
      if (n === 0) return setNotice(`Nothing is older than ${dry.retentionDays} days.`);
      if (!window.confirm(`Permanently delete ${n} audit entries older than ${dry.retentionDays} days?`)) return;
      await adminApi.purge(false);
      setNotice(`Deleted ${n} entries.`);
      reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <>
      <Header title="Audit log">Sheet activity and administrative actions from across the organisation.</Header>
      <div className="admin-bar">
        <input aria-label="Search audit log" placeholder="Search…" value={f.q} onChange={(e) => set('q', e.target.value)} />
        <input aria-label="Filter by user" placeholder="User email…" value={f.user} onChange={(e) => set('user', e.target.value)} />
        <input aria-label="Filter by action" placeholder="Action prefix (e.g. share.)" value={f.action} onChange={(e) => set('action', e.target.value)} />
        <select aria-label="Source" value={f.source} onChange={(e) => set('source', e.target.value)}>
          <option value="">All events</option>
          <option value="data">Sheet activity</option>
          <option value="admin">Admin actions</option>
        </select>
        <label>
          From <input type="date" value={f.from} onChange={(e) => set('from', e.target.value)} />
        </label>
        <label>
          To <input type="date" value={f.to} onChange={(e) => set('to', e.target.value)} />
        </label>
        <span className="grow" />
        <button className="primary" onClick={() => downloadCsv('/audit/export.csv', params).catch((e) => setError(e.message))}>
          Export CSV
        </button>
        <button onClick={purge} disabled={data?.retentionDays == null} title={data?.retentionDays == null ? 'Set a retention period under Policies first' : 'Delete entries older than the retention period'}>
          Purge expired
        </button>
      </div>
      <div className="muted">{data ? (data.retentionDays === null ? 'Retention: entries are kept indefinitely.' : `Retention: ${data.retentionDays} days.`) : ''}</div>
      <ErrorNote error={error ?? loadError} />
      {notice && <div className="notice">{notice}</div>}
      {data && (
        <>
          <table className="admin-table">
            <thead>
              <tr>
                <th>Time (UTC)</th>
                <th>User</th>
                <th>Action</th>
                <th>Target</th>
                <th>Change</th>
                <th>Via</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((e) => (
                <tr key={`${e.source}${e.id}`}>
                  <td>{when(e.at)}</td>
                  <td>{e.actor}</td>
                  <td>
                    {e.action} {e.source === 'admin' && <span className="tag admin">admin</span>}
                  </td>
                  <td>{e.targetLabel ?? e.targetId ?? '—'}</td>
                  <td>
                    {e.oldValue ? `${e.oldValue} → ` : ''}
                    {(e.newValue ?? '').slice(0, 160)}
                  </td>
                  <td>{e.via}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <Pager total={data.total} offset={offset} limit={PAGE} onChange={setOffset} />
        </>
      )}
      {!data && !loadError && <p className="muted">Loading…</p>}
    </>
  );
}
