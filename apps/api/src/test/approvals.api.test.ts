import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ApprovalInfo, AutomationDefinition, AutomationRule, AutomationRun, ConditionGroup, InboxApproval, PublicApprovalView, SheetPayload } from '@gridworks/shared';
import { runApprovalReminders } from '../services/approvals.js';
import { AutomationEngine } from '../services/automation/engine.js';
import { ALEX, CASEY, JON, PAT, SAM, col, setup, type TestEnv } from './helpers.js';

const none: ConditionGroup = { match: 'all', conditions: [] };
const BOSS = 'boss.approver@hdrinc.com';
const CLIENT = 'client.reviewer@outside.example';

describe('Approval requests and scheduled automations', () => {
  let env: TestEnv;
  let c: Record<'issue' | 'status' | 'priority' | 'due' | 'resolved' | 'approval', string>;
  let n = 0;

  const sheetUrl = () => `/api/sheets/${env.trackerId}`;
  const load = async () => (await env.as(JON).get(sheetUrl())).json<SheetPayload>();
  const addRow = async (cells: Record<string, unknown>) => {
    const r = await env.as(SAM).post(`${sheetUrl()}/rows`, { cells });
    assert.equal(r.statusCode, 201, r.body);
    return r.json<{ rowId: string }>().rowId;
  };
  const valuesOf = async (rowId: string) => (await load()).rows.find((r) => r.id === rowId)!.values;
  const make = async (def: AutomationDefinition, name = `rule ${++n}`) => {
    const r = await env.as(SAM).post(`${sheetUrl()}/automations`, { name, enabled: true, definition: def });
    assert.equal(r.statusCode, 201, r.body);
    return r.json<AutomationRule>();
  };
  const disableAll = async () => {
    for (const r of (await env.as(SAM).get(`${sheetUrl()}/automations`)).json<AutomationRule[]>()) await env.as(SAM).post(`${sheetUrl()}/automations/${r.id}/disable`);
  };
  const request = (rowId: string, payload: unknown, as = SAM) => env.as(as).post(`${sheetUrl()}/rows/${rowId}/approvals`, payload);
  const linkFor = (to: string) => {
    const mail = [...env.emails.sent].reverse().find((m) => m.to === to && /\/approve\//.test(m.text));
    assert.ok(mail, `an approval email to ${to}`);
    return /\/approve\/([^\s]+)/.exec(mail.text)![1];
  };
  const view = (token: string) => env.app.inject({ method: 'GET', url: `/api/public/approvals/${token}` });
  // Answering from the emailed link follows opening the page, as the web app does.
  const answer = async (token: string, decision: string, comment?: string) => {
    await view(token);
    return env.app.inject({ method: 'POST', url: `/api/public/approvals/${token}/decision`, payload: { decision, comment } });
  };
  const reviewInApp = (as: string, approvalId: string) => env.as(as).get(`/api/approvals/${approvalId}/review`);
  const decideInAppAs = async (as: string, approvalId: string, decision: string, comment?: string) => {
    await reviewInApp(as, approvalId);
    return env.as(as).post(`/api/approvals/${approvalId}/decision`, { decision, comment });
  };
  const approvals = async (rowId: string) => (await env.as(SAM).get(`${sheetUrl()}/rows/${rowId}/approvals`)).json<ApprovalInfo[]>();
  const shareWith = (email: string) => env.as(JON).post(`${sheetUrl()}/shares`, { email, role: 'viewer' });
  const unshare = async (email: string) => {
    const share = (await env.as(JON).get(`${sheetUrl()}/shares`)).json<{ id: string; email: string }[]>().find((s) => s.email === email);
    assert.ok(share, `${email} has a share to revoke`);
    assert.equal((await env.as(JON).del(`${sheetUrl()}/shares/${share.id}`)).statusCode, 204);
  };
  const engineAt = (iso: string) => {
    const clock = { now: Date.parse(iso) };
    const engine = new AutomationEngine({ db: env.ctx.db, email: env.ctx.email, cfg: env.ctx.cfg, notifier: env.ctx.notifications, clock: () => clock.now });
    return { clock, engine };
  };

  before(async () => {
    env = await setup();
    for (const e of [JON, PAT, SAM, ALEX, CASEY]) await env.as(e).get('/api/me');
    const added = await env.as(JON).post(`${sheetUrl()}/columns`, { name: 'Approval', type: 'text' });
    assert.ok(added.statusCode < 300, added.body);
    const p = await load();
    c = { issue: col(p, 'Issue'), status: col(p, 'Status'), priority: col(p, 'Priority'), due: col(p, 'Due'), resolved: col(p, 'Resolved'), approval: col(p, 'Approval') };
    // Approvers must be able to view the sheet to be asked.
    for (const e of [BOSS, CLIENT]) assert.equal((await shareWith(e)).statusCode, 201, `share with ${e}`);
  });
  after(() => env.close());

  describe('approvals', () => {
    it('only internal editors can ask for approval', async () => {
      const row = await addRow({ [c.issue]: 'Perm check' });
      assert.equal((await request(row, { recipients: [BOSS] }, ALEX)).statusCode, 404, 'not shared on this sheet');
      const sched = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json<SheetPayload>().rows[0].id;
      for (const who of [ALEX, CASEY]) assert.equal((await env.as(who).post(`/api/sheets/${env.scheduleId}/rows/${sched}/approvals`, { recipients: [BOSS] })).statusCode, 403, 'an outside collaborator cannot, even as an editor');
      assert.equal((await env.as(null).post(`${sheetUrl()}/rows/${row}/approvals`, { recipients: [BOSS] })).statusCode, 401);
      assert.equal((await request(row, { recipients: [BOSS] }, SAM)).statusCode, 201);
      assert.equal((await env.as(CASEY).get(`/api/sheets/${env.scheduleId}/rows/${sched}/approvals`)).statusCode, 200, 'a viewer may see the state');
    });

    it('validates who is asked and for how long', async () => {
      const row = await addRow({ [c.issue]: 'Validation' });
      assert.equal((await request(row, { recipients: [] })).statusCode, 400);
      assert.equal((await request(row, { recipients: ['not-an-email'] })).statusCode, 400);
      assert.equal((await request(row, { recipients: 'x' })).statusCode, 400);
      assert.equal((await request(row, { recipients: [BOSS], expiresInDays: 0 })).statusCode, 400);
      assert.equal((await request(row, { recipients: [BOSS], expiresInDays: 999 })).statusCode, 400);
      assert.equal((await request(row, { recipients: Array.from({ length: 21 }, (_, i) => `p${i}@x.example`) })).statusCode, 400);
      assert.equal((await request('00000000-0000-0000-0000-000000000000', { recipients: [BOSS] })).statusCode, 404);
    });

    it('the status column must be able to hold Pending, Approved and Declined', async () => {
      const row = await addRow({ [c.issue]: 'Status column' });
      const bad = await request(row, { recipients: [BOSS], statusColumnId: c.status });
      assert.equal(bad.statusCode, 400);
      assert.match(bad.json().error, /needs the choices/);
      assert.equal((await request(row, { recipients: [BOSS], statusColumnId: c.due })).statusCode, 400, 'a date column cannot');
      assert.equal((await request(row, { recipients: [BOSS], statusColumnId: 'nope' })).statusCode, 400);
    });

    it('mails each approver a link, marks the row Pending, and shows the row on the public page', async () => {
      const row = await addRow({ [c.issue]: 'Approve this slab', [c.priority]: 'High' });
      const r = await request(row, { recipients: [BOSS, CLIENT], message: 'Please review', statusColumnId: c.approval });
      assert.equal(r.statusCode, 201, r.body);
      const a = r.json<ApprovalInfo>();
      assert.equal(a.status, 'pending');
      assert.deepEqual(a.approvers.map((x) => x.email).sort(), [BOSS, CLIENT].sort());
      assert.equal((await valuesOf(row))[c.approval], 'Pending');
      const v = (await view(linkFor(BOSS))).json<PublicApprovalView>();
      assert.equal(v.sheetName, 'RFI & Issue Tracker');
      assert.equal(v.requestedBy, SAM);
      assert.equal(v.message, 'Please review');
      assert.equal(v.approverEmail, BOSS);
      assert.equal(v.total, 2);
      assert.equal(v.answered, 0);
      assert.ok(v.fields.some((f) => f.name === 'Issue' && f.value === 'Approve this slab'));
      assert.notEqual(linkFor(BOSS), linkFor(CLIENT), 'each person has their own link');
      const mail = env.emails.sent.find((m) => m.to === BOSS && /Approve this slab/.test(m.subject));
      assert.ok(mail);
    });

    it('approved needs everyone; the last approval settles it, updates the row and tells the requester', async () => {
      const row = await addRow({ [c.issue]: 'Needs both' });
      await request(row, { recipients: [BOSS, CLIENT], statusColumnId: c.approval });
      const first = await answer(linkFor(BOSS), 'approved', 'Looks right');
      assert.equal(first.statusCode, 200, first.body);
      assert.equal(first.json<PublicApprovalView>().myStatus, 'approved');
      assert.equal(first.json<PublicApprovalView>().status, 'pending', 'still waiting on the second person');
      assert.equal((await valuesOf(row))[c.approval], 'Pending');
      const second = await answer(linkFor(CLIENT), 'approved');
      assert.equal(second.json<PublicApprovalView>().status, 'approved');
      assert.equal((await valuesOf(row))[c.approval], 'Approved');
      const [a] = await approvals(row);
      assert.equal(a.status, 'approved');
      assert.ok(a.resolvedAt);
      assert.equal(a.approvers.find((x) => x.email === BOSS)?.comment, 'Looks right');
      const note = await env.ctx.db.query<{ type: string; title: string }>("SELECT type, title FROM notifications WHERE recipient = $1 AND type = 'approval'", [SAM]);
      assert.ok(note.some((x) => /Approved: Needs both/.test(x.title)));
      const history = (await env.as(SAM).get(`${sheetUrl()}/history`)).json<{ action: string; userEmail: string }[]>();
      assert.ok(history.some((h) => h.action === 'approval.approved' && h.userEmail === BOSS));
    });

    it('one decline settles it at once, and a settled request cannot be answered again', async () => {
      const row = await addRow({ [c.issue]: 'Declined thing' });
      await request(row, { recipients: [BOSS, CLIENT], statusColumnId: c.approval });
      const r = await answer(linkFor(BOSS), 'declined', 'Not this one');
      assert.equal(r.json<PublicApprovalView>().status, 'declined');
      assert.equal((await valuesOf(row))[c.approval], 'Declined');
      const late = await answer(linkFor(CLIENT), 'approved');
      assert.equal(late.statusCode, 400);
      assert.match(late.json().error, /already been settled/);
      assert.equal((await answer(linkFor(BOSS), 'approved')).statusCode, 400);
    });

    it('rejects bad answers and bad links', async () => {
      const row = await addRow({ [c.issue]: 'Links' });
      await request(row, { recipients: [BOSS] });
      const token = linkFor(BOSS);
      assert.equal((await answer(token, 'maybe')).statusCode, 400);
      assert.equal((await answer(token, 'approved', 'x'.repeat(2001))).statusCode, 400);
      assert.equal((await view('garbage')).statusCode, 404);
      const [body, sig] = token.split('.');
      assert.equal((await view(`${body}.${sig.slice(0, -2)}xx`)).statusCode, 404, 'a tampered signature');
      assert.equal((await view(`${Buffer.from(JSON.stringify({ rid: 'x', exp: 9999999999 })).toString('base64url')}.${sig}`)).statusCode, 404, 'a forged payload');
    });

    it('expired and replaced requests can no longer be answered', async () => {
      const row = await addRow({ [c.issue]: 'Expiry' });
      const a = (await request(row, { recipients: [BOSS] })).json<ApprovalInfo>();
      const old = linkFor(BOSS);
      await env.ctx.db.query('UPDATE approvals SET expires_at = $2 WHERE id = $1', [a.id, new Date(Date.now() - 1000).toISOString()]);
      assert.equal((await view(old)).json<PublicApprovalView>().status, 'expired');
      assert.equal((await answer(old, 'approved')).statusCode, 410);
      assert.equal((await approvals(row))[0].status, 'expired');

      const row2 = await addRow({ [c.issue]: 'Replaced' });
      await request(row2, { recipients: [BOSS] });
      const first = linkFor(BOSS);
      await request(row2, { recipients: [BOSS] });
      assert.equal((await answer(first, 'approved')).statusCode, 410, 'a newer request replaced it');
      assert.equal((await approvals(row2)).filter((x) => x.status === 'pending').length, 1);
    });

    it('a requester can cancel a waiting request', async () => {
      const row = await addRow({ [c.issue]: 'Cancel me' });
      const a = (await request(row, { recipients: [BOSS] })).json<ApprovalInfo>();
      assert.ok([403, 404].includes((await env.as(CASEY).post(`${sheetUrl()}/approvals/${a.id}/cancel`)).statusCode));
      const done = await env.as(PAT).post(`${sheetUrl()}/approvals/${a.id}/cancel`);
      assert.equal(done.json<ApprovalInfo>().status, 'cancelled');
      assert.equal((await answer(linkFor(BOSS), 'approved')).statusCode, 410);
      assert.equal((await env.as(PAT).post(`${sheetUrl()}/approvals/${a.id}/cancel`)).statusCode, 400, 'already cancelled');
      assert.equal((await env.as(PAT).post(`${sheetUrl()}/approvals/00000000-0000-0000-0000-000000000000/cancel`)).statusCode, 404);
    });
  });

  describe('sequences, the in-app inbox and reminders', () => {
    const DAY = 24 * 60 * 60 * 1000;
    const deps = () => ({ db: env.ctx.db, cfg: env.ctx.cfg, email: env.ctx.email, notifier: env.ctx.notifications });
    const reminderCount = async (approvalId: string, email: string) =>
      (await env.ctx.db.query<{ reminder_count: number }>('SELECT reminder_count FROM approval_approvers WHERE approval_id = $1 AND email = $2', [approvalId, email]))[0].reminder_count;

    before(async () => {
      const shared = await env.as(JON).post(`${sheetUrl()}/shares`, { email: ALEX, role: 'viewer' });
      assert.ok(shared.statusCode < 300, shared.body);
    });

    it('a sequence mails the next person only after the earlier step approves, and enforces the order', async () => {
      const row = await addRow({ [c.issue]: 'Sequenced' });
      const before = env.emails.sent.length;
      const seq = (await request(row, { recipients: [BOSS, ALEX], order: 'sequence', statusColumnId: c.approval })).json<ApprovalInfo>();
      assert.equal(seq.order, 'sequence');
      assert.equal(seq.approvers.find((x) => x.email === ALEX)?.step, 1);
      assert.ok(!env.emails.sent.slice(before).some((m) => m.to === ALEX), 'the second step is not mailed yet');

      const early = await decideInAppAs(ALEX, seq.id, 'approved');
      assert.equal(early.statusCode, 409, 'not their turn');
      assert.match(early.json().error, /not your turn/);

      assert.equal((await answer(linkFor(BOSS), 'approved')).statusCode, 200);
      assert.equal((await view(linkFor(ALEX))).json<PublicApprovalView>().myTurn, true, 'the second step is now mailed and active');
      const done = await decideInAppAs(ALEX, seq.id, 'approved', 'ok');
      assert.equal(done.statusCode, 200, done.body);
      assert.equal(done.json<PublicApprovalView>().status, 'approved');
      assert.equal((await valuesOf(row))[c.approval], 'Approved');
    });

    it('the inbox lists what is waiting for a person, and an in-app decision settles it', async () => {
      const row = await addRow({ [c.issue]: 'Inbox item' });
      const a = (await request(row, { recipients: [ALEX], statusColumnId: c.approval })).json<ApprovalInfo>();
      const mine = (await env.as(ALEX).get('/api/approvals/inbox')).json<InboxApproval[]>().find((x) => x.approvalId === a.id);
      assert.ok(mine, 'listed for the approver');
      assert.equal(mine.sheetName, 'RFI & Issue Tracker');
      assert.equal(mine.rowLabel, 'Inbox item');
      assert.ok(!(await env.as(SAM).get('/api/approvals/inbox')).json<InboxApproval[]>().some((x) => x.approvalId === a.id), 'not for the requester');
      assert.equal((await env.as(null).get('/api/approvals/inbox')).statusCode, 401);

      const r = await decideInAppAs(ALEX, a.id, 'declined', 'no');
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(r.json<PublicApprovalView>().status, 'declined');
      assert.equal((await valuesOf(row))[c.approval], 'Declined');
      assert.ok(!(await env.as(ALEX).get('/api/approvals/inbox')).json<InboxApproval[]>().some((x) => x.approvalId === a.id), 'no longer waiting');
      assert.equal((await decideInAppAs(ALEX, a.id, 'approved')).statusCode, 400, 'already settled');
    });

    it('refuses an answer until the approver has opened the request, from the app or the emailed link', async () => {
      const row = await addRow({ [c.issue]: 'Blind' });
      const a = (await request(row, { recipients: [ALEX] })).json<ApprovalInfo>();
      const blindApp = await env.as(ALEX).post(`/api/approvals/${a.id}/decision`, { decision: 'approved' });
      assert.equal(blindApp.statusCode, 400, blindApp.body);
      assert.match(blindApp.json().error, /Open the request/);
      const blindLink = await env.app.inject({ method: 'POST', url: `/api/public/approvals/${linkFor(ALEX)}/decision`, payload: { decision: 'approved' } });
      assert.equal(blindLink.statusCode, 400, blindLink.body);
      assert.equal((await reviewInApp(ALEX, a.id)).statusCode, 200);
      assert.equal((await env.as(ALEX).post(`/api/approvals/${a.id}/decision`, { decision: 'approved' })).statusCode, 200, 'answers once opened');
    });

    it('refuses to ask an approver who cannot view the sheet, and creates nothing', async () => {
      const row = await addRow({ [c.issue]: 'No access' });
      const stranger = 'nobody.here@hdrinc.com';
      const r = await request(row, { recipients: [stranger, BOSS] });
      assert.equal(r.statusCode, 400, r.body);
      assert.match(r.json().error, /nobody\.here@hdrinc\.com/);
      assert.equal((await approvals(row)).length, 0, 'no request was recorded');
    });

    it('hides the sheet name, message and row from an approver who lost access, and refuses their answers', async () => {
      const row = await addRow({ [c.issue]: 'Secret row' });
      const a = (await request(row, { recipients: [BOSS], message: 'Please review the secret' })).json<ApprovalInfo>();
      const token = linkFor(BOSS);
      const initial = (await view(token)).json<PublicApprovalView>();
      assert.ok(initial.sheetName, 'shows the sheet name while they can view it');
      assert.equal(initial.message, 'Please review the secret');
      await unshare(BOSS);
      try {
        const hidden = (await env.as(BOSS).get('/api/approvals/inbox')).json<InboxApproval[]>().find((x) => x.approvalId === a.id);
        assert.ok(hidden, 'still listed so they know it is waiting');
        assert.equal(hidden.canOpenSheet, false);
        assert.equal(hidden.sheetId, null);
        assert.equal(hidden.sheetName, null);
        assert.equal(hidden.rowId, null);
        assert.equal(hidden.rowLabel, null);
        assert.equal(hidden.message, null);
        const after = (await view(token)).json<PublicApprovalView>();
        assert.equal(after.sheetName, null);
        assert.equal(after.message, null);
        assert.deepEqual(after.fields, []);
        assert.equal((await answer(token, 'approved')).statusCode, 403, 'no answer through the emailed link');
        assert.equal((await decideInAppAs(BOSS, a.id, 'approved')).statusCode, 403, 'no in-app answer');
      } finally {
        await shareWith(BOSS);
      }
    });


    it('reminders repeat every few days, stop after three, and escalate to the requester once', async () => {
      const row = await addRow({ [c.issue]: 'Chasing' });
      const a = (await request(row, { recipients: [CLIENT] })).json<ApprovalInfo>();
      const t0 = Date.now();
      const at = (days: number) => new Date(t0 + days * DAY);
      await runApprovalReminders(deps(), at(1));
      assert.equal(await reminderCount(a.id, CLIENT), 0, 'too soon for a reminder');
      await runApprovalReminders(deps(), at(3));
      assert.equal(await reminderCount(a.id, CLIENT), 1);
      await runApprovalReminders(deps(), at(3.5));
      assert.equal(await reminderCount(a.id, CLIENT), 1, 'not again on the next hourly run');
      await runApprovalReminders(deps(), at(6));
      await runApprovalReminders(deps(), at(9));
      assert.equal(await reminderCount(a.id, CLIENT), 3);
      await runApprovalReminders(deps(), at(12));
      assert.equal(await reminderCount(a.id, CLIENT), 3, 'capped at three reminders');

      const escalatedAt = (await approvals(row))[0].escalatedAt;
      assert.ok(escalatedAt, 'escalated once the request is a week old');
      await runApprovalReminders(deps(), at(13));
      assert.equal((await approvals(row))[0].escalatedAt, escalatedAt, 'escalation is not repeated');
      const notes = await env.ctx.db.query<{ title: string }>("SELECT title FROM notifications WHERE recipient = $1 AND type = 'approval' AND title LIKE 'Still waiting%Chasing%'", [SAM]);
      assert.equal(notes.length, 1, 'the requester hears about it once');
    });
  });

  describe('automations that use approvals', () => {
    it('a rule can request approval, and a second rule reacts to the decision', async () => {
      await disableAll();
      await make({
        trigger: { type: 'row_added', when: { match: 'all', conditions: [{ columnId: c.issue, op: 'contains', value: 'AUTO-APPROVE' }] } },
        conditions: none,
        actions: [{ type: 'request_approval', recipients: [{ type: 'email', email: BOSS }], message: 'Please approve {{c:' + c.issue + '}}', statusColumnId: c.approval, expiresInDays: 7 }],
      });
      await make({
        trigger: { type: 'approval_decided', outcome: 'approved' },
        conditions: none,
        actions: [{ type: 'set_cell', columnId: c.priority, value: 'Low' }, { type: 'notify', recipients: [{ type: 'email', email: 'done@hdrinc.com' }], subject: 'Approval: {{approval}}', message: 'By {{approver}}: {{approvalComment}}', includeColumnIds: [] }],
      });
      const declined = await make({ trigger: { type: 'approval_decided', outcome: 'declined' }, conditions: none, actions: [{ type: 'set_cell', columnId: c.priority, value: 'High' }] });
      const row = await addRow({ [c.issue]: 'AUTO-APPROVE gate', [c.priority]: 'Medium' });
      const [a] = await approvals(row);
      assert.equal(a.status, 'pending');
      assert.equal(a.viaAutomation, true);
      assert.equal((await valuesOf(row))[c.approval], 'Pending');
      assert.ok(env.emails.sent.some((m) => m.to === BOSS && /Please approve AUTO-APPROVE gate|AUTO-APPROVE gate/.test(m.text)));

      const before = env.emails.sent.length;
      await answer(linkFor(BOSS), 'approved', 'Go ahead');
      const v = await valuesOf(row);
      assert.equal(v[c.approval], 'Approved');
      assert.equal(v[c.priority], 'Low', 'the approved rule ran; the declined rule did not');
      const mail = env.emails.sent.slice(before).find((m) => m.to === 'done@hdrinc.com');
      assert.ok(mail, 'the follow-up alert was sent');
      assert.equal(mail.subject, 'Approval: Approved');
      assert.match(mail.text, /By boss\.approver@hdrinc\.com: Go ahead/);
      const runs = (await env.as(SAM).get(`${sheetUrl()}/automations/${declined.id}/runs`)).json<AutomationRun[]>();
      assert.equal(runs.length, 0);
    });
  });

  describe('scheduled rules (fake clock, UTC)', () => {
    const digest = (extra: Partial<AutomationDefinition> = {}, frequency: 'daily' | 'weekly' = 'daily'): AutomationDefinition => ({
      trigger: { type: 'scheduled', frequency, weekdays: frequency === 'weekly' ? [1] : [], dayOfMonth: 1, time: '08:00' },
      conditions: { match: 'all', conditions: [{ columnId: c.issue, op: 'contains', value: 'DIGEST' }, { columnId: c.status, op: 'not_equals', value: 'Resolved' }] },
      actions: [{ type: 'notify', recipients: [{ type: 'email', email: 'digest@hdrinc.com' }], subject: '{{sheet}}: open items', message: 'These need attention.', includeColumnIds: [c.status] }],
      ...extra,
    });
    const old = (id: string, enabledAt = '2030-06-01T00:00:00.000Z') => env.ctx.db.query('UPDATE automation_rules SET enabled_at = $2 WHERE id = $1', [id, enabledAt]);
    const runsOf = async (id: string) => (await env.as(SAM).get(`${sheetUrl()}/automations/${id}/runs`)).json<AutomationRun[]>();

    it('sends ONE email listing every matching row, once per occurrence', async () => {
      await disableAll();
      const rule = await make(digest());
      await old(rule.id, '2030-06-10T00:00:00.000Z');
      await addRow({ [c.issue]: 'DIGEST alpha', [c.status]: 'Open' });
      await addRow({ [c.issue]: 'DIGEST beta', [c.status]: 'In Progress' });
      await addRow({ [c.issue]: 'DIGEST gamma', [c.status]: 'Resolved' });
      const before = env.emails.sent.length;

      const e = engineAt('2030-06-10T07:59:00Z');
      assert.equal(await e.engine.tick(), 0, 'not yet');
      e.clock.now = Date.parse('2030-06-10T08:00:00Z');
      assert.equal(await e.engine.tick(), 1);
      const sent = env.emails.sent.slice(before);
      assert.equal(sent.length, 1, 'one digest, not one per row');
      assert.equal(sent[0].to, 'digest@hdrinc.com');
      assert.equal(sent[0].subject, 'RFI & Issue Tracker: open items');
      assert.match(sent[0].text, /DIGEST alpha \| Status: Open/);
      assert.match(sent[0].text, /DIGEST beta \| Status: In Progress/);
      assert.doesNotMatch(sent[0].text, /gamma/, 'resolved rows are left out');

      assert.equal(await e.engine.tick(), 0, 'idempotent within the occurrence');
      assert.equal(await engineAt('2030-06-10T09:00:00Z').engine.tick(), 0, 'a restarted engine does not re-send');
      assert.equal(env.emails.sent.length, before + 1);
      const runs = await runsOf(rule.id);
      assert.equal(runs.length, 1);
      assert.equal(runs[0].trigger, 'scheduled');
      assert.equal(runs[0].rowId, null);
      assert.equal(runs[0].status, 'success');
      assert.match(runs[0].actions[0].message, /list of 2 rows/);

      assert.equal(await engineAt('2030-06-11T08:00:00Z').engine.tick(), 1, 'the next day is a new occurrence');
      assert.equal(env.emails.sent.length, before + 2);
    });

    it('does nothing (and records why) when no row matches; does not replay occurrences from before it was enabled', async () => {
      await disableAll();
      const rule = await make(digest({ conditions: { match: 'all', conditions: [{ columnId: c.issue, op: 'contains', value: 'NO-SUCH-ROW-ANYWHERE' }] } }));
      await old(rule.id);
      const before = env.emails.sent.length;
      assert.equal(await engineAt('2030-07-01T08:00:00Z').engine.tick(), 0);
      assert.equal(env.emails.sent.length, before);
      const runs = await runsOf(rule.id);
      assert.equal(runs[0].status, 'skipped');
      assert.match(runs[0].error ?? '', /No rows/);

      await disableAll();
      const fresh = await make(digest());
      await env.ctx.db.query('UPDATE automation_rules SET enabled_at = $2 WHERE id = $1', [fresh.id, '2030-08-01T09:00:00.000Z']);
      assert.equal(await engineAt('2030-08-01T09:30:00Z').engine.tick(), 0, 'the 08:00 that day was before it was switched on');
    });

    it('weekly runs only on its weekday', async () => {
      await disableAll();
      const rule = await make(digest({}, 'weekly'));
      await old(rule.id);
      assert.equal(await engineAt('2030-09-11T10:00:00Z').engine.tick(), 0, 'a Wednesday');
      assert.equal(await engineAt('2030-09-09T08:05:00Z').engine.tick(), 1, 'Monday 2030-09-09');
    });

    it('other actions apply to every matching row', async () => {
      await disableAll();
      const rule = await make({
        trigger: { type: 'scheduled', frequency: 'daily', weekdays: [], dayOfMonth: 1, time: '06:00' },
        conditions: { match: 'all', conditions: [{ columnId: c.issue, op: 'contains', value: 'SWEEP' }] },
        actions: [{ type: 'set_cell', columnId: c.priority, value: 'High' }],
      });
      await old(rule.id);
      const rows = [await addRow({ [c.issue]: 'SWEEP one', [c.priority]: 'Low' }), await addRow({ [c.issue]: 'SWEEP two', [c.priority]: 'Low' }), await addRow({ [c.issue]: 'other', [c.priority]: 'Low' })];
      assert.equal(await engineAt('2030-10-01T06:00:00Z').engine.tick(), 1);
      assert.equal((await valuesOf(rows[0]))[c.priority], 'High');
      assert.equal((await valuesOf(rows[1]))[c.priority], 'High');
      assert.equal((await valuesOf(rows[2]))[c.priority], 'Low');
      assert.match((await runsOf(rule.id))[0].actions[0].message, /Applied to 2 rows/);
    });

    it('a scheduled rule can ask for approval of each matching row', async () => {
      await disableAll();
      const rule = await make({
        trigger: { type: 'scheduled', frequency: 'daily', weekdays: [], dayOfMonth: 1, time: '05:00' },
        conditions: { match: 'all', conditions: [{ columnId: c.issue, op: 'contains', value: 'WEEKLY-SIGNOFF' }, { columnId: c.approval, op: 'is_blank' }] },
        actions: [{ type: 'request_approval', recipients: [{ type: 'email', email: BOSS }], message: '', statusColumnId: c.approval, expiresInDays: 5 }],
      });
      await old(rule.id);
      const row = await addRow({ [c.issue]: 'WEEKLY-SIGNOFF item' });
      assert.equal(await engineAt('2030-11-04T05:00:00Z').engine.tick(), 1);
      assert.equal((await approvals(row))[0].status, 'pending');
      assert.equal((await valuesOf(row))[c.approval], 'Pending');
      assert.equal(await engineAt('2030-11-05T05:00:00Z').engine.tick(), 0, 'no longer blank, so nothing matches the next day');
    });

    it('is switched off by disabling the rule, and validated when saved', async () => {
      const post = (trigger: unknown) => env.as(SAM).post(`${sheetUrl()}/automations`, { name: 'bad', enabled: false, definition: { trigger, conditions: none, actions: [{ type: 'lock_row' }] } });
      assert.equal((await post({ type: 'scheduled', frequency: 'weekly', weekdays: [] })).statusCode, 400);
      assert.equal((await post({ type: 'scheduled', frequency: 'daily', time: '99:99' })).statusCode, 400);
      assert.equal((await post({ type: 'scheduled', frequency: 'daily' })).statusCode, 201);
      await disableAll();
      assert.equal(await engineAt('2031-01-01T08:00:00Z').engine.tick(), 0);
    });
  });
});
