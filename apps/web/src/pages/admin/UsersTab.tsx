import { useState } from 'react';
import { LICENSE_LABEL, LICENSE_TYPES, type AdminUser, type LicenseType } from '@gridworks/shared';
import { adminApi } from '../../adminApi';
import { ErrorNote, Modal } from '../../components/Modal';
import { Header, Pager, useDebounced, useLoad, when } from './common';

const PAGE = 50;

export function UsersTab() {
  const [q, setQ] = useState('');
  const [type, setType] = useState('');
  const [status, setStatus] = useState('');
  const [offset, setOffset] = useState(0);
  const dq = useDebounced(q);
  const { data, error, setError, reload } = useLoad(() => adminApi.users({ q: dq, type, status, limit: PAGE, offset, sort: 'email' }), [dq, type, status, offset]);
  const [dialog, setDialog] = useState<{ kind: 'transfer' | 'deactivate'; user: AdminUser } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);

  const run = async (fn: () => Promise<unknown>, ok?: string) => {
    try {
      setError(null);
      await fn();
      setNotice(ok ?? null);
      reload();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <>
      <Header title="Users">Manage accounts, licences and administrators. Internal and external classification comes from the organisation’s email domains.</Header>
      <div className="admin-bar">
        <input aria-label="Search users" placeholder="Search name or email…" value={q} onChange={(e) => (setQ(e.target.value), setOffset(0))} />
        <select aria-label="User type" value={type} onChange={(e) => (setType(e.target.value), setOffset(0))}>
          <option value="">All users</option>
          <option value="internal">Internal</option>
          <option value="external">External</option>
        </select>
        <select aria-label="Status" value={status} onChange={(e) => (setStatus(e.target.value), setOffset(0))}>
          <option value="">Any status</option>
          <option value="active">Active</option>
          <option value="deactivated">Deactivated</option>
        </select>
        {data && (
          <span className="muted">
            {data.counts.all} users · {data.counts.internal} internal · {data.counts.external} external · {data.counts.deactivated} deactivated · {data.counts.admins} admins
          </span>
        )}
      </div>
      <ErrorNote error={error} />
      {notice && <div className="notice">{notice}</div>}
      {!data && !error && <p className="muted">Loading…</p>}
      {data && (
        <>
          <table className="admin-table">
            <thead>
              <tr>
                <th>User</th>
                <th>Type</th>
                <th>Licence</th>
                <th>Last login</th>
                <th className="num">Owns</th>
                <th>Actions</th>
              </tr>
            </thead>
            <tbody>
              {data.items.map((u) => (
                <tr key={u.id} className={u.active ? '' : 'off'} data-email={u.email}>
                  <td>
                    <strong>{u.displayName}</strong>
                    {u.isSystemAdmin && <span className="tag admin">System admin</span>}
                    {!u.active && <span className="tag off">Deactivated</span>}
                    <div className="muted">{u.email}</div>
                  </td>
                  <td>
                    <span className={`tag ${u.userType}`}>{u.userType}</span>
                  </td>
                  <td>
                    <select
                      aria-label={`Licence for ${u.email}`}
                      value={u.license}
                      onChange={(e) => run(() => adminApi.updateUser(u.id, { licenseType: e.target.value as LicenseType }), `Licence updated for ${u.email}.`)}
                    >
                      {LICENSE_TYPES.map((l) => (
                        <option key={l} value={l}>
                          {LICENSE_LABEL[l]}
                        </option>
                      ))}
                    </select>
                  </td>
                  <td>{when(u.lastSeenAt)}</td>
                  <td className="num" title="workspaces / sheets / reports / dashboards">
                    {u.ownedWorkspaces}/{u.ownedSheets}/{u.ownedReports}/{u.ownedDashboards}
                  </td>
                  <td>
                    <div className="chips">
                      <button onClick={() => setDialog({ kind: 'transfer', user: u })}>Transfer ownership</button>
                      {u.active ? (
                        <button onClick={() => setDialog({ kind: 'deactivate', user: u })}>Deactivate</button>
                      ) : (
                        <button onClick={() => run(() => adminApi.reactivate(u.id), `${u.email} reactivated.`)}>Reactivate</button>
                      )}
                      {u.userType === 'internal' && u.adminSource !== 'config' && u.active && (
                        <button onClick={() => run(() => adminApi.updateUser(u.id, { isSystemAdmin: !u.isSystemAdmin }), `${u.email} ${u.isSystemAdmin ? 'is no longer' : 'is now'} a system admin.`)}>
                          {u.isSystemAdmin ? 'Remove admin' : 'Make admin'}
                        </button>
                      )}
                    </div>
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          <Pager total={data.total} offset={offset} limit={PAGE} onChange={setOffset} />
        </>
      )}
      {dialog && (
        <TransferDialog
          kind={dialog.kind}
          user={dialog.user}
          onClose={() => setDialog(null)}
          onDone={(msg) => {
            setDialog(null);
            setNotice(msg);
            reload();
          }}
        />
      )}
    </>
  );
}

function TransferDialog({ kind, user, onClose, onDone }: { kind: 'transfer' | 'deactivate'; user: AdminUser; onClose: () => void; onDone: (msg: string) => void }) {
  const deactivate = kind === 'deactivate';
  const owned = useLoad(() => adminApi.user(user.id), [user.id]);
  const people = useLoad(() => adminApi.users({ type: 'internal', status: 'active', limit: 500 }), []);
  const [to, setTo] = useState('');
  const [sourceAccess, setSourceAccess] = useState<'remove' | 'admin'>('remove');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async () => {
    setBusy(true);
    setError(null);
    try {
      if (deactivate) {
        const r = await adminApi.deactivate(user.id, { transferTo: to || undefined, sourceAccess });
        onDone(`${user.email} deactivated${r.transfer ? ` and ${r.transfer.workspaces + r.transfer.sheets + r.transfer.reports + r.transfer.dashboards} items moved to ${to}` : ''}.`);
      } else {
        const t = await adminApi.transfer(user.id, { toEmail: to, sourceAccess });
        onDone(`Transferred ${t.workspaces} workspaces, ${t.sheets} sheets, ${t.reports} reports and ${t.dashboards} dashboards from ${t.from} to ${t.to}.`);
      }
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  const items = owned.data?.owned ?? [];
  return (
    <Modal title={deactivate ? `Deactivate ${user.displayName}` : `Transfer ownership from ${user.displayName}`} onClose={onClose}>
      <p>
        {deactivate ? 'This person will lose access immediately. ' : ''}
        They currently own {items.length} item{items.length === 1 ? '' : 's'}
        {items.length > 0 && ` (${user.ownedWorkspaces} workspaces, ${user.ownedSheets} sheets, ${user.ownedReports} reports, ${user.ownedDashboards} dashboards)`}.
      </p>
      {items.length > 0 && (
        <ul style={{ maxHeight: 120, overflow: 'auto', margin: '0 0 8px' }}>
          {items.slice(0, 50).map((i) => (
            <li key={`${i.type}${i.id}`}>
              {i.type}: {i.name}
            </li>
          ))}
        </ul>
      )}
      <div className="admin-form" style={{ border: 'none', padding: 0 }}>
        <label htmlFor="xfer-to">
          New owner (internal user){deactivate && <span className="hint"> — optional, but recommended</span>}
        </label>
        <input id="xfer-to" list="xfer-people" value={to} onChange={(e) => setTo(e.target.value)} placeholder="name@company.com" style={{ width: '100%', boxSizing: 'border-box' }} />
        <datalist id="xfer-people">
          {people.data?.items.filter((p) => p.id !== user.id).map((p) => (
            <option key={p.id} value={p.email}>
              {p.displayName}
            </option>
          ))}
        </datalist>
        <label htmlFor="xfer-src">Previous owner’s access afterwards</label>
        <select id="xfer-src" value={sourceAccess} onChange={(e) => setSourceAccess(e.target.value as 'remove' | 'admin')}>
          <option value="remove">Remove access</option>
          <option value="admin">Keep as admin</option>
        </select>
      </div>
      <ErrorNote error={error ?? owned.error} />
      <div className="modal-actions">
        <button className="primary" disabled={busy || (!deactivate && !to)} onClick={submit}>
          {deactivate ? (to ? 'Transfer and deactivate' : 'Deactivate') : 'Transfer ownership'}
        </button>
        <button onClick={onClose}>Cancel</button>
      </div>
    </Modal>
  );
}
