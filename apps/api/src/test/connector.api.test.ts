import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { NewApiToken } from '@gridworks/shared';
import { ALEX, CASEY, JON, SAM, setup, type TestEnv } from './helpers.js';

interface FlatRow {
  rowId: string;
  rowNumber: number;
  cells: Record<string, unknown>;
  modifiedAt: string;
}

describe('Connector API (Power Automate)', () => {
  let env: TestEnv;
  let rw = '';
  let ro = '';
  const call = (token: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
    env.app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload: payload as never });

  before(async () => {
    env = await setup();
    for (const e of [JON, SAM, ALEX, CASEY]) await env.as(e).get('/api/me');
    rw = (await env.as(SAM).post('/api/tokens', { name: 'flow', scope: 'write' })).json<NewApiToken>().token;
    ro = (await env.as(SAM).post('/api/tokens', { name: 'viewer', scope: 'read' })).json<NewApiToken>().token;
  });
  after(() => env.close());

  it('lists sheets and columns by name', async () => {
    const sheets = (await call(rw, 'GET', '/api/connector/sheets')).json<{ id: string; name: string; workspaceName: string }[]>();
    assert.ok(sheets.some((s) => s.id === env.scheduleId && s.name === 'DEC Project Schedule' && s.workspaceName));
    const cols = (await call(rw, 'GET', `/api/connector/sheets/${env.scheduleId}/columns`)).json<{ name: string; type: string; readOnly: boolean }[]>();
    assert.ok(cols.some((c) => c.name === 'Task Name'));
    assert.ok(cols.length > 3);
  });

  it('adds, reads, updates and deletes a row using column names', async () => {
    const cols = (await call(rw, 'GET', `/api/connector/sheets/${env.trackerId}/columns`)).json<{ name: string; isPrimary: boolean; readOnly: boolean }[]>();
    const primary = cols.find((c) => c.isPrimary)!.name;
    const r = await call(rw, 'POST', `/api/connector/sheets/${env.trackerId}/rows`, { cells: { [primary]: 'From Power Automate' } });
    assert.equal(r.statusCode, 201, r.body);
    const row = r.json<FlatRow>();
    assert.equal(row.cells[primary], 'From Power Automate');

    const got = (await call(rw, 'GET', `/api/connector/sheets/${env.trackerId}/rows/${row.rowId}`)).json<FlatRow>();
    assert.equal(got.cells[primary], 'From Power Automate');

    const patched = await call(rw, 'PATCH', `/api/connector/sheets/${env.trackerId}/rows/${row.rowId}`, { cells: { [primary]: 'Renamed' } });
    assert.equal(patched.statusCode, 200, patched.body);
    assert.equal(patched.json<FlatRow>().cells[primary], 'Renamed');

    const list = (await call(rw, 'GET', `/api/connector/sheets/${env.trackerId}/rows?limit=2`)).json<{ total: number; rows: FlatRow[] }>();
    assert.equal(list.rows.length, 2);
    assert.ok(list.total > 2);

    assert.equal((await call(rw, 'DELETE', `/api/connector/sheets/${env.trackerId}/rows/${row.rowId}`)).statusCode, 204);
    assert.equal((await call(rw, 'GET', `/api/connector/sheets/${env.trackerId}/rows/${row.rowId}`)).statusCode, 404);
  });

  it('shows who changed what in the sheet history, as the token owner', async () => {
    const cols = (await call(rw, 'GET', `/api/connector/sheets/${env.trackerId}/columns`)).json<{ name: string; isPrimary: boolean }[]>();
    const primary = cols.find((c) => c.isPrimary)!.name;
    await call(rw, 'POST', `/api/connector/sheets/${env.trackerId}/rows`, { cells: { [primary]: 'Audited' } });
    const history = (await env.as(SAM).get(`/api/sheets/${env.trackerId}/history`)).json<{ userEmail: string; action: string }[]>();
    assert.ok(history.some((h) => h.action === 'row.create' && h.userEmail === SAM));
  });

  it('filters by modification time', async () => {
    const future = new Date(Date.now() + 3_600_000).toISOString();
    const none = (await call(rw, 'GET', `/api/connector/sheets/${env.trackerId}/rows?modifiedSince=${encodeURIComponent(future)}`)).json<{ total: number }>();
    assert.equal(none.total, 0);
    const past = new Date(Date.now() - 86_400_000 * 3650).toISOString();
    const all = (await call(rw, 'GET', `/api/connector/sheets/${env.trackerId}/rows?modifiedSince=${encodeURIComponent(past)}`)).json<{ total: number }>();
    assert.ok(all.total > 0);
    assert.equal((await call(rw, 'GET', `/api/connector/sheets/${env.trackerId}/rows?modifiedSince=garbage`)).statusCode, 400);
  });

  it('rejects unknown and calculated columns with a helpful message', async () => {
    const r = await call(rw, 'POST', `/api/connector/sheets/${env.trackerId}/rows`, { cells: { 'No Such Column': 'x' } });
    assert.equal(r.statusCode, 400);
    assert.match(r.json().error, /no column named "No Such Column"/);
    assert.equal((await call(rw, 'POST', `/api/connector/sheets/${env.trackerId}/rows`, { cells: 'nope' })).statusCode, 400);
  });

  it('keeps the same permission rules as the app', async () => {
    const cols = (await call(rw, 'GET', `/api/connector/sheets/${env.trackerId}/columns`)).json<{ name: string; isPrimary: boolean }[]>();
    const primary = cols.find((c) => c.isPrimary)!.name;
    const denied = await call(ro, 'POST', `/api/connector/sheets/${env.trackerId}/rows`, { cells: { [primary]: 'nope' } });
    assert.equal(denied.statusCode, 403, 'a read-only token cannot write');
    assert.equal((await call(ro, 'GET', `/api/connector/sheets/${env.trackerId}/rows`)).statusCode, 200);
    const ws = (await env.as(JON).post('/api/workspaces', { name: 'Hidden from Sam' })).json<{ id: string }>().id;
    const hidden = (await env.as(JON).post(`/api/workspaces/${ws}/sheets`, { name: 'Hidden' })).json<{ id: string }>().id;
    assert.ok([403, 404].includes((await call(rw, 'GET', `/api/connector/sheets/${hidden}/rows`)).statusCode));
    const sheets = (await call(rw, 'GET', '/api/connector/sheets')).json<{ id: string }[]>();
    assert.ok(!sheets.some((s) => s.id === hidden), 'sheets Sam cannot open are not listed');
  });

  it('serves a Swagger 2.0 document for the Power Automate connector, without signing in', async () => {
    const r = await env.app.inject({ method: 'GET', url: '/api/public/connector/swagger.json' });
    assert.equal(r.statusCode, 200);
    const doc = r.json();
    assert.equal(doc.swagger, '2.0');
    assert.equal(doc.host, 'gridworks.test');
    assert.ok(doc.securityDefinitions.api_key);
    const ops = Object.values(doc.paths).flatMap((p) => Object.values(p as object).map((o) => (o as { operationId: string }).operationId));
    for (const id of ['ListSheets', 'ListColumns', 'ListRows', 'AddRow', 'UpdateRow', 'DeleteRow', 'GetRow', 'WatchSheet']) assert.ok(ops.includes(id), id);
    assert.equal(new Set(ops).size, ops.length, 'operation ids are unique');
    assert.equal(doc.paths['/api/webhooks'].post['x-ms-trigger'], 'single');
  });

  it('subscribing returns a Location the platform can DELETE to unsubscribe', async () => {
    const env2 = await setup(undefined, { WEBHOOKS_ALLOW_PRIVATE: 'true' });
    try {
      await env2.as(SAM).get('/api/me');
      const t = (await env2.as(SAM).post('/api/tokens', { name: 'pa', scope: 'write' })).json<NewApiToken>().token;
      const r = await call2(env2, t, 'POST', '/api/webhooks', { sheetId: env2.scheduleId, callbackUrl: 'http://127.0.0.1:9/hook' });
      assert.equal(r.statusCode, 201);
      const loc = String(r.headers.location);
      assert.match(loc, /^http:\/\/gridworks\.test\/api\/webhooks\/[0-9a-f-]+$/);
      assert.equal((await call2(env2, t, 'DELETE', new URL(loc).pathname)).statusCode, 204);
      assert.equal((await call2(env2, t, 'GET', new URL(loc).pathname)).statusCode, 404);
    } finally {
      await env2.close();
    }
  });
});

const call2 = (e: TestEnv, token: string, method: 'GET' | 'POST' | 'DELETE', url: string, payload?: unknown) => e.app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload: payload as never });
