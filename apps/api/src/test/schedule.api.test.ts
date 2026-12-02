import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Row, SheetPayload } from '@gridworks/shared';
import { ALEX, CASEY, JON, SAM, PAT, setup, type TestEnv } from './helpers.js';

describe('API dependency scheduling', () => {
  let env: TestEnv;
  let sheetId: string;
  let c: Record<'task' | 'start' | 'end' | 'dur' | 'pred' | 'done', string>;
  let rows: Row[] = [];
  const url = () => `/api/sheets/${sheetId}`;
  const idOf = (name: string) => rows.find((r) => r.values[c.task] === name)!.id;
  const val = (name: string, k: keyof typeof c) => rows.find((r) => r.values[c.task] === name)?.values[c[k]] ?? null;
  const reload = async () => {
    const p = (await env.as(JON).get(url())).json<SheetPayload>();
    rows = p.rows;
    return p;
  };
  const edit = async (who: string, name: string, cells: Record<string, unknown>) => {
    const r = await env.as(who).patch(`${url()}/rows/${idOf(name)}`, { cells });
    if (r.statusCode === 200) rows = r.json().rows;
    return r;
  };
  const addRow = async (name: string, extra: Record<string, unknown> = {}, position = 'bottom', anchor?: string) => {
    const r = await env.as(JON).post(`${url()}/rows`, { position, anchorRowId: anchor ? idOf(anchor) : undefined, cells: { [c.task]: name, ...extra } });
    assert.equal(r.statusCode, 201, r.body);
    rows = r.json().rows;
  };

  before(async () => {
    env = await setup();
    const created = await env.as(JON).post(`/api/workspaces/${env.workspaceId}/sheets`, { name: 'Schedule test' });
    sheetId = created.json().id;
    let p = (await env.as(JON).get(url())).json<SheetPayload>();
    for (const r of p.rows) await env.as(JON).del(`${url()}/rows/${r.id}`);
    const mk = async (name: string, type: string) => {
      const r = await env.as(JON).post(`${url()}/columns`, { name, type });
      assert.equal(r.statusCode, 201, r.body);
      return r.json().column.id as string;
    };
    const task = p.columns.find((x) => x.isPrimary)!.id;
    c = { task, start: await mk('Begin', 'date'), end: await mk('Finish', 'date'), dur: await mk('Dur', 'text'), pred: await mk('Pred', 'text'), done: await mk('Pct', 'percent') };
    p = await reload().then(() => p);
    const s = await env.as(JON).patch(url(), {
      settings: { schedule: { enabled: true, startColumnId: c.start, endColumnId: c.end, durationColumnId: c.dur, predecessorColumnId: c.pred, percentColumnId: c.done } },
    });
    assert.equal(s.statusCode, 200, s.body);
    await addRow('A', { [c.start]: '2025-01-06', [c.dur]: '3d' });
    await addRow('B', { [c.dur]: '2d', [c.pred]: '1' });
    await addRow('C', { [c.dur]: '1d', [c.pred]: '2FS+1d' });
  });
  after(() => env.close());

  it('calculates dates from predecessors and durations', () => {
    assert.equal(val('A', 'end'), '2025-01-08');
    assert.equal(val('B', 'start'), '2025-01-09');
    assert.equal(val('B', 'end'), '2025-01-10');
    assert.equal(val('C', 'start'), '2025-01-14');
  });

  it('cascades an edit through successors and audits it', async () => {
    const r = await edit(JON, 'A', { [c.dur]: '5d' });
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(val('A', 'end'), '2025-01-10');
    assert.equal(val('B', 'start'), '2025-01-13');
    assert.equal(val('C', 'start'), '2025-01-16');
    const hist = (await env.as(JON).get(`${url()}/history?rowId=${idOf('C')}`)).json<{ via: string; columnId: string }[]>();
    assert.ok(hist.some((h) => h.via === 'schedule' && h.columnId === c.start));
  });

  it('keeps the link and re-lags when a dependent start is edited by hand', async () => {
    await edit(JON, 'B', { [c.start]: '2025-01-15' });
    assert.equal(val('B', 'start'), '2025-01-15');
    assert.equal(val('B', 'pred'), '1FS+2d');
    await edit(JON, 'A', { [c.dur]: '3d' });
    assert.equal(val('B', 'start'), '2025-01-13');
    assert.equal(val('B', 'pred'), '1FS+2d');
  });

  it('rejects invalid, self and circular predecessors', async () => {
    assert.equal((await edit(JON, 'B', { [c.pred]: 'nonsense' })).statusCode, 400);
    assert.equal((await edit(JON, 'B', { [c.pred]: '2' })).statusCode, 400);
    const cyc = await edit(JON, 'A', { [c.pred]: '3' });
    assert.equal(cyc.statusCode, 400);
    assert.match(cyc.json().message ?? cyc.body, /circular/i);
    await reload();
    assert.equal(val('A', 'pred'), null);
  });

  it('rolls parents up from children', async () => {
    await addRow('Phase', {}, 'bottom');
    await addRow('K1', { [c.start]: '2025-02-03', [c.dur]: '2d', [c.done]: 1 }, 'child', 'Phase');
    await addRow('K2', { [c.dur]: '3d', [c.pred]: '5', [c.done]: 0 }, 'child', 'Phase');
    assert.equal(val('Phase', 'start'), '2025-02-03');
    assert.equal(val('Phase', 'end'), '2025-02-07');
    assert.equal(val('Phase', 'dur'), '5d');
    assert.equal(val('Phase', 'done'), 0.4);
  });

  it('renumbers predecessor text when rows move or are deleted', async () => {
    await addRow('Top', {}, 'top');
    assert.equal(val('B', 'pred'), '2FS+2d');
    const del = await env.as(JON).del(`${url()}/rows/${idOf('Top')}`);
    assert.equal(del.statusCode, 200);
    await reload();
    assert.equal(val('B', 'pred'), '1FS+2d');
    await addRow('Extra', { [c.dur]: '1d', [c.pred]: '2' });
    await env.as(JON).del(`${url()}/rows/${idOf('B')}`);
    await reload();
    assert.equal(val('C', 'pred'), null);
    assert.equal(val('Extra', 'pred'), null);
  });

  it('applies bulk edits and cascades once', async () => {
    const r = await env.as(JON).post(`${url()}/cells/bulk`, { updates: [{ rowId: idOf('A'), cells: { [c.start]: '2025-03-03' } }] });
    assert.equal(r.statusCode, 200, r.body);
    await reload();
    assert.equal(val('A', 'start'), '2025-03-03');
    assert.equal(val('A', 'end'), '2025-03-05');
  });

  it('enforces permissions', async () => {
    await env.as(JON).post(`${url()}/shares`, { email: ALEX, role: 'editor' });
    await env.as(JON).post(`${url()}/shares`, { email: CASEY, role: 'viewer' });
    assert.equal((await edit(CASEY, 'A', { [c.dur]: '9d' })).statusCode, 403);
    assert.equal((await env.as(ALEX).patch(url(), { settings: { schedule: { enabled: false } } })).statusCode, 403);
    assert.equal((await env.as(SAM).patch(url(), { settings: { schedule: { enabled: false } } })).statusCode, 403);
  });

  it('validates schedule settings', async () => {
    const bad = await env.as(JON).patch(url(), { settings: { schedule: { enabled: true, startColumnId: c.task, endColumnId: c.end, durationColumnId: c.dur, predecessorColumnId: c.pred } } });
    assert.equal(bad.statusCode, 400);
    const col = await env.as(JON).del(`${url()}/columns/${c.pred}`);
    assert.equal(col.statusCode, 400);
  });

  it('refuses cascades into locked rows unless admin', async () => {
    await addRow('L1', { [c.start]: '2025-05-05', [c.dur]: '1d' });
    await addRow('L2', { [c.dur]: '1d', [c.pred]: String(rows.length) });
    await env.ctx.db.query('UPDATE sheet_rows SET locked = TRUE WHERE id = $1', [idOf('L2')]);
    const blocked = await edit(SAM, 'L1', { [c.start]: '2025-05-12' });
    assert.equal(blocked.statusCode, 403, blocked.body);
    await reload();
    assert.equal(val('L1', 'start'), '2025-05-05');
    assert.equal((await edit(PAT, 'L1', { [c.start]: '2025-05-12' })).statusCode, 200);
    assert.equal(val('L2', 'start'), '2025-05-13');
  });

  it('does not touch unrelated rows when a leaf without dependents changes', async () => {
    await addRow('Solo', { [c.start]: '2025-06-02', [c.dur]: '1d' });
    const before = (await env.as(JON).get(`${url()}/history?limit=1000`)).json<unknown[]>().length;
    await edit(JON, 'Solo', { [c.dur]: '2d' });
    const after = (await env.as(JON).get(`${url()}/history?limit=1000`)).json<{ rowId: string }[]>();
    assert.equal(after.length - before, 2); // duration edit + derived end date
    assert.equal(val('Solo', 'end'), '2025-06-03');
  });

  it('cascades through a long chain in one bounded transaction', async () => {
    const n = 1200;
    const newRows = Array.from({ length: n }, (_, i) => ({ cells: { [c.task]: `chain${i}`, [c.dur]: '1d', ...(i ? { [c.pred]: String(rows.length + i) } : { [c.start]: '2026-01-05' }) } }));
    await reload();
    const base = rows.length;
    const nr = newRows.map((r, i) => (i ? { cells: { ...r.cells, [c.pred]: String(base + i) } } : r));
    const t = Date.now();
    const ins = await env.as(JON).post(`${url()}/cells/bulk`, { newRows: nr });
    assert.equal(ins.statusCode, 200, ins.body);
    rows = ins.json().rows;
    const last = val(`chain${n - 1}`, 'start') as string;
    assert.ok(last > '2026-01-05');
    const r = await edit(JON, 'chain0', { [c.start]: '2026-02-02' });
    assert.equal(r.statusCode, 200, r.body);
    assert.ok((val(`chain${n - 1}`, 'start') as string) > last);
    assert.ok(Date.now() - t < 60_000);
  });

  it('turning the schedule off stops calculation', async () => {
    const off = await env.as(JON).patch(url(), { settings: { schedule: { enabled: false, startColumnId: c.start, endColumnId: c.end, durationColumnId: c.dur, predecessorColumnId: c.pred } } });
    assert.equal(off.statusCode, 200, off.body);
    await edit(JON, 'Solo', { [c.dur]: '5d' });
    assert.equal(val('Solo', 'end'), '2025-06-03');
  });

  it('derives a missing end date when dependencies are turned on', async () => {
    await addRow('Legacy', { [c.start]: '2025-07-07', [c.dur]: '3d' });
    assert.equal(val('Legacy', 'end'), null);
    const on = await env.as(JON).patch(url(), { settings: { schedule: { enabled: true, startColumnId: c.start, endColumnId: c.end, durationColumnId: c.dur, predecessorColumnId: c.pred } } });
    assert.equal(on.statusCode, 200, on.body);
    await reload();
    assert.equal(val('Legacy', 'end'), '2025-07-09');
  });
});
