import { classifyEmail, type UserType } from '@gridworks/shared';

export type IssuerKind = 'workforce' | 'external' | 'dev';

/**
 * Decide whether a signed-in identity is HDR staff or an outside collaborator.
 * Only identities from the workforce tenant AND with an internal email domain are internal.
 * Anyone signing in through Entra External ID is external even if they claim an hdrinc.com email,
 * because that tenant does not prove HDR employment. Workforce-tenant B2B guests (outside domains)
 * are external too.
 */
export function classifyUser(issuerKind: IssuerKind, email: string, internalDomains: string[]): UserType {
  if (issuerKind === 'external') return 'external';
  return classifyEmail(email, internalDomains);
}

/** Pick the user's email from common Entra ID / External ID claims. */
export function emailFromClaims(claims: Record<string, unknown>): string | null {
  const candidates = [
    claims.email,
    Array.isArray(claims.emails) ? claims.emails[0] : undefined,
    claims.preferred_username,
    claims.upn,
    claims.unique_name,
  ];
  for (const c of candidates) {
    if (typeof c === 'string' && c.includes('@')) return c.trim().toLowerCase();
  }
  return null;
}
