import { useEffect, useState } from 'react';
import { MAX_AUDIT_RETENTION_DAYS, MIN_AUDIT_RETENTION_DAYS, POLICY_EXTERNAL_ROLES, type PolicyEnforcementResult } from '@gridworks/shared';
import { adminApi } from '../../adminApi';
import { ErrorNote } from '../../components/Modal';
import { Header, useLoad } from './common';

export function PoliciesTab() {
  const { data, error: loadError, reload } = useLoad(() => adminApi.policies(), []);
  const [enabled, setEnabled] = useState(true);
  const [maxRole, setMaxRole] = useState('editor');
  const [maxExpiry, setMaxExpiry] = useState('90');
  const [domains, setDomains] = useState('');
  const [retention, setRetention] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [preview, setPreview] = useState<PolicyEnforcementResult | null>(null);

  useEffect(() => {
    if (!data) return;
    setEnabled(data.externalSharing.enabled);
    setMaxRole(data.externalSharing.maxRole);
    setMaxExpiry(String(data.externalSharing.maxExpiryDays));
    setDomains(data.externalSharing.allowedDomains.join('\n'));
    setRetention(data.auditRetentionDays === null ? '' : String(data.auditRetentionDays));
  }, [data]);

  const guard = async (fn: () => Promise<void>) => {
    setError(null);
    setNotice(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const save = () =>
    guard(async () => {
      await adminApi.savePolicies({
        externalSharing: { enabled, maxRole, maxExpiryDays: Number(maxExpiry), allowedDomains: domains.split(/[\s,;]+/).filter(Boolean) },
        auditRetentionDays: retention.trim() === '' ? null : Number(retention),
      });
      setNotice('Policies saved. New shares are checked immediately; use “Apply to existing shares” to clean up access that already exists.');
      setPreview(null);
      reload();
    });

  const enforce = (dryRun: boolean) =>
    guard(async () => {
      const r = await adminApi.enforce(dryRun);
      setPreview(dryRun ? r : null);
      if (!dryRun) setNotice(`Applied: ${r.revoked} shares revoked, ${r.downgraded} downgraded.`);
    });

  return (
    <>
      <Header title="Policies">Organisation-wide rules. Internal domains ({data?.internalDomains.join(', ') ?? '…'}) are never restricted by the external sharing policy.</Header>
      <ErrorNote error={error ?? loadError} />
      {notice && <div className="notice">{notice}</div>}
      <div className="admin-form">
        <h3 style={{ marginTop: 0 }}>External sharing</h3>
        <label>
          <input type="checkbox" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} /> Allow sharing with people outside the organisation
        </label>
        <label htmlFor="pol-role">Maximum role for external users</label>
        <select id="pol-role" value={maxRole} disabled={!enabled} onChange={(e) => setMaxRole(e.target.value)}>
          {POLICY_EXTERNAL_ROLES.map((r) => (
            <option key={r} value={r}>
              {r}
            </option>
          ))}
        </select>
        <div className="hint">Share or admin rights for outside people are always reduced to Editor at most.</div>
        <label htmlFor="pol-exp">Maximum access duration (days)</label>
        <input id="pol-exp" type="number" min={1} max={365} value={maxExpiry} disabled={!enabled} onChange={(e) => setMaxExpiry(e.target.value)} />
        <label htmlFor="pol-dom">
          Allowed external domains <span className="hint">— one per line; leave empty to allow any domain</span>
        </label>
        <textarea id="pol-dom" value={domains} disabled={!enabled} onChange={(e) => setDomains(e.target.value)} placeholder="partner.com" />
        <h3>Audit log retention</h3>
        <label htmlFor="pol-ret">
          Keep entries for (days) <span className="hint">— {MIN_AUDIT_RETENTION_DAYS} to {MAX_AUDIT_RETENTION_DAYS}; empty keeps everything</span>
        </label>
        <input id="pol-ret" type="number" value={retention} onChange={(e) => setRetention(e.target.value)} />
        <div className="modal-actions">
          <button className="primary" onClick={save}>
            Save policies
          </button>
        </div>
      </div>
      <div className="admin-form">
        <h3 style={{ marginTop: 0 }}>Existing shares</h3>
        <p className="muted">Saving a policy does not touch access that was already granted. Preview which shares would be revoked or downgraded, then apply.</p>
        <div className="modal-actions">
          <button onClick={() => enforce(true)}>Preview</button>
          <button disabled={!preview || preview.details.length === 0} onClick={() => enforce(false)}>
            Apply to existing shares
          </button>
        </div>
        {preview && (
          <>
            <p>
              {preview.revoked} would be revoked, {preview.downgraded} downgraded.
            </p>
            {preview.details.length > 0 && (
              <table className="admin-table">
                <thead>
                  <tr>
                    <th>Who</th>
                    <th>On</th>
                    <th>Role</th>
                    <th>Change</th>
                  </tr>
                </thead>
                <tbody>
                  {preview.details.map((d) => (
                    <tr key={`${d.kind}${d.targetId}${d.email}`}>
                      <td>{d.email}</td>
                      <td>
                        {d.kind} {d.targetId.slice(0, 8)}
                      </td>
                      <td>{d.role}</td>
                      <td>{d.action} ({d.reason})</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            )}
          </>
        )}
      </div>
    </>
  );
}
