import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { describeDifferences, diffViewState, emptyViewState, isViewModified, orderColumns, parseViewState, reconcileViewState, viewColumnRefs, type ViewState } from '../views.js';

const cols = ['a', 'b', 'c', 'd'].map((id, i) => ({ id, isPrimary: i === 0 }));
const filter = (columnId: string) => ({ match: 'all' as const, showParents: true, conditions: [{ columnId, operator: 'is' as const, value: 'x' }] });
const view = (over: Partial<ViewState> = {}): ViewState => ({ ...emptyViewState(), ...over });

describe('parseViewState', () => {
  it('fills defaults and normalises', () => {
    const r = parseViewState({});
    assert.ok(r.ok);
    assert.deepEqual(r.value, emptyViewState());
    const d = parseViewState({ hiddenColumns: ['b', 'b'], collapsedRowIds: ['r1'] });
    assert.ok(d.ok);
    assert.deepEqual([d.value.hiddenColumns, d.value.collapsedRowIds], [['b'], ['r1']]);
  });
  it('rejects bad input', () => {
    for (const bad of [null, [], { mode: 'pie' }, { frozenColumns: -1 }, { frozenColumns: 1.5 }, { sort: [{ columnId: 'a', direction: 'x' }] }, { sort: new Array(4).fill({ columnId: 'a', direction: 'asc' }) }, { hiddenColumns: [1] }, { filter: { conditions: 'no' } }]) {
      assert.equal(parseViewState(bad).ok, false, JSON.stringify(bad));
    }
  });
  it('lists referenced columns', () => {
    const s = view({ filter: filter('b'), sort: [{ columnId: 'c', direction: 'asc' }], hiddenColumns: ['d'], columnOrder: ['a'] });
    assert.deepEqual(viewColumnRefs(s).sort(), ['a', 'b', 'c', 'd']);
  });
});

describe('orderColumns / reconcileViewState', () => {
  it('orders listed columns first and keeps unlisted ones in sheet order', () => {
    assert.deepEqual(orderColumns(cols, ['c', 'zzz', 'a']).map((c) => c.id), ['c', 'a', 'b', 'd']);
    assert.deepEqual(orderColumns(cols, []).map((c) => c.id), ['a', 'b', 'c', 'd']);
  });
  it('drops references to deleted columns and counts them', () => {
    const s = view({ filter: filter('gone'), sort: [{ columnId: 'gone', direction: 'asc' }, { columnId: 'b', direction: 'desc' }], hiddenColumns: ['gone', 'c'], columnOrder: ['gone', 'd'], frozenColumns: 2 });
    const r = reconcileViewState(s, cols);
    assert.equal(r.droppedRefs, 4);
    assert.equal(r.state.filter, null);
    assert.deepEqual(r.state.sort, [{ columnId: 'b', direction: 'desc' }]);
    assert.deepEqual(r.state.hiddenColumns, ['c']);
    assert.deepEqual(r.state.columnOrder, ['d', 'a', 'b', 'c']);
  });
  it('keeps surviving conditions, never hides the primary column and clamps frozen', () => {
    const f = { ...filter('b'), conditions: [...filter('b').conditions, ...filter('gone').conditions] };
    const r = reconcileViewState(view({ filter: f, hiddenColumns: ['a'], frozenColumns: 20 }), cols);
    assert.equal(r.state.filter?.conditions.length, 1);
    assert.deepEqual(r.state.hiddenColumns, []);
    assert.equal(r.state.frozenColumns, 4);
  });
});

describe('diffViewState', () => {
  const base = view({ filter: filter('b'), sort: [{ columnId: 'b', direction: 'asc' }], hiddenColumns: ['c'], frozenColumns: 1 });
  it('is unmodified for identical state, regardless of hidden order or an empty filter', () => {
    assert.equal(isViewModified(base, structuredClone(base), cols), false);
    assert.equal(isViewModified(view({ hiddenColumns: ['c', 'd'] }), view({ hiddenColumns: ['d', 'c'] }), cols), false);
    assert.equal(isViewModified(view({ filter: { match: 'any', showParents: false, conditions: [] } }), view(), cols), false);
  });
  it('reports each kind of divergence', () => {
    assert.deepEqual(diffViewState(base, { ...base, mode: 'card' }, cols), ['mode']);
    assert.deepEqual(diffViewState(base, { ...base, filter: null }, cols), ['filter']);
    assert.deepEqual(diffViewState(base, { ...base, sort: [] }, cols), ['sort']);
    assert.deepEqual(diffViewState(base, { ...base, hiddenColumns: [] }, cols), ['columns']);
    assert.deepEqual(diffViewState(base, { ...base, columnOrder: ['d'] }, cols), ['order']);
    assert.deepEqual(diffViewState(base, { ...base, frozenColumns: 2 }, cols), ['frozen']);
    assert.equal(describeDifferences(['filter', 'sort']), 'filter, sort');
  });
  it('treats an order equal to sheet order as unmodified', () => {
    assert.equal(isViewModified(view({ columnOrder: ['a', 'b', 'c', 'd'] }), view(), cols), false);
  });
  it('compares collapsed rows only when the view captures them', () => {
    assert.equal(isViewModified(view(), view({ collapsedRowIds: ['r1'] }), cols), false);
    assert.equal(isViewModified(view({ collapsedRowIds: ['r1', 'r2'] }), view({ collapsedRowIds: ['r2', 'r1'] }), cols), false);
    assert.deepEqual(diffViewState(view({ collapsedRowIds: ['r1'] }), view({ collapsedRowIds: [] }), cols), ['collapsed']);
  });
  it('does not flag a view as modified because one of its columns was deleted', () => {
    const stale = view({ filter: filter('gone'), hiddenColumns: ['gone'] });
    assert.equal(isViewModified(stale, view(), cols), false);
  });
});
