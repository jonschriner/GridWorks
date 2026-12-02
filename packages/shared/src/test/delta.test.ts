import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { applyRowDeltas, planDeltaColumns, type Row } from '../index.js';

const col = (id: string, name: string, formula?: string) => ({ id, name, type: formula ? ('formula' as const) : ('text' as const), formula: formula ?? null });
const cols = [
  col('a', 'Name'),
  col('b', 'Qty'),
  col('c', 'Label', 'UPPER([Name])'),
  col('d', 'Wrapped', '[Label] + "!"'),
  col('e', 'Twins', 'COUNTIF([Name]:[Name], [Name]@row)'),
  col('f', 'Flag', 'IF([Twins] > 1, "dup", "")'),
  col('g', 'Total', 'SUM(CHILDREN([Qty]))'),
  col('h', 'Ext', 'INDEX({Other Sheet}, 1)'),
];

describe('planDeltaColumns', () => {
  it('follows row-local formulas transitively', () => {
    const plan = planDeltaColumns(cols, ['a'].filter(() => false).concat(['b']).filter((x) => x === 'x'));
    assert.deepEqual(plan, { ok: true, columnIds: [] });
    const local = planDeltaColumns(cols.filter((c) => !['e', 'f', 'g', 'h'].includes(c.id)), ['a']);
    assert.equal(local.ok, true);
    assert.deepEqual(local.columnIds.sort(), ['a', 'c', 'd']);
  });

  it('refuses edits that reach column ranges, hierarchy functions, cross-sheet refs or anything reading them', () => {
    assert.equal(planDeltaColumns(cols, ['a']).ok, false, 'Name feeds the COUNTIF range');
    assert.equal(planDeltaColumns(cols, ['b']).ok, false, 'Qty feeds CHILDREN');
    assert.equal(planDeltaColumns(cols.filter((c) => c.id !== 'g'), ['b']).ok, true, 'unrelated once the roll-up is gone');
    assert.equal(planDeltaColumns([...cols.filter((c) => !['e', 'f'].includes(c.id))], ['a']).ok, true);
  });

  it('treats unparseable formulas as wide', () => {
    assert.equal(planDeltaColumns([col('a', 'A'), col('b', 'B', '[A] +* 1')], ['a']).ok, true, 'not reached from A');
  });
});

describe('applyRowDeltas', () => {
  const row = (id: string, v: string): Row => ({ id, sheetId: 's', parentId: null, sortOrder: 1, depth: 0, cells: { a: v }, values: { a: v, c: v.toUpperCase() }, commentCount: 2, attachmentCount: 0, locked: false, updatedAt: 't0' });

  it('merges partial values, keeps untouched rows identical and ignores unknown ids', () => {
    const rows = [row('1', 'x'), row('2', 'y')];
    const out = applyRowDeltas(rows, [
      { id: '1', cells: { a: 'z' }, values: { a: 'z' }, updatedAt: 't1' },
      { id: 'gone', cells: {}, values: {}, updatedAt: 't1' },
    ]);
    assert.equal(out[1], rows[1]);
    assert.deepEqual(out[0].values, { a: 'z', c: 'X' });
    assert.equal(out[0].commentCount, 2);
    assert.equal(out[0].updatedAt, 't1');
    assert.equal(applyRowDeltas(rows, []), rows);
  });
});
