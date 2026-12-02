import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { AccessReport, AdminAuditPage, AdminUser, AdminUserList, OrgPolicies, PolicyEnforcementResult, TransferResult, UsageStats } from '@gridworks/shared';
import { ALEX, CASEY, JON, PAT, SAM, setup, type TestEnv } from './helpers.js';

const NEWBIE = 'nina.newhire@hdrinc.com';
const FORMER = 'fred.former@hdrinc.com';
const OTHER_EXT = 'zed@acme-partner.com';

let env: TestEnv;
before(async () => {
  env = await setup();
  for (const e of [JON, PAT, SAM, ALEX, CASEY, NEWBIE, FORMER]) await env.as(e).get('/api/me');
});
after(() => env.close());

const rdef = (id: string) => ({ sources: [{ type: 'sheet', id }], columns: [{ id: 'name', name: 'Name', type: 'text', options: {}, source: 'column', aliases: ['Task Name'] }], filter: null, sort: [], group: [], summaries: {}, cfRules: [] });
const jon = () => env.as(JON);
const userId = async (email: string) => (await jon().get(`/api/admin/users?q=${encodeURIComponent(email)}`)).json<AdminUserList>().items.find((u) => u.email === email)!.id;
const putPolicies = (p: unknown) => env.app.inject({ method: 'PUT', url: '/api/admin/policies', headers: { 'x-dev-user': JON }, payload: p as never });
const resetPolicies = () => putPolicies({ externalSharing: { enabled: true, maxRole: 'editor', allowedDomains: [], maxExpiryDays: 90 }, auditRetentionDays: null });

describe('admin API permissions', () => {
  const FAKE = '00000000-0000-0000-0000-000000000000';
  const endpoints: [string, string, unknown?][] = [
    ['GET', '/api/admin/users'],
    ['GET', `/api/admin/users/${FAKE}`],
    ['PATCH', `/api/admin/users/${FAKE}`, { licenseType: 'licensed' }],
    ['POST', `/api/admin/users/${FAKE}/deactivate`, {}],
    ['POST', `/api/admin/users/${FAKE}/reactivate`, {}],
    ['POST', `/api/admin/users/${FAKE}/transfer-ownership`, { toEmail: SAM }],
    ['GET', '/api/admin/access-report'],
    ['GET', '/api/admin/access-report/export.csv'],
    ['GET', '/api/admin/stats'],
    ['GET', '/api/admin/policies'],
    ['PUT', '/api/admin/policies', { auditRetentionDays: 90 }],
    ['POST', '/api/admin/policies/enforce', { dryRun: false }],
    ['GET', '/api/admin/audit'],
    ['GET', '/api/admin/audit/export.csv'],
    ['POST', '/api/admin/audit/purge', { dryRun: false }],
  ];
  const call = (email: string | null, [method, url, payload]: [string, string, unknown?]) =>
    env.app.inject({ method: method as 'GET', url, headers: email ? { 'x-dev-user': email } : {}, payload: payload as never });

  for (const ep of endpoints) {
    it(`${ep[0]} ${ep[1].replace(FAKE, ':id')} rejects non-admins without leaking`, async () => {
      assert.equal((await call(null, ep)).statusCode, 401);
      for (const who of [SAM, PAT, ALEX, CASEY]) {
        const r = await call(who, ep);
        assert.equal(r.statusCode, 403, `${who}`);
        assert.equal(r.json().error, 'System administrator access is required.');
        assert.ok(!/total|items/i.test(r.body), 'no data in body');
      }
    });
  }

  it('admins reach every endpoint (not 401/403)', async () => {
    for (const ep of endpoints) {
      const r = await call(JON, [ep[0], ep[1], ep[0] === 'PUT' || ep[0] === 'PATCH' ? undefined : ep[2]]);
      assert.notEqual(r.statusCode, 401);
      assert.notEqual(r.statusCode, 403);
    }
  });

  it('does not expose admin rights through /api/me to others', async () => {
    assert.equal((await jon().get('/api/me')).json().isSystemAdmin, true);
    for (const e of [SAM, PAT, ALEX]) assert.equal((await env.as(e).get('/api/me')).json().isSystemAdmin, false);
  });

  it('external users cannot be made admins', async () => {
    const r = await jon().patch(`/api/admin/users/${await userId(ALEX)}`, { isSystemAdmin: true });
    assert.equal(r.statusCode, 400);
  });

  it('a granted admin can use the Admin Center and loses it when revoked', async () => {
    const id = await userId(PAT);
    assert.equal((await jon().patch(`/api/admin/users/${id}`, { isSystemAdmin: true })).statusCode, 200);
    assert.equal((await env.as(PAT).get('/api/admin/stats')).statusCode, 200);
    assert.equal((await jon().patch(`/api/admin/users/${id}`, { isSystemAdmin: false })).statusCode, 200);
    assert.equal((await env.as(PAT).get('/api/admin/stats')).statusCode, 403);
  });

  it('protects the config admin and the last admin', async () => {
    const id = await userId(JON);
    assert.equal((await jon().patch(`/api/admin/users/${id}`, { isSystemAdmin: false })).statusCode, 400);
    assert.equal((await jon().post(`/api/admin/users/${id}/deactivate`, {})).statusCode, 400);
  });
});

