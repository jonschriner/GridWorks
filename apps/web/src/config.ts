/** Product name in one place so it is easy to rename. */
export const PRODUCT_NAME = 'GridWorks';

export interface OidcClientConfig {
  kind: 'workforce' | 'external';
  clientId: string;
  authority: string;
  scopes: string[];
}

export interface RuntimeConfig {
  productName: string;
  authMode: 'dev' | 'oidc';
  internalDomains: string[];
  oidc: OidcClientConfig[];
}

export async function loadRuntimeConfig(): Promise<RuntimeConfig> {
  const res = await fetch('/api/config');
  if (!res.ok) throw new Error(`Could not load /api/config (${res.status}). Is the API running?`);
  return res.json();
}
