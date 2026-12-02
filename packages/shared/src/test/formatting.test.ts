import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  addUnits,
  contrastRatio,
  effectiveTextColor,
  mergeStyles,
  parseRuleDefinition,
  prepareRules,
  readableTextColor,
  resolveRowStyles,
  sanitizeStyle,
  withoutColumn,
  type CfColumn,
  type CfCondition,
  type CfGroup,
  type CfRuleDefinition,
  type CellStyle,
} from '../index.js';

const columns: CfColumn[] = [
  { id: 'status', type: 'dropdown' },
  { id: 'due', type: 'date' },
  { id: 'qty', type: 'number' },
  { id: 'pct', type: 'percent' },
  { id: 'done', type: 'checkbox' },
  { id: 'owner', type: 'contact' },
  { id: 'note', type: 'text' },
  { id: 'calc', type: 'formula' },
];
const ctx = { today: '2026-03-15' };

const cond = (columnId: string, op: CfCondition['op'], extra: Partial<CfCondition> = {}): CfCondition => ({ type: 'condition', columnId, op, ...extra });
const and = (...items: CfGroup['items']): CfGroup => ({ type: 'group', op: 'and', items });
const or = (...items: CfGroup['items']): CfGroup => ({ type: 'group', op: 'or', items });
const rule = (condition: CfGroup, style: CellStyle, over: Partial<CfRuleDefinition & { position: number }> = {}) => ({
  name: null,
  enabled: true,
  position: 1,
  scope: { type: 'row' } as const,
  condition,
  style,
  ...over,
});

const matches = (c: CfCondition, values: Record<string, string | number | boolean | null>) =>
  Object.keys(resolveRowStyles({ rules: [rule(and(c), { bold: true }, { scope: { type: 'columns', columnIds: ['note'] } })], columns, values, ctx })).length > 0;

