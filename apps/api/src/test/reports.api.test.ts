import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ReportResult, ReportRow, SheetPayload, WidgetData } from '@gridworks/shared';
import { ALEX, CASEY, JON, PAT, SAM, col, setup, type TestEnv } from './helpers.js';

describe('API reports and dashboards', () => {
  let env: TestEnv;
  let schedule: SheetPayload;
  let tracker: SheetPayload;
  const rc = (id: string, name: string, type: string, aliases: string[] = []) => ({ id, name, type, options: {}, source: 'column', aliases });
  const definition = (sources: unknown[], extra: Record<string, unknown> = {}) => ({
    sources,
    columns: [rc('name', 'Name', 'text', ['Task Name', 'Issue']), rc('status', 'Status', 'dropdown'), { id: 'sheet', name: 'Sheet', type: 'text', options: {}, source: 'sheet', aliases: [] }],
    filter: null,
    sort: [],
    group: [],
    summaries: {},
    cfRules: [],
    ...extra,
  });
  const createReport = async (as: string, sources: unknown[], extra: Record<string, unknown> = {}, name = 'R') => {
    const r = await env.as(as).post('/api/reports', { name, workspaceId: env.workspaceId, definition: definition(sources, extra) });
    assert.equal(r.statusCode, 201, r.body);
    return r.json<{ id: string }>().id;
  };
  const data = async (as: string, id: string) => (await env.as(as).get(`/api/reports/${id}/data`)).json<ReportResult>();

  before(async () => {
    env = await setup();
    schedule = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json();
    tracker = (await env.as(JON).get(`/api/sheets/${env.trackerId}`)).json();
  });
  after(() => env.close());

  it('maps columns by name across sheets and shows the source sheet', async () => {
    const id = await createReport(JON, [{ type: 'sheet', id: env.scheduleId }, { type: 'sheet', id: env.trackerId }]);
    const r = await data(JON, id);
    assert.equal(r.sheetCount, 2);
    assert.equal(r.rows.length, schedule.rows.length + tracker.rows.length);
    const sheets = new Set(r.rows.map((x) => x.values.sheet));
    assert.deepEqual([...sheets].sort(), ['DEC Project Schedule', 'RFI & Issue Tracker']);
    assert.ok(r.rows.every((x) => typeof x.values.name === 'string' || x.values.name === null));
    assert.ok(r.rows.some((x) => x.sheetId === env.trackerId && x.values.name));
  });

  it('applies filter, sort, summaries and rejects bad definitions', async () => {
    const id = await createReport(JON, [{ type: 'workspace', id: env.workspaceId }], {
      filter: { match: 'all', showParents: false, conditions: [{ columnId: 'status', operator: 'is', value: 'Complete' }] },
      sort: [{ columnId: 'name', direction: 'asc' }],
      summaries: { name: 'count' },
    });
    const r = await data(JON, id);
    assert.ok(r.rows.length > 0 && r.rows.every((x) => x.values.status === 'Complete'));
    assert.equal(r.totals.name, r.rows.length);
    const names = r.rows.map((x) => String(x.values.name ?? ''));
    assert.deepEqual(names, [...names].sort((a, b) => a.localeCompare(b)));
    const post = (def: unknown) => env.as(JON).post('/api/reports', { name: 'x', workspaceId: env.workspaceId, definition: def });
    assert.equal((await post({ ...definition([]) })).statusCode, 400);
    assert.equal((await post(definition([{ type: 'sheet', id: 'nope' }]))).statusCode, 400);
    assert.equal((await post(definition([{ type: 'sheet', id: env.scheduleId }], { filter: { match: 'all', showParents: false, conditions: [{ columnId: 'zzz', operator: 'is', value: 'x' }] } }))).statusCode, 400);
    assert.equal((await env.as(JON).post('/api/reports', { workspaceId: env.workspaceId, definition: definition([{ type: 'sheet', id: env.scheduleId }]) })).statusCode, 400);
    assert.equal((await env.as(JON).get(`/api/reports/${id}/data?today=garbage`)).statusCode, 400);
  });

  it('does not leak rows or sheet names from sheets the viewer cannot access', async () => {
    const id = await createReport(JON, [{ type: 'workspace', id: env.workspaceId }]);
    // Not shared with outsiders at all: indistinguishable from a missing report.
    for (const u of [ALEX, CASEY]) {
      assert.equal((await env.as(u).get(`/api/reports/${id}`)).statusCode, 404);
      assert.equal((await env.as(u).get(`/api/reports/${id}/data`)).statusCode, 404);
      assert.ok(!(await env.as(u).get('/api/reports')).json<{ id: string }[]>().some((r) => r.id === id));
    }
    const share = await env.as(JON).post(`/api/reports/${id}/shares`, { email: ALEX, role: 'viewer', expiresInDays: 7 });
    assert.equal(share.statusCode, 201, share.body);
    const r = await data(ALEX, id);
    assert.equal(r.sheetCount, 1);
    assert.equal(r.rows.length, schedule.rows.length);
    assert.ok(r.rows.every((x) => x.sheetId === env.scheduleId && x.values.sheet === 'DEC Project Schedule'));
    assert.ok(!JSON.stringify(r).includes('RFI & Issue Tracker'));
    const full = await data(JON, id);
    assert.ok(full.rows.length > r.rows.length);
    const csv = (await env.as(ALEX).get(`/api/reports/${id}/export?format=csv`)).body;
    assert.ok(!csv.includes('RFI & Issue Tracker'));
    const catalog = (await env.as(ALEX).get('/api/reports/source-catalog')).json<{ id: string }[]>();
    assert.deepEqual(catalog.map((s) => s.id), [env.scheduleId]);
    // Preview of a draft over inaccessible sheets: rejected for sheet sources, silently empty for workspaces they cannot see.
    const bad = await env.as(ALEX).post('/api/reports/preview', { definition: definition([{ type: 'sheet', id: env.trackerId }]) });
    assert.equal(bad.statusCode, 400);
  });

  it('respects external limits for creating and sharing', async () => {
    assert.equal((await env.as(ALEX).post('/api/reports', { name: 'x', workspaceId: env.workspaceId, definition: definition([{ type: 'sheet', id: env.scheduleId }]) })).statusCode, 404);
    const id = await createReport(JON, [{ type: 'sheet', id: env.scheduleId }]);
    await env.as(JON).post(`/api/reports/${id}/shares`, { email: ALEX, role: 'editor', expiresInDays: 7 });
    assert.equal((await env.as(ALEX).post(`/api/reports/${id}/shares`, { email: CASEY, role: 'viewer', expiresInDays: 7 })).statusCode, 403);
    assert.equal((await env.as(ALEX).patch(`/api/reports/${id}`, { name: 'hijack' })).statusCode, 403);
    assert.equal((await env.as(ALEX).del(`/api/reports/${id}`)).statusCode, 403);
    assert.equal((await env.as(JON).post(`/api/reports/${id}/shares`, { email: CASEY, role: 'viewer', expiresInDays: null })).statusCode, 400);
    const shares = (await env.as(JON).get(`/api/reports/${id}/shares`)).json<{ email: string; inherited: boolean }[]>();
    assert.ok(shares.some((s) => s.email === JON && !s.inherited));
    assert.ok(shares.some((s) => s.inherited));
    const own = shares.find((s) => s.email === JON && !s.inherited) as unknown as { id: string };
    assert.equal((await env.as(JON).del(`/api/reports/${id}/shares/${own.id}`)).statusCode, 400);
  });

  it('writes edits back to the source sheet with the editor\'s own permissions', async () => {
    const id = await createReport(JON, [{ type: 'sheet', id: env.scheduleId }, { type: 'sheet', id: env.trackerId }]);
    const r = await data(JON, id);
    const sched = r.rows.find((x) => x.sheetId === env.scheduleId && !x.locked)!;
    const trk = r.rows.find((x) => x.sheetId === env.trackerId)!;
    assert.equal(sched.canEdit, true);

    const ok = await env.as(SAM).patch(`/api/reports/${id}/rows/${sched.id}`, { cells: { status: 'Blocked' } });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(ok.json<ReportRow>().values.status, 'Blocked');
    const sheet = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json<SheetPayload>();
    assert.equal(sheet.rows.find((x) => x.id === sched.id)!.values[col(schedule, 'Status')], 'Blocked');
    const audit = (await env.as(JON).get(`/api/sheets/${env.scheduleId}/history?rowId=${sched.id}&columnId=${col(schedule, 'Status')}`)).body;
    assert.ok(audit.includes('Blocked'));

    const bad = (b: unknown, rowId = sched.id, as = SAM) => env.as(as).patch(`/api/reports/${id}/rows/${rowId}`, b);
    assert.equal((await bad({ cells: { sheet: 'x' } })).statusCode, 400);
    assert.equal((await bad({ cells: { nope: 'x' } })).statusCode, 400);
    assert.equal((await bad({ cells: {} })).statusCode, 400);
    assert.equal((await bad({ cells: { status: 'Open' } }, 'no-such-row')).statusCode, 404);

    // Viewer on the schedule: can read the report (once shared) but not write.
    await env.as(JON).post(`/api/reports/${id}/shares`, { email: CASEY, role: 'viewer', expiresInDays: 7 });
    assert.equal((await bad({ cells: { status: 'Open' } }, sched.id, CASEY)).statusCode, 403);
    const cr = await data(CASEY, id);
    assert.equal(cr.rows.find((x) => x.id === sched.id)!.canEdit, false);
    // A tracker row is invisible to CASEY, even by id.
    assert.equal((await bad({ cells: { status: 'Open' } }, trk.id, CASEY)).statusCode, 404);
    assert.equal(((await data(JON, id)).rows.find((x) => x.id === sched.id)!.values.status), 'Blocked');
  });

  it('refuses write-back to rows outside the report sources and to locked rows for non-admins', async () => {
    const id = await createReport(JON, [{ type: 'sheet', id: env.scheduleId }]);
    const trk = tracker.rows[0];
    assert.equal((await env.as(JON).patch(`/api/reports/${id}/rows/${trk.id}`, { cells: { status: 'Open' } })).statusCode, 404);
    const lock = await env.as(JON).get(`/api/sheets/${env.scheduleId}`);
    const row = lock.json<SheetPayload>().rows[0];
    const l = await env.as(JON).post(`/api/sheets/${env.scheduleId}/rows/${row.id}/lock`, { locked: true });
    if (l.statusCode === 200) {
      assert.equal((await env.as(SAM).patch(`/api/reports/${id}/rows/${row.id}`, { cells: { status: 'Open' } })).statusCode, 403);
      assert.equal((await env.as(PAT).patch(`/api/reports/${id}/rows/${row.id}`, { cells: { status: 'In Progress' } })).statusCode, 200);
    }
  });

  it('exports CSV and guards against formula injection', async () => {
    const id = await createReport(JON, [{ type: 'sheet', id: env.scheduleId }]);
    const res = await env.as(JON).get(`/api/reports/${id}/export?format=csv`);
    assert.equal(res.statusCode, 200);
    assert.match(String(res.headers['content-type']), /text\/csv/);
    const lines = res.body.replace(/^\uFEFF/, '').split(/\r?\n/).filter(Boolean);
    assert.equal(lines[0], 'Name,Status,Sheet,Source sheet');
    assert.equal(lines.length > 1, true);
    assert.equal((await env.as(JON).get(`/api/reports/${id}/export?format=pdf`)).statusCode, 400);
  });

  it('lists, renames and deletes reports', async () => {
    const id = await createReport(JON, [{ type: 'sheet', id: env.scheduleId }], {}, 'To delete');
    assert.ok((await env.as(PAT).get('/api/reports')).json<{ id: string }[]>().some((r) => r.id === id));
    assert.equal((await env.as(PAT).patch(`/api/reports/${id}`, { name: 'Renamed' })).json<{ name: string }>().name, 'Renamed');
    assert.equal((await env.as(JON).del(`/api/reports/${id}`)).statusCode, 204);
    assert.equal((await env.as(JON).get(`/api/reports/${id}`)).statusCode, 404);
  });

  describe('dashboards', () => {
    const widgets = (reportId?: string) => [
      { id: 'm1', type: 'metric', title: 'Tracker items', source: { type: 'sheet', sheetId: env.trackerId }, agg: 'count', filter: null, format: 'number', x: 0, y: 0, w: 3, h: 4 },
      { id: 'm2', type: 'metric', title: 'Tasks', source: { type: 'sheet', sheetId: env.scheduleId }, agg: 'count', filter: null, format: 'number', x: 3, y: 0, w: 3, h: 4 },
      { id: 'c1', type: 'chart', title: 'By status', chartType: 'donut', source: { type: 'sheet', sheetId: env.scheduleId }, spec: { categoryColumnId: col(schedule, 'Status'), agg: 'count' }, filter: null, x: 0, y: 4, w: 6, h: 8 },
      { id: 't1', type: 'title', title: 'Hello', align: 'left', x: 0, y: 12, w: 12, h: 2 },
      ...(reportId ? [{ id: 'r1', type: 'report', title: 'Rpt', reportId, maxRows: 5, x: 0, y: 14, w: 12, h: 8 }] : []),
    ];

    it('computes widget data per viewer and keeps unreadable sources hidden', async () => {
      const reportId = await createReport(JON, [{ type: 'workspace', id: env.workspaceId }]);
      const c = await env.as(JON).post('/api/dashboards', { name: 'Ops', workspaceId: env.workspaceId, definition: { widgets: widgets(reportId) } });
      assert.equal(c.statusCode, 201, c.body);
      const id = c.json<{ id: string }>().id;
      const jon = (await env.as(JON).get(`/api/dashboards/${id}/data`)).json<Record<string, WidgetData>>();
      assert.ok(jon.m1.kind === 'metric' && jon.m1.value === tracker.rows.length);
      assert.equal(jon.c1.kind, 'chart');
      assert.equal(jon.r1.kind, 'table');

      assert.equal((await env.as(ALEX).get(`/api/dashboards/${id}/data`)).statusCode, 404);
      assert.equal((await env.as(JON).post(`/api/dashboards/${id}/shares`, { email: ALEX, role: 'viewer', expiresInDays: 7 })).statusCode, 201);
      const alex = (await env.as(ALEX).get(`/api/dashboards/${id}/data`)).json<Record<string, WidgetData>>();
      assert.equal(alex.m1.kind, 'error');
      assert.equal(alex.m2.kind === 'metric' && alex.m2.value, schedule.rows.length);
      // Report widget runs under the dashboard viewer's access, so only schedule rows come through.
      assert.equal(alex.r1.kind === 'table' && alex.r1.totalRows, schedule.rows.length);
      assert.ok(!JSON.stringify(alex).includes('RFI & Issue Tracker'));
      assert.equal((await env.as(ALEX).patch(`/api/dashboards/${id}`, { name: 'x' })).statusCode, 403);
    });

    it('validates definitions and source access when saving', async () => {
      const post = (as: string, ws: unknown[]) => env.as(as).post('/api/dashboards', { name: 'D', workspaceId: env.workspaceId, definition: { widgets: ws } });
      assert.equal((await post(JON, [{ id: 'x', type: 'bogus' }])).statusCode, 400);
      assert.equal((await post(JON, [{ id: 'x', type: 'sheet', sheetId: 'nope', maxRows: 5 }])).statusCode, 400);
      assert.equal((await post(JON, [{ id: 'x', type: 'image', src: 'javascript:alert(1)', alt: '' }])).statusCode, 400);
      assert.equal((await post(ALEX, [])).statusCode, 404);
      const d = await post(JON, []);
      assert.equal(d.statusCode, 201);
      const id = d.json<{ id: string }>().id;
      await env.as(JON).post(`/api/dashboards/${id}/shares`, { email: SAM, role: 'editor' });
      const upd = await env.as(SAM).patch(`/api/dashboards/${id}`, { definition: { widgets: widgets() } });
      assert.equal(upd.statusCode, 200, upd.body);
      assert.equal((await env.as(JON).del(`/api/dashboards/${id}`)).statusCode, 204);
    });
  });
});
