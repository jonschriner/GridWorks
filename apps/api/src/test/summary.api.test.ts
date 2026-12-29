import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SheetPayload, SummaryField } from '@gridworks/shared';
import { ALEX, CASEY, JON, setup, type TestEnv } from './helpers.js';

describe('API summary fields, views settings and sheets', () => {
  let env: TestEnv;
  before(async () => {
    env = await setup();
  });
  after(() => env.close());

  it('returns seeded summary fields with typed values', async () => {
    const p = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json<SheetPayload>();
    const byName = Object.fromEntries(p.summaryFields.map((f) => [f.name, f.value]));
    assert.equal(byName['Contract Value'], 1250000);
    assert.equal(byName['Schedule Approved'], true);
    assert.equal(byName['Client'], 'Fraser Health');
  });

  it('editors edit values; only admins define fields', async () => {
    const p = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json<SheetPayload>();
    const client = p.summaryFields.find((f) => f.name === 'Client')!;
    const ok = await env.as(ALEX).patch(`/api/sheets/${env.scheduleId}/summary-fields/${client.id}`, { value: 'Fraser Health Authority' });
    assert.equal(ok.statusCode, 200);
    assert.equal(ok.json<SummaryField[]>().find((f) => f.id === client.id)!.value, 'Fraser Health Authority');
    assert.equal((await env.as(ALEX).patch(`/api/sheets/${env.scheduleId}/summary-fields/${client.id}`, { name: 'X' })).statusCode, 403);
    assert.equal((await env.as(CASEY).patch(`/api/sheets/${env.scheduleId}/summary-fields/${client.id}`, { value: 'X' })).statusCode, 403);
    const add = await env.as(JON).post(`/api/sheets/${env.scheduleId}/summary-fields`, { name: 'Risk Level', type: 'dropdown', options: { choices: ['Low', 'High'] }, value: 'Low' });
    assert.equal(add.statusCode, 201);
    assert.equal((await env.as(JON).post(`/api/sheets/${env.scheduleId}/summary-fields`, { name: 'Bad', type: 'number', value: 'abc' })).statusCode, 400);
  });

  it('formulas read summary fields and follow edits and renames', async () => {
    const base = `/api/sheets/${env.scheduleId}`;
    const field = (await env.as(JON).post(`${base}/summary-fields`, { name: 'Project Name', type: 'text', value: 'Kawich' })).json<SummaryField[]>().find((f) => f.name === 'Project Name')!;
    const added = await env.as(JON).post(`${base}/columns`, { name: 'Label', type: 'formula', formula: '=[Project Name]# + " IFR"' });
    assert.equal(added.statusCode, 201);
    const columnId = added.json().column.id as string;
    const first = async () => (await env.as(JON).get(base)).json<SheetPayload>();
    assert.equal((await first()).rows[0].values[columnId], 'Kawich IFR');

    await env.as(JON).patch(`${base}/summary-fields/${field.id}`, { value: 'Gamble', name: 'Project' });
    const p = await first();
    assert.equal(p.columns.find((c) => c.id === columnId)!.formula, '=[Project]# + " IFR"');
    assert.equal(p.rows[0].values[columnId], 'Gamble IFR');
  });

  it('view settings (gantt/card) persist per sheet', async () => {
    const p = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json<SheetPayload>();
    assert.ok(p.sheet.settings.gantt?.startColumnId);
    const status = p.columns.find((c) => c.name === 'Status')!.id;
    const r = await env.as(ALEX).patch(`/api/sheets/${env.scheduleId}`, { settings: { card: { groupColumnId: status } } });
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().settings.card.groupColumnId, status);
    assert.ok(r.json().settings.gantt.startColumnId, 'merges with existing settings');
  });

  it('create, rename and delete a sheet', async () => {
    const c = await env.as(JON).post(`/api/workspaces/${env.workspaceId}/sheets`, { name: 'Scratch' });
    assert.equal(c.statusCode, 201);
    const id = c.json().id;
    assert.equal((await env.as(JON).patch(`/api/sheets/${id}`, { name: 'Scratch 2' })).json().name, 'Scratch 2');
    assert.equal((await env.as(JON).del(`/api/sheets/${id}`)).statusCode, 204);
    assert.equal((await env.as(JON).get(`/api/sheets/${id}`)).statusCode, 404);
  });

  it('workspaces: internal users create; listing shows roles', async () => {
    const r = await env.as('new.hire@hdrinc.com').post('/api/workspaces', { name: 'My Projects' });
    assert.equal(r.statusCode, 201);
    const list = (await env.as('new.hire@hdrinc.com').get('/api/workspaces')).json();
    assert.equal(list.length, 1);
    assert.equal(list[0].role, 'owner');
  });

  it('a sheet can be created without choosing a workspace (personal workspace, reused)', async () => {
    const who = 'no.workspace@hdrinc.com';
    const a = await env.as(who).post('/api/sheets', { name: 'First' });
    const b = await env.as(who).post('/api/sheets', { name: 'Second' });
    assert.equal(a.statusCode, 201);
    assert.equal(a.json().workspaceId, b.json().workspaceId);
    const list = (await env.as(who).get('/api/workspaces')).json();
    assert.equal(list.length, 1);
    assert.deepEqual(list[0].sheets.map((s: { name: string }) => s.name).sort(), ['First', 'Second']);
    assert.equal((await env.as('outsider@example.com').post('/api/sheets', { name: 'X' })).statusCode, 403);
  });

  it('unknown API routes return JSON 404', async () => {
    const r = await env.as(JON).get('/api/nope');
    assert.equal(r.statusCode, 404);
  });
});
