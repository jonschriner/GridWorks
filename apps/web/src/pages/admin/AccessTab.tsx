import { useState } from 'react';
import { adminApi, downloadCsv } from '../../adminApi';
import { ErrorNote } from '../../components/Modal';
import { Header, Pager, useDebounced, useLoad, when } from './common';

const PAGE = 50;

export function AccessTab() {
  const [f, setF] = useState({ q: '', type: '', external: '', expiringDays: '', publicForm: '', user: '' });
  const [offset, setOffset] = useState(0);
  const [error, setError] = useState<string | null>(null);
  const [open, setOpen] = useState<string | null>(null);
  const dq = useDebounced(f.q);
  const dUser = useDebounced(f.user);
  const params = { q: dq, user: dUser, type: f.type, external: f.external, expiringDays: f.expiringDays, publicForm: f.publicForm };
  const { data, error: loadError } = useLoad(() => adminApi.accessReport({ ...params, limit: PAGE, offset, sort: 'name' }), [JSON.stringify(params), offset]);
  const set = (k: keyof typeof f, v: string) => (setF({ ...f, [k]: v }), setOffset(0));

  return (
    <>
      <Header title="Sheet access report">Every sheet, report and dashboard with its owner, workspace, row count and who can open it.</Header>
      <div className="admin-bar">
        <input aria-label="Search assets" placeholder="Search name, workspace or owner…" value={f.q} onChange={(e) => set('q', e.target.value)} />
        <input aria-label="Filter by user" placeholder="Has access: email…" value={f.user} onChange={(e) => set('user', e.target.value)} />
        <select aria-label="Asset type" value={f.type} onChange={(e) => set('type', e.target.value)}>
          <option value="">All types</option>
          <option value="sheet">Sheets</option>
          <option value="report">Reports</option>
          <option value="dashboard">Dashboards</option>
        </select>
        <select aria-label="External sharing" value={f.external} onChange={(e) => set('external', e.target.value)}>
          <option value="">Any sharing</option>
          <option value="true">Shared externally</option>
          <option value="false">Internal only</option>
        </select>
        <select aria-label="Expiring" value={f.expiringDays} onChange={(e) => set('expiringDays', e.target.value)}>
          <option value="">Any expiry</option>
          <option value="30">Expiring within 30 days</option>
          <option value="7">Expiring within 7 days</option>
        </select>
        <select aria-label="Public forms" value={f.publicForm} onChange={(e) => set('publicForm', e.target.value)}>
          <option value="">Any forms</option>
          <option value="true">Has public form link</option>
        </select>
        <span className="grow" />
        <button className="primary" onClick={() => downloadCsv('/access-report/export.csv', params).catch((e) => setError(e.message))}>
          Export CSV
        </button>
      </div>
      <ErrorNote error={error ?? loadError} />
      {data && (
        <div className="muted">
          {data.summary.sheets} sheets · {data.summary.reports} reports · {data.summary.dashboards} dashboards · {data.summary.withExternal} shared externally · {data.summary.withExpiring} with expiring shares ·{' '}
          {data.summary.withPublicForms} with public form links
        </div>
      )}
      {!data && !loadError && <p className="muted">Loading…</p>}
      {data && (
        <>
          <table className="admin-table">
            <thead>
              <tr>
                <th>Name</th>
                <th>Type</th>
                <th>Workspace</th>
                <th>Owner</th>
                <th>Last modified</th>
                <th className="num">Rows</th>
                <th>Access</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((i) => (
                <tr key={`${i.assetType}${i.id}`}>
                  <td>{i.name}</td>
                  <td>{i.assetType}</td>
                  <td>{i.workspaceName}</td>
                  <td>{i.owners.join(', ') || '—'}</td>
                  <td>{when(i.lastModified)}</td>
                  <td className="num">{i.rowCount ?? '—'}</td>
                  <td>
                    <button className="link" onClick={() => setOpen(open === i.id ? null : i.id)} aria-expanded={open === i.id}>
                      {i.principals.length} {i.principals.length === 1 ? 'person' : 'people'}
                    </button>
                    {i.externalCount > 0 && <span className="tag external">{i.externalCount} external</span>}
                    {i.expiringCount > 0 && <span className="tag warn">{i.expiringCount} expiring</span>}
                    {i.publicFormCount > 0 && <span className="tag warn">{i.publicFormCount} public form</span>}
                    {open === i.id && (
                      <ul>
                        {i.principals.map((p) => (
                          <li key={p.email}>
                            {p.email} — {p.role}
                            {p.via === 'workspace' ? ' (via workspace)' : ''} <span className={`tag ${p.userType}`}>{p.userType}</span>
                            {p.expiresAt && <span className={`tag ${p.expiringSoon ? 'warn' : ''}`}>expires {p.expiresAt.slice(0, 10)}</span>}
                          </li>
                        ))}
                      </ul>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <Pager total={data.total} offset={offset} limit={PAGE} onChange={setOffset} />
        </>
      )}
    </>
  );
}
