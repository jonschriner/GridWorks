import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SavedView, SheetPayload, SheetViews } from '@gridworks/shared';
import { ALEX, CASEY, JON, PAT, SAM, col, setup, type Res, type TestEnv } from './helpers.js';

describe('API saved views', () => {
  let env: TestEnv;
  let sheet: SheetPayload;
  let url: string;
  const state = (over: Record<string, unknown> = {}) => ({
    mode: 'grid',
    filter: { match: 'all', showParents: true, conditions: [{ columnId: col(sheet, 'Status'), operator: 'is', value: 'Complete' }] },
    sort: [{ columnId: col(sheet, 'Status'), direction: 'desc' }],
    hiddenColumns: [],
    columnOrder: [],
    frozenColumns: 1,
    collapsedRowIds: null,
    ...over,
  });
  const put = (who: string, u: string, payload: unknown) => env.app.inject({ method: 'PUT', url: u, headers: { 'x-dev-user': who }, payload: payload as never }) as Promise<Res>;
  const list = async (who: string, u = url) => (await env.as(who).get(u)).json<SheetViews>();
  before(async () => {
    env = await setup();
    sheet = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json();
    url = `/api/sheets/${env.scheduleId}/views`;
  });
  after(() => env.close());

  it('lets a viewer keep a personal view that nobody else can see or touch', async () => {
    const r = await env.as(CASEY).post(url, { name: 'Mine', state: state() });
    assert.equal(r.statusCode, 201);
    const v = r.json<SavedView>();
    assert.deepEqual([v.name, v.shared, v.ownerEmail, v.sheetId], ['Mine', false, CASEY, env.scheduleId]);
    assert.equal(v.state.frozenColumns, 1);
    assert.deepEqual((await list(CASEY)).views.map((x) => x.id), [v.id]);
    assert.deepEqual((await list(JON)).views, []);
    assert.equal((await env.as(JON).get(`${url}/${v.id}`)).statusCode, 404);
    assert.equal((await env.as(JON).patch(`${url}/${v.id}`, { name: 'Taken' })).statusCode, 404);
    assert.equal((await env.as(JON).del(`${url}/${v.id}`)).statusCode, 404);
    assert.equal((await put(JON, `${url}/default`, { viewId: v.id })).statusCode, 404);
  });

  it('requires editor+ for shared views; shared views are visible to everyone with access', async () => {
    assert.equal((await env.as(CASEY).post(url, { name: 'Team', shared: true, state: state() })).statusCode, 403);
    const r = await env.as(SAM).post(url, { name: 'Team', shared: true, state: state() });
    assert.equal(r.statusCode, 201);
    const id = r.json<SavedView>().id;
    for (const who of [CASEY, ALEX, JON]) assert.ok((await list(who)).views.some((x) => x.id === id), who);
    // A viewer cannot edit a shared view, and cannot share a personal one.
    assert.equal((await env.as(CASEY).patch(`${url}/${id}`, { name: 'Hijack' })).statusCode, 403);
    assert.equal((await env.as(CASEY).del(`${url}/${id}`)).statusCode, 403);
    const mine = (await env.as(CASEY).post(url, { name: 'Casey 2', state: state() })).json<SavedView>();
    assert.equal((await env.as(CASEY).patch(`${url}/${mine.id}`, { shared: true })).statusCode, 403);
    // A sheet admin can update and delete someone else's shared view but cannot turn it private.
    assert.equal((await env.as(PAT).patch(`${url}/${id}`, { name: 'Team v2', state: state({ mode: 'card' }) })).statusCode, 200);
    assert.equal((await env.as(PAT).patch(`${url}/${id}`, { shared: false })).statusCode, 403);
    assert.equal((await env.as(SAM).patch(`${url}/${id}`, { name: 'Team v3' })).json<SavedView>().name, 'Team v3');
    assert.equal((await env.as(PAT).del(`${url}/${id}`)).statusCode, 204);
    assert.equal((await env.as(SAM).get(`${url}/${id}`)).statusCode, 404);
  });

  it('rejects invalid input, unknown columns and duplicate names per scope', async () => {
    const post = (payload: unknown, who = JON) => env.as(who).post(url, payload);
    assert.equal((await post({ state: state() })).statusCode, 400);
    assert.equal((await post({ name: 'x'.repeat(101), state: state() })).statusCode, 400);
    assert.equal((await post({ name: 'No state' })).statusCode, 400);
    assert.equal((await post({ name: 'Bad mode', state: state({ mode: 'pie' }) })).statusCode, 400);
    assert.equal((await post({ name: 'Bad sort', state: state({ sort: [{ columnId: col(sheet, 'Status'), direction: 'up' }] }) })).statusCode, 400);
    assert.equal((await post({ name: 'Bad frozen', state: state({ frozenColumns: 99 }) })).statusCode, 400);
    assert.equal((await post({ name: 'Bad col', state: state({ hiddenColumns: ['00000000-nope'] }) })).statusCode, 400);
    assert.equal((await post({ name: 'Bad shared', shared: 'yes', state: state() })).statusCode, 400);
    assert.equal((await post({ name: 'Dup', state: state() })).statusCode, 201);
    assert.equal((await post({ name: 'dup', state: state() })).statusCode, 409);
    assert.equal((await post({ name: 'Dup', state: state() }, PAT)).statusCode, 201);
    assert.equal((await post({ name: 'Pub', shared: true, state: state() })).statusCode, 201);
    assert.equal((await post({ name: 'PUB', shared: true, state: state() }, SAM)).statusCode, 409);
  });

  it('stores one default per user without affecting anyone else', async () => {
    const mine = (await env.as(PAT).post(url, { name: 'Pat default', state: state({ mode: 'gantt' }) })).json<SavedView>();
    const shared = (await env.as(SAM).post(url, { name: 'Shared default', shared: true, state: state() })).json<SavedView>();
    assert.equal((await put(PAT, `${url}/default`, { viewId: mine.id })).json().defaultViewId, mine.id);
    assert.equal((await list(PAT)).defaultViewId, mine.id);
    assert.equal((await list(SAM)).defaultViewId, null);
    await put(PAT, `${url}/default`, { viewId: shared.id });
    await put(CASEY, `${url}/default`, { viewId: shared.id });
    assert.equal((await list(PAT)).defaultViewId, shared.id);
    assert.equal((await put(PAT, `${url}/default`, { viewId: 5 })).statusCode, 400);
    // Making the shared view private removes it as everyone else's default.
    await env.as(SAM).patch(`${url}/${shared.id}`, { shared: false });
    assert.equal((await list(CASEY)).defaultViewId, null);
    assert.equal((await list(PAT)).defaultViewId, null);
    await put(PAT, `${url}/default`, { viewId: mine.id });
    await put(PAT, `${url}/default`, { viewId: null });
    assert.equal((await list(PAT)).defaultViewId, null);
    // Deleting the default view clears it.
    await put(PAT, `${url}/default`, { viewId: mine.id });
    await env.as(PAT).del(`${url}/${mine.id}`);
    assert.equal((await list(PAT)).defaultViewId, null);
  });

  it('never leaks across sheets and grants no data access', async () => {
    const trackerUrl = `/api/sheets/${env.trackerId}/views`;
    const v = (await env.as(JON).post(url, { name: 'Scoped', shared: true, state: state() })).json<SavedView>();
    assert.ok(!(await list(JON, trackerUrl)).views.some((x) => x.id === v.id));
    assert.equal((await env.as(JON).get(`${trackerUrl}/${v.id}`)).statusCode, 404);
    assert.equal((await env.as(JON).patch(`${trackerUrl}/${v.id}`, { name: 'Moved' })).statusCode, 404);
    assert.equal((await put(JON, `${trackerUrl}/default`, { viewId: v.id })).statusCode, 404);
    // A column of another sheet cannot be referenced.
    const other = (await env.as(JON).get(`/api/sheets/${env.trackerId}`)).json<SheetPayload>();
    assert.equal((await env.as(JON).post(url, { name: 'Foreign', state: state({ hiddenColumns: [other.columns[1].id] }) })).statusCode, 400);
    // Unauthenticated callers and users without sheet access get nothing.
    assert.equal((await env.as(null).get(url)).statusCode, 401);
    assert.equal((await env.as('nobody@example.org').get(url)).statusCode >= 400, true);
    assert.equal((await env.as('nobody@example.org').post(url, { name: 'x', state: state() })).statusCode >= 400, true);
  });

  it('keeps a view readable after one of its columns is deleted', async () => {
    const extra = await env.as(JON).post(`/api/sheets/${env.scheduleId}/columns`, { name: 'Temp col', type: 'text' });
    assert.equal(extra.statusCode < 300, true, extra.body);
    const refreshed = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json<SheetPayload>();
    const temp = col(refreshed, 'Temp col');
    const v = (await env.as(JON).post(url, { name: 'Uses temp', state: state({ hiddenColumns: [temp], columnOrder: [temp] }) })).json<SavedView>();
    const del = await env.as(JON).del(`/api/sheets/${env.scheduleId}/columns/${temp}`);
    assert.equal(del.statusCode < 300, true, del.body);
    const got = await env.as(JON).get(`${url}/${v.id}`);
    assert.equal(got.statusCode, 200);
    assert.deepEqual(got.json<SavedView>().state.hiddenColumns, [temp]);
    assert.ok((await list(JON)).views.some((x) => x.id === v.id));
  });

  it('writes audit entries for view changes', async () => {
    const v = (await env.as(JON).post(url, { name: 'Audited', state: state() })).json<SavedView>();
    await env.as(JON).patch(`${url}/${v.id}`, { name: 'Audited 2' });
    await env.as(JON).del(`${url}/${v.id}`);
    const rows = await env.ctx.db.query<{ action: string }>("SELECT action FROM audit_log WHERE sheet_id = $1 AND action LIKE 'view.%'", [env.scheduleId]);
    const actions = new Set(rows.map((r) => r.action));
    for (const a of ['view.create', 'view.update', 'view.delete']) assert.ok(actions.has(a), a);
  });
});
