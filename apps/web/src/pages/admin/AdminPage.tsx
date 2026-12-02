import { useEffect } from 'react';
import type { Me } from '@gridworks/shared';
import { Link, navigate } from '../../router';
import { AccessTab } from './AccessTab';
import { AuditTab } from './AuditTab';
import { PoliciesTab } from './PoliciesTab';
import { UsageTab } from './UsageTab';
import { UsersTab } from './UsersTab';
import './admin.css';

const TABS = [
  { id: 'users', label: 'Users', view: () => <UsersTab /> },
  { id: 'access', label: 'Sheet access', view: () => <AccessTab /> },
  { id: 'usage', label: 'Plan usage', view: () => <UsageTab /> },
  { id: 'policies', label: 'Policies', view: () => <PoliciesTab /> },
  { id: 'audit', label: 'Audit log', view: () => <AuditTab /> },
] as const;

export function AdminPage({ me, path }: { me: Me; path: string }) {
  const seg = /^\/admin\/?([^/]*)/.exec(path)?.[1] ?? '';
  const tab = TABS.find((t) => t.id === seg);
  useEffect(() => {
    if (me.isSystemAdmin && !tab) navigate('/admin/users');
  }, [me.isSystemAdmin, tab]);
  if (!me.isSystemAdmin) {
    return (
      <div className="page-error">
        <h2>Admin Center</h2>
        <p>System administrator access is required.</p>
      </div>
    );
  }
  if (!tab) return null;
  return (
    <div className="admin">
      <nav className="admin-side" aria-label="Admin Center">
        <h2>Admin Center</h2>
        {TABS.map((t) => (
          <Link key={t.id} to={`/admin/${t.id}`} className={t.id === tab.id ? 'active' : ''}>
            {t.label}
          </Link>
        ))}
      </nav>
      <section className="admin-main">{tab.view()}</section>
    </div>
  );
}
