import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AuditEntry, AutomationDefinition, AutomationRule, AutomationRun, ConditionGroup, Row, SheetPayload } from '@gridworks/shared';
import { ALEX, CASEY, JON, PAT, SAM, col, setup, type TestEnv } from './helpers.js';

const none: ConditionGroup = { match: 'all', conditions: [] };

describe('API bulk cell edits', () => {
  let env: TestEnv;
  let sheet: SheetPayload;
  let c: Record<'issue' | 'status' | 'priority' | 'resolved', string>;
  const url = () => `/api/sheets/${env.trackerId}`;
  const load = async () => (await env.as(JON).get(url())).json<SheetPayload>();
  const bulk = (who: string | null, payload: unknown) => env.as(who).post(`${url()}/cells/bulk`, payload);

  before(async () => {
    env = await setup();
    sheet = await load();
    c = { issue: col(sheet, 'Issue'), status: col(sheet, 'Status'), priority: col(sheet, 'Priority'), resolved: col(sheet, 'Resolved') };
  });
  after(() => env.close());

  it('updates many rows in one call, normalises values and audits each changed cell', async () => {
    const [a, b] = sheet.rows;
    const res = await bulk(SAM, { updates: [{ rowId: a.id, cells: { [c.issue]: 'Bulk A', [c.status]: 'open' } }, { rowId: b.id, cells: { [c.issue]: 'Bulk B' } }] });
    assert.equal(res.statusCode, 200, res.body);
    const out = res.json<{ rows: Row[]; changedCells: number }>();
    assert.equal(out.changedCells, 3 - (a.cells[c.status] === 'Open' ? 1 : 0));
    assert.equal(out.rows.find((r) => r.id === a.id)!.values[c.issue], 'Bulk A');
    const hist = (await env.as(JON).get(`${url()}/history?rowId=${b.id}&columnId=${c.issue}`)).json<AuditEntry[]>();
    assert.equal(hist[0].newValue, 'Bulk B');
    assert.equal(hist[0].userEmail, SAM);
    assert.equal(hist[0].action, 'cell.update');
    const again = await bulk(SAM, { updates: [{ rowId: b.id, cells: { [c.issue]: 'Bulk B' } }] });
    assert.equal(again.json<{ changedCells: number }>().changedCells, 0);
  });

  it('is atomic: one invalid cell rolls back every other change and its audit entries', async () => {
    const [a, b] = (await load()).rows;
    const auditBefore = (await env.as(JON).get(`${url()}/history?limit=500`)).json<AuditEntry[]>().length;
    const res = await bulk(SAM, { updates: [{ rowId: a.id, cells: { [c.issue]: 'Should not stick' } }, { rowId: b.id, cells: { [c.status]: 'not-an-option' } }] });
    assert.equal(res.statusCode, 400);
    const after = await load();
    assert.notEqual(after.rows.find((r) => r.id === a.id)!.values[c.issue], 'Should not stick');
    assert.equal((await env.as(JON).get(`${url()}/history?limit=500`)).json<AuditEntry[]>().length, auditBefore);
    const missing = await bulk(SAM, { updates: [{ rowId: a.id, cells: { [c.issue]: 'Nope' } }, { rowId: 'ghost', cells: { [c.issue]: 'x' } }] });
    assert.equal(missing.statusCode, 404);
    assert.notEqual((await load()).rows.find((r) => r.id === a.id)!.values[c.issue], 'Nope');
  });

  it('refuses formula columns, unknown columns and malformed bodies', async () => {
    const id = sheet.rows[0].id;
    const sched = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json<SheetPayload>();
    const formulaCol = sched.columns.find((x) => x.type === 'formula')!;
    assert.equal((await env.as(SAM).post(`/api/sheets/${env.scheduleId}/cells/bulk`, { updates: [{ rowId: sched.rows[0].id, cells: { [formulaCol.id]: 1 } }] })).statusCode, 400);
    assert.equal((await bulk(SAM, { updates: [{ rowId: id, cells: { nope: 1 } }] })).statusCode, 400);
    assert.equal((await bulk(SAM, { updates: 'x' })).statusCode, 400);
    assert.equal((await bulk(SAM, { updates: [{ rowId: id }] })).statusCode, 400);
  });

  it('enforces permissions: viewers and commenters cannot edit, new rows need editor', async () => {
    const id = sheet.rows[0].id;
    const sched = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json<SheetPayload>();
    const viewerPayload = { updates: [{ rowId: sched.rows[0].id, cells: { [sched.columns[0].id]: 'Viewer edit' } }] };
    assert.equal((await env.as(CASEY).post(`/api/sheets/${env.scheduleId}/cells/bulk`, viewerPayload)).statusCode, 403);
    assert.equal((await bulk(null, viewerPayload)).statusCode, 401);
    assert.equal((await bulk(CASEY, viewerPayload)).statusCode, 404, 'no access to the tracker at all');
    assert.equal((await env.as(ALEX).post(`/api/sheets/${env.scheduleId}/cells/bulk`, { newRows: [{ cells: { [sched.columns[0].id]: 'External row' } }] })).statusCode, 200, 'external editors may add rows');
    assert.equal((await bulk(SAM, { newRows: [{ cells: { [c.issue]: 'Editor row' } }] })).statusCode, 200);
  });

  it('refuses the whole request when any row is locked, unless the caller is an admin', async () => {
    const rows = (await load()).rows;
    const [free, locked] = [rows[0], rows[1]];
    await env.ctx.db.query('UPDATE sheet_rows SET locked = true WHERE id = $1', [locked.id]);
    const payload = { updates: [{ rowId: free.id, cells: { [c.issue]: 'Free edit' } }, { rowId: locked.id, cells: { [c.issue]: 'Locked edit' } }] };
    const denied = await bulk(SAM, payload);
    assert.equal(denied.statusCode, 403);
    const state = await load();
    assert.notEqual(state.rows.find((r) => r.id === free.id)!.values[c.issue], 'Free edit', 'atomic');
    assert.equal((await bulk(PAT, payload)).statusCode, 200);
    assert.equal((await load()).rows.find((r) => r.id === locked.id)!.values[c.issue], 'Locked edit');
    await env.ctx.db.query('UPDATE sheet_rows SET locked = false WHERE id = $1', [locked.id]);
  });

  it('appends new rows with anchors, including anchors inside the batch, and audits them', async () => {
    const before = await load();
    const last = before.rows[before.rows.length - 1];
    const res = await bulk(SAM, {
      newRows: [
        { cells: { [c.issue]: 'N1' }, position: 'bottom' },
        { cells: { [c.issue]: 'N2' }, position: 'child', anchorIndex: 0 },
        { cells: { [c.issue]: 'N3' }, position: 'above', anchorRowId: last.id },
      ],
    });
    assert.equal(res.statusCode, 200, res.body);
    const out = res.json<{ rows: Row[]; createdRowIds: string[] }>();
    assert.equal(out.createdRowIds.length, 3);
    const names = out.rows.map((r) => `${'.'.repeat(r.depth)}${r.values[c.issue] ?? ''}`);
    const n1 = names.indexOf('N1');
    assert.ok(n1 >= 0);
    assert.equal(names[n1 + 1], '.N2', 'child anchored to an earlier row of the same batch');
    assert.equal(out.rows[names.indexOf('N3') + 1].id, last.id, 'above an existing row');
    const hist = (await env.as(JON).get(`${url()}/history?rowId=${out.createdRowIds[0]}`)).json<AuditEntry[]>();
    assert.ok(hist.some((h) => h.action === 'row.create'));
    assert.equal((await bulk(SAM, { newRows: [{ cells: {}, position: 'child', anchorIndex: 0 }] })).statusCode, 400, 'forward reference');
  });

  it('triggers automations and recomputes formulas like single edits', async () => {
    const def: AutomationDefinition = {
      trigger: { type: 'row_changed', when: { match: 'all', conditions: [{ columnId: c.status, op: 'changes_to', value: 'Resolved' }] } },
      conditions: none,
      actions: [{ type: 'set_cell', columnId: c.resolved, value: true }],
    };
    const rule = (await env.as(SAM).post(`${url()}/automations`, { name: 'bulk-rule', enabled: true, definition: def })).json<AutomationRule>();
    const added = (await bulk(SAM, { newRows: [{ cells: { [c.issue]: 'Auto' } }] })).json<{ createdRowIds: string[] }>().createdRowIds[0];
    const res = await bulk(SAM, { updates: [{ rowId: added, cells: { [c.status]: 'Resolved' } }] });
    assert.equal(res.json<{ rows: Row[] }>().rows.find((r) => r.id === added)!.cells[c.resolved], true, 'automation ran before the response');
    const runs = (await env.as(SAM).get(`${url()}/automations/${rule.id}/runs`)).json<AutomationRun[]>();
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'success');

    const sched = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json<SheetPayload>();
    const pct = col(sched, '% Complete');
    const row = sched.rows.find((r) => r.values[sched.columns.find((x) => x.isPrimary)!.id] === 'MEP narratives')!;
    const out = (await env.as(SAM).post(`/api/sheets/${env.scheduleId}/cells/bulk`, { updates: [{ rowId: row.id, cells: { [pct]: '60%' } }] })).json<{ rows: Row[] }>();
    assert.equal(out.rows.find((r) => r.id === row.id)!.values[pct], 0.6);
  });
});

