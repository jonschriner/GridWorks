import { useEffect, useState } from 'react';
import { api, type DevUser } from '../api';

/** Dev-mode identity picker: sets the x-dev-user header. */
export function UserSwitcher({ current, onChange }: { current: string; onChange: (email: string) => void }) {
  const [users, setUsers] = useState<DevUser[]>([]);
  useEffect(() => {
    api.devUsers().then(setUsers, () => setUsers([]));
  }, [current]);
  const known = users.some((u) => u.email === current);
  return (
    <label className="user-switcher" title="Dev auth: choose who you are">
      <span className="dev-tag">DEV</span>
      <select
        value={current}
        onChange={(e) => {
          if (e.target.value === '__other__') {
            const email = prompt('Sign in as (any email address):')?.trim().toLowerCase();
            if (email && email.includes('@')) onChange(email);
          } else onChange(e.target.value);
        }}
        aria-label="Switch dev user"
      >
        {!known && <option value={current}>{current}</option>}
        {users.map((u) => (
          <option key={u.email} value={u.email}>
            {u.displayName} — {u.email} {u.userType === 'external' ? '(external)' : ''}
          </option>
        ))}
        <option value="__other__">Other email…</option>
      </select>
    </label>
  );
}
