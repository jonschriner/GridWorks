import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { checkExternalSharePolicy, DEFAULT_ORG_POLICIES, domainAllowed, normalizeDomain, parsePolicyPatch } from '../index.js';

const base = DEFAULT_ORG_POLICIES.externalSharing;

describe('org policy helpers', () => {
  it('normalizes domains', () => {
    assert.equal(normalizeDomain(' @Example.COM '), 'example.com');
    assert.equal(normalizeDomain('not a domain'), null);
    assert.equal(normalizeDomain('a@b.com'), null);
  });

  it('matches allowed domains exactly or by subdomain', () => {
    assert.equal(domainAllowed('a.example.com', ['example.com']), true);
    assert.equal(domainAllowed('badexample.com', ['example.com']), false);
  });

  it('checks the share request against the policy', () => {
    const ext = (over: object) => ({ email: 'x@partner.com', granteeType: 'external' as const, role: 'viewer' as const, expiresInDays: 10, ...over });
    assert.equal(checkExternalSharePolicy(base, ext({})).ok, true);
    assert.equal(checkExternalSharePolicy({ ...base, enabled: false }, ext({})).ok, false);
    assert.equal(checkExternalSharePolicy({ ...base, allowedDomains: ['other.com'] }, ext({})).ok, false);
    assert.equal(checkExternalSharePolicy({ ...base, maxRole: 'viewer' }, ext({ role: 'editor' })).ok, false);
    assert.equal(checkExternalSharePolicy({ ...base, maxExpiryDays: 5 }, ext({})).ok, false);
    assert.equal(checkExternalSharePolicy({ ...base, enabled: false }, ext({ granteeType: 'internal' })).ok, true);
  });

  it('validates policy patches', () => {
    assert.equal(parsePolicyPatch(DEFAULT_ORG_POLICIES, { auditRetentionDays: 10 }).ok, false);
    assert.equal(parsePolicyPatch(DEFAULT_ORG_POLICIES, { externalSharing: { maxRole: 'admin' } }).ok, false);
    const r = parsePolicyPatch(DEFAULT_ORG_POLICIES, { auditRetentionDays: 365 });
    assert.ok(r.ok && r.value.auditRetentionDays === 365);
  });
});
