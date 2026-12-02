import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  DefinitionError,
  checkDefinition,
  dateInZone,
  dateTriggerDue,
  evaluateCondition,
  evaluateGroup,
  isValidTimeZone,
  parseDefinition,
  renderTemplate,
  sameValue,
  type AutomationDefinition,
  type Column,
  type Condition,
} from '../index.js';

const column = (id: string, name: string, type: Column['type'] = 'text'): Column => ({ id, sheetId: 's', name, type, options: {}, formula: null, position: 0, width: 100, isPrimary: false });
const cols = [column('a', 'Status', 'dropdown'), column('b', 'Due', 'date'), column('f', 'Calc', 'formula')];
const ctx = (values: Record<string, string | number | boolean | null>, changes: Record<string, { from: string | null; to: string | null }> = {}) => ({
  values,
  changes: Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, { columnId: k, ...v }])),
});
const cond = (c: Condition) => c;

describe('automation conditions', () => {
  it('transition operators need a previous -> new change', () => {
    const changed = ctx({ a: 'Done' }, { a: { from: 'Open', to: 'Done' } });
    assert.ok(evaluateCondition(cond({ columnId: 'a', op: 'changes' }), changed));
    assert.ok(evaluateCondition(cond({ columnId: 'a', op: 'changes_to', value: 'done' }), changed));
    assert.ok(evaluateCondition(cond({ columnId: 'a', op: 'changes_from', value: 'Open' }), changed));
    assert.ok(evaluateCondition(cond({ columnId: 'a', op: 'changes_to_one_of', values: ['X', 'Done'] }), changed));
    assert.ok(!evaluateCondition(cond({ columnId: 'a', op: 'changes_to', value: 'Open' }), changed));
    assert.ok(!evaluateCondition(cond({ columnId: 'a', op: 'changes' }), ctx({ a: 'Done' })), 'no change recorded');
    assert.ok(!evaluateCondition(cond({ columnId: 'a', op: 'changes' }), ctx({ a: 'Done' }, { a: { from: 'Done', to: 'DONE' } })), 'same value after normalising');
  });

  it('state operators look at the current row', () => {
    const row = ctx({ a: 'In Progress', n: 5, e: null });
    assert.ok(evaluateCondition(cond({ columnId: 'a', op: 'contains', value: 'progress' }), row));
    assert.ok(evaluateCondition(cond({ columnId: 'e', op: 'is_blank' }), row));
    assert.ok(evaluateCondition(cond({ columnId: 'a', op: 'is_not_blank' }), row));
    assert.ok(evaluateCondition(cond({ columnId: 'n', op: 'greater_than', value: 4 }), row));
    assert.ok(!evaluateCondition(cond({ columnId: 'n', op: 'less_than', value: 4 }), row));
    assert.ok(!evaluateCondition(cond({ columnId: 'e', op: 'greater_than', value: 0 }), row), 'blank never compares');
    assert.ok(evaluateCondition(cond({ columnId: 'a', op: 'one_of', values: ['x', 'in progress'] }), row));
  });

  it('groups combine with all/any and an empty group matches', () => {
    const row = ctx({ a: 'x', n: 1 });
    const yes = cond({ columnId: 'a', op: 'equals', value: 'x' });
    const no = cond({ columnId: 'n', op: 'equals', value: 2 });
    assert.ok(evaluateGroup({ match: 'all', conditions: [] }, row));
    assert.ok(evaluateGroup({ match: 'any', conditions: [yes, no] }, row));
    assert.ok(!evaluateGroup({ match: 'all', conditions: [yes, no] }, row));
  });

  it('sameValue treats blanks, case and numbers loosely', () => {
    assert.ok(sameValue(null, ''));
    assert.ok(sameValue(' Done ', 'done'));
    assert.ok(sameValue(3, '3'));
    assert.ok(!sameValue(null, 0));
  });
});

describe('automation templates', () => {
  it('fills column and variable references; unknown ones render empty', () => {
    assert.equal(renderTemplate('{{c:a}} on {{ sheet }} {{c:gone}}{{nope}}!', { a: 'Done' }, { sheet: 'S' }), 'Done on S !');
    assert.equal(renderTemplate('{{c:t}}/{{c:n}}', { t: true, n: null }), 'Yes/');
  });
});