describe('user management', () => {
  it('lists, searches and filters users', async () => {
    const all = (await jon().get('/api/admin/users')).json<AdminUserList>();
    assert.ok(all.total >= 7);
    assert.equal(all.counts.external, all.items.filter((u) => u.userType === 'external').length);
    const ext = (await jon().get('/api/admin/users?type=external')).json<AdminUserList>();
    assert.ok(ext.items.length >= 2 && ext.items.every((u) => u.userType === 'external' && u.license === 'free_collaborator'));
    const q = (await jon().get('/api/admin/users?q=nina')).json<AdminUserList>();
    assert.deepEqual(q.items.map((u) => u.email), [NEWBIE]);
    assert.equal((await jon().get('/api/admin/users?type=bogus')).statusCode, 400);
    // % must be treated literally
    assert.equal((await jon().get('/api/admin/users?q=%25')).json<AdminUserList>().total, 0);
    const admins = (await jon().get('/api/admin/users?admin=true')).json<AdminUserList>();
    assert.ok(admins.items.some((u) => u.email === JON));
  });

  it('updates licence type', async () => {
    const id = await userId(SAM);
    const r = await jon().patch(`/api/admin/users/${id}`, { licenseType: 'resource_viewer' });
    assert.equal(r.json<AdminUser>().license, 'resource_viewer');
    assert.equal((await jon().patch(`/api/admin/users/${id}`, { licenseType: 'platinum' })).statusCode, 400);
    assert.equal((await jon().patch(`/api/admin/users/${id}`, { nope: 1 })).statusCode, 400);
    await jon().patch(`/api/admin/users/${id}`, { licenseType: null });
    assert.equal((await jon().get(`/api/admin/users/${id}`)).json().user.license, 'licensed');
  });

  it('deactivates and reactivates, blocking access immediately', async () => {
    const id = await userId(NEWBIE);
    assert.equal((await env.as(NEWBIE).get('/api/workspaces')).statusCode, 200);
    const d = await jon().post(`/api/admin/users/${id}/deactivate`, {});
    assert.equal(d.statusCode, 200);
    assert.equal(d.json().user.active, false);
    assert.equal((await env.as(NEWBIE).get('/api/workspaces')).statusCode, 403);
    assert.equal((await jon().post(`/api/admin/users/${id}/deactivate`, {})).statusCode, 409);
    const filtered = (await jon().get('/api/admin/users?status=deactivated')).json<AdminUserList>();
    assert.ok(filtered.items.some((u) => u.email === NEWBIE));
    assert.equal((await jon().post(`/api/admin/users/${id}/reactivate`, {})).statusCode, 200);
    assert.equal((await env.as(NEWBIE).get('/api/workspaces')).statusCode, 200);
    assert.equal((await jon().post(`/api/admin/users/${id}/reactivate`, {})).statusCode, 409);
  });

  it('404s for unknown users', async () => {
    assert.equal((await jon().get('/api/admin/users/00000000-0000-0000-0000-000000000000')).statusCode, 404);
  });
});

