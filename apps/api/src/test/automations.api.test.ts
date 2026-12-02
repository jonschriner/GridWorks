import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AutomationDefinition, AutomationRule, AutomationRun, ConditionGroup, SheetPayload } from '@gridworks/shared';
import { AutomationEngine } from '../services/automation/engine.js';
import { ALEX, CASEY, JON, PAT, SAM, col, setup, type Client, type TestEnv } from './helpers.js';

const none: ConditionGroup = { match: 'all', conditions: [] };

describe('API automations', () => {
  let env: TestEnv;
  let tracker: SheetPayload;
  let c: Record<'issue' | 'status' | 'priority' | 'owner' | 'due' | 'resolved', string>;
  let n = 0;

  const load = async () => (await env.as(JON).get(`/api/sheets/${env.trackerId}`)).json<SheetPayload>();
  const rules = () => `/api/sheets/${env.trackerId}/automations`;
  const make = async (as: Client, def: AutomationDefinition, enabled = true, name = `rule ${++n}`) => {
    const r = await as.post(rules(), { name, enabled, definition: def });
    assert.equal(r.statusCode, 201, r.body);
    return r.json<AutomationRule>();
  };
  const addRow = async (cells: Record<string, unknown>) => {
    const r = await env.as(SAM).post(`/api/sheets/${env.trackerId}/rows`, { cells });
    assert.equal(r.statusCode, 201, r.body);
    return r.json<{ rowId: string }>().rowId;
  };
  const patchRow = (rowId: string, cells: Record<string, unknown>, as: Client = env.as(SAM)) => as.patch(`/api/sheets/${env.trackerId}/rows/${rowId}`, { cells });
  const runs = async (ruleId: string) => (await env.as(SAM).get(`${rules()}/${ruleId}/runs`)).json<AutomationRun[]>();
  const valuesOf = async (rowId: string) => (await load()).rows.find((r) => r.id === rowId)!.values;
  const disableAll = async () => {
    for (const r of (await env.as(SAM).get(rules())).json<AutomationRule[]>()) await env.as(SAM).post(`${rules()}/${r.id}/disable`);
  };

  before(async () => {
    env = await setup();
    tracker = await load();
    c = { issue: col(tracker, 'Issue'), status: col(tracker, 'Status'), priority: col(tracker, 'Priority'), owner: col(tracker, 'Owner'), due: col(tracker, 'Due'), resolved: col(tracker, 'Resolved') };
  });
  after(() => env.close());

  it('only internal editors and above can manage rules', async () => {
    const def: AutomationDefinition = { trigger: { type: 'row_added', when: none }, conditions: none, actions: [{ type: 'lock_row' }] };
    const onSchedule = `/api/sheets/${env.scheduleId}/automations`;
    for (const who of [CASEY, ALEX]) {
      assert.equal((await env.as(who).get(onSchedule)).statusCode, 403);
      assert.equal((await env.as(who).post(onSchedule, { name: 'x', definition: def })).statusCode, 403);
    }
    assert.equal((await env.as(SAM).get(onSchedule)).statusCode, 200);
    assert.equal((await env.as(null).get(rules())).statusCode, 401);
  });

  it('validates definitions and refuses to enable an incomplete rule', async () => {
    const post = (definition: unknown, enabled = false) => env.as(SAM).post(rules(), { name: 'bad', enabled, definition });
    assert.equal((await post({ trigger: { type: 'row_added', when: none }, conditions: none, actions: [] })).statusCode, 400);
    assert.equal((await post({ trigger: { type: 'row_added', when: none }, conditions: none, actions: [{ type: 'set_cell', columnId: 'nope', value: 1 }] })).statusCode, 400);
    const draft: AutomationDefinition = { trigger: { type: 'row_added', when: none }, conditions: none, actions: [{ type: 'set_cell', columnId: '', value: 'x' }] };
    assert.equal((await post(draft, true)).statusCode, 400);
    const saved = await make(env.as(SAM), draft, false);
    assert.equal(saved.enabled, false);
    assert.equal(saved.gaps.length, 1);
    assert.equal((await env.as(SAM).post(`${rules()}/${saved.id}/enable`)).statusCode, 400);
  });

  it('CRUD, enable/disable and audit trail', async () => {
    const rule = await make(env.as(SAM), { trigger: { type: 'row_added', when: none }, conditions: none, actions: [{ type: 'lock_row' }] }, false, 'crud');
    const renamed = await env.as(PAT).patch(`${rules()}/${rule.id}`, { name: 'crud 2' });
    assert.equal(renamed.json<AutomationRule>().name, 'crud 2');
    assert.equal(renamed.json<AutomationRule>().owner, SAM, 'a rename does not change who the rule runs as');
    const on = await env.as(PAT).post(`${rules()}/${rule.id}/enable`);
    assert.equal(on.json<AutomationRule>().enabled, true);
    assert.equal(on.json<AutomationRule>().owner, PAT, 'enabling makes the enabler the owner');
    assert.equal((await env.as(PAT).post(`${rules()}/${rule.id}/disable`)).json<AutomationRule>().enabled, false);
    assert.equal((await env.as(SAM).del(`${rules()}/${rule.id}`)).statusCode, 204);
    assert.equal((await env.as(SAM).get(`${rules()}/${rule.id}`)).statusCode, 404);
    const hist = (await env.as(JON).get(`/api/sheets/${env.trackerId}/history?limit=50`)).json<{ action: string }[]>().map((h) => h.action);
    for (const a of ['automation.create', 'automation.update', 'automation.enable', 'automation.disable', 'automation.delete']) assert.ok(hist.includes(a), a);
  });

  it('fires on a column transition, emails contact-column recipients and sets cells', async () => {
    await disableAll();
    const rule = await make(env.as(SAM), {
      trigger: { type: 'row_changed', when: { match: 'all', conditions: [{ columnId: c.status, op: 'changes_to', value: 'Resolved' }] } },
      conditions: { match: 'all', conditions: [{ columnId: c.priority, op: 'equals', value: 'High' }] },
      actions: [
        { type: 'notify', recipients: [{ type: 'column', columnId: c.owner }, { type: 'email', email: 'audit@hdrinc.com' }], subject: 'Resolved: {{c:' + c.issue + '}}', message: 'Closed on {{sheet}}', includeColumnIds: [c.status] },
        { type: 'set_cell', columnId: c.resolved, value: true },
      ],
    });
    const hit = await addRow({ [c.issue]: 'Leak', [c.owner]: 'owner.one@hdrinc.com', [c.priority]: 'High' });
    const miss = await addRow({ [c.issue]: 'Drip', [c.owner]: 'owner.two@hdrinc.com', [c.priority]: 'Low' });
    const before = env.emails.sent.length;
    assert.equal((await patchRow(miss, { [c.status]: 'Resolved' })).statusCode, 200);
    assert.equal(env.emails.sent.length, before, 'condition not met');
    assert.equal((await patchRow(hit, { [c.status]: 'In Progress' })).statusCode, 200);
    assert.equal(env.emails.sent.length, before, 'wrong transition');
    assert.equal((await patchRow(hit, { [c.status]: 'Resolved' })).statusCode, 200);
    const sent = env.emails.sent.slice(before);
    assert.deepEqual(sent.map((m) => m.to).sort(), ['audit@hdrinc.com', 'owner.one@hdrinc.com']);
    assert.equal(sent[0].subject, 'Resolved: Leak');
    assert.match(sent[0].text, /Closed on DEC|Closed on RFI/);
    assert.match(sent[0].text, /Status: Resolved/);
    assert.equal((await valuesOf(hit))[c.resolved], true);
    const [run] = await runs(rule.id);
    assert.equal(run.status, 'success');
    assert.equal(run.rowId, hit);
    assert.deepEqual(run.actions.map((a) => a.ok), [true, true]);
    const last = (await env.as(SAM).get(rules())).json<AutomationRule[]>().find((r) => r.id === rule.id)!;
    assert.equal(last.lastRun?.status, 'success');
  });

  it('row_added fires on creation; clear and record actions work', async () => {
    await disableAll();
    await make(env.as(SAM), {
      trigger: { type: 'row_added', when: none },
      conditions: none,
      actions: [{ type: 'record', columnId: c.due, what: 'date' }, { type: 'record', columnId: c.owner, what: 'user' }, { type: 'clear_cell', columnIds: [c.priority] }],
    });
    const id = await addRow({ [c.issue]: 'New', [c.priority]: 'High' });
    const v = await valuesOf(id);
    assert.match(String(v[c.due]), /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(v[c.owner], SAM);
    assert.equal(v[c.priority] ?? null, null);
  });

  it('a rule that changes its own trigger column does not loop', async () => {
    await disableAll();
    const rule = await make(env.as(SAM), { trigger: { type: 'row_changed', when: { match: 'all', conditions: [{ columnId: c.status, op: 'changes' }] } }, conditions: none, actions: [{ type: 'set_cell', columnId: c.status, value: 'Open' }] });
    const id = await addRow({ [c.issue]: 'Loopy' });
    assert.equal((await patchRow(id, { [c.status]: 'Resolved' })).statusCode, 200);
    assert.equal((await valuesOf(id))[c.status], 'Open');
    const r = await runs(rule.id);
    assert.deepEqual(r.map((x) => x.status).sort(), ['skipped', 'success']);
    assert.match(r.find((x) => x.status === 'skipped')!.error!, /already triggered/);
  });

  it('two rules that undo each other stop at the cycle', async () => {
    await disableAll();
    const flip = (when: string, to: string) => ({ trigger: { type: 'row_changed' as const, when: { match: 'all' as const, conditions: [{ columnId: c.priority, op: 'changes_to' as const, value: when }] } }, conditions: none, actions: [{ type: 'set_cell' as const, columnId: c.priority, value: to }] });
    const a = await make(env.as(SAM), flip('High', 'Low'));
    const b = await make(env.as(SAM), flip('Low', 'High'));
    const id = await addRow({ [c.issue]: 'Pingpong' });
    await patchRow(id, { [c.priority]: 'High' });
    const all = [...(await runs(a.id)), ...(await runs(b.id))];
    assert.ok(all.length <= 4, `bounded, got ${all.length}`);
    assert.ok(all.some((r) => r.status === 'skipped'));
    assert.ok(all.every((r) => r.depth <= 5));
  });

  it('failures are recorded and never break the user request', async () => {
    await disableAll();
    const rule = await make(env.as(SAM), { trigger: { type: 'row_added', when: none }, conditions: none, actions: [{ type: 'set_cell', columnId: c.resolved, value: true }, { type: 'move_row', destination: { sheetId: null, position: 'child', parentRowId: 'missing-row' } }] });
    const created = await env.as(SAM).post(`/api/sheets/${env.trackerId}/rows`, { cells: { [c.issue]: 'Survivor' } });
    assert.equal(created.statusCode, 201);
    const [run] = await runs(rule.id);
    assert.equal(run.status, 'failed');
    assert.match(run.error!, /parent row/);
    assert.deepEqual(run.actions.map((a) => a.ok), [true, false]);
    assert.equal((await valuesOf(created.json<{ rowId: string }>().rowId))[c.resolved], true, 'earlier actions stand');
  });

  it('a rule whose owner lost access fails with a clear message', async () => {
    await disableAll();
    const rule = await make(env.as(SAM), { trigger: { type: 'row_added', when: none }, conditions: none, actions: [{ type: 'set_cell', columnId: c.resolved, value: true }] });
    await env.ctx.db.query('UPDATE automation_rules SET owner = $2 WHERE id = $1', [rule.id, 'ghost@nowhere.example']);
    await addRow({ [c.issue]: 'Orphan' });
    const [run] = await runs(rule.id);
    assert.equal(run.status, 'failed');
    assert.match(run.error!, /no longer has edit access/);
  });

  it('locks are enforced on edit, delete and move; admins and the lock rule bypass', async () => {
    await disableAll();
    const lock = await make(env.as(PAT), { trigger: { type: 'row_changed', when: { match: 'all', conditions: [{ columnId: c.status, op: 'changes_to', value: 'Resolved' }] } }, conditions: none, actions: [{ type: 'lock_row' }] });
    const id = await addRow({ [c.issue]: 'Frozen' });
    await patchRow(id, { [c.status]: 'Resolved' });
    assert.equal((await runs(lock.id))[0].status, 'success');
    assert.equal((await load()).rows.find((r) => r.id === id)!.locked, true);
    assert.equal((await patchRow(id, { [c.issue]: 'Thawed?' })).statusCode, 403);
    assert.equal((await env.as(SAM).del(`/api/sheets/${env.trackerId}/rows/${id}`)).statusCode, 403);
    assert.equal((await env.as(SAM).post(`/api/sheets/${env.trackerId}/rows/${id}/move-up`)).statusCode, 403);
    assert.equal((await patchRow(id, { [c.issue]: 'Admin edit' }, env.as(PAT))).statusCode, 200);
    const unlock = await make(env.as(PAT), { trigger: { type: 'row_changed', when: { match: 'all', conditions: [{ columnId: c.priority, op: 'changes' }] } }, conditions: none, actions: [{ type: 'unlock_row' }] });
    await patchRow(id, { [c.priority]: 'High' }, env.as(PAT));
    assert.equal((await runs(unlock.id))[0].status, 'success');
    assert.equal((await patchRow(id, { [c.issue]: 'Thawed' })).statusCode, 200);
  });

  it('editors cannot lock rows through a rule (needs admin)', async () => {
    await disableAll();
    const rule = await make(env.as(SAM), { trigger: { type: 'row_added', when: none }, conditions: none, actions: [{ type: 'lock_row' }] });
    await addRow({ [c.issue]: 'Nope' });
    const [run] = await runs(rule.id);
    assert.equal(run.status, 'failed');
    assert.match(run.error!, /needs admin/);
  });

  it('copies a row within the sheet and moves it between sheets with permission checks', async () => {
    await disableAll();
    const copy = await make(env.as(SAM), { trigger: { type: 'row_changed', when: { match: 'all', conditions: [{ columnId: c.status, op: 'changes_to', value: 'Resolved' }] } }, conditions: none, actions: [{ type: 'copy_row', destination: { sheetId: null, position: 'bottom' } }] });
    const id = await addRow({ [c.issue]: 'Original', [c.priority]: 'High' });
    const count = (await load()).rows.length;
    await patchRow(id, { [c.status]: 'Resolved' });
    const after = await load();
    assert.equal(after.rows.length, count + 1);
    assert.equal(after.rows.at(-1)!.values[c.issue], 'Original');
    assert.equal(after.rows.at(-1)!.locked, false);
    await env.as(SAM).post(`${rules()}/${copy.id}/disable`);

    const ws = (await env.as(JON).post('/api/workspaces', { name: 'Private' })).json<{ id: string }>();
    const dest = (await env.as(JON).post(`/api/workspaces/${ws.id}/sheets`, { name: 'Archive' })).json<{ id: string }>();
    const destPayload = (await env.as(JON).get(`/api/sheets/${dest.id}`)).json<SheetPayload>();
    const destDef = (to: string): AutomationDefinition => ({ trigger: { type: 'row_changed', when: { match: 'all', conditions: [{ columnId: c.status, op: 'changes_to', value: 'In Progress' }] } }, conditions: none, actions: [{ type: 'move_row', destination: { sheetId: to, position: 'bottom' } }] });
    assert.equal((await env.as(SAM).post(rules(), { name: 'sneaky', definition: destDef(dest.id) })).statusCode, 404, 'no access to the destination');

    const extra = await env.as(JON).post(`/api/sheets/${dest.id}/columns`, { name: 'Issue', type: 'text' });
    assert.equal(extra.statusCode, 201, extra.body);
    await make(env.as(JON), destDef(dest.id));
    const mover = await addRow({ [c.issue]: 'Traveller', [c.priority]: 'Low' });
    await patchRow(mover, { [c.status]: 'In Progress' });
    const mrun = (await env.as(JON).get(rules())).json<AutomationRule[]>().find((r) => r.owner === JON)!;
    assert.equal(mrun.lastRun?.error ?? null, null, mrun.lastRun?.error ?? '');
    assert.equal((await load()).rows.some((r) => r.id === mover), false, 'left the source sheet');
    const moved = (await env.as(JON).get(`/api/sheets/${dest.id}`)).json<SheetPayload>();
    const row = moved.rows.find((r) => r.id === mover)!;
    assert.equal(row.values[moved.columns.find((x) => x.name === 'Issue')!.id], 'Traveller');
    assert.equal(destPayload.rows.length + 1, moved.rows.length);
  });

  it('request_update emails a signed link for the requested columns', async () => {
    await disableAll();
    await make(env.as(SAM), { trigger: { type: 'row_added', when: none }, conditions: none, actions: [{ type: 'request_update', recipients: [{ type: 'email', email: 'vendor@example.com' }], columnIds: [c.status], message: 'Please update {{c:' + c.issue + '}}', expiresInDays: 7 }] });
    const before = env.emails.sent.length;
    await addRow({ [c.issue]: 'Pump' });
    const mail = env.emails.sent.slice(before).find((m) => m.to === 'vendor@example.com')!;
    assert.match(mail.text, /http:\/\/gridworks\.test\/u\//);
    assert.match(mail.text, /Please update Pump/);
  });

  describe('date triggers (fake clock)', () => {
    const at = (iso: string) => {
      const clock = { now: Date.parse(iso) };
      return { clock, engine: new AutomationEngine({ db: env.ctx.db, email: env.ctx.email, cfg: env.ctx.cfg, clock: () => clock.now }) };
    };

    it('fires once at the offset time, never again, even from a fresh engine (restart)', async () => {
      await disableAll();
      const rule = await make(env.as(SAM), {
        trigger: { type: 'date_reached', columnId: c.due, offsetDays: -1, time: '09:00' },
        conditions: { match: 'all', conditions: [{ columnId: c.status, op: 'not_equals', value: 'Resolved' }] },
        actions: [{ type: 'notify', recipients: [{ type: 'email', email: 'reminder@hdrinc.com' }], subject: 'Due soon', message: '{{c:' + c.issue + '}}', includeColumnIds: [] }],
      });
      await env.ctx.db.query('UPDATE automation_rules SET enabled_at = $2 WHERE id = $1', [rule.id, '2030-06-01T00:00:00.000Z']);
      const due = await addRow({ [c.issue]: 'Report', [c.due]: '2030-06-10' });
      const resolved = await addRow({ [c.issue]: 'Done thing', [c.due]: '2030-06-10', [c.status]: 'Resolved' });
      const sentBefore = env.emails.sent.length;

      const first = at('2030-06-09T08:59:00Z');
      assert.equal(await first.engine.tick(), 0, 'not yet');
      first.clock.now = Date.parse('2030-06-09T09:00:00Z');
      assert.equal(await first.engine.tick(), 1);
      assert.equal(await first.engine.tick(), 0, 'idempotent');
      first.clock.now = Date.parse('2030-06-09T12:00:00Z');
      assert.equal(await at('2030-06-09T12:00:00Z').engine.tick(), 0, 'a restarted engine does not re-fire');
      assert.equal(env.emails.sent.length - sentBefore, 1);
      assert.equal(env.emails.sent.at(-1)!.to, 'reminder@hdrinc.com');

      const history = await runs(rule.id);
      assert.equal(history.filter((r) => r.rowId === due && r.status === 'success').length, 1);
      assert.equal(history.find((r) => r.rowId === resolved)!.status, 'skipped');

      await patchRow(due, { [c.due]: '2030-06-20' });
      assert.equal(await at('2030-06-19T09:30:00Z').engine.tick(), 1, 'a new date is a new trigger');
    });

    it('does not fire for moments before the rule was enabled or beyond the 24h catch-up window', async () => {
      await disableAll();
      const rule = await make(env.as(SAM), { trigger: { type: 'date_reached', columnId: c.due, offsetDays: 0, time: '09:00' }, conditions: none, actions: [{ type: 'set_cell', columnId: c.resolved, value: true }] });
      await env.ctx.db.query('UPDATE automation_rules SET enabled_at = $2 WHERE id = $1', [rule.id, '2031-01-05T10:00:00.000Z']);
      const early = await addRow({ [c.issue]: 'Before enable', [c.due]: '2031-01-05' });
      const stale = await addRow({ [c.issue]: 'Long outage', [c.due]: '2031-01-06' });
      const fresh = await addRow({ [c.issue]: 'Recent', [c.due]: '2031-01-07' });
      const engine = at('2031-01-07T10:00:00Z').engine;
      assert.equal(await engine.tick(), 1);
      assert.equal((await valuesOf(fresh))[c.resolved], true);
      assert.equal((await valuesOf(early))[c.resolved] ?? false, false);
      assert.equal((await valuesOf(stale))[c.resolved] ?? false, false);
    });

    it('honours the configured time zone', async () => {
      await disableAll();
      const cfg = { ...env.ctx.cfg, automations: { ...env.ctx.cfg.automations, timeZone: 'America/Denver' } };
      const rule = await make(env.as(SAM), { trigger: { type: 'date_reached', columnId: c.due, offsetDays: 0, time: '09:00' }, conditions: none, actions: [{ type: 'set_cell', columnId: c.priority, value: 'High' }] });
      await env.ctx.db.query('UPDATE automation_rules SET enabled_at = $2 WHERE id = $1', [rule.id, '2032-06-01T00:00:00.000Z']);
      const row = await addRow({ [c.issue]: 'Mountain', [c.due]: '2032-07-01' });
      const engine = new AutomationEngine({ db: env.ctx.db, email: env.ctx.email, cfg, clock: () => Date.parse('2032-07-01T14:59:00Z') });
      assert.equal(await engine.tick(), 0, '08:59 in Denver (MDT)');
      const later = new AutomationEngine({ db: env.ctx.db, email: env.ctx.email, cfg, clock: () => Date.parse('2032-07-01T15:00:00Z') });
      assert.equal(await later.tick(), 1);
      assert.equal((await valuesOf(row))[c.priority], 'High');
    });
  });
});
