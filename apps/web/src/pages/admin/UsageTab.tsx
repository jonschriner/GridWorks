import { useState } from 'react';
import { adminApi } from '../../adminApi';
import { ErrorNote } from '../../components/Modal';
import { bytes, Header, useLoad } from './common';

export function UsageTab() {
  const [days, setDays] = useState(30);
  const { data: s, error } = useLoad(() => adminApi.stats(days), [days]);
  const max = Math.max(1, ...(s?.activity.series.map((d) => d.edits + d.sharing + d.admin) ?? [1]));
  const card = (n: number | string, l: string) => (
    <div className="card" key={l}>
      <div className="n">{n}</div>
      <div className="l">{l}</div>
    </div>
  );
  return (
    <>
      <Header title="Plan usage">Counts across the whole organisation.</Header>
      <ErrorNote error={error} />
      {!s && !error && <p className="muted">Loading…</p>}
      {s && (
        <>
          <div className="cards">
            {card(s.totals.sheets, 'Sheets')}
            {card(s.totals.workspaces, 'Workspaces')}
            {card(s.totals.reports, 'Reports')}
            {card(s.totals.dashboards, 'Dashboards')}
            {card(s.totals.rows.toLocaleString(), 'Rows')}
            {card(s.totals.forms, `Forms (${s.totals.publicForms} public)`)}
            {card(s.totals.automationRules, 'Automation rules')}
          </div>
          <div className="cards">
            {card(s.users.total, 'Users')}
            {card(s.users.internal, 'Internal users')}
            {card(s.users.external, 'External users')}
            {card(s.users.deactivated, 'Deactivated')}
            {card(s.users.admins, 'System admins')}
            {card(s.users.activeLast30Days, 'Active in last 30 days')}
          </div>
          <div className="cards">
            {card(s.sharing.activeShares, 'Active shares')}
            {card(s.sharing.externalShares, 'External shares')}
            {card(s.sharing.expiringIn30Days, 'Expiring in 30 days')}
            {card(bytes(s.storage.attachmentBytes), `Attachment storage (${s.storage.attachmentCount} files)`)}
          </div>
          <div className="admin-bar">
            <h3 style={{ margin: 0 }}>Activity</h3>
            <select aria-label="Period" value={days} onChange={(e) => setDays(Number(e.target.value))}>
              {[7, 30, 90, 365].map((d) => (
                <option key={d} value={d}>
                  Last {d} days
                </option>
              ))}
            </select>
          </div>
          <div className="bars" role="img" aria-label="Daily activity">
            {s.activity.series.map((d) => (
              <div key={d.date} className="bar" style={{ height: `${((d.edits + d.sharing + d.admin) / max) * 100}%` }} title={`${d.date}: ${d.edits} edits, ${d.sharing} sharing, ${d.admin} admin, ${d.activeUsers} active users`} />
            ))}
          </div>
          {s.storage.topSheets.length > 0 && (
            <>
              <h3>Largest attachment storage</h3>
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Sheet</th>
                    <th className="num">Files</th>
                    <th className="num">Size</th>
                  </tr>
                </thead>
                <tbody>
                  {s.storage.topSheets.map((t) => (
                    <tr key={t.sheetId}>
                      <td>{t.name}</td>
                      <td className="num">{t.count}</td>
                      <td className="num">{bytes(t.bytes)}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </>
      )}
    </>
  );
}
