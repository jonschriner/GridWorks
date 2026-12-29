import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  addDays,
  applyFilter,
  columnKind,
  dayKey,
  hideCollapsed,
  isConditionComplete,
  matchesCondition,
  operatorsFor,
  parseFilterDefinition,
  type CellValue,
  type Column,
  type FilterCondition,
  type FilterContext,
  type FilterDefinition,
  type FilterableRow,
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
const columns = [
  col('name', 'text'),
  col('qty', 'number'),
  col('pct', 'percent'),
  col('due', 'date'),
  col('done', 'checkbox'),
  col('who', 'contact'),
  col('status', 'dropdown', { choices: ['Open', 'Closed'] }),
  col('calc', 'formula', { format: 'number' }),
  col('calcDate', 'formula', { format: 'date' }),
  col('calcText', 'formula', { format: 'text' }),
];
// 2026-03-04 is a Wednesday
const ctx: FilterContext = { today: '2026-03-04', me: 'Me@HDRinc.com', contactNames: new Map([['pat@hdrinc.com', 'Pat Manager']]) };
const def = (conditions: FilterCondition[], extra: Partial<FilterDefinition> = {}): FilterDefinition => ({ match: 'all', showParents: true, conditions, ...extra });
const test = (column: string, cond: Omit<FilterCondition, 'columnId'>, value: CellValue | undefined) =>
  matchesCondition(columns.find((c) => c.id === column)!, value, { columnId: column, ...cond }, ctx);

describe('columnKind / operators', () => {
  it('maps column types and formula formats to kinds', () => {
    assert.equal(columnKind(columns[0]), 'text');
    assert.equal(columnKind(columns[2]), 'number');
    assert.equal(columnKind(columns[6]), 'text');
    assert.equal(columnKind(columns[7]), 'number');
    assert.equal(columnKind(columns[8]), 'date');
    assert.equal(columnKind(columns[9]), 'text');
    assert.equal(columnKind(col('c', 'formula', { format: 'currency' })), 'number');
    assert.equal(columnKind(col('c', 'formula')), 'text');
  });
  it('offers date conditions only for dates and checked/unchecked only for checkboxes', () => {
    assert.ok(operatorsFor('date').includes('nextNDays'));
    assert.ok(!operatorsFor('text').includes('nextNDays'));
    assert.deepEqual(operatorsFor('checkbox'), ['isChecked', 'isUnchecked']);
    assert.ok(operatorsFor('contact').includes('isMe'));
  });
});

describe('date helpers', () => {
  it('validates real calendar days and accepts date-times', () => {
    assert.equal(dayKey('2026-02-29'), null);
    assert.equal(dayKey('2024-02-29'), '2024-02-29');
    assert.equal(dayKey('2026-03-04T23:59:00Z'), '2026-03-04');
    assert.equal(dayKey('03/04/2026'), null);
    assert.equal(dayKey(20260304), null);
  });
  it('adds days across month and year boundaries', () => {
    assert.equal(addDays('2026-12-31', 1), '2027-01-01');
    assert.equal(addDays('2026-03-01', -1), '2026-02-28');
    assert.equal(addDays('2024-03-01', -1), '2024-02-29');
  });
});

describe('text conditions', () => {
  it('is / is not are case-insensitive and trim', () => {
    assert.ok(test('name', { operator: 'is', value: ' alpha ' }, 'ALPHA'));
    assert.ok(!test('name', { operator: 'is', value: 'alpha' }, 'alphabet'));
    assert.ok(test('name', { operator: 'isNot', value: 'alpha' }, 'beta'));
    assert.ok(test('name', { operator: 'isNot', value: 'alpha' }, null), 'blank is "not alpha"');
    assert.ok(!test('name', { operator: 'isNot', value: 'alpha' }, 'Alpha'));
  });
  it('contains / does not contain / starts with', () => {
    assert.ok(test('name', { operator: 'contains', value: 'ph' }, 'Alpha'));
    assert.ok(!test('name', { operator: 'contains', value: 'ph' }, null));
    assert.ok(test('name', { operator: 'notContains', value: 'ph' }, null), 'blank does not contain anything');
    assert.ok(!test('name', { operator: 'notContains', value: 'ph' }, 'Alpha'));
    assert.ok(test('name', { operator: 'startsWith', value: 'al' }, 'Alpha'));
    assert.ok(!test('name', { operator: 'startsWith', value: 'ph' }, 'Alpha'));
  });
  it('blank means null, undefined, empty or whitespace', () => {
    for (const v of [null, undefined, '', '   ']) {
      assert.ok(test('name', { operator: 'isBlank' }, v));
      assert.ok(!test('name', { operator: 'isNotBlank' }, v));
    }
    assert.ok(!test('name', { operator: 'isBlank' }, '0'));
    assert.ok(test('name', { operator: 'isNotBlank' }, 'x'));
  });
  it('matches numbers and booleans in text-formatted formula columns as text', () => {
    assert.ok(test('calcText', { operator: 'contains', value: '12' }, 1234));
    assert.ok(test('calcText', { operator: 'is', value: 'true' }, true));
  });
  it('dropdown is / is not', () => {
    assert.ok(test('status', { operator: 'is', value: 'open' }, 'Open'));
    assert.ok(test('status', { operator: 'isNot', value: 'Open' }, 'Closed'));
  });
});

