import { createHmac, timingSafeEqual } from 'node:crypto';

/**
 * Compact signed tokens for update-request links: base64url(JSON payload) + "." + HMAC-SHA256.
 * The payload only carries the request id and expiry; everything else is looked up server-side,
 * so a link can be revoked or marked complete in the database.
 */
export interface TokenPayload {
  rid: string;
  exp: number; // epoch seconds
}

const b64 = (b: Buffer | string) => Buffer.from(b).toString('base64url');

export function signToken(payload: TokenPayload, secret: string): string {
  const body = b64(JSON.stringify(payload));
  const sig = createHmac('sha256', secret).update(body).digest('base64url');
  return `${body}.${sig}`;
}

export type VerifyResult = { ok: true; payload: TokenPayload } | { ok: false; reason: 'invalid' | 'expired' };

export function verifyToken(token: string, secret: string, now = Date.now()): VerifyResult {
  const [body, sig] = token.split('.');
  if (!body || !sig) return { ok: false, reason: 'invalid' };
  const expected = createHmac('sha256', secret).update(body).digest();
  let given: Buffer;
  try {
    given = Buffer.from(sig, 'base64url');
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (given.length !== expected.length || !timingSafeEqual(given, expected)) return { ok: false, reason: 'invalid' };
  let payload: TokenPayload;
  try {
    payload = JSON.parse(Buffer.from(body, 'base64url').toString('utf8'));
  } catch {
    return { ok: false, reason: 'invalid' };
  }
  if (typeof payload.rid !== 'string' || typeof payload.exp !== 'number') return { ok: false, reason: 'invalid' };
  if (payload.exp * 1000 <= now) return { ok: false, reason: 'expired' };
  return { ok: true, payload };
}
