import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Column, SheetPayload } from '@gridworks/shared';
import { xsheetEvents, type DependentsChanged } from '../services/xrefs.js';
import { ALEX, CASEY, JON, PAT, SAM, setup, type TestEnv } from './helpers.js';

describe('cross-sheet references (API)', () => {
  let env: TestEnv;
  before(async () => {
    env = await setup();
  });
  after(() => env.close());

  const sheet = async (id: string, as = JON) => (await env.as(as).get(`/api/sheets/${id}`)).json<SheetPayload>();

  /** A new sheet in the demo workspace with a Key, Amount and Group column filled from `data`. */
  async function makeSheet(name: string, data: [string, number, string][], workspaceId = env.workspaceId) {
    const created = (await env.as(JON).post(`/api/workspaces/${workspaceId}/sheets`, { name })).json<{ id: string }>();
    let p = await sheet(created.id);
    const primary = p.columns.find((c) => c.isPrimary)!;
    const amount = (await env.as(JON).post(`/api/sheets/${created.id}/columns`, { name: 'Amount', type: 'number' })).json<{ column: Column }>().column;
    const group = (await env.as(JON).post(`/api/sheets/${created.id}/columns`, { name: 'Group', type: 'text' })).json<{ column: Column }>().column;
    p = await sheet(created.id);
    for (let i = 0; i < data.length; i++) {
      const row = p.rows[i] ?? (await env.as(JON).post(`/api/sheets/${created.id}/rows`, { position: 'bottom' })).json<{ row: { id: string } }>().row;
      const r = await env.as(JON).patch(`/api/sheets/${created.id}/rows/${row.id}`, { cells: { [primary.id]: data[i][0], [amount.id]: data[i][1], [group.id]: data[i][2] } });
      assert.equal(r.statusCode, 200, r.body);
    }
    p = await sheet(created.id);
    return { id: created.id, primary: primary.id, amount: amount.id, group: group.id, rows: p.rows.filter((r) => r.values[primary.id] !== null && r.values[primary.id] !== undefined && r.values[primary.id] !== '') };
  }

  const addRef = (dest: string, name: string, source: string, columnIds: string[], as = JON) =>
    env.as(as).post(`/api/sheets/${dest}/xrefs`, { name, sourceSheetId: source, columnIds });
  const addFormulaCol = async (dest: string, name: string, formula: string, as = JON) =>
    env.as(as).post(`/api/sheets/${dest}/columns`, { name, type: 'formula', formula });
  const valueOf = async (id: string, columnName: string, rowIndex = 0) => {
    const p = await sheet(id);
    const c = p.columns.find((x) => x.name === columnName)!;
    return p.rows[rowIndex].values[c.id];
  };

  it('computes {refs} from another sheet and recomputes when the source changes', async () => {
    const src = await makeSheet('Budget Source', [['A-1', 10, 'x'], ['A-2', 20, 'y'], ['A-3', 30, 'x']]);
    const dest = await makeSheet('Budget Dest', [['A-2', 0, '']]);
    const ref = await addRef(dest.id, 'Budget Amounts', src.id, [src.amount]);
    assert.equal(ref.statusCode, 201, ref.body);
    assert.ok((await addRef(dest.id, 'Budget Keys', src.id, [src.primary])).statusCode === 201);
    const f = await addFormulaCol(dest.id, 'Total', 'SUM({Budget Amounts})');
    assert.equal(f.statusCode, 201, f.body);
    const g = await addFormulaCol(dest.id, 'Looked Up', 'INDEX({Budget Amounts}, MATCH([Nonexistent]@row, {Budget Keys}, 0))');
    assert.equal(g.statusCode, 400, 'unknown column is rejected');
    assert.equal(await valueOf(dest.id, 'Total'), 60);

    const row = src.rows[0];
    await env.as(JON).patch(`/api/sheets/${src.id}/rows/${row.id}`, { cells: { [src.amount]: 110 } });
    assert.equal(await valueOf(dest.id, 'Total'), 160);
  });

  it('looks up a value by key with INDEX/COLLECT', async () => {
    const src = await makeSheet('Lookup Source', [['K1', 5, 'g'], ['K2', 7, 'g']]);
    const dest = await makeSheet('Lookup Dest', [['K2', 0, ''], ['K9', 0, '']]);
    const dp = await sheet(dest.id);
    await addRef(dest.id, 'Src Key', src.id, [src.primary]);
    await addRef(dest.id, 'Src Amount', src.id, [src.amount]);
    const name = dp.columns.find((c) => c.isPrimary)!.name;
    const r = await addFormulaCol(dest.id, 'Found', `IFERROR(INDEX(COLLECT({Src Amount}, {Src Key}, [${name}]@row), 1), "none")`);
    assert.equal(r.statusCode, 201, r.body);
    assert.equal(await valueOf(dest.id, 'Found', 0), 7);
    assert.equal(await valueOf(dest.id, 'Found', 1), 'none');
  });

  it('requires column-edit rights on the destination and view access on the source', async () => {
    const src = await makeSheet('Perm Source', [['a', 1, 'x']]);
    const dest = await makeSheet('Perm Dest', [['a', 1, 'x']]);
    // External editors cannot change columns; viewers cannot either.
    await env.as(JON).post(`/api/sheets/${dest.id}/shares`, { email: ALEX, role: 'editor' });
    await env.as(JON).post(`/api/sheets/${dest.id}/shares`, { email: CASEY, role: 'viewer' });
    assert.equal((await addRef(dest.id, 'R', src.id, [src.amount], ALEX)).statusCode, 403);
    assert.equal((await addRef(dest.id, 'R', src.id, [src.amount], CASEY)).statusCode, 403);
    // A private source in another workspace is invisible to a user who is admin of the destination only.
    const ws = (await env.as(JON).post('/api/workspaces', { name: 'Private WS' })).json<{ id: string }>();
    const secret = await makeSheet('Secret Source', [['s', 99, 'z']], ws.id);
    await env.as(JON).post(`/api/sheets/${dest.id}/shares`, { email: SAM, role: 'admin' });
    const denied = await addRef(dest.id, 'Secret', secret.id, [secret.amount], SAM);
    assert.equal(denied.statusCode, 404);
    assert.equal((await env.as(SAM).get(`/api/xref/sheets/${secret.id}/columns`)).statusCode, 404);
    const listed = (await env.as(SAM).get('/api/xref/sheets?q=secret source')).json<{ sheets: unknown[] }>();
    assert.equal(listed.sheets.length, 0);
    assert.equal((await addRef(dest.id, 'Secret', secret.id, [secret.amount], JON)).statusCode, 201);
  });

  it('shows formula results to viewers without exposing the source sheet', async () => {
    const ws = (await env.as(JON).post('/api/workspaces', { name: 'Hidden WS' })).json<{ id: string }>();
    const hidden = await makeSheet('Hidden Salaries', [['p', 123, 'q']], ws.id);
    const dest = await makeSheet('Public Rollup', [['r', 0, '']]);
    await addRef(dest.id, 'Hidden Amounts', hidden.id, [hidden.amount]);
    await addFormulaCol(dest.id, 'Hidden Total', 'SUM({Hidden Amounts})');
    await env.as(JON).post(`/api/sheets/${dest.id}/shares`, { email: CASEY, role: 'viewer' });
    assert.equal(await valueOf(dest.id, 'Hidden Total'), 123);
    const casey = await sheet(dest.id, CASEY);
    const total = casey.columns.find((c) => c.name === 'Hidden Total')!;
    assert.equal(casey.rows[0].values[total.id], 123);
    assert.equal((await env.as(CASEY).get(`/api/sheets/${hidden.id}`)).statusCode, 404);
    const refs = (await env.as(CASEY).get(`/api/sheets/${dest.id}/xrefs`)).json<{ xrefs: { sourceSheetName: string | null; sourceColumnNames: string[] }[] }>();
    assert.equal(refs.xrefs[0].sourceSheetName, null);
    assert.deepEqual(refs.xrefs[0].sourceColumnNames, []);
    const graph = (await env.as(CASEY).get(`/api/sheets/${hidden.id}/xref-graph`));
    assert.equal(graph.statusCode, 404);
  });

  it('rejects bad references and duplicate names', async () => {
    const src = await makeSheet('Bad Source', [['a', 1, 'x']]);
    const dest = await makeSheet('Bad Dest', [['a', 1, 'x']]);
    assert.equal((await addRef(dest.id, 'Self', dest.id, [dest.amount])).statusCode, 400);
    assert.equal((await addRef(dest.id, 'Cols', src.id, ['nope'])).statusCode, 400);
    assert.equal((await addRef(dest.id, 'Cols', src.id, [])).statusCode, 400);
    assert.equal((await addRef(dest.id, 'Br{ace}', src.id, [src.amount])).statusCode, 400);
    assert.equal((await addRef(dest.id, 'Ok', 'ghost', [src.amount])).statusCode, 404);
    assert.equal((await addRef(dest.id, 'Ok', src.id, [src.amount])).statusCode, 201);
    assert.equal((await addRef(dest.id, 'ok', src.id, [src.amount])).statusCode, 409);
    const unknown = await addFormulaCol(dest.id, 'Nope', 'SUM({Missing})');
    assert.equal(unknown.statusCode, 400);
    assert.match(unknown.json().error, /Unknown cross-sheet reference/);
  });

  it('surfaces #INVALID REF when the source sheet or column is deleted', async () => {
    const src = await makeSheet('Doomed Source', [['a', 4, 'x']]);
    const dest = await makeSheet('Doomed Dest', [['a', 1, 'x']]);
    await addRef(dest.id, 'Doomed', src.id, [src.amount]);
    await addFormulaCol(dest.id, 'Sum', 'SUM({Doomed})');
    assert.equal(await valueOf(dest.id, 'Sum'), 4);
    assert.equal((await env.as(JON).del(`/api/sheets/${src.id}/columns/${src.amount}`)).statusCode, 200);
    assert.equal(await valueOf(dest.id, 'Sum'), '#INVALID REF');
    const src2 = await makeSheet('Doomed Source 2', [['a', 4, 'x']]);
    await addRef(dest.id, 'Doomed 2', src2.id, [src2.amount]);
    await addFormulaCol(dest.id, 'Sum 2', 'SUM({Doomed 2})');
    assert.equal(await valueOf(dest.id, 'Sum 2'), 4);
    assert.equal((await env.as(JON).del(`/api/sheets/${src2.id}`)).statusCode, 204);
    assert.equal(await valueOf(dest.id, 'Sum 2'), '#INVALID REF');
  });

  it('rewrites formulas when a reference is renamed and breaks them when it is deleted', async () => {
    const src = await makeSheet('Rename Source', [['a', 3, 'x']]);
    const dest = await makeSheet('Rename Dest', [['a', 1, 'x']]);
    const ref = (await addRef(dest.id, 'Old Name', src.id, [src.amount])).json<{ xref: { id: string } }>().xref;
    await addFormulaCol(dest.id, 'S', 'SUM({Old Name})');
    const renamed = await env.as(JON).patch(`/api/sheets/${dest.id}/xrefs/${ref.id}`, { name: 'New Name' });
    assert.equal(renamed.statusCode, 200);
    const p = await sheet(dest.id);
    assert.equal(p.columns.find((c) => c.name === 'S')!.formula, 'SUM({New Name})');
    assert.equal(await valueOf(dest.id, 'S'), 3);
    assert.equal((await env.as(JON).del(`/api/sheets/${dest.id}/xrefs/${ref.id}`)).statusCode, 204);
    assert.equal(await valueOf(dest.id, 'S'), '#INVALID REF');
  });

  it('rejects formulas that create a cycle across sheets but allows two-way references', async () => {
    const a = await makeSheet('Cycle A', [['a', 1, 'x']]);
    const b = await makeSheet('Cycle B', [['b', 2, 'y']]);
    await addRef(a.id, 'B Amounts', b.id, [b.amount]);
    await addRef(b.id, 'A Amounts', a.id, [a.amount]);
    assert.equal((await addFormulaCol(a.id, 'From B', 'SUM({B Amounts})')).statusCode, 201);
    assert.equal(await valueOf(a.id, 'From B'), 2);
    // B can read A's plain Amount column; that is two-way but not circular.
    assert.equal((await addFormulaCol(b.id, 'From A', 'SUM({A Amounts})')).statusCode, 201);
    // B.Loop reads A.From B, so pointing A.From B back at B.Loop closes a loop.
    const ac = await sheet(a.id);
    const fromB = ac.columns.find((c) => c.name === 'From B')!;
    assert.equal((await addRef(b.id, 'A From B', a.id, [fromB.id])).statusCode, 201);
    const loop = (await addFormulaCol(b.id, 'Loop', 'SUM({A From B})')).json<{ column: Column }>().column;
    assert.equal((await addRef(a.id, 'B Loop', b.id, [loop.id])).statusCode, 201);
    const bad = await env.as(JON).patch(`/api/sheets/${a.id}/columns/${fromB.id}`, { formula: 'SUM({B Loop})' });
    assert.equal(bad.statusCode, 400, bad.body);
    assert.match(bad.json().error, /circular/i);
    // The rejected change left the original formula intact.
    assert.equal(await valueOf(a.id, 'From B'), 2);
  });

  it('shows #CIRCULAR REFERENCE when a loop already exists in stored data', async () => {
    const a = await makeSheet('Late A', [['a', 1, 'x']]);
    const b = await makeSheet('Late B', [['b', 2, 'y']]);
    await addRef(a.id, 'B Amounts', b.id, [b.amount]);
    await addRef(b.id, 'A Amounts', a.id, [a.amount]);
    const f = (await addFormulaCol(a.id, 'FA', 'SUM({B Amounts})')).json<{ column: Column }>().column;
    const g = (await addFormulaCol(b.id, 'FB', 'SUM({A Amounts})')).json<{ column: Column }>().column;
    // Re-point the references at each other's formula columns behind the API's back.
    await env.ctx.db.query('UPDATE sheet_xrefs SET source_column_ids = $2::jsonb WHERE sheet_id = $1', [a.id, JSON.stringify([g.id])]);
    await env.ctx.db.query('UPDATE sheet_xrefs SET source_column_ids = $2::jsonb WHERE sheet_id = $1', [b.id, JSON.stringify([f.id])]);
    assert.equal(await valueOf(a.id, 'FA'), '#CIRCULAR REFERENCE');
    assert.equal(await valueOf(b.id, 'FB'), '#CIRCULAR REFERENCE');
  });

  it('cell-level formulas can use references and are cycle-checked', async () => {
    const src = await makeSheet('Cell Source', [['a', 8, 'x']]);
    const dest = await makeSheet('Cell Dest', [['a', 0, '']]);
    await addRef(dest.id, 'Cell Amounts', src.id, [src.amount]);
    const row = dest.rows[0];
    const ok = await env.as(JON).patch(`/api/sheets/${dest.id}/rows/${row.id}`, { cells: { [dest.amount]: '=SUM({Cell Amounts})' } });
    assert.equal(ok.statusCode, 200, ok.body);
    assert.equal(await valueOf(dest.id, 'Amount'), 8);
    const unknown = await env.as(JON).patch(`/api/sheets/${dest.id}/rows/${row.id}`, { cells: { [dest.amount]: '=SUM({Nothing})' } });
    assert.equal(unknown.statusCode, 200);
    assert.equal(await valueOf(dest.id, 'Amount'), '#INVALID REF');
  });

  it('reports the dependency graph and only names sheets the caller can open', async () => {
    const src = await makeSheet('Graph Source', [['a', 1, 'x']]);
    const mid = await makeSheet('Graph Mid', [['a', 1, 'x']]);
    const leaf = await makeSheet('Graph Leaf', [['a', 1, 'x']]);
    await addRef(mid.id, 'S', src.id, [src.amount]);
    await addRef(leaf.id, 'M', mid.id, [mid.amount]);
    const g = (await env.as(JON).get(`/api/sheets/${src.id}/xref-graph`)).json<{ dependents: { name: string }[]; sources: unknown[] }>();
    assert.deepEqual(g.dependents.map((d) => d.name).sort(), ['Graph Leaf', 'Graph Mid']);
    assert.equal((await env.as(JON).get(`/api/sheets/${leaf.id}/xref-graph`)).json<{ sources: unknown[] }>().sources.length, 1);
  });

  it('emits dependents-changed after a source sheet is modified', async () => {
    const src = await makeSheet('Event Source', [['a', 1, 'x']]);
    const dest = await makeSheet('Event Dest', [['a', 1, 'x']]);
    await addRef(dest.id, 'E', src.id, [src.amount]);
    const got = new Promise<DependentsChanged>((resolve) => {
      const on = (e: DependentsChanged) => {
        if (e.sourceSheetId !== src.id) return;
        xsheetEvents.off('dependents-changed', on);
        resolve(e);
      };
      xsheetEvents.on('dependents-changed', on);
    });
    await env.as(JON).patch(`/api/sheets/${src.id}/rows/${src.rows[0].id}`, { cells: { [src.amount]: 2 } });
    const e = await Promise.race([got, new Promise<never>((_, rej) => setTimeout(() => rej(new Error('no event')), 3000))]);
    assert.deepEqual(e.dependentSheetIds, [dest.id]);
  });

  it('PAT (admin) can manage references on sheets they administer', async () => {
    const src = await makeSheet('Admin Source', [['a', 1, 'x']]);
    assert.equal((await addRef(env.scheduleId, 'Admin Ref', src.id, [src.amount], PAT)).statusCode, 201);
    const list = (await env.as(PAT).get(`/api/sheets/${env.scheduleId}/xrefs`)).json<{ xrefs: { name: string; valid: boolean }[] }>();
    assert.ok(list.xrefs.some((x) => x.name === 'Admin Ref' && x.valid));
  });
});
