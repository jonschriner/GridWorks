import { test } from 'node:test';
import assert from 'node:assert/strict';
import type { Column } from '@gridworks/shared';
import { capturedWorkflows, convertWorkflow, findRoutingGroups, summarize } from '../automation-import.js';

const col = (id: string, name: string, type: Column['type'] = 'text') => ({ id, name, type }) as Column;
const columns = [col('c1', 'Status', 'dropdown'), col('c2', 'Due', 'date'), col('c3', 'Owner', 'contact'), col('c4', 'Done', 'checkbox'), col('c5', "Owner's Note")];

const wf = (trigger: string, actions: string, recipients = '', name = 'Rule') => ({ name, status: 'Active', trigger, actions, recipients });
const conv = (w: ReturnType<typeof wf>) => convertWorkflow(capturedWorkflows([w])[0], columns);

test('parses row triggers with conditions', () => {
  const r = conv(wf("When rows are changed AND when 'Status' changes to 'Open'", 'Clear a cell'));
  assert.equal(r.definition?.trigger.type, 'row_changed');
  assert.deepEqual((r.definition?.trigger as { when: { conditions: unknown[] } }).when.conditions, [{ columnId: 'c1', op: 'changes_to', value: 'Open' }]);
});

test('maps any value, is, one-of, checkbox values and apostrophes in column names', () => {
  const a = conv(wf("When rows are added AND when 'Status' is Any Value", 'Lock a row'));
  const b = conv(wf("When rows are added AND when 'Status' is 'Open'", 'Lock a row'));
  const c = conv(wf("When rows are changed AND when 'Status' changes to one of 'A', 'B'", 'Lock a row'));
  const d = conv(wf("When rows are changed AND when 'Done' changes to 'Checked'", 'Lock a row'));
  const e = conv(wf("When rows are changed AND when 'Owner's Note' changes to Any Value", 'Lock a row'));
  const cond = (x: typeof a) => (x.definition?.trigger as { when: { conditions: unknown[] } }).when.conditions[0];
  assert.deepEqual(cond(a), { columnId: 'c1', op: 'is_not_blank' });
  assert.deepEqual(cond(b), { columnId: 'c1', op: 'equals', value: 'Open' });
  assert.deepEqual(cond(c), { columnId: 'c1', op: 'changes_to_one_of', values: ['A', 'B'] });
  assert.deepEqual(cond(d), { columnId: 'c4', op: 'changes_to', value: true });
  assert.deepEqual(cond(e), { columnId: 'c5', op: 'changes' });
  assert.equal(a.outcome, 'converted');
});

test('converts date triggers with offsets and 12h times', () => {
  const r = conv(wf("1 week before a date on 'Due' at 12:30 PM", 'Lock a row'));
  assert.deepEqual(r.definition?.trigger, { type: 'date_reached', columnId: 'c2', offsetDays: -7, time: '12:30' });
  const s = conv(wf("Based on a date on 'Due' at 12:05 AM", 'Lock a row'));
  assert.deepEqual(s.definition?.trigger, { type: 'date_reached', columnId: 'c2', offsetDays: 0, time: '00:05' });
  assert.equal(conv(wf("3 days after a date on 'Due' at 9:00 PM", 'Lock a row')).definition?.trigger.type, 'date_reached');
});

test('multiple clauses become match any', () => {
  const r = conv(wf("When rows are added or changed AND when 'Status' changes to 'A', or when 'Due' changes to Any Value", 'Lock a row'));
  assert.equal((r.definition?.trigger as { when: { match: string } }).when.match, 'any');
});

test('drafts missing action parameters as gaps, never as complete', () => {
  const r = conv(wf("When rows are changed AND when 'Status' changes to 'Open'", 'Change a cell, Alert someone', "Contacts in 'Owner', Some Person"));
  assert.equal(r.outcome, 'partial');
  assert.ok(r.gaps.length > 0);
  assert.ok(r.notes.some((n) => /named person/.test(n)));
  assert.equal(r.definition?.actions.length, 2);
  assert.ok(!JSON.stringify(r).includes('Some Person'));
});

test('reports unsupported actions and triggers instead of dropping silently', () => {
  const approval = conv(wf("When rows are added AND when 'Status' is 'Open'", 'Request an approval, Lock a row'));
  assert.equal(approval.outcome, 'partial');
  assert.ok(approval.dropped.some((d) => /approval/i.test(d)));
  assert.equal(conv(wf("When rows are added", 'Request an approval')).outcome, 'unconvertible');
  assert.equal(conv(wf('Whenever', 'Lock a row')).outcome, 'unconvertible');
  assert.equal(conv(wf('When rows are changed AND when an attachment is added or changed', 'Lock a row')).outcome, 'unconvertible');
  assert.equal(conv(wf("When rows are added AND when 'Missing' is 'x'", 'Lock a row')).outcome, 'partial');
});

test('tolerates odd payload shapes', () => {
  assert.deepEqual(capturedWorkflows({ workflows: [wf('x', 'y')] }).length, 1);
  assert.equal(capturedWorkflows(null).length, 0);
  assert.equal(convertWorkflow(capturedWorkflows([42])[0], columns).outcome, 'unconvertible');
});

test('detects routing-table groups of near-identical rules', () => {
  const rules = ['A', 'B', 'C'].map((v, i) => conv(wf(`When rows are changed AND when 'Status' changes to '${v}'`, 'Alert someone', "Contacts in 'Owner'", `Rule ${i}`)));
  rules.push(conv(wf("When rows are added", 'Lock a row')));
  const groups = findRoutingGroups(rules);
  assert.equal(groups.length, 1);
  assert.equal(groups[0].rules.length, 3);
  assert.ok(['A', 'B', 'C'].every((v) => groups[0].variants.includes(v)));
  assert.deepEqual(summarize(rules), { total: 4, converted: 1, partial: 3, unconvertible: 0 });
});

test('uses API alert details: emails, mapped columns, subject and message', () => {
  const api = { kind: 'notify', emails: ['a@x.com'], recipientColumnIds: ['c3', 'gone'], subject: 'Hi {{c:c1}}', message: 'Due {{c:c2}} {{c:gone}}', includeAll: false, includedColumnIds: ['c1', 'gone'] };
  const r = convertWorkflow(capturedWorkflows([{ ...wf('When rows are added', 'Alert someone', "Contacts in 'Owner'"), api }])[0], columns);
  assert.deepEqual(r.definition?.actions[0], {
    type: 'notify',
    recipients: [{ type: 'email', email: 'a@x.com' }, { type: 'column', columnId: 'c3' }],
    subject: 'Hi {{c:c1}}',
    message: 'Due {{c:c2}} ',
    includeColumnIds: ['c1'],
  });
  assert.deepEqual(r.gaps, []);
});