describe('ownership transfer', () => {
  it('transfers workspaces, sheets, reports and dashboards', async () => {
    const f = env.as(FORMER);
    const ws = (await f.post('/api/workspaces', { name: 'Former WS' })).json<{ id: string }>();
    const ws2 = (await f.post('/api/workspaces', { name: 'Former WS 2' })).json<{ id: string }>();
    const sheet = (await f.post(`/api/workspaces/${ws.id}/sheets`, { name: 'Former Sheet' })).json<{ id: string }>();
    const report = await f.post('/api/reports', { name: 'Former Report', workspaceId: ws.id, definition: rdef(sheet.id) });
    const dash = await f.post('/api/dashboards', { name: 'Former Dash', workspaceId: ws.id, definition: { widgets: [] } });
    assert.equal(dash.statusCode, 201);
    void ws2;
    const id = await userId(FORMER);
    const before = (await jon().get(`/api/admin/users/${id}`)).json();
    assert.ok(before.owned.length >= 4);
    assert.ok(before.user.ownedWorkspaces >= 2);

    assert.equal((await jon().post(`/api/admin/users/${id}/transfer-ownership`, { toEmail: ALEX })).statusCode, 400);
    assert.equal((await jon().post(`/api/admin/users/${id}/transfer-ownership`, { toEmail: 'ghost@hdrinc.com' })).statusCode, 400);
    assert.equal((await jon().post(`/api/admin/users/${id}/transfer-ownership`, { toEmail: FORMER })).statusCode, 400);
    assert.equal((await jon().post(`/api/admin/users/${id}/transfer-ownership`, { toEmail: SAM, sourceAccess: 'x' })).statusCode, 400);
    assert.equal((await f.get('/api/workspaces')).statusCode, 200);

    const r = await jon().post(`/api/admin/users/${id}/transfer-ownership`, { toEmail: SAM, sourceAccess: 'admin' });
    assert.equal(r.statusCode, 200);
    const t = r.json<TransferResult>();
    assert.equal(t.to, SAM);
    assert.ok(t.workspaces >= 2 && t.reports >= 1 && t.dashboards >= 1);

    const after = (await jon().get(`/api/admin/users/${id}`)).json();
    assert.equal(after.owned.length, 0);
    const samWs = (await env.as(SAM).get('/api/workspaces')).json<{ id: string; role: string }[]>();
    assert.equal(samWs.find((w) => w.id === ws.id)?.role, 'owner');
    // former owner is demoted to admin, not removed
    const fWs = (await f.get('/api/workspaces')).json<{ id: string; role: string }[]>();
    assert.equal(fWs.find((w) => w.id === ws.id)?.role, 'admin');
    const rid = report.json<{ id: string }>().id;
    const shares = (await env.as(SAM).get(`/api/reports/${rid}/shares`)).json<{ email: string; role: string }[]>();
    assert.equal(shares.find((s) => s.email === SAM)?.role, 'owner');
    assert.ok(env.emails.sent.some((m) => m.to === SAM && /transferred to you/.test(m.subject)));
    // second run is a no-op
    const again = (await jon().post(`/api/admin/users/${id}/transfer-ownership`, { toEmail: SAM })).json<TransferResult>();
    assert.equal(again.workspaces + again.sheets + again.reports + again.dashboards, 0);
  });

  it('removes the old owner by default and can transfer during deactivation', async () => {
    const f = env.as(FORMER);
    const ws = (await f.post('/api/workspaces', { name: 'Offboard WS' })).json<{ id: string }>();
    const id = await userId(FORMER);
    const bad = await jon().post(`/api/admin/users/${id}/deactivate`, { transferTo: ALEX });
    assert.equal(bad.statusCode, 400);
    assert.equal((await jon().get(`/api/admin/users/${id}`)).json().user.active, true, 'failed deactivation rolls back');
    const r = await jon().post(`/api/admin/users/${id}/deactivate`, { transferTo: SAM });
    assert.equal(r.statusCode, 200);
    assert.ok(r.json().transfer.workspaces >= 1);
    assert.equal((await env.as(SAM).get('/api/workspaces')).json<{ id: string; role: string }[]>().find((w) => w.id === ws.id)?.role, 'owner');
    assert.equal((await f.get('/api/workspaces')).statusCode, 403);
    await jon().post(`/api/admin/users/${id}/reactivate`, {});
    assert.equal((await f.get('/api/workspaces')).json<{ id: string }[]>().find((w) => w.id === ws.id), undefined);
    // deactivated users cannot receive ownership
    await jon().post(`/api/admin/users/${id}/deactivate`, {});
    const sam = await userId(SAM);
    assert.equal((await jon().post(`/api/admin/users/${sam}/transfer-ownership`, { toEmail: FORMER })).statusCode, 400);
    await jon().post(`/api/admin/users/${id}/reactivate`, {});
  });
});