describe('number conditions', () => {
  it('compares numerically, including zero and negatives', () => {
    assert.ok(test('qty', { operator: 'is', value: 0 }, 0));
    assert.ok(!test('qty', { operator: 'is', value: 0 }, null), 'blank is not zero');
    assert.ok(test('qty', { operator: 'greaterThan', value: -1 }, 0));
    assert.ok(!test('qty', { operator: 'greaterThan', value: 5 }, 5));
    assert.ok(test('qty', { operator: 'lessThan', value: '5.5' }, 5));
    assert.ok(test('qty', { operator: 'isNot', value: 3 }, 4));
  });
  it('between is inclusive and tolerant of reversed bounds', () => {
    assert.ok(test('qty', { operator: 'between', value: 1, value2: 3 }, 1));
    assert.ok(test('qty', { operator: 'between', value: 1, value2: 3 }, 3));
    assert.ok(test('qty', { operator: 'between', value: 3, value2: 1 }, 2));
    assert.ok(!test('qty', { operator: 'between', value: 1, value2: 3 }, 3.01));
  });
  it('non-numeric values (errors, text) never satisfy numeric comparisons but are not blank', () => {
    assert.ok(!test('calc', { operator: 'greaterThan', value: 0 }, '#CIRCULAR'));
    assert.ok(!test('calc', { operator: 'lessThan', value: 0 }, '#CIRCULAR'));
    assert.ok(test('calc', { operator: 'isNot', value: 0 }, '#CIRCULAR'));
    assert.ok(!test('calc', { operator: 'isBlank' }, '#CIRCULAR'));
    assert.ok(!test('qty', { operator: 'is', value: 1 }, '1'), 'a string in a number column is not a number');
  });
  it('percent values are stored as fractions', () => {
    assert.ok(test('pct', { operator: 'greaterThan', value: 0.5 }, 0.75));
  });
});

