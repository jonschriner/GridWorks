import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyPlacements,
  findMatches,
  orderTree,
  planSort,
  sortRows,
  stepMatch,
  usableSortKeys,
  type CellValue,
  type Column,
  type SortKey,
} from '../index.js';

const col = (id: string, type: Column['type'], options: Column['options'] = {}): Column => ({
  id,
  sheetId: 's',
  name: id,
  type,
  options,
  formula: null,
  position: 0,
  width: 100,
  isPrimary: false,
});
const columns = [col('name', 'text'), col('qty', 'number'), col('due', 'date'), col('done', 'checkbox'), col('who', 'contact'), col('calc', 'formula', { format: 'number' })];

interface R {
  id: string;
  parentId: string | null;
  sortOrder: number;
  values: Record<string, CellValue>;
}
let order = 0;
const row = (id: string, parentId: string | null, values: Record<string, CellValue>): R => ({ id, parentId, sortOrder: ++order * 1024, values });
const ids = (rs: { id: string }[]) => rs.map((r) => r.id);
const asc = (columnId: string): SortKey => ({ columnId, direction: 'asc' });
const desc = (columnId: string): SortKey => ({ columnId, direction: 'desc' });

const flat = (qtys: (number | string | null)[]): R[] => qtys.map((q, i) => row(`r${i}`, null, { qty: q }));

describe('sortRows basics', () => {
  it('sorts numbers ascending and descending', () => {
    const rows = flat([3, 1, 2]);
    assert.deepEqual(ids(sortRows(rows, columns, [asc('qty')])), ['r1', 'r2', 'r0']);
    assert.deepEqual(ids(sortRows(rows, columns, [desc('qty')])), ['r0', 'r2', 'r1']);
  });
  it('puts blanks last in both directions', () => {
    const rows = flat([null, 2, '', 1]);
    assert.deepEqual(ids(sortRows(rows, columns, [asc('qty')])), ['r3', 'r1', 'r0', 'r2']);
    assert.deepEqual(ids(sortRows(rows, columns, [desc('qty')])), ['r1', 'r3', 'r0', 'r2']);
  });
  it('places wrong-typed values between numbers and blanks; zero and negatives sort as numbers', () => {
    const rows = flat([null, '#ERR', 0, -5, 'abc']);
    assert.deepEqual(ids(sortRows(rows, columns, [asc('qty')])), ['r3', 'r2', 'r1', 'r4', 'r0']);
    assert.deepEqual(ids(sortRows(rows, columns, [desc('qty')])), ['r2', 'r3', 'r1', 'r4', 'r0']);
  });
  it('sorts text naturally and case-insensitively', () => {
    const rows = ['item 10', 'Item 2', 'apple', 'Banana'].map((n, i) => row(`r${i}`, null, { name: n }));
    assert.deepEqual(ids(sortRows(rows, columns, [asc('name')])), ['r2', 'r3', 'r1', 'r0']);
  });
  it('sorts dates chronologically and invalid dates after valid ones', () => {
    const rows = ['2026-03-01', 'oops', '2025-12-31', null, '2026-03-01T08:00:00Z'].map((d, i) => row(`r${i}`, null, { due: d }));
    assert.deepEqual(ids(sortRows(rows, columns, [asc('due')])), ['r2', 'r0', 'r4', 'r1', 'r3']);
    assert.deepEqual(ids(sortRows(rows, columns, [desc('due')])), ['r0', 'r4', 'r2', 'r1', 'r3']);
  });
  it('sorts checkboxes unchecked first', () => {
    const rows = [true, null, false, true].map((v, i) => row(`r${i}`, null, { done: v }));
    assert.deepEqual(ids(sortRows(rows, columns, [asc('done')])), ['r1', 'r2', 'r0', 'r3']);
    assert.deepEqual(ids(sortRows(rows, columns, [desc('done')])), ['r0', 'r3', 'r1', 'r2']);
  });
  it('sorts contacts by display name when known, otherwise email', () => {
    const rows = [row('a', null, { who: 'zed@x.com' }), row('b', null, { who: 'amy@x.com' }), row('c', null, { who: 'bob@x.com' })];
    const names = new Map([['zed@x.com', 'Aaron Zed']]);
    assert.deepEqual(ids(sortRows(rows, columns, [asc('who')], { contactNames: names })), ['a', 'b', 'c']);
    assert.deepEqual(ids(sortRows(rows, columns, [asc('who')])), ['b', 'c', 'a']);
  });
  it('uses the number kind for number-formatted formula columns', () => {
    const rows = flat([10, 9]).map((r) => ({ ...r, values: { calc: r.values.qty } }));
    assert.deepEqual(ids(sortRows(rows, columns, [asc('calc')])), ['r1', 'r0']);
  });
});

