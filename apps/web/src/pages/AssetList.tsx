import { useEffect, useState } from 'react';
import type { Me } from '@gridworks/shared';
import { roleRank } from '@gridworks/shared';
import { ErrorNote } from '../components/Modal';
import { relTime } from '../format';
import { Link } from '../router';
import { reportsApi, type AssetSummary } from '../reportsApi';
import './reports.css';

const COPY = {
  report: { title: 'Reports', icon: '▤', base: '/reports', blurb: 'Saved views that pull rows from many sheets.', none: 'No reports yet.' },
  dashboard: { title: 'Dashboards', icon: '◫', base: '/dashboards', blurb: 'Charts, metrics and tables at a glance.', none: 'No dashboards yet.' },
} as const;

export function AssetList({ type, me }: { type: 'report' | 'dashboard'; me: Me }) {
  const [items, setItems] = useState<AssetSummary[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const copy = COPY[type];
  useEffect(() => {
    (type === 'report' ? reportsApi.reports() : reportsApi.dashboards()).then(setItems, (e) => setError(e.message));
  }, [type, me.email]);

  return (
    <div className="home">
      <div className="home-head">
        <h1>{copy.title}</h1>
        {me.userType === 'internal' && (
          <Link to={`${copy.base}/new`} className="btn primary">
            + New {type}
          </Link>
        )}
      </div>
      <p className="muted">{copy.blurb} You only see rows and data from sheets you can open.</p>
      <ErrorNote error={error} />
      {items === null && !error && <p className="muted">Loading…</p>}
      {items?.length === 0 && <p className="muted">{copy.none}</p>}
      {items && items.length > 0 && (
        <table className="sheet-list">
          <thead>
            <tr>
              <th>Name</th>
              <th>Workspace</th>
              <th>Your access</th>
              <th>Owner</th>
              <th>Modified</th>
            </tr>
          </thead>
          <tbody>
            {items.map((a) => (
              <tr key={a.id}>
                <td>
                  <Link to={`${copy.base}/${a.id}`}>
                    {copy.icon} {a.name}
                  </Link>
                </td>
                <td>{a.workspaceName}</td>
                <td>{roleRank(a.role) ? a.role : ''}</td>
                <td>{a.ownerEmail}</td>
                <td>{relTime(a.updatedAt)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      )}
    </div>
  );
}
