import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { copyGrid, describeSkips, planClear, planFill, planFillKey, planPaste, rangeTarget, rowsTarget, snapshotRows, withDescendants, type Column, type Row } from '../index.js';

const mk = (id: string, type: Column['type'], options: Column['options'] = {}): Column => ({
  id, sheetId: 's', name: id, type, options, formula: null, position: 0, width: 100, isPrimary: false,
});
const columns = [mk('name', 'text'), mk('qty', 'number'), mk('due', 'date'), mk('calc', 'formula'), mk('st', 'dropdown', { choices: ['Open', 'Done'] })];
const row = (id: string, cells: Record<string, string | number | boolean | null>, locked = false): Row => ({
  id, sheetId: 's', parentId: null, sortOrder: 0, depth: 0, cells, values: { ...cells, calc: 'x' }, commentCount: 0, attachmentCount: 0, locked, updatedAt: '',
});
const rows = [
  row('r1', { name: 'A', qty: 1, due: '2026-01-01' }),
  row('r2', { name: 'B', qty: 3, due: '2026-01-02' }),
  row('r3', { name: 'C' }, true),
];
const at = (r: number, c: number) => rangeTarget({ r1: r, c1: c, r2: r, c2: c });

describe('gridplans: outline snapshots', () => {
  const o = (id: string, parentId: string | null, depth: number) => ({ id, parentId, depth, cells: { n: id } });
  const outline = [o('a', null, 0), o('a1', 'a', 1), o('a2', 'a', 1), o('b', null, 0)];
  it('includes descendants in outline order', () => {
    assert.deepEqual(withDescendants(outline, ['a']), ['a', 'a1', 'a2']);
    assert.deepEqual(withDescendants(outline, ['a2', 'b']), ['a2', 'b']);
  });
  it('captures sibling context', () => {
    const [a2] = snapshotRows(outline, ['a2']);
    assert.deepEqual([a2.parentId, a2.prevSiblingId, a2.nextSiblingIds], ['a', 'a1', []]);
    assert.deepEqual(snapshotRows(outline, ['a'])[0].nextSiblingIds, ['b']);
  });
});

describe('copy', () => {
  it('serialises the displayed values of a range, using non-contiguous rows when needed', () => {
    assert.deepEqual(copyGrid(rows, columns, rangeTarget({ r1: 0, c1: 0, r2: 1, c2: 2 })), [['A', '1', '2026-01-01'], ['B', '3', '2026-01-02']]);
    assert.deepEqual(copyGrid(rows, columns, rowsTarget([2, 0], columns.length))[0], ['A', '1', '2026-01-01', 'x', '']);
  });
});

describe('planPaste', () => {
  const base = { rows, columns, canAddRows: true, canEditLocked: false };
  it('pastes a block anchored at the active cell, parsing by column type', () => {
    const p = planPaste({ ...base, target: at(0, 1), grid: [['10', '12/25/26'], ['abc', '2027-02-03']] });
    assert.deepEqual(p.deltas.map((d) => [d.rowId, d.columnId, d.before, d.after]), [
      ['r1', 'qty', 1, 10],
      ['r1', 'due', '2026-01-01', '2026-12-25'],
      ['r2', 'due', '2026-01-02', '2027-02-03'],
    ]);
    assert.equal(p.skipped.invalid, 1);
  });
  it('skips formula columns and reports them', () => {
    const p = planPaste({ ...base, target: at(0, 2), grid: [['2026-05-05', '9', 'Done']] });
    assert.deepEqual(p.deltas.map((d) => d.columnId), ['due', 'st']);
    assert.equal(p.skipped.readOnly, 1);
  });
  it('extends the sheet with new rows when the block runs past the end', () => {
    const p = planPaste({ ...base, target: at(1, 0), grid: [['x'], ['y'], ['z', '5']] });
    assert.equal(p.deltas.length, 1);
    assert.deepEqual(p.newRows, [{ cells: { name: 'z', qty: 5 } }]);
  });
  it('skips rows past the end when the user cannot add rows, and locked rows without admin', () => {
    const p = planPaste({ ...base, canAddRows: false, target: at(1, 0), grid: [['x'], ['locked'], ['y']] });
    assert.deepEqual(p.deltas.map((d) => d.rowId), ['r2']);
    assert.equal(p.skipped.locked, 1);
    assert.equal(p.skipped.noRows, 1);
    assert.equal(planPaste({ ...base, canEditLocked: true, target: at(2, 0), grid: [['ok']] }).deltas.length, 1);
    assert.match(describeSkips(p.skipped), /locked rows/);
  });
  it('fills a larger selection with a single copied value and ignores unchanged cells', () => {
    const p = planPaste({ ...base, target: rangeTarget({ r1: 0, c1: 0, r2: 1, c2: 0 }), grid: [['A']] });
    assert.deepEqual(p.deltas.map((d) => [d.rowId, d.after]), [['r2', 'A']]);
  });
});

describe('planClear', () => {
  it('clears editable cells only and unticks checkboxes', () => {
    const cols = [...columns, mk('done', 'checkbox')];
    const rs = [row('r1', { name: 'A', qty: 1, done: true })];
    const p = planClear(rs, cols, rangeTarget({ r1: 0, c1: 0, r2: 0, c2: 5 }), false);
    assert.deepEqual(p.deltas.map((d) => [d.columnId, d.after]), [['name', null], ['qty', null], ['done', false]]);
    assert.equal(p.skipped.readOnly, 1);
    assert.equal(planClear([row('r', { name: 'A' }, true)], cols, at(0, 0), false).deltas.length, 0);
  });
});

describe('planFill', () => {
  it('Ctrl+D copies the first row of a range down, or the row above for a single cell', () => {
    const p = planFillKey(rows, columns, { r1: 0, c1: 0, r2: 1, c2: 0 }, 'down', false);
    assert.deepEqual(p.deltas.map((d) => [d.rowId, d.after]), [['r2', 'A']]);
    const single = planFillKey(rows, columns, { r1: 1, c1: 0, r2: 1, c2: 0 }, 'down', false);
    assert.deepEqual(single.deltas.map((d) => [d.rowId, d.after]), [['r2', 'A']]);
    assert.equal(planFillKey(rows, columns, { r1: 0, c1: 0, r2: 0, c2: 0 }, 'down', false).deltas.length, 0);
  });
  it('Ctrl+R fills right and converts to the destination type', () => {
    const p = planFillKey([row('r1', { name: '42' })], columns, { r1: 0, c1: 0, r2: 0, c2: 1 }, 'right', false);
    assert.deepEqual(p.deltas.map((d) => [d.columnId, d.after]), [['qty', 42]]);
  });
  it('drag fill continues number series, skips locked rows and fills upward', () => {
    const rs = [row('a', { qty: 1 }), row('b', { qty: 2 }), row('c', {}), row('d', {}, true), row('e', {})];
    const down = planFill(rs, columns, { r1: 0, c1: 1, r2: 1, c2: 1 }, { r1: 2, c1: 1, r2: 4, c2: 1 }, 'down', false);
    assert.deepEqual(down.deltas.map((d) => [d.rowId, d.after]), [['c', 3], ['e', 5]]);
    assert.equal(down.skipped.locked, 1);
    const up = planFill([row('x', {}), row('y', {}), row('p', { qty: 5 }), row('q', { qty: 6 })], columns, { r1: 2, c1: 1, r2: 3, c2: 1 }, { r1: 0, c1: 1, r2: 1, c2: 1 }, 'up', false);
    assert.deepEqual(up.deltas.map((d) => [d.rowId, d.after]), [['y', 4], ['x', 3]]);
  });
});