describe('sortRows multi-level and stability', () => {
  const rows = [
    row('a', null, { name: 'x', qty: 2 }),
    row('b', null, { name: 'y', qty: 1 }),
    row('c', null, { name: 'x', qty: 1 }),
    row('d', null, { name: 'y', qty: 1 }),
  ];
  it('breaks ties with the next key', () => {
    assert.deepEqual(ids(sortRows(rows, columns, [asc('name'), asc('qty')])), ['c', 'a', 'b', 'd']);
    assert.deepEqual(ids(sortRows(rows, columns, [asc('name'), desc('qty')])), ['a', 'c', 'b', 'd']);
  });
  it('is stable: full ties keep their original order, in either direction', () => {
    assert.deepEqual(ids(sortRows(rows, columns, [asc('qty')])), ['b', 'c', 'd', 'a']);
    assert.deepEqual(ids(sortRows(rows, columns, [desc('qty')])), ['a', 'b', 'c', 'd']);
  });
  it('ignores unknown columns and duplicate columns, and caps at three levels', () => {
    assert.deepEqual(usableSortKeys([asc('gone'), asc('name'), desc('name'), asc('qty'), asc('due'), asc('done')], columns), [asc('name'), asc('qty'), asc('due')]);
    assert.deepEqual(ids(sortRows(rows, columns, [asc('gone')])), ['a', 'b', 'c', 'd']);
    assert.deepEqual(ids(sortRows(rows, columns, [])), ['a', 'b', 'c', 'd']);
  });
  it('does not mutate the input', () => {
    const copy = ids(rows);
    sortRows(rows, columns, [desc('qty')]);
    assert.deepEqual(ids(rows), copy);
  });
});

describe('sortRows hierarchy', () => {
  const build = () => {
    order = 0;
    return [
      row('B', null, { name: 'B' }),
      row('B2', 'B', { name: 'b2' }),
      row('B1', 'B', { name: 'b1' }),
      row('B1x', 'B1', { name: 'z' }),
      row('B1y', 'B1', { name: 'a' }),
      row('A', null, { name: 'A' }),
      row('A1', 'A', { name: 'a1' }),
    ];
  };
  it('sorts siblings within each parent and keeps subtrees attached', () => {
    assert.deepEqual(ids(sortRows(build(), columns, [asc('name')])), ['A', 'A1', 'B', 'B1', 'B1y', 'B1x', 'B2']);
    assert.deepEqual(ids(sortRows(build(), columns, [desc('name')])), ['B', 'B2', 'B1', 'B1x', 'B1y', 'A', 'A1']);
  });
  it('a parent never sorts below its children and children never escape their parent', () => {
    const sorted = sortRows(build(), columns, [asc('name')]);
    const byId = new Map(sorted.map((r, i) => [r.id, i]));
    for (const r of sorted) if (r.parentId) assert.ok(byId.get(r.parentId)! < byId.get(r.id)!);
  });
  it('treats orphans as top-level and keeps rows trapped in a parent cycle', () => {
    const rows = [row('o', 'ghost', { name: 'b' }), row('p', null, { name: 'a' }), row('c1', 'c2', { name: 'x' }), row('c2', 'c1', { name: 'y' })];
    const sorted = sortRows(rows, columns, [asc('name')]);
    assert.deepEqual(ids(sorted), ['p', 'o', 'c1', 'c2']);
  });
});

