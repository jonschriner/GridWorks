import { useEffect, useState } from 'react';
import type { Me } from '@gridworks/shared';
import { api, setAuthHeaderProvider } from './api';
import { createAuthClient, type AuthClient } from './auth';
import { NotificationBell } from './components/NotificationBell';
import { UserSwitcher } from './components/UserSwitcher';
import { loadRuntimeConfig, PRODUCT_NAME, type RuntimeConfig } from './config';
import { FormPage } from './pages/FormPage';
import { AssetList } from './pages/AssetList';
import { DashboardPage } from './pages/DashboardPage';
import { Home } from './pages/Home';
import { AdminPage } from './pages/admin/AdminPage';
import { ReportBuilder } from './pages/ReportBuilder';
import { ReportPage } from './pages/ReportPage';
import { SheetPage } from './pages/SheetPage';
import { UpdateRequestPage } from './pages/UpdateRequestPage';
import { ProofReviewPage } from './pages/ProofReviewPage';
import { TrashPage } from './pages/TrashPage';
import { GroupsPage } from './pages/GroupsPage';
import { ApiAccessPage } from './pages/ApiAccessPage';
import { ApprovalPage } from './pages/ApprovalPage';
import { GlobalSearch } from './components/GlobalSearch';
import { resetFavorites } from './favorites';
import { Link, usePath } from './router';

export function App() {
  const path = usePath();
  const formToken = /^\/forms\/([\w.-]+)$/.exec(path)?.[1];
  if (formToken) return <FormPage key={formToken} token={formToken} />;
  const publicToken = /^\/u\/([^/]+)$/.exec(path)?.[1];
  if (publicToken) return <UpdateRequestPage token={decodeURIComponent(publicToken)} />;
  const proofToken = /^\/proof\/([^/]+)$/.exec(path)?.[1];
  if (proofToken) return <ProofReviewPage token={decodeURIComponent(proofToken)} />;
  const approveToken = /^\/approve\/([^/]+)$/.exec(path)?.[1];
  if (approveToken) return <ApprovalPage token={decodeURIComponent(approveToken)} />;
  return <AuthedApp path={path} />;
}

function AuthedApp({ path }: { path: string }) {
  const [cfg, setCfg] = useState<RuntimeConfig | null>(null);
  const [auth, setAuth] = useState<AuthClient | null>(null);
  const [me, setMe] = useState<Me | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [devUser, setDevUser] = useState<string | null>(null);

  useEffect(() => {
    (async () => {
      try {
        const c = await loadRuntimeConfig();
        const a = await createAuthClient(c);
        setAuthHeaderProvider(() => a.headers());
        setCfg(c);
        setAuth(a);
        setDevUser(a.currentEmail());
      } catch (e) {
        setError((e as Error).message);
      }
    })();
  }, []);

  useEffect(() => {
    if (!auth) return;
    if (auth.mode === 'oidc' && !auth.currentEmail()) return setMe(null);
    api.me().then(setMe, (e) => setError(e.message));
  }, [auth, devUser]);

  // Hooks must come before the early returns below.
  const openedSheet = /^\/sheets\/([^/]+)/.exec(path)?.[1];
  const openedKind = openedSheet ? 'sheet' : /^\/reports\/(?!new)[^/]+/.test(path) ? 'report' : /^\/dashboards\/[^/]+/.test(path) ? 'dashboard' : null;
  const openedId = openedSheet ?? /^\/(?:reports|dashboards)\/([^/]+)/.exec(path)?.[1];
  useEffect(() => {
    if (me && openedKind && openedId && openedId !== 'new') api.recordRecent(openedKind, openedId).catch(() => undefined);
  }, [me?.email, openedKind, openedId]);

  if (error) return <div className="page-error">{error}</div>;
  if (!cfg || !auth) return <div className="loading">Loading…</div>;

  const sheetId = /^\/sheets\/([^/]+)/.exec(path)?.[1];

  const reportM = /^\/reports\/([^/]+)(\/edit)?\/?$/.exec(path);
  const dashM = /^\/dashboards\/([^/]+)\/?$/.exec(path);
  const inAppApproval = /^\/approvals\/([^/]+)\/?$/.exec(path)?.[1];

  return (
    <div className="app">
      <header className="topbar">
        <Link to="/" className="logo">
          ▦ {PRODUCT_NAME}
        </Link>
        <nav className="topnav">
          <Link to="/">Sheets</Link>
          <Link to="/reports">Reports</Link>
          <Link to="/dashboards">Dashboards</Link>
          {me?.userType === 'internal' && <Link to="/groups">Groups</Link>}
          {me?.userType === 'internal' && <Link to="/api-access">API access</Link>}
          <Link to="/trash">Trash</Link>
          {me?.isSystemAdmin && <Link to="/admin">Admin</Link>}
        </nav>
        <span className="spacer" />
        {me && <GlobalSearch />}
        {auth.mode === 'dev' && devUser && (
          <UserSwitcher
            current={devUser}
            onChange={(email) => {
              auth.setDevUser?.(email);
              resetFavorites();
              setDevUser(email);
            }}
          />
        )}
        {me && <NotificationBell user={me.email} />}
        {me && (
          <span className="me" title={me.email}>
            {me.displayName} <span className={`tag ${me.userType}`}>{me.userType === 'external' ? 'External' : 'HDR'}</span>
          </span>
        )}
        {auth.mode === 'oidc' && me && (
          <button className="link light" onClick={() => auth.logout()}>
            Sign out
          </button>
        )}
      </header>
      <main>
        {auth.mode === 'oidc' && !me ? (
          <div className="signin">
            <h1>Sign in to {PRODUCT_NAME}</h1>
            {auth.providers.some((p) => p.kind === 'workforce') && (
              <button className="primary big" onClick={() => auth.login('workforce')}>
                HDR staff sign-in
              </button>
            )}
            {auth.providers.some((p) => p.kind === 'external') && (
              <button className="big" onClick={() => auth.login('external')}>
                Partner / guest sign-in
              </button>
            )}
          </div>
        ) : !me ? (
          <div className="loading">Signing in…</div>
        ) : inAppApproval ? (
          <ApprovalPage key={inAppApproval} approvalId={decodeURIComponent(inAppApproval)} />
        ) : /^\/admin(\/|$)/.test(path) ? (
          <AdminPage me={me} path={path} />
        ) : sheetId ? (
          <SheetPage key={sheetId} sheetId={sheetId} me={me} internalDomains={cfg.internalDomains} />
        ) : path === '/trash' ? (
          <TrashPage />
        ) : path === '/groups' ? (
          <GroupsPage />
        ) : path === '/api-access' && me.userType === 'internal' ? (
          <ApiAccessPage isAdmin={!!me.isSystemAdmin} />
        ) : path === '/reports' ? (
          <AssetList type="report" me={me} />
        ) : path === '/reports/new' ? (
          <ReportBuilder initial={null} />
        ) : reportM ? (
          <ReportPage key={reportM[1]} id={reportM[1]} me={me} internalDomains={cfg.internalDomains} edit={!!reportM[2]} />
        ) : path === '/dashboards' ? (
          <AssetList type="dashboard" me={me} />
        ) : path === '/dashboards/new' ? (
          <DashboardPage creating me={me} internalDomains={cfg.internalDomains} />
        ) : dashM ? (
          <DashboardPage key={dashM[1]} id={dashM[1]} me={me} internalDomains={cfg.internalDomains} />
        ) : (
          <Home me={me} internalDomains={cfg.internalDomains} />
        )}
      </main>
    </div>
  );
}
