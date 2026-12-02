import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { can, capRole, checkGrant, classifyEmail, maxRole, roleRank } from '../index.js';

describe('role model', () => {
  it('orders roles viewer < commenter < editor < admin < owner', () => {
    assert.ok(roleRank('viewer') < roleRank('commenter'));
    assert.ok(roleRank('commenter') < roleRank('editor'));
    assert.ok(roleRank('editor') < roleRank('admin'));
    assert.ok(roleRank('admin') < roleRank('owner'));
    assert.equal(maxRole('viewer', null, 'admin', 'editor'), 'admin');
  });
  it('caps external users at editor', () => {
    assert.equal(capRole('owner', 'external'), 'editor');
    assert.equal(capRole('admin', 'external'), 'editor');
    assert.equal(capRole('viewer', 'external'), 'viewer');
    assert.equal(capRole('owner', 'internal'), 'owner');
  });
  it('classifies by email domain, including subdomains', () => {
    assert.equal(classifyEmail('jon@hdrinc.com', ['hdrinc.com']), 'internal');
    assert.equal(classifyEmail('JON@HDRINC.COM', ['hdrinc.com']), 'internal');
    assert.equal(classifyEmail('a@eu.hdrinc.com', ['hdrinc.com']), 'internal');
    assert.equal(classifyEmail('a@fraserhealth.ca', ['hdrinc.com']), 'external');
    assert.equal(classifyEmail('a@nothdrinc.com', ['hdrinc.com']), 'external');
  });
});

describe('capabilities', () => {
  it('commenter can comment but not edit cells', () => {
    assert.ok(can('commenter', 'internal', 'comment'));
    assert.ok(!can('commenter', 'internal', 'editCells'));
  });
  it('viewer cannot comment', () => {
    assert.ok(!can('viewer', 'external', 'comment'));
    assert.ok(can('viewer', 'external', 'view'));
  });
  it('external editors can edit but never share, administer or own', () => {
    assert.ok(can('editor', 'external', 'editCells'));
    assert.ok(can('editor', 'external', 'attach'));
    for (const cap of ['share', 'editColumns', 'deleteSheet', 'createSheet', 'renameSheet', 'sendUpdateRequest'] as const) {
      assert.ok(!can('owner', 'external', cap), cap);
      assert.ok(!can('admin', 'external', cap), cap);
    }
  });
  it('internal admins share; only owners delete', () => {
    assert.ok(can('admin', 'internal', 'share'));
    assert.ok(!can('editor', 'internal', 'share'));
    assert.ok(!can('admin', 'internal', 'deleteSheet'));
    assert.ok(can('owner', 'internal', 'deleteSheet'));
  });
});

describe('sharing policy (checkGrant)', () => {
  const base = { granterRole: 'owner' as const, granterType: 'internal' as const, granteeEmail: 'x@fraserhealth.ca' };
  it('allows internal owner to invite external editor/viewer/commenter', () => {
    for (const role of ['viewer', 'commenter', 'editor'] as const) {
      assert.deepEqual(checkGrant({ ...base, granteeType: 'external', role }), { ok: true });
    }
  });
  it('rejects external admin/owner with 403 and a clear message', () => {
    for (const role of ['admin', 'owner'] as const) {
      const r = checkGrant({ ...base, granteeType: 'external', role });
      assert.equal(r.ok, false);
      if (!r.ok) {
        assert.equal(r.status, 403);
        assert.match(r.message, /at most Editor/);
      }
    }
  });
  it('rejects any grant by an external user, even an editor', () => {
    const r = checkGrant({ ...base, granterRole: 'editor', granterType: 'external', granteeType: 'internal', role: 'viewer' });
    assert.equal(r.ok, false);
    if (!r.ok) assert.equal(r.status, 403);
  });
  it('rejects grants by internal editors (not admin)', () => {
    const r = checkGrant({ ...base, granterRole: 'editor', granteeType: 'internal', role: 'viewer' });
    assert.equal(r.ok, false);
  });
  it('admins cannot grant owner', () => {
    const r = checkGrant({ ...base, granterRole: 'admin', granteeType: 'internal', role: 'owner' });
    assert.equal(r.ok, false);
    assert.ok(checkGrant({ ...base, granterRole: 'admin', granteeType: 'internal', role: 'admin' }).ok);
  });
  it('validates expiry bounds and role names', () => {
    assert.equal(checkGrant({ ...base, granteeType: 'internal', role: 'viewer', expiresInDays: 0 }).ok, false);
    assert.equal(checkGrant({ ...base, granteeType: 'internal', role: 'viewer', expiresInDays: 400 }).ok, false);
    assert.equal(checkGrant({ ...base, granteeType: 'internal', role: 'viewer', expiresInDays: 30 }).ok, true);
    assert.equal(checkGrant({ ...base, granteeType: 'internal', role: 'superuser' as never }).ok, false);
  });
});