describe('condition operators', () => {
  it('eq / neq compare case-insensitively, numerically and by date', () => {
    assert.ok(matches(cond('status', 'eq', { values: ['complete', 'Done'] }), { status: 'Complete' }));
    assert.ok(!matches(cond('status', 'eq', { values: ['Complete'] }), { status: 'Open' }));
    assert.ok(!matches(cond('status', 'eq', { values: ['Complete'] }), { status: null }));
    assert.ok(matches(cond('qty', 'eq', { values: [5] }), { qty: 5 }));
    assert.ok(matches(cond('note', 'eq', { values: [5] }), { note: '5.0' }));
    assert.ok(matches(cond('due', 'eq', { values: ['2026-03-01'] }), { due: '2026-03-01' }));
    assert.ok(matches(cond('status', 'neq', { values: ['Complete', 'Cancelled'] }), { status: 'Open' }));
    assert.ok(!matches(cond('status', 'neq', { values: ['Complete', 'Cancelled'] }), { status: 'cancelled' }));
    assert.ok(matches(cond('status', 'neq', { values: ['Complete'] }), { status: null }), 'blank is not equal to anything');
  });

  it('text operators', () => {
    assert.ok(matches(cond('note', 'contains', { values: ['risk'] }), { note: 'High RISK item' }));
    assert.ok(!matches(cond('note', 'contains', { values: ['risk'] }), { note: null }));
    assert.ok(matches(cond('note', 'notContains', { values: ['risk'] }), { note: null }));
    assert.ok(matches(cond('note', 'startsWith', { values: ['hi'] }), { note: 'High' }));
    assert.ok(matches(cond('note', 'endsWith', { values: ['gh'] }), { note: 'High' }));
    assert.ok(matches(cond('owner', 'contains', { values: ['@example.com'] }), { owner: 'a@example.com' }));
  });

  it('blank / notBlank treat empty strings, whitespace and unchecked boxes as blank', () => {
    for (const v of [null, '', '   ']) assert.ok(matches(cond('note', 'blank'), { note: v }));
    assert.ok(matches(cond('note', 'notBlank'), { note: 'x' }));
    assert.ok(matches(cond('qty', 'notBlank'), { qty: 0 }), 'zero is not blank');
    assert.ok(matches(cond('done', 'blank'), { done: false }));
    assert.ok(matches(cond('done', 'notBlank'), { done: true }));
  });

  it('comparisons work on numbers, percents, dates and numeric strings; not on text', () => {
    assert.ok(matches(cond('qty', 'gt', { values: [3] }), { qty: 4 }));
    assert.ok(!matches(cond('qty', 'gt', { values: [3] }), { qty: 3 }));
    assert.ok(matches(cond('qty', 'gte', { values: [3] }), { qty: 3 }));
    assert.ok(matches(cond('qty', 'lt', { values: [3] }), { qty: 2 }));
    assert.ok(matches(cond('pct', 'lte', { values: [0.5] }), { pct: 0.5 }));
    assert.ok(matches(cond('note', 'gt', { values: [10] }), { note: '12' }));
    assert.ok(matches(cond('due', 'lt', { values: ['2026-04-01'] }), { due: '2026-03-31' }));
    assert.ok(!matches(cond('due', 'gt', { values: ['2026-04-01'] }), { due: null }));
    assert.ok(!matches(cond('note', 'gt', { values: [1] }), { note: 'abc' }));
    assert.ok(!matches(cond('qty', 'lt', { values: [1] }), { qty: null }), 'blank never compares');
  });

  it('checkbox operators', () => {
    assert.ok(matches(cond('done', 'checked'), { done: true }));
    assert.ok(!matches(cond('done', 'checked'), { done: false }));
    assert.ok(matches(cond('done', 'unchecked'), { done: false }));
    assert.ok(matches(cond('done', 'unchecked'), { done: null }));
  });

  it('relative date operators use the supplied today', () => {
    assert.ok(matches(cond('due', 'today'), { due: '2026-03-15' }));
    assert.ok(matches(cond('due', 'yesterday'), { due: '2026-03-14' }));
    assert.ok(matches(cond('due', 'tomorrow'), { due: '2026-03-16' }));
    assert.ok(matches(cond('due', 'past'), { due: '2026-03-14' }));
    assert.ok(!matches(cond('due', 'past'), { due: '2026-03-15' }));
    assert.ok(matches(cond('due', 'future'), { due: '2026-03-16' }));
    assert.ok(!matches(cond('due', 'future'), { due: null }));
    assert.ok(matches(cond('due', 'inLast', { amount: 3, unit: 'day' }), { due: '2026-03-12' }));
    assert.ok(!matches(cond('due', 'inLast', { amount: 3, unit: 'day' }), { due: '2026-03-11' }));
    assert.ok(!matches(cond('due', 'inLast', { amount: 3, unit: 'day' }), { due: '2026-03-16' }));
    assert.ok(matches(cond('due', 'inNext', { amount: 1, unit: 'week' }), { due: '2026-03-22' }));
    assert.ok(!matches(cond('due', 'inNext', { amount: 1, unit: 'week' }), { due: '2026-03-23' }));
    assert.ok(matches(cond('due', 'inNext', { amount: 1, unit: 'month' }), { due: '2026-04-15' }));
    assert.ok(matches(cond('due', 'past'), { due: '2026-03-01T10:00:00Z' }), 'date-times use their date part');
  });

  it('formula columns are evaluated on their computed value', () => {
    assert.ok(matches(cond('calc', 'gt', { values: [100] }), { calc: 150 }));
    assert.ok(matches(cond('calc', 'past'), { calc: '2026-01-01' }));
    assert.ok(matches(cond('calc', 'eq', { values: ['ok'] }), { calc: 'OK' }));
  });

  it('formula errors and unknown columns never match', () => {
    assert.ok(!matches(cond('calc', 'blank'), { calc: '#DIV/0' }));
    assert.ok(!matches(cond('calc', 'neq', { values: ['x'] }), { calc: '#REF' }));
    assert.ok(!matches(cond('gone', 'blank'), {}));
  });

  it('addUnits clamps month ends', () => {
    assert.equal(addUnits('2026-01-31', 1, 'month'), '2026-02-28');
    assert.equal(addUnits('2026-03-31', -1, 'month'), '2026-02-28');
    assert.equal(addUnits('2026-03-15', -2, 'week'), '2026-03-01');
  });
});

