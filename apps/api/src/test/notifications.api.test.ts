import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AutomationDefinition, ConditionGroup, NotificationItem, NotificationList, NotificationPreference, SheetPayload } from '@gridworks/shared';
import { ALEX, CASEY, JON, PAT, SAM, col, rowNamed, setup, type TestEnv } from './helpers.js';

const none: ConditionGroup = { match: 'all', conditions: [] };

describe('API notifications', () => {
  let env: TestEnv;
  let sheet: SheetPayload;
  let tracker: SheetPayload;
  let rowId: string;

  const list = async (who: string, q = '') => (await env.as(who).get(`/api/notifications${q}`)).json<NotificationList>();
  const until = async <T>(fn: () => Promise<T | null | undefined | false>, ms = 3000): Promise<T> => {
    const end = Date.now() + ms;
    for (;;) {
      const v = await fn();
      if (v) return v;
      if (Date.now() > end) throw new Error('condition not met in time');
      await new Promise((r) => setTimeout(r, 25));
    }
  };
  const find = (who: string, type: string, text?: string) => until(async () => (await list(who)).items.find((i) => i.type === type && (!text || i.title.includes(text) || i.body.includes(text))));
  const none_ = async (who: string, type: string) => {
    await new Promise((r) => setTimeout(r, 300));
    return (await list(who)).items.filter((i) => i.type === type);
  };
  const comment = (who: string, sheetId: string, row: string, text: string) => env.as(who).post(`/api/sheets/${sheetId}/rows/${row}/comments`, { body: text });
  const setPrefs = (who: string, preferences: unknown) => env.app.inject({ method: 'PUT', url: '/api/notifications/preferences', headers: { 'x-dev-user': who }, payload: { preferences } as never });

  before(async () => {
    env = await setup();
    sheet = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json();
    tracker = (await env.as(JON).get(`/api/sheets/${env.trackerId}`)).json();
    rowId = rowNamed(sheet, 'Clinical equipment planning').id;
  });
  after(() => env.close());

  it('requires sign-in and starts empty', async () => {
    assert.equal((await env.as(null).get('/api/notifications')).statusCode, 401);
    assert.equal((await env.as(null).get('/api/notifications/preferences')).statusCode, 401);
    assert.deepEqual(await list(SAM), { items: [], unread: 0 });
  });

  it('@mention in a comment notifies the mentioned person in-app and by email, not the author', async () => {
    const before = env.emails.sent.length;
    assert.equal((await comment(JON, env.scheduleId, rowId, `Can you check this, @${SAM}? cc @${JON}`)).statusCode, 201);
    const n = await find(SAM, 'mention');
    assert.match(n.title, /Jon Developer mentioned you in "DEC Project Schedule"/);
    assert.match(n.body, /Can you check this/);
    assert.equal(n.readAt, null);
    assert.equal(n.link, `http://gridworks.test/sheets/${env.scheduleId}?row=${rowId}`);
    assert.equal((await list(SAM)).unread, 1);
    assert.ok(env.emails.sent.slice(before).some((m) => m.to === SAM && m.text.includes(n.link)));
    assert.equal((await none_(JON, 'mention')).length, 0, 'no self-notification');
  });

  it('never notifies someone who cannot open the sheet (no leakage across sheets)', async () => {
    const trackerRow = tracker.rows[0].id;
    const before = env.emails.sent.length;
    // CASEY is a viewer on the schedule only; a stranger has no access anywhere.
    assert.equal((await comment(JON, env.trackerId, trackerRow, `Secret tracker note for @${CASEY} and @stranger@hdrinc.com`)).statusCode, 201);
    assert.equal((await none_(CASEY, 'mention')).length, 0);
    assert.equal((await none_('stranger@hdrinc.com', 'mention')).length, 0);
    assert.ok(!env.emails.sent.slice(before).some((m) => m.to === CASEY || m.to === 'stranger@hdrinc.com'));
    // Same person is notified for the sheet they can open.
    assert.equal((await comment(JON, env.scheduleId, rowId, `Visible to @${CASEY}`)).statusCode, 201);
    assert.ok(await find(CASEY, 'mention'));
    assert.ok(!JSON.stringify(await list(CASEY)).includes('Secret tracker note'));
  });

  it('assigning a row to a person (contact cell) notifies the assignee', async () => {
    const assignee = col(sheet, 'Assigned To');
    assert.equal((await env.as(SAM).patch(`/api/sheets/${env.scheduleId}/rows/${rowId}`, { cells: { [assignee]: PAT } })).statusCode, 200);
    const n = await find(PAT, 'assignment');
    assert.match(n.title, /Sam Scheduler assigned you "Clinical equipment planning" in "DEC Project Schedule"/);
    // Re-saving the same value and assigning yourself do not notify again.
    await env.as(SAM).patch(`/api/sheets/${env.scheduleId}/rows/${rowId}`, { cells: { [assignee]: PAT } });
    await env.as(PAT).patch(`/api/sheets/${env.scheduleId}/rows/${rowId}`, { cells: { [assignee]: SAM } });
    await env.as(SAM).patch(`/api/sheets/${env.scheduleId}/rows/${rowId}`, { cells: { [assignee]: SAM } });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal((await list(PAT)).items.filter((i) => i.type === 'assignment').length, 1);
    assert.equal((await list(SAM)).items.filter((i) => i.type === 'assignment').length, 1, 'PAT assigned SAM once; SAM self-assign ignored');
  });

  it('bulk edits and new rows notify assignees too, but not people without access', async () => {
    const assignee = col(sheet, 'Assigned To');
    const res = await env.as(SAM).post(`/api/sheets/${env.scheduleId}/cells/bulk`, {
      updates: [{ rowId, cells: { [assignee]: ALEX } }],
      newRows: [{ cells: { [col(sheet, 'Task Name')]: 'New work', [assignee]: CASEY } }],
    });
    assert.equal(res.statusCode, 200, res.body);
    assert.ok(await find(ALEX, 'assignment'));
    assert.ok(await find(CASEY, 'assignment', 'New work'));
    // The tracker's Owner column is also a contact column; CASEY cannot open that sheet.
    const owner = col(tracker, 'Owner');
    await env.as(SAM).patch(`/api/sheets/${env.trackerId}/rows/${tracker.rows[0].id}`, { cells: { [owner]: 'stranger@hdrinc.com' } });
    assert.equal((await none_('stranger@hdrinc.com', 'assignment')).length, 0);
  });

  it('a completed update request alerts the sender', async () => {
    const created = await env.as(SAM).post(`/api/sheets/${env.scheduleId}/rows/${rowId}/update-requests`, { email: 'vendor@medequip.example', columnIds: [col(sheet, 'Notes')] });
    const token = created.json().link.split('/u/')[1];
    assert.equal((await list(SAM)).items.filter((i) => i.type === 'update_request').length, 0);
    assert.equal((await env.as(null).post(`/api/public/update-requests/${token}`, { cells: { [col(sheet, 'Notes')]: 'done' } })).statusCode, 200);
    const n = await find(SAM, 'update_request');
    assert.match(n.title, /vendor@medequip\.example completed your update request/);
    assert.equal(n.sheetId, env.scheduleId);
  });

  it('sharing notifies the grantee in-app (the invitation email is unchanged)', async () => {
    const who = 'new.person@hdrinc.com';
    const before = env.emails.sent.length;
    assert.equal((await env.as(JON).post(`/api/sheets/${env.trackerId}/shares`, { email: who, role: 'viewer' })).statusCode, 201);
    const n = await find(who, 'share');
    assert.match(n.title, /Jon Developer shared the sheet "RFI & Issue Tracker" with you/);
    assert.equal(env.emails.sent.slice(before).filter((m) => m.to === who).length, 1, 'only the existing invitation email');
    // Revoking access hides the notification about that sheet.
    const shares = (await env.as(JON).get(`/api/sheets/${env.trackerId}/shares`)).json<{ id: string; email: string }[]>();
    await env.as(JON).del(`/api/sheets/${env.trackerId}/shares/${shares.find((s) => s.email === who)!.id}`);
    assert.equal((await list(who)).items.length, 0);
    assert.equal((await list(who)).unread, 0);
  });

  it('automation notify actions and failures raise alerts', async () => {
    const notify: AutomationDefinition = {
      trigger: { type: 'row_added', when: none },
      conditions: none,
      actions: [{ type: 'notify', recipients: [{ type: 'email', email: PAT }, { type: 'email', email: 'outsider@hdrinc.com' }], subject: 'New issue on {{sheet}}', message: 'Look', includeColumnIds: [] }],
    };
    const rules = `/api/sheets/${env.trackerId}/automations`;
    assert.equal((await env.as(SAM).post(rules, { name: 'alert rule', enabled: true, definition: notify })).statusCode, 201);
    const failing: AutomationDefinition = { trigger: { type: 'row_added', when: none }, conditions: none, actions: [{ type: 'lock_row' }] };
    assert.equal((await env.as(SAM).post(rules, { name: 'will fail', enabled: true, definition: failing })).statusCode, 201);
    assert.equal((await env.as(SAM).post(`/api/sheets/${env.trackerId}/rows`, { cells: { [col(tracker, 'Issue')]: 'Boom' } })).statusCode, 201);
    const alert = await find(PAT, 'automation', 'New issue on RFI & Issue Tracker');
    assert.equal(alert.sheetId, env.trackerId);
    assert.equal((await none_('outsider@hdrinc.com', 'automation')).length, 0);
    const failed = await find(SAM, 'automation', 'will fail');
    assert.match(failed.title, /failed on "RFI & Issue Tracker"/);
  });

  it('keeps notifications private, supports mark-read and mark-all-read', async () => {
    const mine = await list(SAM);
    assert.ok(mine.items.length >= 3);
    const some = mine.items[0];
    assert.equal((await env.as(PAT).post(`/api/notifications/${some.id}/read`)).statusCode, 404, 'cannot touch someone else’s notification');
    assert.equal((await list(SAM)).items.find((i) => i.id === some.id)!.readAt, null);
    const r = await env.as(SAM).post(`/api/notifications/${some.id}/read`);
    assert.equal(r.statusCode, 200);
    assert.equal(r.json().unread, mine.unread - 1);
    const after = await list(SAM);
    assert.ok(after.items.find((i) => i.id === some.id)!.readAt);
    assert.equal((await list(SAM, '?unread=true')).items.some((i) => i.id === some.id), false);
    assert.ok(!(await list(PAT)).items.some((i: NotificationItem) => mine.items.some((m) => m.id === i.id)));
    assert.equal((await env.as(SAM).post('/api/notifications/read-all')).json().unread, 0);
    assert.equal((await list(SAM)).unread, 0);
    assert.equal((await env.as(SAM).post('/api/notifications/nope/read')).statusCode, 404);
  });

  it('per-user preferences control in-app and email delivery', async () => {
    const defaults = (await env.as(PAT).get('/api/notifications/preferences')).json<NotificationPreference[]>();
    assert.deepEqual(defaults.map((p) => p.type), ['mention', 'assignment', 'update_request', 'automation', 'share', 'proof', 'approval']);
    assert.ok(defaults.every((p) => p.inApp));
    assert.equal(defaults.find((p) => p.type === 'share')!.emailable, false);

    // email off, in-app on
    let res = await setPrefs(PAT, [{ type: 'mention', email: false }]);
    assert.equal(res.statusCode, 200, res.body);
    let before = env.emails.sent.length;
    await comment(JON, env.scheduleId, rowId, `FYI @${PAT} one`);
    await find(PAT, 'mention', 'FYI');
    assert.ok(!env.emails.sent.slice(before).some((m) => m.to === PAT));

    // in-app off, email on
    res = await setPrefs(PAT, [{ type: 'mention', inApp: false, email: true }]);
    before = env.emails.sent.length;
    await comment(JON, env.scheduleId, rowId, `FYI @${PAT} two`);
    await until(async () => env.emails.sent.slice(before).some((m) => m.to === PAT));
    assert.ok(!(await list(PAT)).items.some((i) => i.body.includes('two')));

    // other users keep defaults; only valid input is accepted
    assert.ok((await env.as(SAM).get('/api/notifications/preferences')).json<NotificationPreference[]>().every((p) => p.inApp && p.email === p.emailable));
    assert.equal((await setPrefs(PAT, [{ type: 'bogus', inApp: true }])).statusCode, 400);
    assert.equal((await setPrefs(PAT, [{ type: 'mention', inApp: 'yes' }])).statusCode, 400);
    assert.equal((await setPrefs(PAT, 'x')).statusCode, 400);
  });
});