describe('date conditions', () => {
  it('is / before / after / between compare whole days', () => {
    assert.ok(test('due', { operator: 'is', value: '2026-03-04' }, '2026-03-04'));
    assert.ok(test('due', { operator: 'before', value: '2026-03-04' }, '2026-03-03'));
    assert.ok(!test('due', { operator: 'before', value: '2026-03-04' }, '2026-03-04'));
    assert.ok(test('due', { operator: 'after', value: '2026-03-04' }, '2026-03-05'));
    assert.ok(test('due', { operator: 'between', value: '2026-03-01', value2: '2026-03-04' }, '2026-03-04'));
    assert.ok(test('due', { operator: 'between', value: '2026-03-04', value2: '2026-03-01' }, '2026-03-02'));
    assert.ok(test('due', { operator: 'isNot', value: '2026-03-04' }, null));
  });
  it('today / past / future', () => {
    assert.ok(test('due', { operator: 'today' }, '2026-03-04'));
    assert.ok(!test('due', { operator: 'today' }, null));
    assert.ok(test('due', { operator: 'past' }, '2026-03-03'));
    assert.ok(!test('due', { operator: 'past' }, '2026-03-04'));
    assert.ok(test('due', { operator: 'future' }, '2026-03-05'));
    assert.ok(!test('due', { operator: 'future' }, 'garbage'));
  });
  it('last / next N days include today and both ends', () => {
    assert.ok(test('due', { operator: 'nextNDays', value: 7 }, '2026-03-11'));
    assert.ok(!test('due', { operator: 'nextNDays', value: 7 }, '2026-03-12'));
    assert.ok(test('due', { operator: 'nextNDays', value: 7 }, '2026-03-04'));
    assert.ok(!test('due', { operator: 'nextNDays', value: 7 }, '2026-03-03'));
    assert.ok(test('due', { operator: 'lastNDays', value: 7 }, '2026-02-25'));
    assert.ok(!test('due', { operator: 'lastNDays', value: 7 }, '2026-02-24'));
    assert.ok(test('due', { operator: 'nextNDays', value: 0 }, '2026-03-04'));
  });
  it('this week runs Sunday to Saturday; this month matches year and month', () => {
    assert.ok(test('due', { operator: 'thisWeek' }, '2026-03-01'));
    assert.ok(test('due', { operator: 'thisWeek' }, '2026-03-07'));
    assert.ok(!test('due', { operator: 'thisWeek' }, '2026-02-28'));
    assert.ok(!test('due', { operator: 'thisWeek' }, '2026-03-08'));
    assert.ok(test('due', { operator: 'thisMonth' }, '2026-03-31'));
    assert.ok(!test('due', { operator: 'thisMonth' }, '2025-03-15'));
  });
  it('handles a week that spans a year boundary', () => {
    const c = { ...ctx, today: '2027-01-01' }; // Friday
    const cond: FilterCondition = { columnId: 'due', operator: 'thisWeek' };
    assert.ok(matchesCondition(columns[3], '2026-12-27', cond, c));
    assert.ok(matchesCondition(columns[3], '2027-01-02', cond, c));
    assert.ok(!matchesCondition(columns[3], '2027-01-03', cond, c));
  });
  it('works on date-formatted formula columns and ignores unparseable dates', () => {
    assert.ok(test('calcDate', { operator: 'today' }, '2026-03-04'));
    assert.ok(!test('due', { operator: 'past' }, '2026-13-45'));
    assert.ok(!test('due', { operator: 'isBlank' }, 'not a date'));
  });
});

describe('checkbox and contact conditions', () => {
  it('checked / unchecked treat null and false as unchecked', () => {
    assert.ok(test('done', { operator: 'isChecked' }, true));
    assert.ok(!test('done', { operator: 'isChecked' }, false));
    assert.ok(!test('done', { operator: 'isChecked' }, null));
    assert.ok(test('done', { operator: 'isUnchecked' }, false));
    assert.ok(test('done', { operator: 'isUnchecked' }, null));
    assert.ok(!test('done', { operator: 'isUnchecked' }, true));
  });
  it('contact is me ignores case', () => {
    assert.ok(test('who', { operator: 'isMe' }, 'me@hdrinc.com'));
    assert.ok(!test('who', { operator: 'isMe' }, 'pat@hdrinc.com'));
    assert.ok(!test('who', { operator: 'isMe' }, null));
    assert.ok(test('who', { operator: 'isNotMe' }, 'pat@hdrinc.com'));
    assert.ok(test('who', { operator: 'isNotMe' }, null));
  });
  it('contact is / contains match the email or the display name', () => {
    assert.ok(test('who', { operator: 'is', value: 'pat@hdrinc.com' }, 'pat@hdrinc.com'));
    assert.ok(test('who', { operator: 'is', value: 'Pat Manager' }, 'pat@hdrinc.com'));
    assert.ok(test('who', { operator: 'contains', value: 'manager' }, 'pat@hdrinc.com'));
    assert.ok(test('who', { operator: 'notContains', value: 'jon' }, 'pat@hdrinc.com'));
    assert.ok(!test('who', { operator: 'contains', value: 'jon' }, null));
  });
});

describe('isConditionComplete', () => {
  it('requires operands, and rejects operators that do not fit the column kind', () => {
    assert.ok(!isConditionComplete({ columnId: 'x', operator: 'contains', value: '' }, 'text'));
    assert.ok(!isConditionComplete({ columnId: 'x', operator: 'contains', value: '  ' }, 'text'));
    assert.ok(isConditionComplete({ columnId: 'x', operator: 'isBlank' }, 'text'));
    assert.ok(!isConditionComplete({ columnId: 'x', operator: 'greaterThan', value: 'abc' }, 'number'));
    assert.ok(!isConditionComplete({ columnId: 'x', operator: 'between', value: 1 }, 'number'));
    assert.ok(isConditionComplete({ columnId: 'x', operator: 'between', value: 1, value2: '2' }, 'number'));
    assert.ok(!isConditionComplete({ columnId: 'x', operator: 'is', value: '2026-02-30' }, 'date'));
    assert.ok(!isConditionComplete({ columnId: 'x', operator: 'nextNDays', value: 1.5 }, 'date'));
    assert.ok(!isConditionComplete({ columnId: 'x', operator: 'nextNDays', value: -1 }, 'date'));
    assert.ok(!isConditionComplete({ columnId: 'x', operator: 'contains', value: 'a' }, 'date'));
    assert.ok(isConditionComplete({ columnId: 'x', operator: 'today' }, 'date'));
  });
});

