import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { loadConfig } from '../config.js';
import { emailFromClaims } from '../auth/classify.js';
import { signToken, verifyToken } from '../services/tokens.js';

describe('config & auth helpers', () => {
  it('refuses dev auth in production unless explicitly allowed', () => {
    assert.throws(() => loadConfig({ NODE_ENV: 'production' }), /AUTH_MODE=dev is refused/);
    assert.equal(loadConfig({ NODE_ENV: 'production', ALLOW_DEV_AUTH: 'true' }).authMode, 'dev');
  });
  it('requires a strong update-request secret in oidc mode', () => {
    assert.throws(() => loadConfig({ AUTH_MODE: 'oidc', OIDC_WORKFORCE_ISSUER: 'https://login.microsoftonline.com/t/v2.0' }), /UPDATE_REQUEST_SECRET/);
    const cfg = loadConfig({
      AUTH_MODE: 'oidc',
      UPDATE_REQUEST_SECRET: 'x'.repeat(40),
      OIDC_WORKFORCE_ISSUER: 'https://login.microsoftonline.com/t/v2.0',
      OIDC_EXTERNAL_ISSUER: 'https://e.ciamlogin.com/e/v2.0',
      INTERNAL_DOMAINS: 'HDRinc.com, hdr.example',
    });
    assert.deepEqual(cfg.oidc.map((o) => o.kind), ['workforce', 'external']);
    assert.deepEqual(cfg.internalDomains, ['hdrinc.com', 'hdr.example']);
  });
  it('extracts email from Entra / External ID claims', () => {
    assert.equal(emailFromClaims({ preferred_username: 'Jon@HDRinc.com' }), 'jon@hdrinc.com');
    assert.equal(emailFromClaims({ emails: ['a@b.com'] }), 'a@b.com');
    assert.equal(emailFromClaims({ email: 'x@y.org', preferred_username: 'other' }), 'x@y.org');
    assert.equal(emailFromClaims({ sub: 'abc' }), null);
  });
  it('signs and verifies update-request tokens', () => {
    const t = signToken({ rid: 'r1', exp: Math.floor(Date.now() / 1000) + 60 }, 's');
    assert.deepEqual(verifyToken(t, 's'), { ok: true, payload: { rid: 'r1', exp: JSON.parse(Buffer.from(t.split('.')[0], 'base64url').toString()).exp } });
    assert.deepEqual(verifyToken(t, 'other'), { ok: false, reason: 'invalid' });
    assert.deepEqual(verifyToken(t, 's', Date.now() + 120_000), { ok: false, reason: 'expired' });
  });
});
