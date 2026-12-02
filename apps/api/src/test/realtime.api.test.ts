import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { SseParser, type PresenceEvent, type SheetChangedEvent, type SheetPayload } from '@gridworks/shared';
import { ALEX, CASEY, JON, PAT, SAM, col, rowNamed, setup, type TestEnv } from './helpers.js';

interface Msg {
  event: string;
  data: any;
}

describe('API real-time event streams', () => {
  let env: TestEnv;
  let port: number;
  let sheet: SheetPayload;
  const closers: (() => void)[] = [];

  async function open(path: string, email: string | null) {
    const ac = new AbortController();
    const res = await fetch(`http://127.0.0.1:${port}${path}`, { headers: email ? { 'x-dev-user': email } : {}, signal: ac.signal });
    const events: Msg[] = [];
    const stream = {
      status: res.status,
      events,
      contentType: res.headers.get('content-type'),
      close: () => ac.abort(),
      ended: false,
      async waitFor(pred: (m: Msg) => boolean, ms = 3000): Promise<Msg> {
        const end = Date.now() + ms;
        for (;;) {
          const hit = events.find(pred);
          if (hit) return hit;
          if (Date.now() > end) throw new Error(`timed out waiting for event; got ${JSON.stringify(events.map((e) => e.event))}`);
          await new Promise((r) => setTimeout(r, 15));
        }
      },
      changes: () => events.filter((e) => e.event === 'change').map((e) => e.data as SheetChangedEvent),
    };
    if (res.ok && res.body) {
      closers.push(stream.close);
      const parser = new SseParser();
      const dec = new TextDecoder();
      const reader = res.body.getReader();
      void (async () => {
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            for (const m of parser.feed(dec.decode(value, { stream: true }))) events.push({ event: m.event, data: JSON.parse(m.data) });
          }
        } catch {
          // aborted
        }
        stream.ended = true;
      })();
    } else {
      await res.text().catch(() => undefined);
    }
    return stream;
  }
  const quiet = (ms = 250) => new Promise((r) => setTimeout(r, ms));

  before(async () => {
    env = await setup();
    await env.app.listen({ port: 0, host: '127.0.0.1' });
    port = (env.app.server.address() as { port: number }).port;
    sheet = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json();
  });
  after(async () => {
    closers.forEach((c) => c());
    await env.close();
  });

  const events = (id: string) => `/api/sheets/${id}/events`;

  it('requires authentication and a role on the sheet', async () => {
    assert.equal((await open(events(env.scheduleId), null)).status, 401);
    assert.equal((await open(events(env.scheduleId), 'stranger@hdrinc.com')).status, 404);
    assert.equal((await open(events(env.trackerId), CASEY)).status, 404, 'a viewer on the schedule has no access to the tracker');
    assert.equal((await open(events('no-such-sheet'), JON)).status, 404);
    const ok = await open(events(env.scheduleId), CASEY);
    assert.equal(ok.status, 200);
    assert.match(ok.contentType ?? '', /text\/event-stream/);
    const hello = await ok.waitFor((m) => m.event === 'hello');
    assert.ok(hello.data.connectionId);
    ok.close();
  });

  it('pushes a single-cell edit to other viewers, with who and what changed', async () => {
    const watcher = await open(events(env.scheduleId), JON);
    await watcher.waitFor((m) => m.event === 'hello');
    const row = rowNamed(sheet, 'Clinical equipment planning');
    const status = col(sheet, 'Status');
    const r = await env.as(SAM).patch(`/api/sheets/${env.scheduleId}/rows/${row.id}`, { cells: { [status]: 'Blocked' } });
    assert.equal(r.statusCode, 200, r.body);
    const ev = (await watcher.waitFor((m) => m.event === 'change')).data as SheetChangedEvent;
    assert.equal(ev.type, 'sheet.changed');
    assert.equal(ev.sheetId, env.scheduleId);
    assert.equal(ev.actor, SAM);
    assert.deepEqual(ev.changes[0], { action: 'cell.update', rowId: row.id, columnId: status });
    assert.ok(!JSON.stringify(ev).includes('Blocked'), 'cell values are never pushed; clients refetch with their own permissions');
    watcher.close();
  });

  it('tags an event with the writing tab so that tab can skip its own echo (and only then)', async () => {
    const watcher = await open(events(env.scheduleId), JON);
    await watcher.waitFor((m) => m.event === 'hello');
    const row = rowNamed(sheet, 'Clinical equipment planning');
    const notes = col(sheet, 'Notes');
    const write = (text: string, client?: string) =>
      env.app.inject({ method: 'PATCH', url: `/api/sheets/${env.scheduleId}/rows/${row.id}`, headers: { 'x-dev-user': JON, ...(client ? { 'x-gw-client': client } : {}) }, payload: { cells: { [notes]: text } } });
    assert.equal((await write('from tab A', 'tab-a')).statusCode, 200);
    await watcher.waitFor((m) => m.event === 'change');
    assert.equal(watcher.changes()[0].origin, 'tab-a');
    assert.equal((await write('from nowhere')).statusCode, 200);
    await watcher.waitFor(() => watcher.changes().length >= 2);
    assert.equal(watcher.changes()[1].origin, undefined);
    watcher.close();
  });

  it('does not leak events across sheets', async () => {
    const onTracker = await open(events(env.trackerId), PAT);
    const onSchedule = await open(events(env.scheduleId), PAT);
    await Promise.all([onTracker.waitFor((m) => m.event === 'hello'), onSchedule.waitFor((m) => m.event === 'hello')]);
    const row = rowNamed(sheet, 'Clinical equipment planning');
    await env.as(SAM).patch(`/api/sheets/${env.scheduleId}/rows/${row.id}`, { cells: { [col(sheet, 'Notes')]: 'leak check' } });
    await onSchedule.waitFor((m) => m.event === 'change');
    await quiet();
    assert.equal(onTracker.changes().length, 0);
    onTracker.close();
    onSchedule.close();
  });

  it('covers every write path: bulk cells, row add/delete, column and comment changes, update requests', async () => {
    const w = await open(events(env.scheduleId), JON);
    await w.waitFor((m) => m.event === 'hello');
    const row = rowNamed(sheet, 'Clinical equipment planning');
    const actions = () => new Set(w.changes().flatMap((c) => c.changes.map((x) => x.action)));

    const bulk = await env.as(SAM).post(`/api/sheets/${env.scheduleId}/cells/bulk`, { updates: [{ rowId: row.id, cells: { [col(sheet, 'Notes')]: 'bulk' } }] });
    assert.equal(bulk.statusCode, 200, bulk.body);
    await w.waitFor(() => actions().has('cell.update'));

    const add = await env.as(SAM).post(`/api/sheets/${env.scheduleId}/rows`, { cells: { [col(sheet, 'Task Name')]: 'Realtime row' } });
    const newId = add.json<{ rowId: string }>().rowId;
    await w.waitFor(() => actions().has('row.create'));
    assert.equal((await env.as(SAM).del(`/api/sheets/${env.scheduleId}/rows/${newId}`)).statusCode, 200);
    await w.waitFor(() => actions().has('row.delete'));

    assert.equal((await env.as(SAM).post(`/api/sheets/${env.scheduleId}/rows/${row.id}/comments`, { body: 'hi' })).statusCode, 201);
    await w.waitFor(() => actions().has('comment.add'));

    const colRes = await env.as(JON).post(`/api/sheets/${env.scheduleId}/columns`, { name: 'Realtime col', type: 'text' });
    assert.equal(colRes.statusCode, 201, colRes.body);
    await w.waitFor(() => actions().has('column.create'));

    const ur = await env.as(SAM).post(`/api/sheets/${env.scheduleId}/rows/${row.id}/update-requests`, { email: 'vendor@x.example', columnIds: [col(sheet, 'Notes')] });
    const token = ur.json().link.split('/u/')[1];
    const before = w.changes().length;
    assert.equal((await env.as(null).post(`/api/public/update-requests/${token}`, { cells: { [col(sheet, 'Notes')]: 'from vendor' } })).statusCode, 200);
    await w.waitFor(() => w.changes().length > before);
    assert.equal(w.changes().at(-1)!.actor, 'vendor@x.example');
    assert.equal(w.changes().at(-1)!.via, 'update_request');
    w.close();
  });

  it('merges bursts of writes into few events and reports a monotonically increasing seq', async () => {
    const w = await open(events(env.scheduleId), JON);
    await w.waitFor((m) => m.event === 'hello');
    const row = rowNamed(sheet, 'Clinical equipment planning');
    const notes = col(sheet, 'Notes');
    await Promise.all(Array.from({ length: 5 }, (_, i) => env.as(SAM).patch(`/api/sheets/${env.scheduleId}/rows/${row.id}`, { cells: { [notes]: `burst ${i}` } })));
    await w.waitFor((m) => m.event === 'change');
    await quiet(200);
    const seqs = w.changes().map((c) => c.seq);
    assert.ok(seqs.length >= 1 && seqs.length < 5, `expected coalescing, got ${seqs.length} events`);
    assert.deepEqual(seqs, [...seqs].sort((a, b) => a - b));
    w.close();
  });

  it('shows presence, including a selected cell, and rejects forged connection ids', async () => {
    const a = await open(events(env.scheduleId), JON);
    const b = await open(events(env.scheduleId), SAM);
    const helloA = await a.waitFor((m) => m.event === 'hello');
    await b.waitFor((m) => m.event === 'hello');
    const both = await a.waitFor((m) => m.event === 'presence' && (m.data as PresenceEvent).users.map((u) => u.email).sort().join() === [JON, SAM].join());
    assert.deepEqual((both.data as PresenceEvent).users.map((u) => u.email).sort(), [JON, SAM]);
    assert.ok((both.data as PresenceEvent).users.every((u) => /^#[0-9a-f]{6}$/i.test(u.color)));

    const row = rowNamed(sheet, 'Clinical equipment planning');
    const cell = { rowId: row.id, columnId: col(sheet, 'Status') };
    const connB = ((await b.waitFor((m) => m.event === 'hello')).data as { connectionId: string }).connectionId;
    assert.equal((await env.as(SAM).post(`/api/sheets/${env.scheduleId}/presence`, { connectionId: connB, cell })).statusCode, 204);
    await a.waitFor((m) => m.event === 'presence' && (m.data as PresenceEvent).users.some((u) => u.email === SAM && u.cell?.rowId === row.id));

    const forged = await env.as(PAT).post(`/api/sheets/${env.scheduleId}/presence`, { connectionId: connB, cell });
    assert.equal(forged.statusCode, 404, 'another user cannot move someone else’s cursor');
    const wrongSheet = await env.as(SAM).post(`/api/sheets/${env.trackerId}/presence`, { connectionId: connB, cell });
    assert.equal(wrongSheet.statusCode, 404);
    assert.equal((await env.as(CASEY).post(`/api/sheets/${env.trackerId}/presence`, { connectionId: connB, cell })).statusCode, 404);
    assert.ok(helloA.data.presence.length >= 1);

    b.close();
    await a.waitFor((m) => m.event === 'presence' && (m.data as PresenceEvent).users.length === 1 && m.data.users[0].email === JON);
    a.close();
  });

  it('cuts off a viewer whose access is revoked', async () => {
    const w = await open(events(env.scheduleId), ALEX);
    await w.waitFor((m) => m.event === 'hello');
    const shares = (await env.as(JON).get(`/api/sheets/${env.scheduleId}/shares`)).json<{ id: string; email: string }[]>();
    const alexShare = shares.find((s) => s.email === ALEX)!;
    assert.equal((await env.as(JON).del(`/api/sheets/${env.scheduleId}/shares/${alexShare.id}`)).statusCode, 204);
    await w.waitFor((m) => m.event === 'revoked');
    const end = Date.now() + 2000;
    while (!w.ended && Date.now() < end) await quiet(20);
    assert.ok(w.ended, 'stream closed after revoke');
  });

  it('streams per-user notification events only to that user', async () => {
    const mine = await open('/api/notifications/stream', SAM);
    const theirs = await open('/api/notifications/stream', PAT);
    await Promise.all([mine.waitFor((m) => m.event === 'hello'), theirs.waitFor((m) => m.event === 'hello')]);
    const row = rowNamed(sheet, 'Clinical equipment planning');
    assert.equal((await env.as(JON).post(`/api/sheets/${env.scheduleId}/rows/${row.id}/comments`, { body: `ping @${SAM}` })).statusCode, 201);
    const n = await mine.waitFor((m) => m.event === 'notification');
    assert.equal(n.data.notification.type, 'mention');
    assert.equal(n.data.unread >= 1, true);
    await quiet();
    assert.ok(!theirs.events.some((m) => m.event === 'notification'));
    mine.close();
    theirs.close();
  });
});