describe('date triggers', () => {
  it('computes the due instant in the zone, including offsets and DST', () => {
    assert.equal(dateTriggerDue('2030-06-10', -1, '09:00', 'UTC'), Date.parse('2030-06-09T09:00:00Z'));
    assert.equal(dateTriggerDue('2030-06-10T00:00:00Z', 14, '17:30', 'UTC'), Date.parse('2030-06-24T17:30:00Z'));
    assert.equal(dateTriggerDue('2032-07-01', 0, '09:00', 'America/Denver'), Date.parse('2032-07-01T15:00:00Z'), 'MDT is UTC-6');
    assert.equal(dateTriggerDue('2032-01-15', 0, '09:00', 'America/Denver'), Date.parse('2032-01-15T16:00:00Z'), 'MST is UTC-7');
    assert.equal(dateTriggerDue('2032-03-14', 0, '09:00', 'America/Denver'), Date.parse('2032-03-14T15:00:00Z'), 'day DST starts, offset taken at the target instant');
    assert.equal(dateTriggerDue('not a date', 0, '09:00', 'UTC'), null);
    assert.equal(dateTriggerDue(null, 0, '09:00', 'UTC'), null);
  });

  it('formats an instant as a calendar date in a zone', () => {
    assert.equal(dateInZone(Date.parse('2030-06-10T02:00:00Z'), 'America/Denver'), '2030-06-09');
    assert.ok(isValidTimeZone('Europe/London'));
    assert.ok(!isValidTimeZone('Mars/Base'));
  });
});

describe('definition parsing and checking', () => {
  const base = { trigger: { type: 'row_added' }, conditions: { match: 'all', conditions: [] }, actions: [{ type: 'lock_row' }] };

  it('parses untrusted JSON, dropping unknown properties', () => {
    const def = parseDefinition({ ...base, extra: 1, actions: [{ type: 'set_cell', columnId: 'a', value: 'x', evil: true }] });
    assert.deepEqual(def.actions[0], { type: 'set_cell', columnId: 'a', value: 'x' });
    assert.deepEqual(def.trigger, { type: 'row_added', when: { match: 'all', conditions: [] } });
  });

  it('rejects malformed definitions', () => {
    for (const bad of [null, { ...base, actions: [] }, { ...base, actions: [{ type: 'rm_rf' }] }, { ...base, trigger: { type: 'date_reached', time: '25:00' } }, { ...base, trigger: { type: 'nope' } }, { ...base, actions: [{ type: 'set_cell', columnId: 'a', value: {} }] }]) {
      assert.throws(() => parseDefinition(bad), DefinitionError);
    }
  });

  it('separates unknown columns (errors) from unfinished drafts (gaps)', () => {
    const def = (over: Partial<AutomationDefinition>): AutomationDefinition => ({ ...parseDefinition(base), ...over });
    assert.deepEqual(checkDefinition(def({}), cols), { errors: [], gaps: [] });
    const unknown = checkDefinition(def({ actions: [{ type: 'set_cell', columnId: 'zzz', value: 1 }] }), cols);
    assert.equal(unknown.errors.length, 1);
    const draft = checkDefinition(def({ actions: [{ type: 'set_cell', columnId: '', value: 1 }, { type: 'move_row', destination: { sheetId: '', position: 'bottom' } }, { type: 'notify', recipients: [], subject: '', message: '', includeColumnIds: [] }] }), cols);
    assert.equal(draft.errors.length, 0);
    assert.equal(draft.gaps.length, 3);
  });

  it('forbids transitions outside the trigger and writes to formula columns', () => {
    const d = parseDefinition({ ...base, conditions: { match: 'all', conditions: [{ columnId: 'a', op: 'changes' }] }, actions: [{ type: 'set_cell', columnId: 'f', value: 1 }] });
    assert.equal(checkDefinition(d, cols).errors.length, 2);
  });
});
