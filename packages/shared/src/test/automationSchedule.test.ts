import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DefinitionError, checkDefinition, lastScheduledOccurrence, parseDefinition, type ScheduledTrigger } from '../automation.js';
import type { Column } from '../types.js';

const H = 3_600_000;
const D = 24 * H;
const t = (o: Partial<ScheduledTrigger> = {}): ScheduledTrigger => ({ type: 'scheduled', frequency: 'daily', weekdays: [], dayOfMonth: 1, time: '08:00', ...o });
const at = (iso: string) => Date.parse(iso);

describe('lastScheduledOccurrence', () => {
  it('daily: due once the time has passed, with a key naming that day', () => {
    assert.equal(lastScheduledOccurrence(t(), at('2030-06-10T07:59:00Z'), 'UTC', D)?.key, '2030-06-09T08:00');
    const now = lastScheduledOccurrence(t(), at('2030-06-10T08:00:00Z'), 'UTC', D);
    assert.equal(now?.key, '2030-06-10T08:00');
    assert.equal(now?.at, at('2030-06-10T08:00:00Z'));
    assert.equal(lastScheduledOccurrence(t(), at('2030-06-10T20:00:00Z'), 'UTC', D)?.key, '2030-06-10T08:00', 'still the same occurrence later that day');
  });

  it('does not reach back further than the lookback (a long outage skips, it does not replay)', () => {
    assert.equal(lastScheduledOccurrence(t(), at('2030-06-10T09:00:00Z'), 'UTC', 30 * 60_000), null);
    assert.equal(lastScheduledOccurrence(t(), at('2030-06-10T08:20:00Z'), 'UTC', 30 * 60_000)?.key, '2030-06-10T08:00');
  });

  it('weekly: only the chosen weekdays (2030-06-10 is a Monday)', () => {
    const mon = t({ frequency: 'weekly', weekdays: [1] });
    assert.equal(lastScheduledOccurrence(mon, at('2030-06-10T08:00:00Z'), 'UTC', D)?.key, '2030-06-10T08:00');
    assert.equal(lastScheduledOccurrence(mon, at('2030-06-12T10:00:00Z'), 'UTC', D), null, 'Wednesday');
    const monFri = t({ frequency: 'weekly', weekdays: [1, 5] });
    assert.equal(lastScheduledOccurrence(monFri, at('2030-06-14T09:00:00Z'), 'UTC', D)?.key, '2030-06-14T08:00', 'Friday');
  });

  it('monthly: a day that does not exist falls on the last day of the month', () => {
    const m31 = t({ frequency: 'monthly', dayOfMonth: 31 });
    assert.equal(lastScheduledOccurrence(m31, at('2030-02-28T08:00:00Z'), 'UTC', D)?.key, '2030-02-28T08:00');
    assert.equal(lastScheduledOccurrence(m31, at('2030-02-27T09:00:00Z'), 'UTC', D), null);
    assert.equal(lastScheduledOccurrence(m31, at('2032-02-29T08:00:00Z'), 'UTC', D)?.key, '2032-02-29T08:00', 'leap year');
    const m15 = t({ frequency: 'monthly', dayOfMonth: 15 });
    assert.equal(lastScheduledOccurrence(m15, at('2030-06-15T12:00:00Z'), 'UTC', D)?.key, '2030-06-15T08:00');
    assert.equal(lastScheduledOccurrence(m15, at('2030-06-16T12:00:00Z'), 'UTC', D), null, 'a day later is past the lookback');
  });

  it('works in the configured time zone, including across daylight saving', () => {
    // 08:00 in Denver is 14:00 UTC in June (MDT) and 15:00 UTC in January (MST)
    assert.equal(lastScheduledOccurrence(t(), at('2030-06-10T13:59:00Z'), 'America/Denver', D)?.key, '2030-06-09T08:00');
    assert.equal(lastScheduledOccurrence(t(), at('2030-06-10T14:00:00Z'), 'America/Denver', D)?.key, '2030-06-10T08:00');
    assert.equal(lastScheduledOccurrence(t(), at('2030-01-10T14:59:00Z'), 'America/Denver', D)?.key, '2030-01-09T08:00');
    assert.equal(lastScheduledOccurrence(t(), at('2030-01-10T15:00:00Z'), 'America/Denver', D)?.key, '2030-01-10T08:00');
  });
});

describe('parsing scheduled and approval rules', () => {
  const act = [{ type: 'lock_row' }];
  const parse = (trigger: unknown, actions: unknown[] = act) => parseDefinition({ trigger, actions });

  it('keeps sensible fields and drops the rest', () => {
    const d = parse({ type: 'scheduled', frequency: 'weekly', weekdays: [5, 1, 1], time: '07:30', extra: 'x' });
    assert.deepEqual(d.trigger, { type: 'scheduled', frequency: 'weekly', weekdays: [1, 5], dayOfMonth: 1, time: '07:30' });
    const daily = parse({ type: 'scheduled', frequency: 'daily', weekdays: [2] });
    assert.deepEqual((daily.trigger as ScheduledTrigger).weekdays, [], 'weekdays only matter when weekly');
  });

  it('rejects unusable schedules', () => {
    for (const bad of [
      { type: 'scheduled', frequency: 'weekly', weekdays: [] },
      { type: 'scheduled', frequency: 'weekly', weekdays: [7] },
      { type: 'scheduled', frequency: 'hourly' },
      { type: 'scheduled', frequency: 'daily', time: '25:00' },
      { type: 'scheduled', frequency: 'monthly', dayOfMonth: 32 },
      { type: 'scheduled', frequency: 'monthly', dayOfMonth: 0 },
    ]) assert.throws(() => parse(bad), DefinitionError, JSON.stringify(bad));
  });

  it('parses the approval trigger and action', () => {
    assert.deepEqual(parse({ type: 'approval_decided' }).trigger, { type: 'approval_decided', outcome: 'any' });
    assert.throws(() => parse({ type: 'approval_decided', outcome: 'maybe' }), DefinitionError);
    const d = parse({ type: 'approval_decided', outcome: 'approved' }, [{ type: 'request_approval', recipients: [{ type: 'email', email: 'A@B.com' }], message: 'ok?', expiresInDays: 999 }]);
    assert.deepEqual(d.actions[0], { type: 'request_approval', recipients: [{ type: 'email', email: 'a@b.com' }], message: 'ok?', statusColumnId: '', expiresInDays: 60 });
  });

  it('checks the approval status column and recipients against the sheet', () => {
    const col = (id: string, type: Column['type'], options: Column['options'] = {}): Column => ({ id, sheetId: 's', name: id, type, options, formula: null, position: 0, width: 100, isPrimary: false });
    const cols = [col('t', 'text'), col('f', 'formula'), col('n', 'number')];
    const rule = (statusColumnId: string, recipients: unknown[]) => parse({ type: 'scheduled', frequency: 'daily' }, [{ type: 'request_approval', recipients, message: '', statusColumnId }]);
    const ok = [{ type: 'email', email: 'a@b.com' }];
    assert.deepEqual(checkDefinition(rule('t', ok), cols), { errors: [], gaps: [] });
    assert.deepEqual(checkDefinition(rule('', ok), cols), { errors: [], gaps: [] }, 'no status column is fine');
    assert.equal(checkDefinition(rule('f', ok), cols).errors.length, 1);
    assert.equal(checkDefinition(rule('n', ok), cols).errors.length, 1);
    assert.equal(checkDefinition(rule('gone', ok), cols).errors.length, 1);
    assert.equal(checkDefinition(rule('t', []), cols).gaps.length, 1, 'needs an approver');
  });
});
