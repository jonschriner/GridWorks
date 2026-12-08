import { randomUUID } from 'node:crypto';
import type { UserType } from '@gridworks/shared';
import type { Config, OidcIssuerConfig } from '../config.js';
import type { Db } from '../db/index.js';
import { unauthorized } from '../errors.js';
import { classifyUser, emailFromClaims, type IssuerKind } from './classify.js';

export interface AuthUser {
  id: string;
  email: string;
  displayName: string;
  userType: UserType;
  issuer: IssuerKind;
  /** Resolved per request by services/adminIdentity (never cached with the user). */
  isSystemAdmin?: boolean;
  /** Set when the request was authenticated with a personal API token instead of a sign-in. */
  viaToken?: { id: string; scope: 'read' | 'write' };
}

export const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

export interface Authenticator {
  authenticate(headers: Record<string, string | string[] | undefined>): Promise<AuthUser>;
}

function header(h: Record<string, string | string[] | undefined>, name: string): string | undefined {
  const v = h[name];
  return Array.isArray(v) ? v[0] : v;
}

export function nameFromEmail(email: string): string {
  return email
    .split('@')[0]
    .split(/[._-]+/)
    .filter(Boolean)
    .map((p) => p[0].toUpperCase() + p.slice(1))
    .join(' ');
}

/** Upsert the user row and return its canonical record. Cached briefly to avoid a write per request. */
export function userStore(db: Db) {
  const cache = new Map<string, { user: AuthUser; at: number }>();
  return async function ensureUser(email: string, displayName: string | null, userType: UserType, issuer: IssuerKind): Promise<AuthUser> {
    const key = `${email}|${userType}|${issuer}`;
    const hit = cache.get(key);
    if (hit && Date.now() - hit.at < 60_000) return hit.user;
    const existing = await db.query<{ id: string; display_name: string }>('SELECT id, display_name FROM users WHERE email = $1', [email]);
    let id: string;
    let name = displayName || existing[0]?.display_name || nameFromEmail(email);
    const now = new Date().toISOString();
    if (existing.length) {
      id = existing[0].id;
      await db.query('UPDATE users SET user_type = $2, issuer = $3, last_seen_at = $4, display_name = $5 WHERE id = $1', [id, userType, issuer, now, name]);
    } else {
      id = randomUUID();
      await db.query(
        'INSERT INTO users (id, email, display_name, user_type, issuer, created_at, last_seen_at) VALUES ($1, $2, $3, $4, $5, $6, $6) ON CONFLICT (email) DO NOTHING',
        [id, email, name, userType, issuer, now],
      );
      const row = await db.query<{ id: string; display_name: string }>('SELECT id, display_name FROM users WHERE email = $1', [email]);
      id = row[0].id;
      name = row[0].display_name;
    }
    const user: AuthUser = { id, email, displayName: name, userType, issuer };
    cache.set(key, { user, at: Date.now() });
    return user;
  };
}

/** AUTH_MODE=dev: trust the x-dev-user header (an email). Never enable in production. */
export function devAuthenticator(cfg: Config, db: Db): Authenticator {
  const ensure = userStore(db);
  return {
    async authenticate(headers) {
      const email = header(headers, 'x-dev-user')?.trim().toLowerCase();
      if (!email) throw unauthorized('Dev auth: send an x-dev-user header with an email address.');
      if (!EMAIL_RE.test(email)) throw unauthorized('Dev auth: x-dev-user must be an email address.');
      return ensure(email, null, classifyUser('dev', email, cfg.internalDomains), 'dev');
    },
  };
}

/** AUTH_MODE=oidc: validate bearer JWTs from either trusted Entra issuer. */
export function oidcAuthenticator(cfg: Config, db: Db): Authenticator {
  if (cfg.oidc.length === 0) throw new Error('AUTH_MODE=oidc requires OIDC_WORKFORCE_ISSUER and/or OIDC_EXTERNAL_ISSUER');
  const ensure = userStore(db);
  const jwksCache = new Map<string, unknown>();

  async function jwksFor(iss: OidcIssuerConfig) {
    const jose = await import('jose');
    let set = jwksCache.get(iss.issuer) as ReturnType<typeof jose.createRemoteJWKSet> | undefined;
    if (!set) {
      let uri = iss.jwksUri;
      if (!uri) {
        const res = await fetch(`${iss.issuer.replace(/\/$/, '')}/.well-known/openid-configuration`);
        if (!res.ok) throw new Error(`OIDC discovery failed for ${iss.issuer}: ${res.status}`);
        uri = ((await res.json()) as { jwks_uri: string }).jwks_uri;
      }
      set = jose.createRemoteJWKSet(new URL(uri));
      jwksCache.set(iss.issuer, set);
    }
    return set;
  }

  return {
    async authenticate(headers) {
      const auth = header(headers, 'authorization');
      if (!auth?.startsWith('Bearer ')) throw unauthorized();
      const token = auth.slice(7).trim();
      const jose = await import('jose');
      let iss: OidcIssuerConfig | undefined;
      try {
        const unverified = jose.decodeJwt(token);
        iss = cfg.oidc.find((i) => i.issuer === unverified.iss);
      } catch {
        throw unauthorized('Malformed token');
      }
      if (!iss) throw unauthorized('Token issuer is not trusted');
      let payload: Record<string, unknown>;
      try {
        const verified = await jose.jwtVerify(token, await jwksFor(iss), {
          issuer: iss.issuer,
          audience: iss.audience || undefined,
        });
        payload = verified.payload as Record<string, unknown>;
      } catch {
        throw unauthorized('Invalid or expired token');
      }
      const email = emailFromClaims(payload);
      if (!email) throw unauthorized('Token has no email claim');
      const userType = classifyUser(iss.kind, email, cfg.internalDomains);
      return ensure(email, typeof payload.name === 'string' ? payload.name : null, userType, iss.kind);
    },
  };
}

export function createAuthenticator(cfg: Config, db: Db): Authenticator {
  return cfg.authMode === 'oidc' ? oidcAuthenticator(cfg, db) : devAuthenticator(cfg, db);
}
