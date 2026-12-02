import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Row, SheetPayload } from '@gridworks/shared';
import { ALEX, JON, col, outline, rowNamed, setup, type TestEnv } from './helpers.js';

describe('API hierarchy operations and formulas', () => {
  let env: TestEnv;
  let sheetId: string;
  let primary: string;
  const url = () => `/api/sheets/${sheetId}`;
  let rows: Row[] = [];
  const idOf = (name: string) => rows.find((r) => r.values[primary] === name)!.id;
  const view = () => outline({ rows }, primary);

  before(async () => {
    env = await setup();
    const created = await env.as(JON).post(`/api/workspaces/${env.workspaceId}/sheets`, { name: 'Tree test' });
    assert.equal(created.statusCode, 201);
    sheetId = created.json().id;
    const p = (await env.as(JON).get(url())).json<SheetPayload>();
    primary = p.columns.find((c) => c.isPrimary)!.id;
    // Remove the 5 blank starter rows.
    for (const r of p.rows) await env.as(JON).del(`${url()}/rows/${r.id}`);
  });
  after(() => env.close());

  const add = async (name: string, position: string, anchor?: string) => {
    const r = await env.as(JON).post(`${url()}/rows`, { position, anchorRowId: anchor ? idOf(anchor) : undefined, cells: { [primary]: name } });
    assert.equal(r.statusCode, 201, r.body);
    rows = r.json().rows;
  };
  const op = async (name: string, action: string, payload?: unknown) => {
    const r = await env.as(JON).post(`${url()}/rows/${idOf(name)}/${action}`, payload ?? {});
    if (r.statusCode === 200) rows = r.json().rows;
    return r;
  };

  it('adds rows at bottom/top/above/below/child', async () => {
    await add('A', 'bottom');
    await add('C', 'bottom');
    await add('B', 'below', 'A');
    await add('Top', 'top');
    await add('A1', 'child', 'A');
    await add('A0', 'above', 'A1');
    assert.deepEqual(view(), ['Top', 'A', '.A0', '.A1', 'B', 'C']);
  });

  it('indent preserves visual order and derives depth', async () => {
    await op('B', 'indent');
    assert.deepEqual(view(), ['Top', 'A', '.A0', '.A1', '.B', 'C']);
    await op('B', 'indent');
    assert.deepEqual(view(), ['Top', 'A', '.A0', '.A1', '..B', 'C']);
    assert.equal(rows.find((r) => r.values[primary] === 'B')!.depth, 2);
  });

  it('indenting a first child is rejected with 400', async () => {
    const r = await op('A0', 'indent');
    assert.equal(r.statusCode, 400);
    assert.match(r.json().error, /Cannot indent/);
  });

  it('outdent adopts following siblings, preserving order', async () => {
    await op('A0', 'outdent');
    assert.deepEqual(view(), ['Top', 'A', 'A0', '.A1', '..B', 'C']);
    await op('A0', 'indent');
    assert.deepEqual(view(), ['Top', 'A', '.A0', '..A1', '...B', 'C']);
  });

  it('outdent at the top level is rejected', async () => {
    assert.equal((await op('Top', 'outdent')).statusCode, 400);
  });

  it('move up / down moves the subtree among siblings', async () => {
    await op('A', 'move-up');
    assert.deepEqual(view(), ['A', '.A0', '..A1', '...B', 'Top', 'C']);
    await op('A', 'move-down');
    await op('A', 'move-down');
    assert.deepEqual(view(), ['Top', 'C', 'A', '.A0', '..A1', '...B']);
    await op('A', 'move', { parentId: null, index: 1 });
    assert.deepEqual(view(), ['Top', 'A', '.A0', '..A1', '...B', 'C']);
  });

  it('cannot move a row under its own descendant', async () => {
    const r = await env.as(JON).post(`${url()}/rows/${idOf('A')}/move`, { parentId: idOf('B'), index: 0 });
    assert.equal(r.statusCode, 400);
  });

  it('deleting a parent deletes its subtree', async () => {
    const r = await env.as(JON).del(`${url()}/rows/${idOf('A0')}`);
    rows = r.json().rows;
    assert.deepEqual(view(), ['Top', 'A', 'C']);
  });

  it('viewers cannot change hierarchy (403)', async () => {
    await env.as(JON).post(`${url()}/shares`, { email: 'viewer@hdrinc.com', role: 'viewer' });
    const r = await env.as('viewer@hdrinc.com').post(`${url()}/rows/${idOf('C')}/indent`, {});
    assert.equal(r.statusCode, 403);
  });

  it('formula columns recompute rollups after edits', async () => {
    // Add numeric + formula columns.
    let r = await env.as(JON).post(`${url()}/columns`, { name: 'Cost', type: 'number' });
    assert.equal(r.statusCode, 201, r.body);
    r = await env.as(JON).post(`${url()}/columns`, { name: 'Qty', type: 'number' });
    r = await env.as(JON).post(`${url()}/columns`, { name: 'Total', type: 'formula', formula: 'IF(COUNT(CHILDREN()) > 0, SUM(CHILDREN()), [Cost] * [Qty])' });
    assert.equal(r.statusCode, 201, r.body);
    const p = r.json<SheetPayload>();
    const cost = col(p, 'Cost');
    const qty = col(p, 'Qty');
    const total = col(p, 'Total');
    rows = p.rows;
    await add('C1', 'child', 'C');
    await add('C2', 'child', 'C');
    await env.as(JON).patch(`${url()}/rows/${idOf('C1')}`, { cells: { [cost]: 10, [qty]: 3 } });
    const res = await env.as(JON).patch(`${url()}/rows/${idOf('C2')}`, { cells: { [cost]: '2.5', [qty]: 4 } });
    rows = res.json().rows;
    assert.equal(rows.find((x) => x.id === idOf('C1'))!.values[total], 30);
    assert.equal(rows.find((x) => x.id === idOf('C'))!.values[total], 40);
    // Edit a child and the parent rollup changes.
    rows = (await env.as(JON).patch(`${url()}/rows/${idOf('C1')}`, { cells: { [qty]: 1 } })).json().rows;
    assert.equal(rows.find((x) => x.id === idOf('C'))!.values[total], 20);
    // Cell-level rollup formula in a number column
    rows = (await env.as(JON).patch(`${url()}/rows/${idOf('C')}`, { cells: { [cost]: '=MAX(CHILDREN())' } })).json().rows;
    assert.equal(rows.find((x) => x.id === idOf('C'))!.values[cost], 10);
  });

  it('formula columns cannot be edited directly; invalid formulas are rejected', async () => {
    const p = (await env.as(JON).get(url())).json<SheetPayload>();
    const r = await env.as(JON).patch(`${url()}/rows/${idOf('C')}`, { cells: { [col(p, 'Total')]: 5 } });
    assert.equal(r.statusCode, 400);
    const bad = await env.as(JON).post(`${url()}/columns`, { name: 'Bad', type: 'formula', formula: '[Nope] * 2' });
    assert.equal(bad.statusCode, 400);
    assert.match(bad.json().error, /Unknown column/);
    const badCell = await env.as(JON).patch(`${url()}/rows/${idOf('C')}`, { cells: { [col(p, 'Cost')]: '=SUM(' } });
    assert.equal(badCell.statusCode, 400);
  });

  it('circular references produce #CIRCULAR instead of an error', async () => {
    const p = (await env.as(JON).get(url())).json<SheetPayload>();
    rows = (await env.as(JON).patch(`${url()}/rows/${idOf('C1')}`, { cells: { [col(p, 'Cost')]: '=[Total] + 1' } })).json().rows;
    const c1 = rows.find((x) => x.id === idOf('C1'))!;
    assert.equal(c1.values[col(p, 'Cost')], '#CIRCULAR');
    assert.equal(c1.values[col(p, 'Total')], '#CIRCULAR');
    const ok = await env.as(JON).get(url());
    assert.equal(ok.statusCode, 200);
  });

  it('renaming a column rewrites formulas that reference it', async () => {
    let p = (await env.as(JON).get(url())).json<SheetPayload>();
    const r = await env.as(JON).patch(`${url()}/columns/${col(p, 'Qty')}`, { name: 'Quantity' });
    assert.equal(r.statusCode, 200, r.body);
    p = (await env.as(JON).get(url())).json<SheetPayload>();
    assert.equal(p.columns.find((c) => c.name === 'Total')!.formula, 'IF(COUNT(CHILDREN()) > 0, SUM(CHILDREN()), [Cost] * [Quantity])');
    assert.equal(rowNamed(p, 'C2').values[col(p, 'Total')], 10);
  });

  it('columns: add with dropdown, reorder, delete; primary column is protected', async () => {
    let p = (await env.as(JON).get(url())).json<SheetPayload>();
    const add = await env.as(JON).post(`${url()}/columns`, { name: 'Phase', type: 'dropdown', options: { choices: ['A', 'B'] } });
    assert.equal(add.statusCode, 201);
    const dup = await env.as(JON).post(`${url()}/columns`, { name: 'phase', type: 'text' });
    assert.equal(dup.statusCode, 409);
    p = (await env.as(JON).get(url())).json<SheetPayload>();
    const bad = await env.as(JON).patch(`${url()}/rows/${idOf('C')}`, { cells: { [col(p, 'Phase')]: 'Z' } });
    assert.equal(bad.statusCode, 400);
    const ids = p.columns.map((c) => c.id).reverse();
    const re = await env.as(JON).post(`${url()}/columns/reorder`, { columnIds: ids });
    assert.deepEqual(re.json().columns.map((c: { id: string }) => c.id), ids);
    assert.equal((await env.as(JON).del(`${url()}/columns/${primary}`)).statusCode, 400);
    assert.equal((await env.as(JON).del(`${url()}/columns/${col(p, 'Phase')}`)).statusCode, 200);
    assert.equal((await env.as(ALEX).post(`${url()}/columns/reorder`, { columnIds: ids })).statusCode, 404);
  });

  it('seeded schedule computes 3-level rollups (SUM, MIN, MAX, CALCPERCENT)', async () => {
    const p = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json<SheetPayload>();
    const phase1 = rowNamed(p, 'Phase 1 – Pre-Design');
    const site = rowNamed(p, 'Site assessment');
    assert.equal(phase1.depth, 0);
    assert.equal(site.depth, 1);
    assert.equal(rowNamed(p, 'Geotechnical investigation').depth, 2);
    assert.equal(site.values[col(p, 'Start')], '2026-01-12');
    assert.equal(site.values[col(p, 'End')], '2026-02-13');
    assert.equal(site.values[col(p, 'Total Cost')], 120 * 40 + 8500 + 95 * 60);
    assert.equal(phase1.values[col(p, 'Total Cost')], 1500 + 120 * 40 + 8500 + 95 * 60 + 140 * 36);
    const pct = site.values[col(p, '% Complete')] as number;
    assert.ok(pct > 0.5 && pct < 1, `weighted pct ${pct}`);
    assert.equal(phase1.values[col(p, 'Start')], '2026-01-05');
  });
});