interface R extends FilterableRow {
  depth: number;
}
const row = (id: string, parentId: string | null, values: Record<string, CellValue>): R => ({ id, parentId, depth: 0, values });
// Phase1
//   T1 (done)
//   T2
//     T2a (done)
//   T3 (done)
// Phase2
//   U1
//     U1a (done)
const tree = (): R[] => [
  row('P1', null, { name: 'Phase 1', done: false, qty: 1 }),
  row('T1', 'P1', { name: 'Task 1', done: true, qty: 5 }),
  row('T2', 'P1', { name: 'Task 2', done: false, qty: 7 }),
  row('T2a', 'T2', { name: 'Task 2a', done: true, qty: null }),
  row('T3', 'P1', { name: 'Task 3', done: true, qty: 2 }),
  row('P2', null, { name: 'Phase 2', done: false, qty: 0 }),
  row('U1', 'P2', { name: 'Unit 1', done: false, qty: 9 }),
  row('U1a', 'U1', { name: 'Unit 1a', done: true, qty: 4 }),
];
const ids = (rows: { id: string }[]) => rows.map((r) => r.id);
const checked = def([{ columnId: 'done', operator: 'isChecked' }]);

describe('applyFilter', () => {
  it('evaluates nested AND/OR groups', () => {
    const nested: FilterDefinition = {
      match: 'all', showParents: false,
      conditions: [
        { match: 'any', conditions: [
          { columnId: 'name', operator: 'is', value: 'Task 1' },
          { columnId: 'name', operator: 'is', value: 'Task 3' },
        ] },
        { columnId: 'done', operator: 'isChecked' },
      ],
    };
    assert.deepEqual(ids(applyFilter(tree(), columns, nested, ctx).rows), ['T1', 'T3']);
  });
  it('is inactive without a definition or without usable conditions', () => {
    assert.equal(applyFilter(tree(), columns, null, ctx).active, false);
    assert.equal(applyFilter(tree(), columns, def([]), ctx).rows.length, 8);
    const incomplete = applyFilter(tree(), columns, def([{ columnId: 'name', operator: 'contains', value: '' }]), ctx);
    assert.equal(incomplete.active, false);
    assert.equal(incomplete.rows.length, 8);
  });
  it('ignores conditions on deleted columns instead of hiding every row', () => {
    const r = applyFilter(tree(), columns, def([{ columnId: 'gone', operator: 'is', value: 'x' }]), ctx);
    assert.equal(r.active, false);
    assert.equal(r.rows.length, 8);
  });
  it('shows ancestors of matches but not unmatched siblings or children', () => {
    const r = applyFilter(tree(), columns, checked, ctx);
    assert.deepEqual(ids(r.rows), ['P1', 'T1', 'T2', 'T2a', 'T3', 'P2', 'U1', 'U1a']);
    assert.deepEqual([...r.matchIds], ['T1', 'T2a', 'T3', 'U1a']);
    const narrow = applyFilter(tree(), columns, def([{ columnId: 'name', operator: 'is', value: 'Task 2a' }]), ctx);
    assert.deepEqual(ids(narrow.rows), ['P1', 'T2', 'T2a']);
    assert.deepEqual([...narrow.matchIds], ['T2a']);
  });
  it('shows only matches (original order, no parents) when showParents is off', () => {
    const r = applyFilter(tree(), columns, { ...checked, showParents: false }, ctx);
    assert.deepEqual(ids(r.rows), ['T1', 'T2a', 'T3', 'U1a']);
  });
  it('a matching parent does not drag in its non-matching children', () => {
    const r = applyFilter(tree(), columns, def([{ columnId: 'name', operator: 'is', value: 'Phase 1' }]), ctx);
    assert.deepEqual(ids(r.rows), ['P1']);
  });
  it('combines conditions with AND or OR, including several on one column', () => {
    const both = [
      { columnId: 'qty', operator: 'greaterThan', value: 1 },
      { columnId: 'qty', operator: 'lessThan', value: 8 },
    ] as FilterCondition[];
    assert.deepEqual([...applyFilter(tree(), columns, def(both, { showParents: false }), ctx).matchIds], ['T1', 'T2', 'T3', 'U1a']);
    const either = [
      { columnId: 'qty', operator: 'is', value: 9 },
      { columnId: 'name', operator: 'startsWith', value: 'phase' },
    ] as FilterCondition[];
    assert.deepEqual([...applyFilter(tree(), columns, def(either, { match: 'any', showParents: false }), ctx).matchIds], ['P1', 'P2', 'U1']);
    assert.equal(applyFilter(tree(), columns, def(either, { match: 'all' }), ctx).rows.length, 0);
  });
  it('returns zero rows (still active) when nothing matches', () => {
    const r = applyFilter(tree(), columns, def([{ columnId: 'name', operator: 'is', value: 'nothing' }]), ctx);
    assert.equal(r.active, true);
    assert.equal(r.rows.length, 0);
  });
  it('treats rows whose parent is missing as top-level and survives parent cycles', () => {
    const rows = [row('a', 'ghost', { name: 'a' }), row('b', 'c', { name: 'b' }), row('c', 'b', { name: 'c' })];
    const r = applyFilter(rows, columns, def([{ columnId: 'name', operator: 'is', value: 'b' }]), ctx);
    assert.deepEqual(ids(r.rows), ['b', 'c']);
  });
  it('does not mutate its input', () => {
    const rows = tree();
    applyFilter(rows, columns, checked, ctx);
    assert.equal(rows.length, 8);
  });
});