describe('sheet access report', () => {
  it('lists assets with owners, principals and counts', async () => {
    const r = (await jon().get('/api/admin/access-report')).json<AccessReport>();
    assert.ok(r.total >= 2);
    const sched = r.items.find((i) => i.id === env.scheduleId)!;
    assert.equal(sched.assetType, 'sheet');
    assert.ok(sched.owners.includes(JON));
    assert.ok(sched.rowCount! > 0);
    assert.ok(sched.principals.some((p) => p.email === ALEX && p.userType === 'external'));
    assert.ok(sched.externalCount >= 1);
    assert.ok(r.summary.withExternal >= 1);
  });

  it('filters by type, search, external, user, and expiry', async () => {
    const sheets = (await jon().get('/api/admin/access-report?type=sheet')).json<AccessReport>();
    assert.ok(sheets.items.every((i) => i.assetType === 'sheet'));
    const q = (await jon().get('/api/admin/access-report?q=schedule')).json<AccessReport>();
    assert.ok(q.items.some((i) => i.id === env.scheduleId));
    assert.equal((await jon().get('/api/admin/access-report?q=zzz-no-match')).json<AccessReport>().total, 0);
    const ext = (await jon().get('/api/admin/access-report?external=true')).json<AccessReport>();
    assert.ok(ext.items.every((i) => i.externalCount > 0));
    const user = (await jon().get(`/api/admin/access-report?user=${ALEX}`)).json<AccessReport>();
    assert.ok(user.items.length >= 1 && user.items.every((i) => i.principals.some((p) => p.email === ALEX)));
    const soon = (await jon().get('/api/admin/access-report?expiringDays=3650')).json<AccessReport>();
    assert.ok(soon.items.length >= 1 && soon.items.every((i) => i.principals.some((p) => p.expiresAt)));
    await jon().post(`/api/sheets/${env.trackerId}/shares`, { email: 'soon@fraserhealth.ca', role: 'viewer', expiresInDays: 5 });
    const soon30 = (await jon().get('/api/admin/access-report?expiringDays=30')).json<AccessReport>();
    assert.ok(soon30.items.some((i) => i.expiringCount > 0));
    assert.equal((await jon().get('/api/admin/access-report?type=wat')).statusCode, 400);
    assert.equal((await jon().get('/api/admin/access-report?limit=1')).json<AccessReport>().items.length, 1);
  });

  it('reports reports, dashboards and public forms', async () => {
    const rep = await jon().post('/api/reports', { name: 'Access Rpt', workspaceId: env.workspaceId,     definition: rdef(env.scheduleId) });
    assert.equal(rep.statusCode, 201);
    const dash = await jon().post('/api/dashboards', { name: 'Access Dash', workspaceId: env.workspaceId, definition: { widgets: [] } });
    const all = (await jon().get('/api/admin/access-report')).json<AccessReport>();
    assert.ok(all.items.some((i) => i.assetType === 'report' && i.name === 'Access Rpt'));
    assert.ok(all.items.some((i) => i.assetType === 'dashboard' && i.id === dash.json().id));
    await env.ctx.db.query(`INSERT INTO forms (id, sheet_id, name, definition, settings, created_by, created_at, updated_at)
      VALUES ('form-pub', $1, 'Public intake', '{}'::jsonb, '{"access":"public"}'::jsonb, $2, now()::text, now()::text)`, [env.scheduleId, JON]).catch(() => undefined);
    const pub = (await jon().get('/api/admin/access-report?publicForm=true')).json<AccessReport>();
    assert.ok(pub.items.every((i) => i.publicFormCount > 0));
  });

  it('exports CSV, audits the export and neutralises formulas', async () => {
    const ws = (await jon().post('/api/workspaces', { name: '=HYPERLINK("http://evil")' })).json<{ id: string }>();
    await jon().post(`/api/workspaces/${ws.id}/sheets`, { name: '=cmd|calc' });
    const r = await jon().get('/api/admin/access-report/export.csv');
    assert.equal(r.statusCode, 200);
    assert.match(String(r.headers['content-type']), /text\/csv/);
    assert.match(String(r.headers['content-disposition']), /attachment/);
    assert.ok(r.body.includes(ALEX));
    assert.ok(!/(^|,|")=(cmd|HYPERLINK)/m.test(r.body), 'formula cells are prefixed');
    const log = (await jon().get('/api/admin/audit?action=export.access_report')).json<AdminAuditPage>();
    assert.ok(log.total >= 1);
  });
});

describe('usage stats', () => {
  it('reports totals, storage and activity', async () => {
    const s = (await jon().get('/api/admin/stats?days=14')).json<UsageStats>();
    assert.ok(s.totals.sheets >= 2 && s.totals.workspaces >= 1);
    assert.ok(s.users.total >= 7 && s.users.external >= 2 && s.users.admins >= 1);
    assert.ok(s.sharing.externalShares >= 1);
    assert.equal(s.activity.series.length, 14);
    assert.ok(s.activity.series.some((d) => d.admin + d.edits + d.sharing > 0));
    assert.equal(typeof s.storage.attachmentBytes, 'number');
    assert.equal((await jon().get('/api/admin/stats?days=1')).statusCode, 400);
  });
});

describe('org policies', () => {
  after(resetPolicies);

  it('has sensible defaults and validates updates', async () => {
    const p = (await jon().get('/api/admin/policies')).json<OrgPolicies & { internalDomains: string[] }>();
    assert.equal(p.externalSharing.enabled, true);
    assert.equal(p.externalSharing.maxRole, 'editor');
    assert.deepEqual(p.internalDomains, ['hdrinc.com']);
    for (const bad of [{ externalSharing: { maxRole: 'admin' } }, { externalSharing: { allowedDomains: ['not a domain'] } }, { auditRetentionDays: 3 }, { externalSharing: { maxExpiryDays: 0 } }, { extra: 1 }]) {
      assert.equal((await putPolicies(bad)).statusCode, 400, JSON.stringify(bad));
    }
    const ok = await putPolicies({ externalSharing: { allowedDomains: ['@FraserHealth.CA', 'fraserhealth.ca', 'brwncald.com'] } });
    assert.equal(ok.statusCode, 200);
    assert.deepEqual(ok.json().externalSharing.allowedDomains, ['brwncald.com', 'fraserhealth.ca']);
    await resetPolicies();
  });

  it('blocks external shares to disallowed domains on sheets, workspaces and assets', async () => {
    await putPolicies({ externalSharing: { allowedDomains: ['fraserhealth.ca'] } });
    const body = { email: OTHER_EXT, role: 'viewer' };
    const s = await jon().post(`/api/sheets/${env.scheduleId}/shares`, body);
    assert.equal(s.statusCode, 403);
    assert.match(s.json().error, /acme-partner\.com/);
    assert.equal((await jon().post(`/api/workspaces/${env.workspaceId}/shares`, body)).statusCode, 403);
    const rep = (await jon().post('/api/reports', { name: 'R', workspaceId: env.workspaceId, definition: rdef(env.scheduleId) })).json<{ id: string }>();
    assert.equal((await jon().post(`/api/reports/${rep.id}/shares`, body)).statusCode, 403);
    const dash = (await jon().post('/api/dashboards', { name: 'D', workspaceId: env.workspaceId, definition: { widgets: [] } })).json<{ id: string }>();
    assert.equal((await jon().post(`/api/dashboards/${dash.id}/shares`, body)).statusCode, 403);
    assert.equal((await jon().post(`/api/sheets/${env.scheduleId}/shares`, { email: 'new@fraserhealth.ca', role: 'viewer' })).statusCode, 201);
    // internal users are unaffected
    assert.equal((await jon().post(`/api/sheets/${env.scheduleId}/shares`, { email: SAM, role: 'editor' })).statusCode, 201);
  });

  it('enforces the maximum external role and expiry', async () => {
    await putPolicies({ externalSharing: { allowedDomains: [], maxRole: 'viewer', maxExpiryDays: 10 } });
    const r = await jon().post(`/api/sheets/${env.scheduleId}/shares`, { email: OTHER_EXT, role: 'editor' });
    assert.equal(r.statusCode, 403);
    assert.match(r.json().error, /viewer/i);
    const long = await jon().post(`/api/sheets/${env.scheduleId}/shares`, { email: OTHER_EXT, role: 'viewer', expiresInDays: 30 });
    assert.equal(long.statusCode, 403);
    const ok = await jon().post(`/api/sheets/${env.scheduleId}/shares`, { email: OTHER_EXT, role: 'viewer' });
    assert.equal(ok.statusCode, 201);
    const days = (Date.parse(ok.json().expiresAt) - Date.now()) / 86_400_000;
    assert.ok(days <= 10.01, `default expiry capped (${days})`);
    // raising an existing share past the cap is blocked
    const up = await jon().patch(`/api/sheets/${env.scheduleId}/shares/${ok.json().id}`, { role: 'editor' });
    assert.equal(up.statusCode, 403);
  });

  it('can disable external sharing entirely', async () => {
    await putPolicies({ externalSharing: { enabled: false, allowedDomains: [], maxRole: 'editor', maxExpiryDays: 90 } });
    const r = await jon().post(`/api/sheets/${env.scheduleId}/shares`, { email: 'someone@elsewhere.org', role: 'viewer' });
    assert.equal(r.statusCode, 403);
    assert.match(r.json().error, /does not allow sharing/i);
  });

  it('enforce dry-run reports and apply revokes/downgrades existing shares', async () => {
    await resetPolicies();
    const ws = (await jon().post('/api/workspaces', { name: 'Enforce WS' })).json<{ id: string }>();
    const sh = (await jon().post(`/api/workspaces/${ws.id}/sheets`, { name: 'Enforce sheet' })).json<{ id: string }>();
    await jon().post(`/api/sheets/${sh.id}/shares`, { email: CASEY, role: 'editor' });
    await jon().post(`/api/sheets/${sh.id}/shares`, { email: OTHER_EXT, role: 'viewer' });
    await putPolicies({ externalSharing: { allowedDomains: ['brwncald.com'], maxRole: 'commenter', maxExpiryDays: 90 } });
    const dry = (await jon().post('/api/admin/policies/enforce', {})).json<PolicyEnforcementResult>();
    assert.equal(dry.dryRun, true);
    assert.ok(dry.details.some((d) => d.targetId === sh.id && d.email === OTHER_EXT && d.action === 'revoke'));
    assert.ok(dry.details.some((d) => d.targetId === sh.id && d.email === CASEY && d.action === 'downgrade'));
    let shares = (await jon().get(`/api/sheets/${sh.id}/shares`)).json<{ email: string; role: string }[]>();
    assert.equal(shares.find((s) => s.email === CASEY)?.role, 'editor', 'dry run changes nothing');
    const real = (await jon().post('/api/admin/policies/enforce', { dryRun: false })).json<PolicyEnforcementResult>();
    assert.equal(real.dryRun, false);
    shares = (await jon().get(`/api/sheets/${sh.id}/shares`)).json<{ email: string; role: string }[]>();
    assert.equal(shares.find((s) => s.email === CASEY)?.role, 'commenter');
    assert.equal(shares.find((s) => s.email === OTHER_EXT), undefined);
    const log = (await jon().get('/api/admin/audit?action=policy.')).json<AdminAuditPage>();
    assert.ok(log.items.some((e) => e.action === 'policy.enforce_existing'));
    await resetPolicies();
  });
});

describe('audit viewer', () => {
  it('combines data and admin events with filters', async () => {
    await env.as(SAM).patch(`/api/sheets/${env.trackerId}/shares/none`, {});
    const all = (await jon().get('/api/admin/audit?limit=500')).json<AdminAuditPage>();
    assert.ok(all.total > 0);
    assert.ok(all.items.some((e) => e.source === 'admin'));
    assert.ok(all.items.some((e) => e.source === 'data'));
    const admin = (await jon().get('/api/admin/audit?source=admin&limit=500')).json<AdminAuditPage>();
    assert.ok(admin.items.length > 0 && admin.items.every((e) => e.source === 'admin' && e.actor));
    const byUser = (await jon().get(`/api/admin/audit?user=${JON}`)).json<AdminAuditPage>();
    assert.ok(byUser.items.every((e) => e.actor === JON));
    const byAction = (await jon().get('/api/admin/audit?action=user.')).json<AdminAuditPage>();
    assert.ok(byAction.items.length > 0 && byAction.items.every((e) => e.action.startsWith('user.')));
    const future = (await jon().get('/api/admin/audit?from=2999-01-01')).json<AdminAuditPage>();
    assert.equal(future.total, 0);
    assert.equal((await jon().get('/api/admin/audit?from=garbage')).statusCode, 400);
  });

  it('every admin mutation is recorded', async () => {
    const actions = new Set((await jon().get('/api/admin/audit?source=admin&limit=500')).json<AdminAuditPage>().items.map((e) => e.action));
    for (const a of ['user.update', 'user.deactivate', 'user.reactivate', 'user.transfer_ownership', 'policy.update', 'policy.enforce_existing', 'export.access_report']) {
      assert.ok(actions.has(a), `missing ${a}`);
    }
  });

  it('exports CSV and audits the export', async () => {
    const r = await jon().get('/api/admin/audit/export.csv?source=admin');
    assert.equal(r.statusCode, 200);
    assert.match(String(r.headers['content-type']), /text\/csv/);
    assert.match(r.body, /user\.deactivate/);
    assert.equal(r.headers['x-export-truncated'], 'false');
    assert.ok((await jon().get('/api/admin/audit?action=export.audit_log')).json<AdminAuditPage>().total >= 1);
  });

  it('purges entries older than the retention period', async () => {
    assert.equal((await jon().post('/api/admin/audit/purge', {})).statusCode, 400, 'needs retention set');
    await env.ctx.db.query(`INSERT INTO org_audit_log (id, actor_email, action, details, created_at) VALUES (gen_random_uuid()::text, 'old@hdrinc.com', 'old.event', '{}'::jsonb, '2001-01-01T00:00:00.000Z')`);
    assert.equal((await putPolicies({ auditRetentionDays: 30 })).statusCode, 200);
    const dry = (await jon().post('/api/admin/audit/purge', {})).json();
    assert.equal(dry.dryRun, true);
    assert.ok(dry.deleted.admin >= 1);
    assert.ok((await jon().get('/api/admin/audit?action=old.event')).json<AdminAuditPage>().total >= 1);
    const real = (await jon().post('/api/admin/audit/purge', { dryRun: false })).json();
    assert.ok(real.deleted.admin >= 1);
    assert.equal((await jon().get('/api/admin/audit?action=old.event')).json<AdminAuditPage>().total, 0);
    assert.ok((await jon().get('/api/admin/audit?action=audit.purge')).json<AdminAuditPage>().total >= 1);
    await resetPolicies();
  });
});
