import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import type { ApiTokenInfo, NewApiToken } from '@gridworks/shared';
import { ALEX, JON, PAT, SAM, setup, type TestEnv } from './helpers.js';

describe('API tokens', () => {
  let env: TestEnv;
  const withToken = (token: string, method: 'GET' | 'POST' | 'PATCH' | 'DELETE', url: string, payload?: unknown) =>
    env.app.inject({ method, url, headers: { authorization: `Bearer ${token}` }, payload: payload as never });
  const mk = async (as: string, name: string, scope: 'read' | 'write' = 'read', expiresInDays?: number) => {
    const r = await env.as(as).post('/api/tokens', { name, scope, expiresInDays });
    return { status: r.statusCode, token: r.json<NewApiToken>() };
  };

  before(async () => {
    env = await setup();
    for (const e of [JON, PAT, SAM, ALEX]) await env.as(e).get('/api/me');
  });
  after(() => env.close());

  it('creates a token, shows it once, and stores only its hash', async () => {
    const { status, token } = await mk(PAT, 'Power Automate', 'read');
    assert.equal(status, 201);
    assert.match(token.token, /^gwt_[A-Za-z0-9_-]{40,}$/);
    assert.equal(token.prefix, token.token.slice(0, 10));
    const list = (await env.as(PAT).get('/api/tokens')).json<ApiTokenInfo[]>();
    assert.equal(list.length, 1);
    assert.equal((list[0] as unknown as NewApiToken).token, undefined, 'the listing never contains the token');
    const rows = await env.ctx.db.query<{ token_hash: string }>('SELECT token_hash FROM api_tokens');
    assert.ok(rows.some((r) => r.token_hash === createHash('sha256').update(token.token).digest('hex')));
    assert.ok(!JSON.stringify(rows).includes(token.token));
  });

  it('authenticates as the owner and reads what they can read', async () => {
    const { token } = await mk(SAM, 'reader', 'read');
    const me = await withToken(token.token, 'GET', '/api/me');
    assert.equal(me.statusCode, 200);
    assert.equal(me.json().email, SAM);
    const sheet = await withToken(token.token, 'GET', `/api/sheets/${env.scheduleId}`);
    assert.equal(sheet.statusCode, 200);
  });

  it('a read token cannot write; a write token can', async () => {
    const ro = (await mk(SAM, 'ro', 'read')).token;
    const rw = (await mk(SAM, 'rw', 'write')).token;
    const payload = { position: 'bottom', cells: {} };
    const denied = await withToken(ro.token, 'POST', `/api/sheets/${env.trackerId}/rows`, payload);
    assert.equal(denied.statusCode, 403);
    assert.match(denied.json().error, /read-only/);
    assert.equal((await withToken(rw.token, 'POST', `/api/sheets/${env.trackerId}/rows`, payload)).statusCode, 201);
  });

  it('a token is never more powerful than its owner', async () => {
    // a token for someone with no access to the private workspace sees nothing there
    const ws = (await env.as(JON).post('/api/workspaces', { name: 'Private' })).json<{ id: string }>().id;
    const sheet = (await env.as(JON).post(`/api/workspaces/${ws}/sheets`, { name: 'Secret plan' })).json<{ id: string }>().id;
    const t = (await mk(SAM, 'sam', 'write')).token;
    assert.ok([403, 404].includes((await withToken(t.token, 'GET', `/api/sheets/${sheet}`)).statusCode));
    assert.ok([403, 404].includes((await withToken(t.token, 'POST', `/api/sheets/${sheet}/rows`, { position: 'bottom', cells: {} })).statusCode));
  });

  it('tokens cannot manage tokens, sharing, groups, trash or administration', async () => {
    const t = (await mk(JON, 'admin token', 'write')).token;
    for (const [m, u, p] of [
      ['GET', '/api/tokens'],
      ['POST', '/api/tokens', { name: 'x', scope: 'read' }],
      ['GET', '/api/admin/users'],
      ['GET', '/api/admin/api-tokens'],
      ['GET', '/api/groups'],
      ['GET', '/api/trash'],
      ['GET', `/api/sheets/${env.scheduleId}/shares`],
      ['GET', '/api/%74okens'],
      ['GET', '/api/./groups'],
      ['GET', '/api//trash'],
      ['GET', `/api/sheets/${env.scheduleId}/sh%61res`],
      ['POST', `/api/sheets/${env.scheduleId}/shares`, { email: ALEX, role: 'viewer' }],
    ] as const) {
      const r = await withToken(t.token, m, u, p);
      assert.equal(r.statusCode, 403, `${m} ${u}`);
    }
  });

  it('rejects unknown, malformed, revoked and expired tokens', async () => {
    assert.equal((await withToken('gwt_notarealtoken', 'GET', '/api/me')).statusCode, 401);
    const { token } = await mk(PAT, 'to revoke', 'read');
    assert.equal((await withToken(token.token, 'GET', '/api/me')).statusCode, 200);
    assert.equal((await env.as(PAT).del(`/api/tokens/${token.id}`)).statusCode, 204);
    assert.equal((await withToken(token.token, 'GET', '/api/me')).statusCode, 401);
    const exp = (await mk(PAT, 'to expire', 'read', 1)).token;
    await env.ctx.db.query('UPDATE api_tokens SET expires_at = $2 WHERE id = $1', [exp.id, new Date(Date.now() - 1000).toISOString()]);
    assert.equal((await withToken(exp.token, 'GET', '/api/me')).statusCode, 401);
  });

  it('validates the request: scope, lifetime and the per-person limit', async () => {
    assert.equal((await env.as(SAM).post('/api/tokens', { name: 'x', scope: 'admin' })).statusCode, 400);
    assert.equal((await env.as(SAM).post('/api/tokens', { scope: 'read' })).statusCode, 400);
    assert.equal((await env.as(SAM).post('/api/tokens', { name: 'x', scope: 'read', expiresInDays: 9999 })).statusCode, 400);
    assert.equal((await env.as(SAM).post('/api/tokens', { name: 'x', scope: 'read', expiresInDays: 0 })).statusCode, 400);
    for (let i = 0; i < 40; i++) {
      const r = await env.as(ALEX).post('/api/tokens', { name: `n${i}`, scope: 'read' });
      assert.equal(r.statusCode, 403, 'outside collaborators get none');
      break;
    }
  });

  it('caps active tokens per person', async () => {
    const who = 'many.tokens@hdrinc.com';
    await env.as(who).get('/api/me');
    for (let i = 0; i < 20; i++) assert.equal((await mk(who, `t${i}`)).status, 201);
    assert.equal((await mk(who, 'one too many')).status, 400);
  });

  it('people only see and revoke their own tokens; administrators can see and revoke all', async () => {
    const mine = (await mk(PAT, 'pat only')).token;
    assert.ok(!(await env.as(SAM).get('/api/tokens')).json<ApiTokenInfo[]>().some((t) => t.id === mine.id));
    assert.equal((await env.as(SAM).del(`/api/tokens/${mine.id}`)).statusCode, 404);
    assert.equal((await env.as(SAM).get('/api/admin/api-tokens')).statusCode, 403);
    const all = (await env.as(JON).get('/api/admin/api-tokens')).json<ApiTokenInfo[]>();
    assert.ok(all.some((t) => t.id === mine.id && t.email === PAT));
    assert.equal((await env.as(JON).del(`/api/admin/api-tokens/${mine.id}`)).statusCode, 204);
    assert.equal((await withToken(mine.token, 'GET', '/api/me')).statusCode, 401);
  });

  it('records creation and revocation in the organisation audit log', async () => {
    const rows = await env.ctx.db.query<{ action: string }>("SELECT action FROM org_audit_log WHERE action LIKE 'token.%'");
    const actions = new Set(rows.map((r) => r.action));
    assert.ok(actions.has('token.create'));
    assert.ok(actions.has('token.revoke'));
  });

  it('deactivated accounts lose their tokens', async () => {
    const who = 'leaver@hdrinc.com';
    await env.as(who).get('/api/me');
    const { token } = await mk(who, 'leaver token', 'read');
    await env.ctx.db.query("UPDATE users SET user_type = 'external' WHERE email = $1", [who]);
    assert.equal((await withToken(token.token, 'GET', '/api/me')).statusCode, 401);
  });
});