describe('planSort', () => {
  it('returns nothing when the sheet is already sorted', () => {
    order = 0;
    const rows = [row('a', null, { name: 'a' }), row('b', null, { name: 'b' })];
    assert.deepEqual(planSort(rows, columns, [asc('name')]), []);
  });
  it('renumbers only the sibling groups that change, and applying it yields the sorted order', () => {
    order = 0;
    const rows = [
      row('P', null, { name: 'p' }),
      row('P2', 'P', { name: '2' }),
      row('P1', 'P', { name: '1' }),
      row('Q', null, { name: 'q' }),
      row('Q1', 'Q', { name: '1' }),
      row('Q2', 'Q', { name: '2' }),
    ];
    const plan = planSort(rows, columns, [asc('name')]);
    assert.deepEqual(plan.map((p) => p.id).sort(), ['P1', 'P2']);
    assert.ok(plan.every((p) => p.parentId === 'P'));
    const applied = applyPlacements(rows, plan);
    assert.deepEqual(ids(orderTree(applied)), ids(sortRows(rows, columns, [asc('name')])));
  });
  it('sorts by sortOrder, not by array position, when deciding whether a group changed', () => {
    const rows: R[] = [
      { id: 'b', parentId: null, sortOrder: 2, values: { name: 'b' } },
      { id: 'a', parentId: null, sortOrder: 1, values: { name: 'a' } },
    ];
    assert.deepEqual(planSort(rows, columns, [asc('name')]), []);
  });
});

describe('findMatches / stepMatch', () => {
  const rows = [
    { id: 'r1', values: { name: 'Alpha', qty: 12 } as Record<string, CellValue> },
    { id: 'r2', values: { name: 'beta ALPHA', qty: null } as Record<string, CellValue> },
    { id: 'r3', values: { name: '', qty: 120 } as Record<string, CellValue> },
  ];
  const text = (_c: string, v: CellValue | undefined) => (v === null || v === undefined ? '' : String(v));
  it('finds cells in reading order, case-insensitively by default', () => {
    assert.deepEqual(findMatches(rows, columns, 'alpha', text), [
      { rowId: 'r1', columnId: 'name' },
      { rowId: 'r2', columnId: 'name' },
    ]);
  });
  it('supports case-sensitive search', () => {
    assert.deepEqual(findMatches(rows, columns, 'ALPHA', text, { caseSensitive: true }), [{ rowId: 'r2', columnId: 'name' }]);
  });
  it('matches across columns and returns nothing for an empty query', () => {
    assert.deepEqual(
      findMatches(rows, columns, '12', text).map((m) => `${m.rowId}:${m.columnId}`),
      ['r1:qty', 'r3:qty'],
    );
    assert.deepEqual(findMatches(rows, columns, '', text), []);
    assert.deepEqual(findMatches([], columns, 'x', text), []);
  });
  it('searches the displayed text it is given', () => {
    const fmt = (c: string, v: CellValue | undefined) => (c === 'qty' && typeof v === 'number' ? `$${v}.00` : text(c, v));
    assert.equal(findMatches(rows, columns, '$12.00', fmt).length, 1);
  });
  it('wraps next/previous and tolerates stale indexes', () => {
    assert.equal(stepMatch(3, 2, 1), 0);
    assert.equal(stepMatch(3, 0, -1), 2);
    assert.equal(stepMatch(3, 1, 1), 2);
    assert.equal(stepMatch(0, 0, 1), -1);
    assert.equal(stepMatch(3, -1, 1), 0);
    assert.equal(stepMatch(3, -1, -1), 2);
    assert.equal(stepMatch(2, 9, 1), 0);
  });
});
