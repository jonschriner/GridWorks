import { useEffect, useState } from 'react';
import { DEFAULT_INVITE_EXPIRY_DAYS, EXTERNAL_MAX_ROLE, GROUP_SHARE_MAX_ROLE, ROLES, classifyEmail, roleRank, type GroupShare, type GroupSummary, type Role, type Share } from '@gridworks/shared';
import { api } from '../api';
import { ErrorNote, Modal } from './Modal';

interface Props {
  scope: 'sheet' | 'workspace' | 'report' | 'dashboard';
  id: string;
  name: string;
  myRole: Role | null;
  myType: 'internal' | 'external';
  internalDomains: string[];
  onClose: () => void;
}

export function ShareDialog({ scope, id, name, myRole, myType, internalDomains, onClose }: Props) {
  const [shares, setShares] = useState<Share[]>([]);
  const [email, setEmail] = useState('');
  const [role, setRole] = useState<Role>('viewer');
  const [days, setDays] = useState<string>(String(DEFAULT_INVITE_EXPIRY_DAYS));
  const [message, setMessage] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const groupScope = scope === 'sheet' || scope === 'workspace' ? scope : null;
  const [groupShares, setGroupShares] = useState<GroupShare[]>([]);
  const [allGroups, setAllGroups] = useState<GroupSummary[]>([]);
  const [groupId, setGroupId] = useState('');
  const [groupRole, setGroupRole] = useState<Role>('viewer');
  const canShare = myType === 'internal' && roleRank(myRole) >= roleRank('admin');
  const inviteeType = email.includes('@') ? classifyEmail(email, internalDomains) : null;

  const load = () => api.shares(scope, id).then(setShares, (e) => setError(e.message));
  const loadGroups = () => {
    if (!groupScope) return;
    api.groupShares(groupScope, id).then(setGroupShares, (e) => setError(e.message));
  };
  useEffect(() => {
    load();
    loadGroups();
    if (groupScope && myType === 'internal') api.groups().then(setAllGroups, () => undefined);
  }, [scope, id]);
  const groupRoles = ROLES.filter((r) => roleRank(r) <= roleRank(myRole) && roleRank(r) <= roleRank(GROUP_SHARE_MAX_ROLE));
  const shareWithGroup = async () => {
    if (!groupScope || !groupId) return;
    setError(null);
    setNotice(null);
    try {
      const g = await api.addGroupShare(groupScope, id, { groupId, role: groupRole, expiresInDays: null });
      setNotice(`Shared with ${g.groupName} (${g.memberCount} people) as ${g.role}.`);
      setGroupId('');
      loadGroups();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const grantable = ROLES.filter((r) => roleRank(r) <= roleRank(myRole));
  const allowedFor = (t: 'internal' | 'external' | null) => grantable.filter((r) => t !== 'external' || roleRank(r) <= roleRank(EXTERNAL_MAX_ROLE));

  const invite = async () => {
    setError(null);
    setNotice(null);
    try {
      const s = await api.addShare(scope, id, { email, role, expiresInDays: days === '' ? null : Number(days), message: message || undefined });
      setNotice(`Invited ${s.email} as ${s.role}${s.expiresAt ? ` until ${s.expiresAt.slice(0, 10)}` : ''}.`);
      setEmail('');
      setMessage('');
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const update = async (s: Share, r: Role) => {
    setError(null);
    try {
      await api.updateShare(scope, id, s.id, { role: r });
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const revoke = async (s: Share) => {
    if (!confirm(`Remove ${s.email}'s access?`)) return;
    setError(null);
    try {
      await api.revokeShare(scope, id, s.id);
      load();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <Modal title={`Share ${scope}: ${name}`} onClose={onClose} wide>
      {canShare ? (
        <div className="invite">
          <div className="invite-row">
            <input placeholder="Email address" value={email} onChange={(e) => setEmail(e.target.value.trim())} aria-label="Invite email" />
            <select value={role} onChange={(e) => setRole(e.target.value as Role)} aria-label="Role">
              {grantable.map((r) => (
                <option key={r} value={r} disabled={!allowedFor(inviteeType).includes(r)}>
                  {r[0].toUpperCase() + r.slice(1)}
                </option>
              ))}
            </select>
            <label className="inline">
              Expires in
              <input className="days" type="number" min={1} max={365} value={days} onChange={(e) => setDays(e.target.value)} /> days
            </label>
            <button className="primary" onClick={invite} disabled={!email.includes('@')}>
              Invite
            </button>
          </div>
          {inviteeType === 'external' && (
            <p className="policy">
              <span className="tag external">External</span> Outside collaborators can be at most <b>Editor</b>, cannot re-share, and their access must expire.
            </p>
          )}
          <input className="invite-msg" placeholder="Optional message" value={message} onChange={(e) => setMessage(e.target.value)} />
        </div>
      ) : (
        <p className="muted">
          {myType === 'external' ? 'External collaborators cannot share or manage access.' : 'Only admins and owners can share.'}
        </p>
      )}
      {groupScope && canShare && (
        <div className="invite group-invite">
          <div className="invite-row">
            <select value={groupId} onChange={(e) => setGroupId(e.target.value)} aria-label="Group to share with">
              <option value="">Share with a group…</option>
              {allGroups.map((g) => (
                <option key={g.id} value={g.id}>
                  {g.name} ({g.memberCount})
                </option>
              ))}
            </select>
            <select value={groupRole} onChange={(e) => setGroupRole(e.target.value as Role)} aria-label="Group role">
              {groupRoles.map((r) => (
                <option key={r} value={r}>
                  {r[0].toUpperCase() + r.slice(1)}
                </option>
              ))}
            </select>
            <button className="primary" onClick={shareWithGroup} disabled={!groupId}>
              Share
            </button>
          </div>
        </div>
      )}
      <ErrorNote error={error} />
      {notice && <div className="ok-note">{notice}</div>}
      {groupShares.length > 0 && (
        <table className="share-table">
          <thead>
            <tr>
              <th>Group</th>
              <th>People</th>
              <th>Role</th>
              <th />
            </tr>
          </thead>
          <tbody>
            {groupShares.map((g) => {
              const editable = canShare && !g.inherited && roleRank(g.role) <= roleRank(myRole);
              return (
                <tr key={g.id}>
                  <td>
                    {g.groupName}
                    {g.inherited && <span className="tag">via workspace</span>}
                  </td>
                  <td>{g.memberCount}</td>
                  <td>
                    {editable && groupScope ? (
                      <select
                        value={g.role}
                        aria-label={`Role for ${g.groupName}`}
                        onChange={(e) => {
                          setError(null);
                          api.updateGroupShare(groupScope, id, g.id, { role: e.target.value as Role }).then(loadGroups, (err) => setError(err.message));
                        }}
                      >
                        {groupRoles.map((r) => (
                          <option key={r} value={r}>
                            {r}
                          </option>
                        ))}
                      </select>
                    ) : (
                      g.role
                    )}
                  </td>
                  <td>
                    {editable && groupScope && (
                      <button
                        className="link danger"
                        onClick={() => {
                          if (confirm(`Stop sharing with ${g.groupName}?`)) api.revokeGroupShare(groupScope, id, g.id).then(loadGroups, (err) => setError(err.message));
                        }}
                      >
                        Revoke
                      </button>
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      )}
      <table className="share-table">
        <thead>
          <tr>
            <th>Person</th>
            <th>Type</th>
            <th>Role</th>
            <th>Expires</th>
            <th />
          </tr>
        </thead>
        <tbody>
          {shares.map((s) => {
            const editable = canShare && !s.inherited && roleRank(s.role) <= roleRank(myRole);
            return (
              <tr key={s.id}>
                <td>
                  {s.email}
                  {s.inherited && <span className="tag">via workspace</span>}
                </td>
                <td>
                  <span className={`tag ${s.userType}`}>{s.userType === 'external' ? 'External' : 'HDR'}</span>
                </td>
                <td>
                  {editable ? (
                    <select value={s.role} onChange={(e) => update(s, e.target.value as Role)} aria-label={`Role for ${s.email}`}>
                      {allowedFor(s.userType).map((r) => (
                        <option key={r} value={r}>
                          {r}
                        </option>
                      ))}
                    </select>
                  ) : (
                    s.role
                  )}
                </td>
                <td>{s.expiresAt ? s.expiresAt.slice(0, 10) : 'Never'}</td>
                <td>
                  {editable && (
                    <button className="link danger" onClick={() => revoke(s)}>
                      Revoke
                    </button>
                  )}
                </td>
              </tr>
            );
          })}
        </tbody>
      </table>
    </Modal>
  );
}
