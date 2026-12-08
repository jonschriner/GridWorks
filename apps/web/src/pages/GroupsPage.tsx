import { useEffect, useState } from 'react';
import type { GroupDetail, GroupRole, GroupSummary } from '@gridworks/shared';
import { api } from '../api';
import { ErrorNote } from '../components/Modal';
import { relTime } from '../format';

const emailsIn = (text: string) => [...new Set(text.split(/[\s,;]+/).map((e) => e.trim().toLowerCase()).filter((e) => e.includes('@')))];

/** Groups of HDR staff. Share a sheet or workspace with a group once and membership changes follow automatically. */
export function GroupsPage() {
  const [groups, setGroups] = useState<GroupSummary[] | null>(null);
  const [selected, setSelected] = useState<GroupDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [search, setSearch] = useState('');
  const [newName, setNewName] = useState('');
  const [newMembers, setNewMembers] = useState('');
  const [adding, setAdding] = useState('');

  const loadList = () => api.groups(search).then(setGroups, (e) => setError(e.message));
  useEffect(() => {
    void loadList();
  }, [search]);

  const open = async (id: string) => {
    setError(null);
    try {
      setSelected(await api.group(id));
    } catch (e) {
      setError((e as Error).message);
    }
  };
  const guard = async (fn: () => Promise<unknown>) => {
    setError(null);
    try {
      await fn();
      await loadList();
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <div className="home groups-page">
      <div className="home-head">
        <h1>Groups</h1>
      </div>
      <p className="muted">A group is a list of HDR staff. Share a workspace or sheet with a group and everyone in it gets access; when people join or leave the group, their access follows.</p>
      <ErrorNote error={error} />
      <div className="groups-layout">
        <section className="groups-list">
          <input type="search" placeholder="Search groups" value={search} onChange={(e) => setSearch(e.target.value)} aria-label="Search groups" />
          <ul>
            {groups?.map((g) => (
              <li key={g.id}>
                <button className={`group-row${selected?.id === g.id ? ' on' : ''}`} onClick={() => void open(g.id)}>
                  <strong>{g.name}</strong>
                  <span className="muted">
                    {g.memberCount} member{g.memberCount === 1 ? '' : 's'}
                    {g.myRole ? ` · you are ${g.myRole === 'admin' ? 'an admin' : 'a member'}` : ''}
                  </span>
                </button>
              </li>
            ))}
            {groups?.length === 0 && <li className="muted">No groups{search ? ' match' : ' yet'}.</li>}
          </ul>
          <form
            className="new-group"
            onSubmit={(e) => {
              e.preventDefault();
              void guard(async () => {
                const g = await api.createGroup({ name: newName.trim(), members: emailsIn(newMembers) });
                setNewName('');
                setNewMembers('');
                setSelected(g);
              });
            }}
          >
            <strong>New group</strong>
            <input placeholder="Group name" value={newName} onChange={(e) => setNewName(e.target.value)} aria-label="New group name" />
            <textarea rows={2} placeholder="Members' emails (optional)" value={newMembers} onChange={(e) => setNewMembers(e.target.value)} aria-label="New group members" />
            <button className="primary" type="submit" disabled={!newName.trim()}>
              Create group
            </button>
          </form>
        </section>

        <section className="group-detail">
          {!selected && <p className="muted">Choose a group to see its members.</p>}
          {selected && (
            <>
              <header>
                <h2>{selected.name}</h2>
                {selected.canManage && (
                  <>
                    <button
                      onClick={() => {
                        const name = prompt('Rename group', selected.name);
                        if (name && name !== selected.name) void guard(async () => setSelected(await api.updateGroup(selected.id, { name })));
                      }}
                    >
                      Rename
                    </button>
                    <button
                      className="danger"
                      onClick={() => {
                        if (confirm(`Delete the group "${selected.name}"? Anything shared with it stops being shared with its members.`))
                          void guard(async () => {
                            await api.deleteGroup(selected.id);
                            setSelected(null);
                          });
                      }}
                    >
                      Delete
                    </button>
                  </>
                )}
              </header>
              <p className="muted">
                Created by {selected.createdBy} {relTime(selected.createdAt)}.
              </p>
              {selected.canManageMembers && (
                <form
                  className="add-members"
                  onSubmit={(e) => {
                    e.preventDefault();
                    void guard(async () => {
                      setSelected(await api.addGroupMembers(selected.id, emailsIn(adding)));
                      setAdding('');
                    });
                  }}
                >
                  <input placeholder="Add people by email (several allowed)" value={adding} onChange={(e) => setAdding(e.target.value)} aria-label="Add members" />
                  <button className="primary" type="submit" disabled={emailsIn(adding).length === 0}>
                    Add
                  </button>
                </form>
              )}
              <table className="share-table">
                <thead>
                  <tr>
                    <th>Person</th>
                    <th>Role in group</th>
                    <th />
                  </tr>
                </thead>
                <tbody>
                  {selected.members.map((m) => (
                    <tr key={m.email}>
                      <td>
                        {m.displayName} <span className="muted">{m.email}</span>
                      </td>
                      <td>
                        {selected.canManageMembers ? (
                          <select
                            value={m.role}
                            aria-label={`Role for ${m.email}`}
                            onChange={(e) => void guard(async () => setSelected(await api.setGroupMemberRole(selected.id, m.email, e.target.value as GroupRole)))}
                          >
                            <option value="member">Member</option>
                            <option value="admin">Admin</option>
                          </select>
                        ) : (
                          m.role
                        )}
                      </td>
                      <td>
                        {selected.canManageMembers && (
                          <button
                            className="link danger"
                            onClick={() =>
                              void guard(async () => {
                                await api.removeGroupMember(selected.id, m.email);
                                setSelected(await api.group(selected.id));
                              })
                            }
                          >
                            Remove
                          </button>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </>
          )}
        </section>
      </div>
    </div>
  );
}
