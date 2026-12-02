import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AuditEntry, SheetPayload } from '@gridworks/shared';
import { signToken } from '../services/tokens.js';
import { CASEY, JON, SAM, SECRET, col, rowNamed, setup, type TestEnv } from './helpers.js';

describe('API update requests (tokenized, no sign-in)', () => {
  let env: TestEnv;
  let sheet: SheetPayload;
  let token: string;
  let rowId: string;
  const tokenFrom = (link: string) => link.split('/u/')[1];

  before(async () => {
    env = await setup();
    sheet = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json();
    rowId = rowNamed(sheet, 'Clinical equipment planning').id;
  });
  after(() => env.close());

  it('editor creates a request; the link is emailed (console driver)', async () => {
    const r = await env.as(SAM).post(`/api/sheets/${env.scheduleId}/rows/${rowId}/update-requests`, {
      email: 'vendor@medequip.example',
      columnIds: [col(sheet, '% Complete'), col(sheet, 'Status'), col(sheet, 'Notes')],
      message: 'Please update progress',
    });
    assert.equal(r.statusCode, 201, r.body);
    const { link } = r.json();
    assert.match(link, /^http:\/\/gridworks\.test\/u\//);
    token = tokenFrom(link);
    const mail = env.emails.sent.at(-1)!;
    assert.equal(mail.to, 'vendor@medequip.example');
    assert.ok(mail.text.includes(link));
  });

  it('viewers cannot send update requests; formula columns cannot be requested', async () => {
    const r = await env.as(CASEY).post(`/api/sheets/${env.scheduleId}/rows/${rowId}/update-requests`, { email: 'a@b.com' });
    assert.equal(r.statusCode, 403);
    const f = await env.as(JON).post(`/api/sheets/${env.scheduleId}/rows/${rowId}/update-requests`, { email: 'a@b.com', columnIds: [col(sheet, 'Total Cost')] });
    assert.equal(f.statusCode, 400);
  });

  it('public GET works without auth and exposes only the requested columns (+ primary)', async () => {
    const r = await env.as(null).get(`/api/public/update-requests/${token}`);
    assert.equal(r.statusCode, 200, r.body);
    const body = r.json();
    assert.equal(body.sheetName, 'DEC Project Schedule');
    const names = body.columns.map((c: { name: string }) => c.name).sort();
    assert.deepEqual(names, ['% Complete', 'Notes', 'Status', 'Task Name']);
    assert.equal(body.columns.find((c: { name: string }) => c.name === 'Task Name').editable, false);
    assert.equal(Object.keys(body.values).length, 4);
    assert.ok(!(col(sheet, 'Cost') in body.values), 'cost must not leak');
    assert.equal(body.values[col(sheet, 'Task Name')], 'Clinical equipment planning');
  });

  it('rejects edits to columns outside the request', async () => {
    const r = await env.as(null).post(`/api/public/update-requests/${token}`, { cells: { [col(sheet, 'Cost')]: 1 } });
    assert.equal(r.statusCode, 400);
    const r2 = await env.as(null).post(`/api/public/update-requests/${token}`, { cells: { [col(sheet, 'Task Name')]: 'renamed' } });
    assert.equal(r2.statusCode, 400);
  });

  it('submits once; audit shows the recipient and via=update_request; second submit is 409', async () => {
    const pct = col(sheet, '% Complete');
    const r = await env.as(null).post(`/api/public/update-requests/${token}`, { cells: { [pct]: 0.35, [col(sheet, 'Status')]: 'In Progress' } });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.json().changed, 2);
    const p = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json<SheetPayload>();
    assert.equal(rowNamed(p, 'Clinical equipment planning').values[pct], 0.35);
    const hist = (await env.as(JON).get(`/api/sheets/${env.scheduleId}/history?rowId=${rowId}&columnId=${pct}`)).json<AuditEntry[]>();
    assert.equal(hist[0].userEmail, 'vendor@medequip.example');
    assert.equal(hist[0].via, 'update_request');
    const again = await env.as(null).post(`/api/public/update-requests/${token}`, { cells: { [pct]: 0.5 } });
    assert.equal(again.statusCode, 409);
    const view = await env.as(null).get(`/api/public/update-requests/${token}`);
    assert.ok(view.json().completedAt);
  });

  it('tampered tokens are rejected (404)', async () => {
    const [body, sig] = token.split('.');
    const forged = Buffer.from(JSON.stringify({ rid: 'other', exp: 9999999999 })).toString('base64url');
    assert.equal((await env.as(null).get(`/api/public/update-requests/${forged}.${sig}`)).statusCode, 404);
    assert.equal((await env.as(null).get(`/api/public/update-requests/${body}.AAAA`)).statusCode, 404);
    assert.equal((await env.as(null).get(`/api/public/update-requests/garbage`)).statusCode, 404);
  });

  it('expired tokens are rejected (410)', async () => {
    const expired = signToken({ rid: 'whatever', exp: Math.floor(Date.now() / 1000) - 10 }, SECRET);
    assert.equal((await env.as(null).get(`/api/public/update-requests/${expired}`)).statusCode, 410);
  });

  it('revoked requests are rejected (410)', async () => {
    const r = await env.as(JON).post(`/api/sheets/${env.scheduleId}/rows/${rowId}/update-requests`, { email: 'x@client.example' });
    const t = tokenFrom(r.json().link);
    assert.equal((await env.as(null).get(`/api/public/update-requests/${t}`)).statusCode, 200);
    // Default = every non-formula column.
    assert.ok(r.json().columnIds.length >= 8);
    assert.equal((await env.as(JON).del(`/api/sheets/${env.scheduleId}/update-requests/${r.json().id}`)).statusCode, 204);
    assert.equal((await env.as(null).get(`/api/public/update-requests/${t}`)).statusCode, 410);
    const list = (await env.as(JON).get(`/api/sheets/${env.scheduleId}/update-requests`)).json();
    assert.equal(list.length, 2);
  });

  it('a token signed with another secret is invalid', async () => {
    const r = signToken({ rid: 'x', exp: Math.floor(Date.now() / 1000) + 1000 }, 'some-other-secret');
    assert.equal((await env.as(null).get(`/api/public/update-requests/${r}`)).statusCode, 404);
  });
});
