import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import type { NewWebhook, WebhookDelivery, WebhookInfo, WebhookPayload } from '@gridworks/shared';
import { ALEX, CASEY, JON, PAT, SAM, setup, type TestEnv } from './helpers.js';
import { postJson } from '../services/webhooks.js';

interface Got {
  headers: http.IncomingHttpHeaders;
  raw: string;
  payload: WebhookPayload;
}

describe('API webhooks', () => {
  let env: TestEnv;
  let strict: TestEnv;
  let server: http.Server;
  let url: string;
  const received: Got[] = [];
  let answer = 200;

  const waitFor = async (cond: () => boolean | Promise<boolean>, ms = 4000) => {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      if (await cond()) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error('timed out waiting');
  };
  const hooks = (sheet: string, as = SAM) => env.as(as).get(`/api/sheets/${sheet}/webhooks`);
  const mk = async (sheet: string, as = SAM, callbackUrl = url, name = 'Receiver') => env.as(as).post(`/api/sheets/${sheet}/webhooks`, { name, callbackUrl });
  const addRow = (sheet: string, as = SAM) => env.as(as).post(`/api/sheets/${sheet}/rows`, { position: 'bottom', cells: {} });

  before(async () => {
    env = await setup(undefined, { WEBHOOKS_ALLOW_PRIVATE: 'true' });
    strict = await setup();
    for (const e of [JON, PAT, SAM, ALEX, CASEY]) await env.as(e).get('/api/me');
    server = http.createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on('data', (c: Buffer) => chunks.push(c));
      req.on('end', () => {
        const raw = Buffer.concat(chunks).toString('utf8');
        received.push({ headers: req.headers, raw, payload: JSON.parse(raw) });
        res.statusCode = answer;
        res.end('ok');
      });
    });
    await new Promise<void>((r) => server.listen(0, '127.0.0.1', r));
    url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/hook`;
  });
  after(async () => {
    server.closeAllConnections?.();
    await new Promise((r) => server.close(r));
    await env.close();
    await strict.close();
  });

  it('creates a webhook, shows the secret once, and never lists it', async () => {
    const r = await mk(env.scheduleId);
    assert.equal(r.statusCode, 201);
    const hook = r.json<NewWebhook>();
    assert.match(hook.secret, /^whsec_/);
    assert.equal(hook.enabled, true);
    const list = (await hooks(env.scheduleId)).json<WebhookInfo[]>();
    assert.equal(list.length, 1);
    assert.equal((list[0] as unknown as NewWebhook).secret, undefined);
    assert.ok(!(await hooks(env.scheduleId)).body.includes(hook.secret));
    const mine = (await env.as(SAM).get('/api/webhooks')).json<WebhookInfo[]>();
    assert.equal(mine[0].sheetName, 'DEC Project Schedule');
  });

  it('only editors on the sheet may manage webhooks; strangers are told nothing exists', async () => {
    assert.equal((await mk(env.scheduleId, ALEX)).statusCode, 403, 'external editor');
    assert.equal((await mk(env.scheduleId, CASEY)).statusCode, 403, 'external viewer');
    const ws = (await env.as(JON).post('/api/workspaces', { name: 'Only Jon' })).json<{ id: string }>().id;
    const hidden = (await env.as(JON).post(`/api/workspaces/${ws}/sheets`, { name: 'Hidden' })).json<{ id: string }>().id;
    assert.equal((await mk(hidden, PAT)).statusCode, 404);
    const own = (await mk(hidden, JON)).json<NewWebhook>();
    assert.equal((await env.as(PAT).get(`/api/webhooks/${own.id}`)).statusCode, 404);
    assert.equal((await env.as(PAT).del(`/api/webhooks/${own.id}`)).statusCode, 404);
  });

  it('refuses callbacks that are not public https addresses', async () => {
    const bad = ['http://example.com/hook', 'ftp://example.com/x', 'not a url', 'https://localhost/x', 'https://127.0.0.1/x', 'https://10.1.2.3/x', 'https://192.168.0.9/x', 'https://169.254.169.254/latest', 'https://[::1]/x', 'https://user:pw@example.com/x', 'https://printer.local/x'];
    for (const callbackUrl of bad) {
      const r = await strict.as(SAM).post(`/api/sheets/${strict.scheduleId}/webhooks`, { callbackUrl });
      assert.equal(r.statusCode, 400, callbackUrl);
    }
    const ok = await strict.as(SAM).post(`/api/sheets/${strict.scheduleId}/webhooks`, { callbackUrl: 'https://example.com/hook' });
    assert.equal(ok.statusCode, 201);
  });

  it('will not connect to a private address even when the name resolves to one', async () => {
    const r = await postJson(new URL(url.replace('127.0.0.1', 'localhost')), '{}', {}, false);
    assert.equal(r.ok, false);
    assert.match(r.error ?? '', /private|internal|Refused/i);
    assert.equal(received.length, 0, 'nothing reached the receiver');
  });

  it('limits webhooks per sheet', async () => {
    const sheet = (await env.as(JON).post(`/api/workspaces/${env.workspaceId}/sheets`, { name: 'Many hooks' })).json<{ id: string }>().id;
    for (let i = 0; i < 10; i++) assert.equal((await mk(sheet, JON, url, `h${i}`)).statusCode, 201);
    assert.equal((await mk(sheet, JON)).statusCode, 400);
  });

  it('sends a signed ping that the receiver can verify', async () => {
    const hook = (await hooks(env.scheduleId)).json<WebhookInfo[]>()[0];
    const rotated = (await env.as(SAM).post(`/api/webhooks/${hook.id}/rotate-secret`)).json<NewWebhook>();
    received.length = 0;
    const r = await env.as(SAM).post(`/api/webhooks/${hook.id}/test`);
    assert.equal(r.json().ok, true);
    assert.equal(received.length, 1);
    const g = received[0];
    assert.equal(g.payload.type, 'ping');
    assert.equal(g.payload.sheetId, env.scheduleId);
    const ts = String(g.headers['x-gridworks-timestamp']);
    assert.equal(g.headers['x-gridworks-signature'], 'sha256=' + createHmac('sha256', rotated.secret).update(`${ts}.${g.raw}`).digest('hex'));
    assert.notEqual(g.headers['x-gridworks-signature'], 'sha256=' + createHmac('sha256', 'wrong').update(`${ts}.${g.raw}`).digest('hex'));
    const log = (await env.as(SAM).get(`/api/webhooks/${hook.id}/deliveries`)).json<WebhookDelivery[]>();
    assert.equal(log[0].ok, true);
    assert.equal(log[0].statusCode, 200);
  });

  it('tells the receiver what changed, once per burst, without the values', async () => {
    await env.ctx.webhooks.flush();
    await new Promise((r) => setTimeout(r, 400));
    received.length = 0;
    const secretCell = 'TOP-SECRET-VALUE';
    const sheet = (await env.as(SAM).get(`/api/sheets/${env.scheduleId}`)).json<{ columns: { id: string; isPrimary: boolean }[] }>();
    const primary = sheet.columns.find((c) => c.isPrimary)!.id;
    const a = await env.as(SAM).post(`/api/sheets/${env.scheduleId}/rows`, { position: 'bottom', cells: { [primary]: secretCell } });
    assert.equal(a.statusCode, 201);
    assert.equal((await addRow(env.scheduleId)).statusCode, 201);
    await env.ctx.webhooks.flush();
    await waitFor(() => received.length >= 1);
    await new Promise((r) => setTimeout(r, 100));
    assert.equal(received.length, 1, 'one delivery for the burst');
    const p = received[0].payload;
    assert.equal(p.type, 'events');
    assert.ok(p.events.length >= 2);
    assert.ok(p.events.every((e) => e.userEmail === SAM));
    assert.ok(p.events.some((e) => e.objectType === 'row' && e.eventType === 'created'));
    assert.ok(!received[0].raw.includes(secretCell), 'cell values are never sent');
  });

  it('does not tell receivers about other sheets, or after the webhook is deleted', async () => {
    received.length = 0;
    await addRow(env.trackerId, SAM);
    await env.ctx.webhooks.flush();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(received.length, 0);
    const hook = (await hooks(env.scheduleId)).json<WebhookInfo[]>()[0];
    assert.equal((await env.as(SAM).del(`/api/webhooks/${hook.id}`)).statusCode, 204);
    await addRow(env.scheduleId);
    await env.ctx.webhooks.flush();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(received.length, 0);
    assert.equal((await env.as(SAM).get(`/api/webhooks/${hook.id}`)).statusCode, 404);
  });

  it('records failures, retries later, and switches a failing webhook off after 10 in a row', async () => {
    const hook = (await mk(env.trackerId)).json<NewWebhook>();
    answer = 500;
    received.length = 0;
    await addRow(env.trackerId);
    await env.ctx.webhooks.flush();
    await waitFor(async () => (await env.as(SAM).get(`/api/webhooks/${hook.id}`)).json<WebhookInfo>().failureStreak === 1);
    const log = (await env.as(SAM).get(`/api/webhooks/${hook.id}/deliveries`)).json<WebhookDelivery[]>();
    assert.equal(log[0].ok, false);
    assert.equal(log[0].statusCode, 500);
    await env.ctx.db.query('UPDATE webhooks SET failure_streak = 9 WHERE id = $1', [hook.id]);
    await addRow(env.trackerId);
    await env.ctx.webhooks.flush();
    await waitFor(async () => !(await env.as(SAM).get(`/api/webhooks/${hook.id}`)).json<WebhookInfo>().enabled);
    const off = (await env.as(SAM).get(`/api/webhooks/${hook.id}`)).json<WebhookInfo>();
    assert.match(off.disabledReason ?? '', /10 failed deliveries/);

    answer = 200;
    received.length = 0;
    await addRow(env.trackerId);
    await env.ctx.webhooks.flush();
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(received.length, 0, 'a disabled webhook is silent');

    const back = (await env.as(SAM).patch(`/api/webhooks/${hook.id}`, { enabled: true })).json<WebhookInfo>();
    assert.equal(back.enabled, true);
    assert.equal(back.failureStreak, 0);
    assert.equal(back.disabledReason, null);
    await addRow(env.trackerId);
    await env.ctx.webhooks.flush();
    await waitFor(() => received.length === 1);
    env.ctx.webhooks.close();
  });

  it('stops when the person who created it loses access to the sheet', async () => {
    const env2 = await setup(undefined, { WEBHOOKS_ALLOW_PRIVATE: 'true' });
    try {
      await env2.as(SAM).get('/api/me');
      const hook = (await env2.as(SAM).post(`/api/sheets/${env2.scheduleId}/webhooks`, { callbackUrl: url })).json<NewWebhook>();
      await env2.ctx.db.query("UPDATE users SET user_type = 'external' WHERE email = $1", [SAM]);
      received.length = 0;
      await env2.as(JON).post(`/api/sheets/${env2.scheduleId}/rows`, { position: 'bottom', cells: {} });
      await env2.ctx.webhooks.flush();
      await waitFor(async () => !(await env2.ctx.db.query<{ enabled: boolean }>('SELECT enabled FROM webhooks WHERE id = $1', [hook.id]))[0].enabled);
      assert.equal(received.length, 0);
      const row = (await env2.ctx.db.query<{ disabled_reason: string }>('SELECT disabled_reason FROM webhooks WHERE id = $1', [hook.id]))[0];
      assert.match(row.disabled_reason, /no longer has access/);
    } finally {
      await env2.close();
    }
  });

  it('accepts the flat create used by Power Automate and records it in the sheet history', async () => {
    const r = await env.as(PAT).post('/api/webhooks', { sheetId: env.scheduleId, callbackUrl: url });
    assert.equal(r.statusCode, 201);
    const audit = (await env.as(PAT).get(`/api/sheets/${env.scheduleId}/history`)).json<{ action: string }[]>();
    const actions = audit.map((a) => a.action);
    assert.ok(actions.includes('webhook.create'));
    assert.equal((await env.as(PAT).post('/api/webhooks', { callbackUrl: url })).statusCode, 400, 'sheetId is required');
  });
});
