import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { gunzipSync } from 'node:zlib';
import { applyRowDeltas, type Row, type RowDelta, type SheetPayload } from '@gridworks/shared';
import { JON, col, setup, type TestEnv } from './helpers.js';

describe('API cell edits answer with changed rows only', () => {
  let env: TestEnv;
  const url = () => `/api/sheets/${env.trackerId}`;
  const load = async () => (await env.as(JON).get(url())).json<SheetPayload>();
  const patch = (rowId: string, cells: Record<string, unknown>) => env.as(JON).patch(`${url()}/rows/${rowId}?delta=1`, { cells });
  const bulk = (payload: unknown) => env.as(JON).post(`${url()}/cells/bulk?delta=1`, payload);
  let issue: string;
  let status: string;

  before(async () => {
    env = await setup();
    const sheet = await load();
    issue = col(sheet, 'Issue');
    status = col(sheet, 'Status');
    const add = (name: string, formula: string) => env.as(JON).post(`${url()}/columns`, { name, type: 'formula', formula });
    assert.equal((await add('Label', 'UPPER([Issue]) + "!"')).statusCode, 201);
    assert.equal((await add('Twins', 'COUNTIF([Issue]:[Issue], [Issue]@row)')).statusCode, 201);
  });
  after(() => env.close());

  it('sends a delta that reproduces a full reload, including downstream row-local formulas', async () => {
    const before = await load();
    const label = col(before, 'Label');
    const target = before.rows[1];
    const res = await patch(target.id, { [status]: target.cells[status] === 'Resolved' ? 'Open' : 'Resolved' });
    assert.equal(res.statusCode, 200, res.body);
    const out = res.json<{ rows?: Row[]; delta?: RowDelta[] }>();
    assert.ok(out.delta && !out.rows, 'expected a delta response');
    assert.equal(out.delta.length, 1);
    assert.deepEqual(applyRowDeltas(before.rows, out.delta), (await load()).rows);
    assert.equal(out.delta[0].values[label], undefined, 'columns the edit cannot reach are not resent');
  });

  it('falls back to every row when an edit reaches a formula that reads other rows', async () => {
    const before = await load();
    const res = await patch(before.rows[0].id, { [issue]: 'Twin' });
    const out = res.json<{ rows?: Row[]; delta?: RowDelta[] }>();
    assert.ok(out.rows && !out.delta, 'expected the full row list');
    assert.deepEqual(out.rows, (await load()).rows);
  });

  it('bulk edits answer with a delta too, and new rows still return every row', async () => {
    const before = await load();
    const [a, b] = before.rows;
    const res = await bulk({ updates: [{ rowId: a.id, cells: { [status]: 'Resolved' } }, { rowId: b.id, cells: { [status]: 'In Progress' } }] });
    const out = res.json<{ rows?: Row[]; delta?: RowDelta[] }>();
    assert.ok(out.delta);
    assert.deepEqual(applyRowDeltas(before.rows, out.delta), (await load()).rows);
    const added = (await bulk({ updates: [], newRows: [{ cells: { [issue]: 'Fresh' }, position: 'bottom' }] })).json<{ rows?: Row[]; createdRowIds: string[] }>();
    assert.ok(added.rows && added.createdRowIds.length === 1);
  });

  it('serves fresh values for just the rows another client edited, or null when a reload is needed', async () => {
    const sheet = await load();
    const target = sheet.rows[1];
    await env.ctx.db.query('UPDATE sheet_rows SET cells = cells || $2::jsonb WHERE id = $1', [target.id, JSON.stringify({ [issue]: 'changed elsewhere', [status]: 'Resolved' })]);
    const get = (rows: string[], columns: string[]) => env.as(JON).get(`${url()}/rows-delta?rows=${rows.join(',')}&columns=${columns.join(',')}`);
    const wide = (await get([target.id], [issue])).json<{ delta: RowDelta[] | null }>();
    assert.equal(wide.delta, null, 'Issue feeds the COUNTIF column');
    const ok = (await get([target.id], [status])).json<{ delta: RowDelta[] }>();
    assert.equal(ok.delta.length, 1);
    assert.equal(ok.delta[0].values[status], 'Resolved');
    assert.equal((await get(['no-such-row'], [status])).json<{ delta: unknown }>().delta, null);
    assert.equal((await env.as('stranger@hdrinc.com').get(`${url()}/rows-delta?rows=${target.id}&columns=${status}`)).statusCode, 404);
  });

  it('lets undo restore a dropdown value that predates the current choices, but not a fresh edit', async () => {
    const sheet = await load();
    const row = sheet.rows[2];
    await env.ctx.db.query('UPDATE sheet_rows SET cells = cells || $2::jsonb WHERE id = $1', [row.id, JSON.stringify({ [status]: 'Legacy' })]);
    assert.equal((await patch(row.id, { [status]: 'Resolved' })).statusCode, 200);
    const strict = await bulk({ updates: [{ rowId: row.id, cells: { [status]: 'Legacy' } }] });
    assert.equal(strict.statusCode, 400);
    const restored = await bulk({ updates: [{ rowId: row.id, cells: { [status]: 'Legacy' } }], restore: true });
    assert.equal(restored.statusCode, 200, restored.body);
    assert.equal((await load()).rows.find((r) => r.id === row.id)!.cells[status], 'Legacy');
  });
});

describe('API response compression', () => {
  let env: TestEnv;
  before(async () => {
    env = await setup();
  });
  after(() => env.close());

  it('gzips large JSON when asked and leaves it alone otherwise', async () => {
    const url = `/api/sheets/${env.trackerId}`;
    const gz = await env.app.inject({ method: 'GET', url, headers: { 'x-dev-user': JON, 'accept-encoding': 'gzip' } });
    assert.equal(gz.headers['content-encoding'], 'gzip');
    const plain = await env.app.inject({ method: 'GET', url, headers: { 'x-dev-user': JON } });
    assert.equal(plain.headers['content-encoding'], undefined);
    assert.equal(gunzipSync(gz.rawPayload).toString(), plain.body);
  });
});
