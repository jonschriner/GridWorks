import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SavedFilter, SheetPayload } from '@gridworks/shared';
import { ALEX, CASEY, JON, PAT, SAM, col, outline, setup, type TestEnv } from './helpers.js';

describe('API saved filters', () => {
  let env: TestEnv;
  let sheet: SheetPayload;
  let url: string;
  const def = (columnId: string) => ({ match: 'all', showParents: true, conditions: [{ columnId, operator: 'is', value: 'Complete' }] });
  before(async () => {
    env = await setup();
    sheet = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json();
    url = `/api/sheets/${env.scheduleId}/filters`;
  });
  after(() => env.close());

  it('lets a viewer create a personal filter that only they can see', async () => {
    const status = col(sheet, 'Status');
    const r = await env.as(CASEY).post(url, { name: 'Done', definition: def(status) });
    assert.equal(r.statusCode, 201);
    const f = r.json<SavedFilter>();
    assert.deepEqual([f.name, f.shared, f.ownerEmail, f.sheetId], ['Done', false, CASEY, env.scheduleId]);
    assert.deepEqual(f.definition, def(status));
    assert.deepEqual((await env.as(CASEY).get(url)).json<SavedFilter[]>().map((x) => x.id), [f.id]);
    assert.deepEqual((await env.as(JON).get(url)).json<SavedFilter[]>(), []);
    assert.equal((await env.as(JON).patch(`${url}/${f.id}`, { name: 'Mine now' })).statusCode, 404);
    assert.equal((await env.as(JON).del(`${url}/${f.id}`)).statusCode, 404);
  });

  it('requires editor or above to create a shared filter, and shared filters are visible to everyone with access', async () => {
    const status = col(sheet, 'Status');
    assert.equal((await env.as(CASEY).post(url, { name: 'Team view', shared: true, definition: def(status) })).statusCode, 403);
    const r = await env.as(SAM).post(url, { name: 'Team view', shared: true, definition: def(status) });
    assert.equal(r.statusCode, 201);
    assert.equal(r.json<SavedFilter>().shared, true);
    const seen = (await env.as(CASEY).get(url)).json<SavedFilter[]>().map((x) => x.name);
    assert.ok(seen.includes('Team view'));
    assert.ok((await env.as(ALEX).get(url)).json<SavedFilter[]>().some((x) => x.name === 'Team view'));
  });

  it('rejects invalid input', async () => {
    const status = col(sheet, 'Status');
    const post = (payload: unknown) => env.as(JON).post(url, payload);
    assert.equal((await post({ definition: def(status) })).statusCode, 400);
    assert.equal((await post({ name: 'x'.repeat(101), definition: def(status) })).statusCode, 400);
    assert.equal((await post({ name: 'No def' })).statusCode, 400);
    assert.equal((await post({ name: 'Bad op', definition: { conditions: [{ columnId: status, operator: 'nope' }] } })).statusCode, 400);
    assert.equal((await post({ name: 'Bad col', definition: def('00000000-no-such-column') })).statusCode, 400);
    assert.equal((await post({ name: 'Bad shared', shared: 'yes', definition: def(status) })).statusCode, 400);
  });

  it('rejects duplicate names per scope but allows the same personal name for different users', async () => {
    const status = col(sheet, 'Status');
    assert.equal((await env.as(JON).post(url, { name: 'Dup', definition: def(status) })).statusCode, 201);
    assert.equal((await env.as(JON).post(url, { name: 'dup', definition: def(status) })).statusCode, 409);
    assert.equal((await env.as(PAT).post(url, { name: 'Dup', definition: def(status) })).statusCode, 201);
    assert.equal((await env.as(SAM).post(url, { name: 'team VIEW', shared: true, definition: def(status) })).statusCode, 409);
  });

  it('lets owners rename and update their filters', async () => {
    const status = col(sheet, 'Status');
    const f = (await env.as(CASEY).get(url)).json<SavedFilter[]>().find((x) => x.name === 'Done')!;
    const r = await env.as(CASEY).patch(`${url}/${f.id}`, { name: 'Finished', definition: { match: 'any', showParents: false, conditions: [{ columnId: status, operator: 'isBlank' }] } });
    assert.equal(r.statusCode, 200);
    assert.deepEqual([r.json<SavedFilter>().name, r.json<SavedFilter>().definition.match, r.json<SavedFilter>().definition.showParents], ['Finished', 'any', false]);
    assert.equal((await env.as(CASEY).patch(`${url}/${f.id}`, { shared: true })).statusCode, 403, 'a viewer cannot publish a filter');
  });

  it('only the owner or a sheet admin can change a shared filter', async () => {
    const status = col(sheet, 'Status');
    const mk = async (name: string) => (await env.as(SAM).post(url, { name, shared: true, definition: def(status) })).json<SavedFilter>();
    const a = await mk('Shared A');
    assert.equal((await env.as(ALEX).patch(`${url}/${a.id}`, { name: 'Hijack' })).statusCode, 403);
    assert.equal((await env.as(ALEX).del(`${url}/${a.id}`)).statusCode, 403);
    assert.equal((await env.as(SAM).patch(`${url}/${a.id}`, { name: 'Shared A2' })).statusCode, 200);
    assert.equal((await env.as(PAT).patch(`${url}/${a.id}`, { name: 'Shared A3' })).statusCode, 200);
    assert.equal((await env.as(PAT).del(`${url}/${a.id}`)).statusCode, 204);
    const b = await mk('Shared B');
    assert.equal((await env.as(SAM).del(`${url}/${b.id}`)).statusCode, 204);
    assert.ok(!(await env.as(SAM).get(url)).json<SavedFilter[]>().some((x) => x.id === b.id));
  });

  it('sharing and unsharing a personal filter', async () => {
    const status = col(sheet, 'Status');
    const f = (await env.as(SAM).post(url, { name: 'Toggle', definition: def(status) })).json<SavedFilter>();
    assert.equal((await env.as(CASEY).get(url)).json<SavedFilter[]>().some((x) => x.id === f.id), false);
    assert.equal((await env.as(SAM).patch(`${url}/${f.id}`, { shared: true })).json<SavedFilter>().shared, true);
    assert.equal((await env.as(CASEY).get(url)).json<SavedFilter[]>().some((x) => x.id === f.id), true);
    assert.equal((await env.as(SAM).patch(`${url}/${f.id}`, { shared: false })).json<SavedFilter>().shared, false);
    assert.equal((await env.as(CASEY).get(url)).json<SavedFilter[]>().some((x) => x.id === f.id), false);
  });

  it('returns 404 for unknown ids, other sheets and users without access', async () => {
    assert.equal((await env.as(JON).patch(`${url}/not-a-uuid`, { name: 'x' })).statusCode, 404);
    assert.equal((await env.as(JON).del(`${url}/9b2f1c1e-0000-4000-8000-000000000000`)).statusCode, 404);
    assert.equal((await env.as(JON).get(`/api/sheets/${env.trackerId}/filters`)).json<SavedFilter[]>().length, 0);
    const status = col(sheet, 'Status');
    assert.equal((await env.as('nobody@hdrinc.com').get(url)).statusCode, 404);
    assert.equal((await env.as('nobody@hdrinc.com').post(url, { name: 'x', definition: def(status) })).statusCode, 404);
    assert.equal((await env.as(CASEY).get(`/api/sheets/${env.trackerId}/filters`)).statusCode, 404);
  });

  it('audits creates, updates and deletes at sheet level', async () => {
    const status = col(sheet, 'Status');
    const f = (await env.as(JON).post(url, { name: 'Audited', shared: true, definition: def(status) })).json<SavedFilter>();
    await env.as(JON).patch(`${url}/${f.id}`, { name: 'Audited 2' });
    await env.as(JON).del(`${url}/${f.id}`);
    const rows = await env.ctx.db.query<{ action: string; user_email: string; row_id: string | null; new_value: string | null }>(
      `SELECT action, user_email, row_id, new_value::text AS new_value FROM audit_log WHERE sheet_id = $1 AND action LIKE 'filter.%' AND (new_value::text LIKE '%Audited%' OR old_value::text LIKE '%Audited%') ORDER BY created_at, id`,
      [env.scheduleId],
    );
    assert.deepEqual(rows.map((r) => r.action).sort(), ['filter.create', 'filter.delete', 'filter.update']);
    assert.ok(rows.every((r) => r.user_email === JON && r.row_id === null));
  });

  it('removes filters when their sheet is deleted for good', async () => {
    const created = (await env.as(JON).post(`/api/workspaces/${env.workspaceId}/sheets`, { name: 'Filter scratch' })).json<{ id: string }>();
    const scratch = (await env.as(JON).get(`/api/sheets/${created.id}`)).json<SheetPayload>();
    const f = (await env.as(JON).post(`/api/sheets/${created.id}/filters`, { name: 'Gone', definition: def(scratch.columns[0].id) }));
    assert.equal(f.statusCode, 201);
    assert.equal((await env.as(JON).del(`/api/sheets/${created.id}`)).statusCode, 204);
    assert.equal((await env.ctx.db.query('SELECT id FROM sheet_filters WHERE sheet_id = $1', [created.id])).length, 1, 'kept while the sheet is in the trash, so a restore brings them back');
    assert.equal((await env.as(JON).del(`/api/trash/sheet/${created.id}`)).statusCode, 204);
    const left = await env.ctx.db.query('SELECT id FROM sheet_filters WHERE sheet_id = $1', [created.id]);
    assert.equal(left.length, 0);
  });
});