describe('rule trees', () => {
  const values = { status: 'Open', due: '2026-03-10', done: false };

  it('AND / OR / nested groups', () => {
    const a = cond('status', 'eq', { values: ['Open'] });
    const b = cond('due', 'past');
    const c = cond('done', 'checked');
    const hit = (g: CfGroup) => Object.keys(resolveRowStyles({ rules: [rule(g, { bold: true })], columns, values, ctx })).length > 0;
    assert.ok(hit(and(a, b)));
    assert.ok(!hit(and(a, b, c)));
    assert.ok(hit(or(c, b)));
    assert.ok(!hit(or(c)));
    assert.ok(hit(and(a, or(c, b))));
    assert.ok(!hit(and()), 'empty group matches nothing');
  });
});

describe('resolveRowStyles precedence and scope', () => {
  const values = { status: 'Open', due: '2026-03-10', note: 'x' };
  const rules = prepareRules([
    rule(and(cond('status', 'eq', { values: ['Open'] })), { background: '#FFEBEE' }, { position: 2 }),
    rule(and(cond('status', 'eq', { values: ['Open'] })), { background: '#E7F5E9', bold: true }, { position: 1 }),
    rule(and(cond('status', 'eq', { values: ['Open'] })), { italic: true }, { position: 3, scope: { type: 'columns', columnIds: ['due'] } }),
    rule(and(cond('status', 'eq', { values: ['Open'] })), { strikethrough: true }, { position: 0, enabled: false }),
  ]);

  it('first rule wins per property; unset properties fall through; disabled rules are ignored', () => {
    const out = resolveRowStyles({ rules, columns, values, ctx });
    assert.deepEqual(out.status, { background: '#E7F5E9', bold: true });
    assert.deepEqual(out.due, { background: '#E7F5E9', bold: true, italic: true });
    assert.equal(Object.keys(out).length, columns.length, 'row scope paints every column');
    assert.ok(Object.values(out).every((s) => !s.strikethrough));
  });

  it('prepareRules orders by position and drops disabled rules', () => {
    assert.deepEqual(rules.map((r) => r.position), [1, 2, 3]);
  });

  it('rules override static formats per property, static fills the rest', () => {
    const out = resolveRowStyles({
      rules,
      columns,
      values,
      ctx,
      staticFormats: { status: { background: '#000000', color: '#FFFFFF', underline: true }, note: { italic: true } },
    });
    assert.deepEqual(out.status, { background: '#E7F5E9', color: '#FFFFFF', underline: true, bold: true });
    assert.deepEqual(out.note, { background: '#E7F5E9', bold: true, italic: true });
  });

  it('static formats appear even with no rules; unmatched cells are omitted', () => {
    const out = resolveRowStyles({ rules: [], columns, values, ctx, staticFormats: { note: { bold: true } } });
    assert.deepEqual(out, { note: { bold: true } });
    assert.deepEqual(resolveRowStyles({ rules, columns, values: { status: 'Closed' }, ctx }), {});
  });

  it('column scope ignores columns that no longer exist', () => {
    const r = rule(and(cond('status', 'eq', { values: ['Open'] })), { bold: true }, { scope: { type: 'columns', columnIds: ['due', 'ghost'] } });
    assert.deepEqual(Object.keys(resolveRowStyles({ rules: [r], columns, values, ctx })), ['due']);
  });
});