describe('API bulk row delete and sheet view settings', () => {
  let env: TestEnv;
  before(async () => {
    env = await setup();
  });
  after(() => env.close());

  it('deletes several rows with their children atomically and respects locks', async () => {
    const url = `/api/sheets/${env.scheduleId}`;
    const sheet = (await env.as(JON).get(url)).json<SheetPayload>();
    const parent = sheet.rows.find((r) => sheet.rows.some((x) => x.parentId === r.id))!;
    const family = new Set([parent.id, ...sheet.rows.filter((r) => r.parentId === parent.id).map((r) => r.id)]);
    const other = sheet.rows.find((r) => !family.has(r.id) && r.parentId === null)!;
    const target = sheet.rows.find((r) => r.parentId === parent.id)!;
    await env.ctx.db.query('UPDATE sheet_rows SET locked = true WHERE id = $1', [target.id]);
    assert.equal((await env.as(SAM).post(`${url}/rows/delete`, { rowIds: [other.id, parent.id] })).statusCode, 403);
    assert.equal((await env.as(JON).get(url)).json<SheetPayload>().rows.length, sheet.rows.length, 'nothing deleted');
    const ok = await env.as(PAT).post(`${url}/rows/delete`, { rowIds: [other.id, parent.id] });
    assert.equal(ok.statusCode, 200, ok.body);
    const left = ok.json<{ rows: Row[] }>().rows;
    const doomed = new Set([...family, other.id]);
    for (const r of sheet.rows) if (r.parentId && doomed.has(r.parentId)) doomed.add(r.id);
    assert.equal(left.length, sheet.rows.length - doomed.size);
    assert.equal((await env.as(PAT).post(`${url}/rows/delete`, { rowIds: [] })).statusCode, 400);
    assert.equal((await env.as(PAT).post(`${url}/rows/delete`, { rowIds: ['ghost'] })).statusCode, 404);
    const audit = (await env.as(JON).get(`${url}/history?limit=200`)).json<AuditEntry[]>();
    assert.ok(audit.filter((a) => a.action === 'row.delete').length >= family.size + 1);
  });

  it('validates and persists frozen/hidden column settings', async () => {
    const url = `/api/sheets/${env.scheduleId}`;
    const sheet = (await env.as(JON).get(url)).json<SheetPayload>();
    const hidden = [sheet.columns[1].id];
    assert.equal((await env.as(SAM).patch(url, { settings: { frozenColumns: 2, hiddenColumns: hidden } })).statusCode, 200);
    assert.equal((await env.as(SAM).patch(url, { settings: { frozenColumns: -3 } })).statusCode, 400);
    assert.equal((await env.as(SAM).patch(url, { settings: { hiddenColumns: 'x' } })).statusCode, 400);
    assert.equal((await env.as(CASEY).patch(url, { settings: { frozenColumns: 1 } })).statusCode, 403);
    const after = (await env.as(JON).get(url)).json<SheetPayload>();
    assert.equal(after.sheet.settings.frozenColumns, 2);
    assert.deepEqual(after.sheet.settings.hiddenColumns, hidden);
  });
});
