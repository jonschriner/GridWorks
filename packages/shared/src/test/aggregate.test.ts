import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  aggFnsFor,
  aggregate,
  bucketDate,
  buildChartData,
  chartSpecError,
  groupRows,
  metricValue,
  summarize,
  type CellValue,
  type Column,
} from '../index.js';

type C = Pick<Column, 'id' | 'type' | 'options'> & { name: string };
const col = (id: string, type: Column['type'], options: Column['options'] = {}): C => ({ id, name: id, type, options });
const cols: C[] = [col('status', 'dropdown'), col('owner', 'contact'), col('due', 'date'), col('cost', 'number'), col('done', 'checkbox')];
const row = (id: string, values: Record<string, CellValue>) => ({ id, parentId: null, values });
const rows = [
  row('1', { status: 'Open', owner: 'a@x.com', due: '2026-01-05', cost: 10, done: false }),
  row('2', { status: 'Open', owner: 'b@x.com', due: '2026-01-20', cost: 5, done: true }),
  row('3', { status: 'Closed', owner: 'a@x.com', due: '2026-02-02', cost: 7.5, done: true }),
  row('4', { status: null, owner: null, due: null, cost: null, done: false }),
  row('5', { status: 'Open', owner: 'a@x.com', due: '2026-02-10', cost: '#ERR', done: false }),
];

describe('aggregate', () => {
  it('counts rows, filled, blank, distinct', () => {
    const v = rows.map((r) => r.values.status);
    assert.equal(aggregate('count', v), 5);
    assert.equal(aggregate('countFilled', v), 4);
    assert.equal(aggregate('countBlank', v), 1);
    assert.equal(aggregate('countDistinct', v), 2);
  });
  it('sums and averages numbers only, ignoring blanks and errors', () => {
    const v = rows.map((r) => r.values.cost);
    assert.equal(aggregate('sum', v), 22.5);
    assert.equal(aggregate('avg', v), 7.5);
    assert.equal(aggregate('min', v), 5);
    assert.equal(aggregate('max', v), 10);
    assert.equal(aggregate('sum', [null, 'x']), 0);
    assert.equal(aggregate('avg', []), null);
  });
  it('avoids floating point noise', () => {
    assert.equal(aggregate('sum', [0.1, 0.2]), 0.3);
  });
  it('min/max of dates return day keys', () => {
    const v = rows.map((r) => r.values.due);
    assert.equal(aggregate('min', v, 'date'), '2026-01-05');
    assert.equal(aggregate('max', v, 'date'), '2026-02-10');
  });
  it('checkbox counts', () => {
    const v = rows.map((r) => r.values.done);
    assert.equal(aggregate('checked', v), 2);
    assert.equal(aggregate('unchecked', v), 3);
  });
  it('offers functions by column kind', () => {
    assert.ok(aggFnsFor(cols[3]).includes('sum'));
    assert.ok(!aggFnsFor(cols[0]).includes('sum'));
    assert.ok(aggFnsFor(cols[2]).includes('max'));
  });
  it('summarizes per column', () => {
    assert.deepEqual(summarize(rows, cols, { cost: 'sum', status: 'countFilled', nope: 'sum' }), { cost: 22.5, status: 4 });
  });
});

describe('groupRows', () => {
  it('groups, orders groups with blanks last, and keeps row order', () => {
    const g = groupRows(rows, cols, [{ columnId: 'status', direction: 'asc' }], { cost: 'sum' });
    assert.deepEqual(g.map((x) => x.label), ['Closed', 'Open', '(blank)']);
    assert.deepEqual(g[1].rows.map((r) => r.id), ['1', '2', '5']);
    assert.equal(g[1].summary.cost, 15);
  });
  it('supports descending order and nesting', () => {
    const g = groupRows(rows, cols, [{ columnId: 'status', direction: 'desc' }, { columnId: 'owner', direction: 'asc' }]);
    assert.deepEqual(g.map((x) => x.label), ['Open', 'Closed', '(blank)']);
    assert.deepEqual(g[0].children.map((x) => `${x.label}:${x.rows.length}`), ['a@x.com:2', 'b@x.com:1']);
    assert.equal(g[0].children[0].depth, 1);
  });
  it('labels checkboxes and uses contact names', () => {
    const names = new Map([['a@x.com', 'Alice']]);
    assert.deepEqual(groupRows(rows, cols, [{ columnId: 'done', direction: 'asc' }]).map((x) => x.label), ['No', 'Yes']);
    assert.ok(groupRows(rows, cols, [{ columnId: 'owner', direction: 'asc' }], {}, names).some((x) => x.label === 'Alice'));
  });
  it('ignores unknown group columns', () => {
    assert.deepEqual(groupRows(rows, cols, [{ columnId: 'zzz', direction: 'asc' }]), []);
  });
});

