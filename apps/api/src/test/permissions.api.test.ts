import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SheetPayload } from '@gridworks/shared';
import { classifyUser } from '../auth/classify.js';
import { ALEX, CASEY, JON, PAT, SAM, col, rowNamed, setup, type TestEnv } from './helpers.js';

describe('API permissions & external collaboration policy', () => {
  let env: TestEnv;
  let sheet: SheetPayload;
  before(async () => {
    env = await setup();
    sheet = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json();
  });
  after(() => env.close());

  it('rejects unauthenticated requests with 401', async () => {
    const r = await env.as(null).get(`/api/sheets/${env.scheduleId}`);
    assert.equal(r.statusCode, 401);
  });

  it('public endpoints work without auth', async () => {
    assert.equal((await env.as(null).get('/api/health')).statusCode, 200);
    assert.equal((await env.as(null).get('/api/config')).json().authMode, 'dev');
  });

  it('classifies seeded external users and reports their capped role', async () => {
    const r = (await env.as(ALEX).get(`/api/sheets/${env.scheduleId}`)).json<SheetPayload>();
    assert.equal(r.userType, 'external');
    assert.equal(r.role, 'editor');
    const me = (await env.as(CASEY).get('/api/me')).json();
    assert.equal(me.userType, 'external');
  });

  it('external editor can edit cells', async () => {
    const row = rowNamed(sheet, 'Survey existing conditions');
    const r = await env.as(ALEX).patch(`/api/sheets/${env.scheduleId}/rows/${row.id}`, { cells: { [col(sheet, 'Notes')]: 'Field crew booked' } });
    assert.equal(r.statusCode, 200);
  });

  it('external editor cannot share (403 with clear message)', async () => {
    const r = await env.as(ALEX).post(`/api/sheets/${env.scheduleId}/shares`, { email: 'friend@fraserhealth.ca', role: 'viewer' });
    assert.equal(r.statusCode, 403);
    assert.match(r.json().error, /External collaborators cannot share/);
  });

  it('external editor cannot change columns, rename or delete the sheet, or send update requests', async () => {
    const row = rowNamed(sheet, 'Survey existing conditions');
    const checks = [
      await env.as(ALEX).post(`/api/sheets/${env.scheduleId}/columns`, { name: 'Hack', type: 'text' }),
      await env.as(ALEX).patch(`/api/sheets/${env.scheduleId}`, { name: 'Renamed' }),
      await env.as(ALEX).del(`/api/sheets/${env.scheduleId}`),
      await env.as(ALEX).post(`/api/sheets/${env.scheduleId}/rows/${row.id}/update-requests`, { email: 'x@y.com' }),
    ];
    for (const r of checks) {
      assert.equal(r.statusCode, 403, r.body);
      assert.match(r.json().error, /External collaborators cannot/);
    }
  });

  it('external users cannot create workspaces or sheets', async () => {
    const r1 = await env.as(ALEX).post('/api/workspaces', { name: 'Mine' });
    assert.equal(r1.statusCode, 403);
    const r2 = await env.as(ALEX).post(`/api/workspaces/${env.workspaceId}/sheets`, { name: 'Mine' });
    assert.ok([403, 404].includes(r2.statusCode));
  });

  it('external viewer cannot edit or comment', async () => {
    const row = rowNamed(sheet, 'Survey existing conditions');
    const edit = await env.as(CASEY).patch(`/api/sheets/${env.scheduleId}/rows/${row.id}`, { cells: { [col(sheet, 'Notes')]: 'x' } });
    assert.equal(edit.statusCode, 403);
    const comment = await env.as(CASEY).post(`/api/sheets/${env.scheduleId}/rows/${row.id}/comments`, { body: 'hi' });
    assert.equal(comment.statusCode, 403);
  });

  it('owner cannot grant external users admin or owner (403 + message)', async () => {
    for (const role of ['admin', 'owner']) {
      const r = await env.as(JON).post(`/api/sheets/${env.scheduleId}/shares`, { email: 'someone@brwncald.com', role });
      assert.equal(r.statusCode, 403);
      assert.match(r.json().error, /at most Editor/);
      assert.equal(r.json().code, 'policy_violation');
    }
  });

  it('same cap applies at workspace level', async () => {
    const r = await env.as(JON).post(`/api/workspaces/${env.workspaceId}/shares`, { email: 'someone@fraserhealth.ca', role: 'admin' });
    assert.equal(r.statusCode, 403);
    const ok = await env.as(JON).post(`/api/workspaces/${env.workspaceId}/shares`, { email: 'someone@fraserhealth.ca', role: 'viewer' });
    assert.equal(ok.statusCode, 201);
  });

  it('the database itself rejects an external admin share (defense in depth)', async () => {
    await assert.rejects(
      env.ctx.db.query(
        `INSERT INTO shares (id, sheet_id, email, role, user_type, invited_by, created_at) VALUES ('x1', $1, 'evil@outside.com', 'admin', 'external', 'test', $2)`,
        [env.scheduleId, new Date().toISOString()],
      ),
    );
  });

  it('owner can invite an external editor; invitation expires in 90 days by default and is emailed', async () => {
    const before = env.emails.sent.length;
    const r = await env.as(JON).post(`/api/sheets/${env.scheduleId}/shares`, { email: 'Someone@FraserHealth.ca', role: 'editor' });
    assert.equal(r.statusCode, 201, r.body);
    const share = r.json();
    assert.equal(share.email, 'someone@fraserhealth.ca');
    assert.equal(share.userType, 'external');
    const days = (Date.parse(share.expiresAt) - Date.now()) / 86_400_000;
    assert.ok(days > 89.9 && days <= 90, `expires in ${days} days`);
    assert.equal(env.emails.sent.length, before + 1);
    assert.equal(env.emails.sent.at(-1)!.to, 'someone@fraserhealth.ca');
  });

  it('external invitations must expire', async () => {
    const r = await env.as(JON).post(`/api/sheets/${env.scheduleId}/shares`, { email: 'z@outside.org', role: 'viewer', expiresInDays: null });
    assert.equal(r.statusCode, 400);
  });

  it('a user who once signed in as external stays external even with an internal-looking share', async () => {
    // Defense: shares by email inherit the most restrictive classification.
    assert.equal(classifyUser('external', 'imposter@hdrinc.com', ['hdrinc.com']), 'external');
    assert.equal(classifyUser('workforce', 'guest@gmail.com', ['hdrinc.com']), 'external');
    assert.equal(classifyUser('workforce', 'staff@hdrinc.com', ['hdrinc.com']), 'internal');
  });

  it('workspace admins (internal) can share; workspace editors cannot', async () => {
    const ok = await env.as(PAT).post(`/api/sheets/${env.scheduleId}/shares`, { email: 'new.person@hdrinc.com', role: 'commenter' });
    assert.equal(ok.statusCode, 201);
    const no = await env.as(SAM).post(`/api/sheets/${env.scheduleId}/shares`, { email: 'other@hdrinc.com', role: 'viewer' });
    assert.equal(no.statusCode, 403);
  });

  it('admins cannot grant owner', async () => {
    const r = await env.as(PAT).post(`/api/sheets/${env.scheduleId}/shares`, { email: 'boss@hdrinc.com', role: 'owner' });
    assert.equal(r.statusCode, 403);
  });

  it('workspace-level roles are inherited by sheets', async () => {
    const r = await env.as(SAM).get(`/api/sheets/${env.trackerId}`);
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().role, 'editor');
  });

  it('commenter can comment but not edit cells', async () => {
    const row = rowNamed(sheet, 'Environmental review');
    const c = await env.as('new.person@hdrinc.com').post(`/api/sheets/${env.scheduleId}/rows/${row.id}/comments`, { body: 'Looks good' });
    assert.equal(c.statusCode, 201);
    const e = await env.as('new.person@hdrinc.com').patch(`/api/sheets/${env.scheduleId}/rows/${row.id}`, { cells: { [col(sheet, 'Notes')]: 'x' } });
    assert.equal(e.statusCode, 403);
    const list = (await env.as(CASEY).get(`/api/sheets/${env.scheduleId}/rows/${row.id}/comments`)).json();
    assert.equal(list.at(-1).body, 'Looks good');
  });

  it('unshared users see 404 and the sheet is not listed', async () => {
    assert.equal((await env.as('stranger@hdrinc.com').get(`/api/sheets/${env.scheduleId}`)).statusCode, 404);
    const ws = (await env.as(CASEY).get('/api/workspaces')).json();
    assert.equal(ws.length, 1);
    assert.deepEqual(ws[0].sheets.map((s: { name: string }) => s.name), ['DEC Project Schedule']);
    assert.equal(ws[0].role, null);
  });

  it('revoking a share removes access immediately', async () => {
    const add = await env.as(JON).post(`/api/sheets/${env.scheduleId}/shares`, { email: 'temp@brwncald.com', role: 'viewer' });
    assert.equal((await env.as('temp@brwncald.com').get(`/api/sheets/${env.scheduleId}`)).statusCode, 200);
    const del = await env.as(JON).del(`/api/sheets/${env.scheduleId}/shares/${add.json().id}`);
    assert.equal(del.statusCode, 204);
    assert.equal((await env.as('temp@brwncald.com').get(`/api/sheets/${env.scheduleId}`)).statusCode, 404);
  });

  it('expired shares grant nothing', async () => {
    await env.ctx.db.query(
      `INSERT INTO shares (id, sheet_id, email, role, user_type, invited_by, created_at, expires_at) VALUES ('exp1', $1, 'old@brwncald.com', 'viewer', 'external', $2, $3, $3)`,
      [env.scheduleId, JON, new Date(Date.now() - 1000).toISOString()],
    );
    assert.equal((await env.as('old@brwncald.com').get(`/api/sheets/${env.scheduleId}`)).statusCode, 404);
  });

  it('cannot revoke the last owner', async () => {
    const shares = (await env.as(JON).get(`/api/sheets/${env.scheduleId}/shares`)).json();
    const owner = shares.find((s: { role: string; inherited: boolean }) => s.role === 'owner' && !s.inherited);
    const r = await env.as(JON).del(`/api/sheets/${env.scheduleId}/shares/${owner.id}`);
    assert.equal(r.statusCode, 400);
  });

  it('share list shows internal/external badges and inherited workspace members', async () => {
    const shares = (await env.as(JON).get(`/api/sheets/${env.scheduleId}/shares`)).json();
    const alex = shares.find((s: { email: string }) => s.email === ALEX);
    assert.equal(alex.userType, 'external');
    assert.ok(alex.expiresAt);
    assert.ok(shares.some((s: { email: string; inherited: boolean }) => s.email === SAM && s.inherited));
  });

  it('attachments: editor uploads, viewer downloads, viewer cannot delete', async () => {
    const row = rowNamed(sheet, 'Geotechnical investigation');
    const content = Buffer.from('boring log BH-3');
    const up = await env.as(ALEX).post(
      `/api/sheets/${env.scheduleId}/rows/${row.id}/attachments?fileName=${encodeURIComponent('../BH-3 log.txt')}&contentType=text/plain`,
      content,
      { 'content-type': 'application/octet-stream' },
    );
    assert.equal(up.statusCode, 201, up.body);
    const att = up.json();
    assert.equal(att.fileName, 'BH-3 log.txt');
    const list = (await env.as(CASEY).get(`/api/sheets/${env.scheduleId}/rows/${row.id}/attachments`)).json();
    assert.equal(list.length, 1);
    const dl = await env.as(CASEY).get(`/api/sheets/${env.scheduleId}/attachments/${att.id}/download`);
    assert.equal(dl.statusCode, 200);
    assert.equal(dl.rawPayload.toString(), 'boring log BH-3');
    assert.equal((await env.as(CASEY).del(`/api/sheets/${env.scheduleId}/attachments/${att.id}`)).statusCode, 403);
    assert.equal((await env.as(ALEX).del(`/api/sheets/${env.scheduleId}/attachments/${att.id}`)).statusCode, 204);
    const after = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json<SheetPayload>();
    assert.equal(rowNamed(after, 'Geotechnical investigation').attachmentCount, 0);
  });
});
