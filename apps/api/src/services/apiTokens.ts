import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { posix } from 'node:path';
import { DEFAULT_TOKEN_DAYS, MAX_ACTIVE_TOKENS, MAX_TOKEN_DAYS, TOKEN_PREFIX, type ApiTokenInfo, type NewApiToken, type TokenScope } from '@gridworks/shared';
import type { AuthUser } from '../auth/index.js';
import type { Queryable } from '../db/index.js';
import { iso, isoOrNull } from '../db/index.js';
import { badRequest, forbidden, unauthorized } from '../errors.js';

export const hashToken = (token: string) => createHash('sha256').update(token).digest('hex');

type Row = Record<string, unknown>;
const mapToken = (r: Row, withEmail = false): ApiTokenInfo => ({
  id: r.id as string,
  name: r.name as string,
  prefix: r.prefix as string,
  scope: r.scope as TokenScope,
  createdAt: iso(r.created_at),
  expiresAt: iso(r.expires_at),
  lastUsedAt: isoOrNull(r.last_used_at),
  revokedAt: isoOrNull(r.revoked_at),
  ...(withEmail ? { email: r.email as string } : {}),
});

export async function listTokens(q: Queryable, email?: string): Promise<ApiTokenInfo[]> {
  const rows = email
    ? await q.query<Row>('SELECT * FROM api_tokens WHERE email = $1 ORDER BY created_at DESC', [email])
    : await q.query<Row>('SELECT * FROM api_tokens ORDER BY created_at DESC LIMIT 1000');
  return rows.map((r) => mapToken(r, !email));
}

export async function createToken(q: Queryable, email: string, o: { name: string; scope: TokenScope; expiresInDays?: number }): Promise<NewApiToken> {
  const days = o.expiresInDays ?? DEFAULT_TOKEN_DAYS;
  if (!Number.isFinite(days) || days < 1 || days > MAX_TOKEN_DAYS) throw badRequest(`Tokens last between 1 and ${MAX_TOKEN_DAYS} days.`);
  const active = Number((await q.query<{ n: unknown }>('SELECT COUNT(*) AS n FROM api_tokens WHERE email = $1 AND revoked_at IS NULL AND expires_at > $2', [email, new Date().toISOString()]))[0].n);
  if (active >= MAX_ACTIVE_TOKENS) throw badRequest(`You already have ${MAX_ACTIVE_TOKENS} active tokens. Revoke one first.`);
  const token = TOKEN_PREFIX + randomBytes(32).toString('base64url');
  const id = randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + days * 86_400_000).toISOString();
  await q.query('INSERT INTO api_tokens (id, email, name, prefix, token_hash, scope, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8)', [id, email, o.name, token.slice(0, 10), hashToken(token), o.scope, now.toISOString(), expiresAt]);
  return { id, name: o.name, prefix: token.slice(0, 10), scope: o.scope, createdAt: now.toISOString(), expiresAt, lastUsedAt: null, revokedAt: null, token };
}

export async function revokeToken(q: Queryable, id: string, by: string, onlyEmail?: string): Promise<{ email: string; name: string } | null> {
  const r = await q.query<{ email: string; name: string }>(
    `UPDATE api_tokens SET revoked_at = $2, revoked_by = $3 WHERE id = $1 AND revoked_at IS NULL ${onlyEmail ? 'AND email = $4' : ''} RETURNING email, name`,
    onlyEmail ? [id, new Date().toISOString(), by, onlyEmail] : [id, new Date().toISOString(), by],
  );
  return r[0] ?? null;
}

/** Paths a token can never use, so a leaked token cannot widen access, mint more tokens or touch administration. */
const BLOCKED = [/^\/api\/tokens(\/|$)/, /^\/api\/admin(\/|$)/, /^\/api\/groups(\/|$)/, /^\/api\/trash(\/|$)/, /\/shares(\/|$)/, /\/group-shares(\/|$)/, /^\/api\/dev\//];

/** The router decodes and normalizes the path, so the blocklist must see the same form (%74okens, /./, //, case). */
export function normalizeApiPath(path: string): string {
  let p = path.split('?')[0]!;
  for (let i = 0; i < 3; i++) {
    try {
      const d = decodeURIComponent(p);
      if (d === p) break;
      p = d;
    } catch {
      break;
    }
  }
  return posix.normalize(p.replace(/\\/g, '/').replace(/\/{2,}/g, '/')).toLowerCase();
}

const lastTouched = new Map<string, number>();

/** Identify the person behind a token, or throw. Writes need a write token. */
export async function authenticateToken(q: Queryable, token: string, method: string, path: string): Promise<AuthUser> {
  const row = (await q.query<Row>('SELECT * FROM api_tokens WHERE token_hash = $1', [hashToken(token)]))[0];
  if (!row || row.revoked_at || Date.parse(iso(row.expires_at)) <= Date.now()) throw unauthorized('This API token is invalid, revoked or expired.');
  if (BLOCKED.some((re) => re.test(normalizeApiPath(path)))) throw forbidden('API tokens cannot be used for this part of the API.');
  const scope = row.scope as TokenScope;
  if (!['GET', 'HEAD', 'OPTIONS'].includes(method) && scope !== 'write') throw forbidden('This token is read-only.');
  const u = (await q.query<{ id: string; email: string; display_name: string; user_type: AuthUser['userType']; issuer: AuthUser['issuer'] }>('SELECT id, email, display_name, user_type, issuer FROM users WHERE email = $1', [row.email]))[0];
  if (!u || u.user_type !== 'internal') throw unauthorized('This API token belongs to an account that can no longer use tokens.');
  const id = row.id as string;
  const now = Date.now();
  if (now - (lastTouched.get(id) ?? 0) > 60_000) {
    lastTouched.set(id, now);
    await q.query('UPDATE api_tokens SET last_used_at = $2 WHERE id = $1', [id, new Date(now).toISOString()]);
  }
  return { id: u.id, email: u.email, displayName: u.display_name, userType: 'internal', issuer: u.issuer, viaToken: { id, scope } };
}