describe('buildChartData', () => {
  it('counts rows per category, largest first by default', () => {
    const d = buildChartData(rows, cols, { categoryColumnId: 'status', agg: 'count' });
    assert.deepEqual(d.categories, ['Open', 'Closed', '(blank)']);
    assert.deepEqual(d.series[0].values, [3, 1, 1]);
    assert.equal(d.total, 5);
  });
  it('sums a value column', () => {
    const d = buildChartData(rows, cols, { categoryColumnId: 'status', valueColumnId: 'cost', agg: 'sum', sort: 'category' });
    assert.deepEqual(d.categories, ['Closed', 'Open', '(blank)']);
    assert.deepEqual(d.series[0].values, [7.5, 15, 0]);
  });
  it('buckets date categories chronologically', () => {
    const d = buildChartData(rows, cols, { categoryColumnId: 'due', agg: 'count', dateBucket: 'month' });
    assert.deepEqual(d.categories, ['2026-01', '2026-02', '(blank)']);
    assert.deepEqual(d.series[0].values, [2, 2, 1]);
  });
  it('splits into series', () => {
    const d = buildChartData(rows, cols, { categoryColumnId: 'status', seriesColumnId: 'done', agg: 'count', sort: 'natural' });
    assert.deepEqual(d.categories, ['Open', 'Closed', '(blank)']);
    const byName = Object.fromEntries(d.series.map((s) => [s.name, s.values]));
    assert.deepEqual(byName.No, [2, null, 1]);
    assert.deepEqual(byName.Yes, [1, 1, null]);
  });
  it('lumps the tail into Other for additive aggregations only', () => {
    const many = Array.from({ length: 6 }, (_, i) => row(String(i), { status: `S${i}`, cost: i + 1 }));
    const sum = buildChartData(many, cols, { categoryColumnId: 'status', valueColumnId: 'cost', agg: 'sum', limit: 3 });
    assert.deepEqual(sum.categories, ['S5', 'S4', 'Other']);
    assert.deepEqual(sum.series[0].values, [6, 5, 10]);
    const avg = buildChartData(many, cols, { categoryColumnId: 'status', valueColumnId: 'cost', agg: 'avg', limit: 3 });
    assert.deepEqual(avg.categories, ['S5', 'S4', 'S3']);
  });
  it('returns nothing for an unknown category column and explains bad specs', () => {
    assert.deepEqual(buildChartData(rows, cols, { categoryColumnId: 'zzz', agg: 'count' }).categories, []);
    assert.match(chartSpecError({ categoryColumnId: 'zzz', agg: 'count' }, cols)!, /category/);
    assert.match(chartSpecError({ categoryColumnId: 'status', agg: 'sum' }, cols)!, /value column/);
    assert.match(chartSpecError({ categoryColumnId: 'status', agg: 'sum', valueColumnId: 'status' }, cols)!, /cannot be applied/);
    assert.equal(chartSpecError({ categoryColumnId: 'status', agg: 'sum', valueColumnId: 'cost' }, cols), null);
  });
  it('buckets dates', () => {
    assert.equal(bucketDate('2026-05-17', 'quarter'), '2026-Q2');
    assert.equal(bucketDate('2026-05-17', 'year'), '2026');
    assert.equal(bucketDate('2026-05-17', 'week'), '2026-05-11');
    assert.equal(bucketDate('2026-05-17', 'day'), '2026-05-17');
  });
});

describe('metricValue', () => {
  it('computes counts and numeric aggregates', () => {
    assert.equal(metricValue(rows, cols, 'count'), 5);
    assert.equal(metricValue(rows, cols, 'sum', 'cost'), 22.5);
    assert.equal(metricValue(rows, cols, 'sum', 'missing'), null);
    assert.equal(metricValue(rows, cols, 'max', 'due'), '2026-02-10');
  });
});