describe('API permanent sort', () => {
  let env: TestEnv;
  let sheet: SheetPayload;
  let primary: string;
  let url: string;
  before(async () => {
    env = await setup();
    sheet = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json();
    primary = col(sheet, 'Task Name');
    url = `/api/sheets/${env.scheduleId}/sort`;
  });
  after(() => env.close());

  it('is not available to viewers and does not change anything when rejected', async () => {
    const before = outline(sheet, primary);
    assert.equal((await env.as(CASEY).post(url, { keys: [{ columnId: primary, direction: 'desc' }] })).statusCode, 403);
    assert.deepEqual(outline((await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json(), primary), before);
  });

  it('validates the sort keys', async () => {
    const post = (keys: unknown) => env.as(SAM).post(url, { keys });
    assert.equal((await post(undefined)).statusCode, 400);
    assert.equal((await post([])).statusCode, 400);
    assert.equal((await post([{ columnId: 'nope', direction: 'asc' }])).statusCode, 400);
    assert.equal((await post([{ columnId: primary, direction: 'sideways' }])).statusCode, 400);
    assert.equal((await post([{ columnId: primary, direction: 'asc' }, { columnId: primary, direction: 'desc' }])).statusCode, 400);
    const four = ['Task Name', 'Status', 'Start', 'End'].map((n) => ({ columnId: col(sheet, n), direction: 'asc' }));
    assert.equal((await post(four)).statusCode, 400);
  });

  it('reorders siblings within their parents, keeps the hierarchy, and persists', async () => {
    const r = await env.as(SAM).post(url, { keys: [{ columnId: primary, direction: 'desc' }] });
    assert.equal(r.statusCode, 200);
    const lines = outline(r.json(), primary);
    assert.deepEqual(
      lines.filter((l) => !l.startsWith('..')),
      ['Phase 3 – Construction', '.Substantial completion', '.Procurement', '.Construction administration', 'Phase 2 – Design', '.Schematic design', '.Permit submission', '.Design development', 'Phase 1 – Pre-Design', '.Site assessment', '.Project kickoff & charter', '.Functional programming workshops'],
    );
    const fresh = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json<SheetPayload>();
    assert.deepEqual(outline(fresh, primary), lines);
    const ids = new Set(fresh.rows.map((x) => x.id));
    assert.equal(ids.size, sheet.rows.length, 'no rows lost or duplicated');
    const audit = await env.ctx.db.query<{ user_email: string }>(`SELECT user_email FROM audit_log WHERE sheet_id = $1 AND action = 'rows.sort'`, [env.scheduleId]);
    assert.deepEqual(audit.map((a) => a.user_email), [SAM]);
  });

  it('supports multi-level keys and is a no-op when already sorted', async () => {
    const keys = [{ columnId: col(sheet, 'Status'), direction: 'asc' }, { columnId: primary, direction: 'asc' }];
    const first = await env.as(ALEX).post(url, { keys });
    assert.equal(first.statusCode, 200, 'external editors can edit rows');
    const lines = outline(first.json(), primary);
    const under = (parent: string) => lines.slice(lines.indexOf(parent) + 1).filter((l) => l.startsWith('.') && !l.startsWith('..'));
    assert.deepEqual(under('Phase 2 – Design').slice(0, 3), ['.Permit submission', '.Design development', '.Schematic design']);
    const before = await env.ctx.db.query('SELECT count(*) AS n FROM audit_log WHERE action = $1', ['rows.sort']);
    const again = await env.as(ALEX).post(url, { keys });
    assert.deepEqual(outline(again.json(), primary), lines);
    assert.deepEqual(await env.ctx.db.query('SELECT count(*) AS n FROM audit_log WHERE action = $1', ['rows.sort']), before);
  });
});