describe('style helpers', () => {
  it('picks readable text for fills', () => {
    assert.equal(readableTextColor('#991310'), '#FFFFFF');
    assert.equal(readableTextColor('#FEFF00'), '#000000');
    assert.equal(effectiveTextColor({ background: '#0B347D' }), '#FFFFFF');
    assert.equal(effectiveTextColor({ background: '#FFFFFF', color: '#E5E5E5' }), '#E5E5E5', 'explicit colours are honoured');
    assert.equal(effectiveTextColor({ bold: true }), undefined);
    assert.ok(contrastRatio('#000000', '#FFFFFF') > 20);
  });

  it('mergeStyles and sanitizeStyle', () => {
    assert.deepEqual(mergeStyles({ bold: true, color: '#111111' }, { color: '#222222', italic: true }), { bold: true, color: '#222222', italic: true });
    assert.deepEqual(sanitizeStyle({ background: '#abcdef', bold: false, italic: true, junk: 1 }), { background: '#ABCDEF', italic: true });
    assert.equal(sanitizeStyle({ background: 'red' }), null);
    assert.equal(sanitizeStyle({ bold: 'yes' }), null);
    assert.equal(sanitizeStyle([]), null);
  });
});

describe('parseRuleDefinition', () => {
  const ids = new Set(['status', 'due']);
  const good = {
    name: ' Overdue ',
    condition: { type: 'group', op: 'and', items: [{ type: 'condition', columnId: 'due', op: 'past' }] },
    scope: { type: 'columns', columnIds: ['due', 'due'] },
    style: { background: '#ffebee', bold: true },
  };

  it('accepts and normalises a valid rule', () => {
    const r = parseRuleDefinition(good, ids);
    assert.ok(r.ok);
    assert.equal(r.value.name, 'Overdue');
    assert.equal(r.value.enabled, true);
    assert.deepEqual(r.value.scope, { type: 'columns', columnIds: ['due'] });
    assert.equal(r.value.style.background, '#FFEBEE');
  });

  it('rejects bad input', () => {
    const bad = (patch: object) => assert.equal(parseRuleDefinition({ ...good, ...patch }, ids).ok, false);
    bad({ style: {} });
    bad({ style: { background: 'nope' } });
    bad({ scope: { type: 'columns', columnIds: ['ghost'] } });
    bad({ scope: { type: 'columns', columnIds: [] } });
    bad({ condition: { type: 'group', op: 'and', items: [] } });
    bad({ condition: { type: 'group', op: 'xor', items: [] } });
    bad({ condition: and(cond('ghost', 'blank')) });
    bad({ condition: and(cond('status', 'eq')) });
    bad({ condition: and(cond('status', 'gt', { values: [1, 2] })) });
    bad({ condition: and(cond('due', 'inLast', { amount: 0, unit: 'day' })) });
    bad({ condition: and(cond('due', 'inLast', { amount: 2, unit: 'year' as never })) });
    bad({ condition: and(cond('status', 'nope' as never)) });
    bad({ enabled: 'yes' });
    assert.equal(parseRuleDefinition(null, ids).ok, false);
  });

  it('limits nesting depth', () => {
    let g: CfGroup = and(cond('due', 'past'));
    for (let i = 0; i < 6; i++) g = and(g);
    assert.equal(parseRuleDefinition({ ...good, condition: g }, ids).ok, false);
  });
});

describe('withoutColumn', () => {
  const base: CfRuleDefinition = {
    name: null,
    enabled: true,
    condition: and(cond('a', 'blank'), cond('b', 'blank')),
    scope: { type: 'columns', columnIds: ['a', 'c'] },
    style: { bold: true },
  };
  it('removes the column from the scope', () => {
    assert.deepEqual(withoutColumn(base, 'c')?.scope, { type: 'columns', columnIds: ['a'] });
  });
  it('drops rules whose AND condition or only target column is deleted', () => {
    assert.equal(withoutColumn(base, 'b'), null);
    assert.equal(withoutColumn({ ...base, scope: { type: 'columns', columnIds: ['c'] } }, 'c'), null);
  });
  it('narrows an OR group instead of dropping it', () => {
    const r = withoutColumn({ ...base, condition: or(cond('a', 'blank'), cond('b', 'blank')), scope: { type: 'row' } }, 'b');
    assert.deepEqual(r?.condition, or(cond('a', 'blank')));
  });
});
