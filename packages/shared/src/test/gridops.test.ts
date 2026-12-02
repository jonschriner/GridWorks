import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  HistoryStack,
  cellToText,
  fillSeries,
  fillTarget,
  formatGroups,
  idRange,
  inRange,
  parseCellText,
  parseTsv,
  planRestore,
  planTreeRestore,
  rangeOf,
  remapRowIds,
  resolveColumnView,
  serializeTsv,
  stepPos,
  validateColumnViewSettings,
  type Column,
  type HistoryEntry,
  type RowSnapshot,
} from '../index.js';

const col = (type: Column['type'], options: Column['options'] = {}, extra: Partial<Column> = {}): Column => ({
  id: 'c', sheetId: 's', name: 'C', type, options, formula: null, position: 0, width: 100, isPrimary: false, ...extra,
});

describe('range math', () => {
  it('normalises and tests membership', () => {
    const r = rangeOf({ r: 5, c: 3 }, { r: 2, c: 1 });
    assert.deepEqual(r, { r1: 2, c1: 1, r2: 5, c2: 3 });
    assert.ok(inRange(r, 3, 2));
    assert.ok(!inRange(r, 6, 2));
  });
  it('clamps steps to the grid', () => {
    assert.deepEqual(stepPos({ r: 0, c: 0 }, -1, -1, 3, 3), { r: 0, c: 0 });
    assert.deepEqual(stepPos({ r: 2, c: 2 }, 5, 5, 3, 3), { r: 2, c: 2 });
    assert.equal(stepPos({ r: 0, c: 0 }, 1, 0, 0, 3), null);
  });
  it('slices id ranges in either direction', () => {
    const ids = ['a', 'b', 'c', 'd'];
    assert.deepEqual(idRange(ids, 'b', 'd'), ['b', 'c', 'd']);
    assert.deepEqual(idRange(ids, 'd', 'b'), ['b', 'c', 'd']);
    assert.deepEqual(idRange(ids, 'zz', 'c'), ['c']);
  });
  it('computes fill-handle targets along the dominant axis', () => {
    const src = { r1: 1, c1: 1, r2: 2, c2: 2 };
    assert.deepEqual(fillTarget(src, { r: 5, c: 2 }), { dir: 'down', target: { r1: 3, r2: 5, c1: 1, c2: 2 } });
    assert.deepEqual(fillTarget(src, { r: 0, c: 2 }), { dir: 'up', target: { r1: 0, r2: 0, c1: 1, c2: 2 } });
    assert.deepEqual(fillTarget(src, { r: 2, c: 4 }), { dir: 'right', target: { c1: 3, c2: 4, r1: 1, r2: 2 } });
    assert.equal(fillTarget(src, { r: 1, c: 1 }), null);
  });
});

describe('TSV', () => {
  it('round-trips quotes, tabs and newlines', () => {
    const grid = [['a', 'b\tc', 'say "hi"'], ['line1\nline2', '', 'z']];
    assert.deepEqual(parseTsv(serializeTsv(grid)), grid);
  });
  it('parses Excel style CRLF with a trailing newline', () => {
    assert.deepEqual(parseTsv('1\t2\r\n3\t4\r\n'), [['1', '2'], ['3', '4']]);
  });
  it('keeps empty cells and a single value', () => {
    assert.deepEqual(parseTsv('x'), [['x']]);
    assert.deepEqual(parseTsv('\t\tz'), [['', '', 'z']]);
    assert.deepEqual(parseTsv(''), []);
  });
});

