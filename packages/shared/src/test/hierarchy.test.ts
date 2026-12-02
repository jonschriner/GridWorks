import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyPlacements,
  descendantIds,
  orderTree,
  planIndent,
  planInsert,
  planMove,
  planOutdent,
  planShift,
  HierarchyError,
  type TreeRow,
} from '../index.js';

const tree = (): TreeRow[] => [
  { id: 'A', parentId: null, sortOrder: 1024 },
  { id: 'A1', parentId: 'A', sortOrder: 1024 },
  { id: 'A2', parentId: 'A', sortOrder: 2048 },
  { id: 'A2a', parentId: 'A2', sortOrder: 1024 },
  { id: 'A3', parentId: 'A', sortOrder: 3072 },
  { id: 'B', parentId: null, sortOrder: 2048 },
];
const view = (rows: TreeRow[]) => orderTree(rows).map((r) => `${'.'.repeat(r.depth)}${r.id}`);

describe('hierarchy', () => {
  it('orders depth-first with derived depth', () => {
    assert.deepEqual(view(tree()), ['A', '.A1', '.A2', '..A2a', '.A3', 'B']);
  });
  it('lists descendants in order', () => {
    assert.deepEqual(descendantIds(tree(), 'A'), ['A1', 'A2', 'A2a', 'A3']);
  });
  it('indent makes the row the last child of its previous sibling and preserves order', () => {
    const rows = applyPlacements(tree(), planIndent(tree(), 'A3'));
    assert.deepEqual(view(rows), ['A', '.A1', '.A2', '..A2a', '..A3', 'B']);
  });
  it('indent of the first sibling fails', () => {
    assert.throws(() => planIndent(tree(), 'A1'), HierarchyError);
    assert.throws(() => planIndent(tree(), 'A'), HierarchyError);
  });
  it('outdent adopts following siblings so the visual order is preserved', () => {
    const rows = applyPlacements(tree(), planOutdent(tree(), 'A2'));
    assert.deepEqual(view(rows), ['A', '.A1', 'A2', '.A2a', '.A3', 'B']);
  });
  it('outdent of the last child keeps it right after its old parent', () => {
    const rows = applyPlacements(tree(), planOutdent(tree(), 'A2a'));
    assert.deepEqual(view(rows), ['A', '.A1', '.A2', '.A2a', '.A3', 'B']);
  });
  it('outdent at top level fails', () => {
    assert.throws(() => planOutdent(tree(), 'B'), HierarchyError);
  });
  it('indent then outdent round-trips', () => {
    let rows = tree();
    rows = applyPlacements(rows, planIndent(rows, 'B'));
    assert.deepEqual(view(rows), ['A', '.A1', '.A2', '..A2a', '.A3', '.B']);
    rows = applyPlacements(rows, planOutdent(rows, 'B'));
    assert.deepEqual(view(rows), view(tree()));
  });
  it('shift moves a row with its subtree among siblings', () => {
    let rows = applyPlacements(tree(), planShift(tree(), 'A2', -1));
    assert.deepEqual(view(rows), ['A', '.A2', '..A2a', '.A1', '.A3', 'B']);
    rows = applyPlacements(rows, planShift(rows, 'A2', 1));
    rows = applyPlacements(rows, planShift(rows, 'A2', 1));
    assert.deepEqual(view(rows), ['A', '.A1', '.A3', '.A2', '..A2a', 'B']);
    assert.deepEqual(planShift(rows, 'A2', 1), []);
  });
  it('insert above/below/child/top/bottom', () => {
    const at = (pos: Parameters<typeof planInsert>[1], anchor: string | null) => {
      const rows = [...tree(), { id: 'N', parentId: null, sortOrder: -1e9 }];
      const base = tree();
      const placements = planInsert(base, pos, anchor, 'N');
      return view(applyPlacements(rows, placements));
    };
    assert.deepEqual(at('above', 'A2'), ['A', '.A1', '.N', '.A2', '..A2a', '.A3', 'B']);
    assert.deepEqual(at('below', 'A2'), ['A', '.A1', '.A2', '..A2a', '.N', '.A3', 'B']);
    assert.deepEqual(at('child', 'A2'), ['A', '.A1', '.A2', '..A2a', '..N', '.A3', 'B']);
    assert.deepEqual(at('top', null), ['N', 'A', '.A1', '.A2', '..A2a', '.A3', 'B']);
    assert.deepEqual(at('bottom', null), ['A', '.A1', '.A2', '..A2a', '.A3', 'B', 'N']);
  });
  it('renumbers siblings when the gap is exhausted', () => {
    let rows: TreeRow[] = [
      { id: 'x', parentId: null, sortOrder: 1 },
      { id: 'y', parentId: null, sortOrder: 1 + 1e-7 },
    ];
    const placements = planInsert(rows, 'below', 'x', 'n');
    assert.equal(placements.length, 3);
    rows = applyPlacements([...rows, { id: 'n', parentId: null, sortOrder: 0 }], placements);
    assert.deepEqual(view(rows), ['x', 'n', 'y']);
  });
  it('move refuses cycles', () => {
    assert.throws(() => planMove(tree(), 'A', 'A2a', 0), HierarchyError);
    const rows = applyPlacements(tree(), planMove(tree(), 'A2a', null, 1));
    assert.deepEqual(view(rows), ['A', '.A1', '.A2', '.A3', 'A2a', 'B']);
  });
  it('supports deep (6+) hierarchies', () => {
    const rows: TreeRow[] = [];
    for (let i = 0; i < 8; i++) rows.push({ id: `L${i}`, parentId: i ? `L${i - 1}` : null, sortOrder: 1024 });
    assert.equal(orderTree(rows).at(-1)!.depth, 7);
  });
});
