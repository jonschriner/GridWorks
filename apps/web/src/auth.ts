import type { OidcClientConfig, RuntimeConfig } from './config';

/**
 * Two auth modes:
 *  - dev:  a user switcher stores an email in localStorage and every request sends `x-dev-user`.
 *  - oidc: MSAL with two app registrations: Entra ID workforce (HDR staff) and Entra External ID
 *          (outside collaborators). The API validates bearer tokens from either issuer.
 */
export interface AuthClient {
  mode: 'dev' | 'oidc';
  currentEmail(): string | null;
  headers(): Promise<Record<string, string>>;
  login(kind?: 'workforce' | 'external'): Promise<void>;
  logout(): Promise<void>;
  setDevUser?(email: string): void;
  providers: OidcClientConfig[];
}

const DEV_KEY = 'gridworks.devUser';
export const DEFAULT_DEV_USER = 'jon.developer@hdrinc.com';

function devAuth(): AuthClient {
  return {
    mode: 'dev',
    providers: [],
    currentEmail: () => localStorage.getItem(DEV_KEY) ?? DEFAULT_DEV_USER,
    async headers() {
      return { 'x-dev-user': localStorage.getItem(DEV_KEY) ?? DEFAULT_DEV_USER };
    },
    async login() {},
    async logout() {
      localStorage.removeItem(DEV_KEY);
    },
    setDevUser(email: string) {
      localStorage.setItem(DEV_KEY, email);
    },
  };
}

const KIND_KEY = 'gridworks.authKind';

async function msalAuth(cfg: RuntimeConfig): Promise<AuthClient> {
  const msal = await import('@azure/msal-browser');
  const clients = new Map<string, InstanceType<typeof msal.PublicClientApplication>>();
  for (const p of cfg.oidc) {
    const pca = new msal.PublicClientApplication({
      auth: {
        clientId: p.clientId,
        authority: p.authority,
        knownAuthorities: [new URL(p.authority).host],
        redirectUri: window.location.origin,
      },
      cache: { cacheLocation: 'sessionStorage' },
    });
    await pca.initialize();
    const result = await pca.handleRedirectPromise();
    if (result?.account) sessionStorage.setItem(KIND_KEY, p.kind);
    clients.set(p.kind, pca);
  }
  const active = () => {
    const kind = sessionStorage.getItem(KIND_KEY);
    const provider = cfg.oidc.find((p) => p.kind === kind) ?? null;
    const pca = provider ? clients.get(provider.kind) : undefined;
    const account = pca?.getAllAccounts()[0] ?? null;
    return { provider, pca, account };
  };
  return {
    mode: 'oidc',
    providers: cfg.oidc,
    currentEmail: () => active().account?.username?.toLowerCase() ?? null,
    async headers(): Promise<Record<string, string>> {
      const { provider, pca, account } = active();
      if (!provider || !pca || !account) return {};
      try {
        const r = await pca.acquireTokenSilent({ scopes: provider.scopes, account });
        return { authorization: `Bearer ${r.accessToken}` };
      } catch (e) {
        if (e instanceof msal.InteractionRequiredAuthError) await pca.acquireTokenRedirect({ scopes: provider.scopes, account });
        throw e;
      }
    },
    async login(kind = 'workforce') {
      const provider = cfg.oidc.find((p) => p.kind === kind);
      const pca = clients.get(kind);
      if (!provider || !pca) throw new Error(`No ${kind} sign-in is configured`);
      sessionStorage.setItem(KIND_KEY, kind);
      await pca.loginRedirect({ scopes: provider.scopes });
    },
    async logout() {
      const { pca, account } = active();
      sessionStorage.removeItem(KIND_KEY);
      if (pca && account) await pca.logoutRedirect({ account });
    },
  };
}

export async function createAuthClient(cfg: RuntimeConfig): Promise<AuthClient> {
  return cfg.authMode === 'oidc' && cfg.oidc.length ? msalAuth(cfg) : devAuth();
}