describe('clipboard cell conversion', () => {
  it('serialises by type', () => {
    assert.equal(cellToText(col('percent'), 0.255), '25.5%');
    assert.equal(cellToText(col('checkbox'), true), 'TRUE');
    assert.equal(cellToText(col('checkbox'), false), '');
    assert.equal(cellToText(col('date'), '2026-12-02'), '2026-12-02');
    assert.equal(cellToText(col('formula', { format: 'percent' }), 0.5), '50%');
    assert.equal(cellToText(col('text'), null), '');
  });
  it('parses numbers, currency and percentages', () => {
    assert.deepEqual(parseCellText(col('number'), '$1,234.50'), { ok: true, value: 1234.5 });
    assert.deepEqual(parseCellText(col('number'), '(5)'), { ok: true, value: -5 });
    assert.deepEqual(parseCellText(col('percent'), '50%'), { ok: true, value: 0.5 });
    assert.deepEqual(parseCellText(col('percent'), '50'), { ok: true, value: 0.5 });
    assert.deepEqual(parseCellText(col('number'), 'abc'), { ok: false });
  });
  it('parses dates in common formats and rejects impossible ones', () => {
    assert.deepEqual(parseCellText(col('date'), '12/2/26'), { ok: true, value: '2026-12-02' });
    assert.deepEqual(parseCellText(col('date'), '2026-12-02'), { ok: true, value: '2026-12-02' });
    assert.deepEqual(parseCellText(col('date'), 'Dec 2, 2026'), { ok: true, value: '2026-12-02' });
    assert.deepEqual(parseCellText(col('date'), '2/30/2026'), { ok: false });
  });
  it('handles checkbox, dropdown, contact, formulas and empties', () => {
    assert.deepEqual(parseCellText(col('checkbox'), 'yes'), { ok: true, value: true });
    assert.deepEqual(parseCellText(col('checkbox'), ''), { ok: true, value: false });
    assert.deepEqual(parseCellText(col('dropdown', { choices: ['Open', 'Done'] }), 'done'), { ok: true, value: 'Done' });
    assert.deepEqual(parseCellText(col('dropdown', { choices: ['Open'] }), 'nope'), { ok: false });
    assert.deepEqual(parseCellText(col('contact'), 'Pat <Pat@X.com>'), { ok: true, value: 'pat@x.com' });
    assert.deepEqual(parseCellText(col('contact'), 'Pat'), { ok: false });
    assert.deepEqual(parseCellText(col('text'), '=SUM(1,2)'), { ok: true, value: '=SUM(1,2)' });
    assert.deepEqual(parseCellText(col('formula'), '5'), { ok: false });
    assert.deepEqual(parseCellText(col('text'), ''), { ok: true, value: null });
  });
});

describe('fillSeries', () => {
  it('repeats a single seed', () => {
    assert.deepEqual(fillSeries(col('number'), [5], 3), [5, 5, 5]);
  });
  it('continues numeric and date patterns', () => {
    assert.deepEqual(fillSeries(col('number'), [1, 3], 3), [5, 7, 9]);
    assert.deepEqual(fillSeries(col('number'), [0.1, 0.2], 2), [0.3, 0.4]);
    assert.deepEqual(fillSeries(col('date'), ['2026-12-30', '2026-12-31'], 2), ['2027-01-01', '2027-01-02']);
  });
  it('cycles seeds when there is no pattern', () => {
    assert.deepEqual(fillSeries(col('number'), [1, 2, 4], 4), [1, 2, 4, 1]);
    assert.deepEqual(fillSeries(col('text'), ['a', 'b'], 3), ['a', 'b', 'a']);
  });
  it('fills upward when given reversed seeds', () => {
    assert.deepEqual(fillSeries(col('number'), [3, 2], 2), [1, 0]);
  });
});

