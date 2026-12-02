import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AuditEntry, SheetPayload } from '@gridworks/shared';
import { ALEX, JON, col, rowNamed, setup, type TestEnv } from './helpers.js';

describe('API audit log / cell history', () => {
  let env: TestEnv;
  let sheet: SheetPayload;
  before(async () => {
    env = await setup();
    sheet = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json();
  });
  after(() => env.close());

  it('records old value, new value, user and timestamp for each cell change', async () => {
    const row = rowNamed(sheet, 'MEP narratives');
    const pct = col(sheet, '% Complete');
    const status = col(sheet, 'Status');
    const t0 = Date.now();
    assert.equal((await env.as(JON).patch(`/api/sheets/${env.scheduleId}/rows/${row.id}`, { cells: { [pct]: 0.4, [status]: 'in progress' } })).statusCode, 200);
    assert.equal((await env.as(ALEX).patch(`/api/sheets/${env.scheduleId}/rows/${row.id}`, { cells: { [pct]: '75%' } })).statusCode, 200);
    const hist = (await env.as(JON).get(`/api/sheets/${env.scheduleId}/history?rowId=${row.id}&columnId=${pct}`)).json<AuditEntry[]>();
    assert.equal(hist.length, 2);
    assert.deepEqual(
      hist.map((h) => [h.oldValue, h.newValue, h.userEmail, h.action]),
      [
        [0.4, 0.75, ALEX, 'cell.update'],
        [0.1, 0.4, JON, 'cell.update'],
      ],
    );
    assert.ok(Date.parse(hist[0].createdAt) >= t0 - 1000);
    assert.equal(hist[0].sheetId, env.scheduleId);
    assert.equal(hist[0].rowId, row.id);
    assert.equal(hist[0].columnId, pct);
  });

  it('unchanged values and canonicalised dropdown values produce no extra entries', async () => {
    const row = rowNamed(sheet, 'MEP narratives');
    const status = col(sheet, 'Status');
    // The earlier "in progress" was canonicalised to "In Progress", which equals the seed → no entry.
    let hist = (await env.as(JON).get(`/api/sheets/${env.scheduleId}/history?rowId=${row.id}&columnId=${status}`)).json<AuditEntry[]>();
    assert.equal(hist.length, 0);
    await env.as(JON).patch(`/api/sheets/${env.scheduleId}/rows/${row.id}`, { cells: { [status]: 'Complete' } });
    await env.as(JON).patch(`/api/sheets/${env.scheduleId}/rows/${row.id}`, { cells: { [status]: 'Complete' } });
    hist = (await env.as(JON).get(`/api/sheets/${env.scheduleId}/history?rowId=${row.id}&columnId=${status}`)).json<AuditEntry[]>();
    assert.equal(hist.length, 1);
    assert.equal(hist[0].oldValue, 'In Progress');
    assert.equal(hist[0].newValue, 'Complete');
  });

  it('text values that look like numbers keep their type in history', async () => {
    const row = rowNamed(sheet, 'MEP narratives');
    const notes = col(sheet, 'Notes');
    await env.as(JON).patch(`/api/sheets/${env.scheduleId}/rows/${row.id}`, { cells: { [notes]: '123' } });
    await env.as(JON).patch(`/api/sheets/${env.scheduleId}/rows/${row.id}`, { cells: { [notes]: null } });
    const hist = (await env.as(JON).get(`/api/sheets/${env.scheduleId}/history?rowId=${row.id}&columnId=${notes}`)).json<AuditEntry[]>();
    assert.deepEqual(hist.map((h) => [h.oldValue, h.newValue]), [
      ['123', null],
      [null, '123'],
    ]);
  });

  it('invalid values are rejected and not audited', async () => {
    const row = rowNamed(sheet, 'MEP narratives');
    const start = col(sheet, 'Start');
    const r = await env.as(JON).patch(`/api/sheets/${env.scheduleId}/rows/${row.id}`, { cells: { [start]: 'next tuesday' } });
    assert.equal(r.statusCode, 400);
    const hist = (await env.as(JON).get(`/api/sheets/${env.scheduleId}/history?rowId=${row.id}&columnId=${start}`)).json<AuditEntry[]>();
    assert.equal(hist.length, 0);
  });

  it('row creation and deletion are audited', async () => {
    const primary = sheet.columns.find((c) => c.isPrimary)!.id;
    const created = await env.as(JON).post(`/api/sheets/${env.scheduleId}/rows`, { position: 'bottom', cells: { [primary]: 'Temp row' } });
    const rowId = created.json().rowId;
    await env.as(JON).del(`/api/sheets/${env.scheduleId}/rows/${rowId}`);
    const hist = (await env.as(JON).get(`/api/sheets/${env.scheduleId}/history?rowId=${rowId}`)).json<AuditEntry[]>();
    assert.deepEqual(hist.map((h) => h.action).sort(), ['cell.update', 'row.create', 'row.delete']);
  });

  it('viewers can read history but strangers cannot', async () => {
    assert.equal((await env.as('casey.reviewer@brwncald.com').get(`/api/sheets/${env.scheduleId}/history`)).statusCode, 200);
    assert.equal((await env.as('nobody@hdrinc.com').get(`/api/sheets/${env.scheduleId}/history`)).statusCode, 404);
  });
});