describe('hideCollapsed', () => {
  it('hides every descendant of a collapsed row', () => {
    assert.deepEqual(ids(hideCollapsed(tree(), new Set(['P1']))), ['P1', 'P2', 'U1', 'U1a']);
    assert.deepEqual(ids(hideCollapsed(tree(), new Set(['T2', 'U1']))), ['P1', 'T1', 'T2', 'T3', 'P2', 'U1']);
  });
  it('uses the full tree so a collapsed grandparent hides a match whose parent was filtered out', () => {
    const all = tree();
    const subset = all.filter((r) => r.id !== 'T2');
    assert.deepEqual(ids(hideCollapsed(subset, new Set(['T2']), all)), ['P1', 'T1', 'T3', 'P2', 'U1', 'U1a']);
    assert.deepEqual(ids(hideCollapsed(subset, new Set(['P1']), all)), ['P1', 'P2', 'U1', 'U1a']);
  });
  it('terminates on parent cycles', () => {
    const rows = [row('b', 'c', {}), row('c', 'b', {})];
    assert.equal(hideCollapsed(rows, new Set(['x'])).length, 2);
  });
});

describe('parseFilterDefinition', () => {
  it('normalises defaults and strips unknown properties', () => {
    const r = parseFilterDefinition({ conditions: [{ columnId: 'a', operator: 'is', value: 'x', extra: 1 }] });
    assert.deepEqual(r, { ok: true, value: { match: 'all', showParents: true, conditions: [{ columnId: 'a', operator: 'is', value: 'x' }] } });
  });
  it('rejects malformed input', () => {
    for (const bad of [null, [], 'x', {}, { conditions: 'x' }, { match: 'xor', conditions: [] }, { showParents: 'yes', conditions: [] }]) {
      assert.equal(parseFilterDefinition(bad).ok, false, JSON.stringify(bad));
    }
    const cond = (c: unknown) => parseFilterDefinition({ conditions: [c] }).ok;
    assert.equal(cond({ columnId: 'a', operator: 'bogus' }), false);
    assert.equal(cond({ operator: 'is' }), false);
    assert.equal(cond({ columnId: 'a', operator: 'is', value: { a: 1 } }), false);
    assert.equal(cond({ columnId: 'a', operator: 'is', value: Infinity }), false);
    assert.equal(cond({ columnId: 'a', operator: 'is', value: 'x'.repeat(501) }), false);
    assert.equal(cond(7), false);
    assert.equal(parseFilterDefinition({ conditions: Array.from({ length: 101 }, () => ({ columnId: 'a', operator: 'isBlank' })) }).ok, false);
  });
});