describe('history stack', () => {
  it('moves entries between undo and redo and clears redo on new actions', () => {
    const h = new HistoryStack<number>(3);
    h.push(1);
    h.push(2);
    assert.equal(h.peekUndo(), 2);
    h.settleUndo();
    assert.ok(h.canRedo);
    assert.equal(h.peekRedo(), 2);
    h.settleRedo();
    assert.ok(!h.canRedo);
    h.settleUndo();
    h.push(3);
    assert.ok(!h.canRedo);
  });
  it('is bounded and can drop rejected entries', () => {
    const h = new HistoryStack<number>(2);
    [1, 2, 3].forEach((n) => h.push(n));
    assert.equal(h.undoCount, 2);
    h.dropUndo();
    assert.equal(h.peekUndo(), 2);
  });
  it('remaps row ids across entries', () => {
    const snap: RowSnapshot = { id: 'a', parentId: 'p', prevSiblingId: 'b', nextSiblingIds: ['c'], cells: {} };
    const entry: HistoryEntry = { kind: 'rows-deleted', label: 'x', rows: [snap] };
    const out = remapRowIds(entry, new Map([['a', 'A'], ['b', 'B']])) as Extract<HistoryEntry, { kind: 'rows-deleted' }>;
    assert.equal(out.rows[0].id, 'A');
    assert.equal(out.rows[0].prevSiblingId, 'B');
    assert.deepEqual(out.rows[0].nextSiblingIds, ['c']);
  });
});

describe('restore planning', () => {
  it('anchors restored rows to survivors or earlier rows of the batch', () => {
    const snaps: RowSnapshot[] = [
      { id: 'p', parentId: null, prevSiblingId: 'x', nextSiblingIds: ['y'], cells: {} },
      { id: 'k1', parentId: 'p', prevSiblingId: null, nextSiblingIds: ['k2'], cells: {} },
      { id: 'k2', parentId: 'p', prevSiblingId: 'k1', nextSiblingIds: [], cells: {} },
      { id: 'q', parentId: null, prevSiblingId: null, nextSiblingIds: ['gone'], cells: {} },
    ];
    const plan = planRestore(snaps, new Set(['x', 'y']));
    assert.deepEqual(plan.map((p) => [p.position, p.anchorRowId, p.anchorIndex]), [
      ['below', 'x', undefined],
      ['child', undefined, 0],
      ['below', undefined, 1],
      ['top', undefined, undefined],
    ]);
  });
  it('plans outdent restore including adopted siblings', () => {
    const rows = [
      { id: 'p', parentId: null },
      { id: 'a', parentId: 'p' },
      { id: 'b', parentId: 'p' },
      { id: 'c', parentId: 'p' },
    ];
    assert.deepEqual(planTreeRestore(rows, 'a', 'outdent'), [
      { rowId: 'a', parentId: 'p', index: 0 },
      { rowId: 'b', parentId: 'p', index: 1 },
      { rowId: 'c', parentId: 'p', index: 2 },
    ]);
    assert.deepEqual(planTreeRestore(rows, 'b', 'indent'), [{ rowId: 'b', parentId: 'p', index: 1 }]);
  });
  it('groups format undo by previous style', () => {
    const styles: Record<string, Record<string, unknown>> = { r1: { bold: true }, r2: {}, r3: { bold: true } };
    const groups = formatGroups(
      ['r1', 'r2', 'r3'].map((rowId) => ({ rowId, columnId: 'c' })),
      (rowId) => styles[rowId],
      { bold: true, color: '#FF0000' },
    );
    assert.equal(groups.length, 2);
    assert.deepEqual(groups.find((g) => g.cells.length === 1 && g.cells[0].rowId === 'r2')!.before, { bold: null, color: null });
  });
});

describe('column view', () => {
  const cols = [col('text', {}, { id: 'a', isPrimary: true }), col('text', {}, { id: 'b' }), col('text', {}, { id: 'c' })];
  it('hides columns but never the primary one', () => {
    const v = resolveColumnView(cols, 0, ['a', 'b']);
    assert.deepEqual(v.visible.map((c) => c.id), ['a', 'c']);
  });
  it('freezes a prefix of the column order', () => {
    const v = resolveColumnView(cols, 2, ['b']);
    assert.deepEqual([...v.frozenIds], ['a']);
  });
  it('validates settings', () => {
    assert.ok(validateColumnViewSettings({ frozenColumns: -1 }));
    assert.ok(validateColumnViewSettings({ frozenColumns: 1.5 }));
    assert.ok(validateColumnViewSettings({ hiddenColumns: [1 as never] }));
    assert.equal(validateColumnViewSettings({ frozenColumns: 2, hiddenColumns: ['x'] }), null);
  });
});
