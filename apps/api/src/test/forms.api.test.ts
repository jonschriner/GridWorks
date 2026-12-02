import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULT_FORM_SETTINGS, type FormDraft, type FormRecord, type PublicForm, type SheetPayload } from '@gridworks/shared';
import { memoryFormLimiter } from '../routes/forms.js';
import { FORM_SUBMITTER } from '../services/forms.js';
import { ALEX, JON, SAM, CASEY, col, setup, type TestEnv } from './helpers.js';

let env: TestEnv;
let sheet: SheetPayload;
let collection: string;
let publicPath: string;
let saved: FormRecord;
let paused = false;
let uploads = 0;
const seed = (): FormDraft => ({ name: 'Intake', active: true, settings: { ...DEFAULT_FORM_SETTINGS, notificationEmail: 'queue@example.test', submitterCopy: true },
  definition: { elements: [
    { id: 'name', kind: 'text', label: 'Name', required: true, columnId: col(sheet, 'Task Name') },
    { id: 'topic', kind: 'select', label: 'Topic', options: ['In Progress'], required: true, columnId: col(sheet, 'Status') },
    { id: 'file', kind: 'file', label: 'Attachment' },
  ], rules: [{ match: 'all', conditions: [{ fieldId: 'name', operator: 'is', value: 'Include topic' }], action: 'show', targets: ['topic', 'file'] }] } });

async function create(draft: FormDraft, email = SAM) {
  const res = await env.as(email).post(collection, draft);
  assert.equal(res.statusCode, 201, res.body);
  const f = res.json<FormRecord>();
  return { f, path: '/api/public/forms/' + new URL(f.shareUrl).pathname.split('/').at(-1) };
}

describe('form intake API', () => {
  before(async () => {
    env = await setup({ forms: { limiter: { allow: () => !paused }, captcha: { siteKey: 'fixture-key', verify: async (value) => value === 'valid' } } });
    collection = '/api/sheets/' + env.scheduleId + '/forms';
    sheet = (await env.as(JON).get('/api/sheets/' + env.scheduleId)).json<SheetPayload>();
    const put = env.ctx.storage.put.bind(env.ctx.storage);
    env.ctx.storage.put = async (...args) => { uploads++; await put(...args); };
  });
  after(async () => { if (env) await env.close(); });

  it('only internal editors manage forms, and public GET exposes no mappings or private settings', async () => {
    for (const [email, status] of [[ALEX, 403], [CASEY, 403], [null, 401]] as const) assert.equal((await env.as(email).post(collection, seed())).statusCode, status);
    ({ f: saved, path: publicPath } = await create(seed()));
    const r = await env.as(null).get(publicPath);
    assert.equal(r.statusCode, 200, r.body);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.json<PublicForm>().name, 'Intake');
    for (const value of ['columnId', 'queue@example.test', env.scheduleId, 'rowId']) assert.ok(!r.body.includes(value));
    assert.equal((await env.as(null).get(publicPath + '.junk')).statusCode, 404);
    const f = await env.as(SAM).get(collection + '/' + saved.id);
    assert.equal(f.json<FormRecord>().id, saved.id);
  });

  it('rejects unknown, hidden, invalid, missing, formula, and honeypot submissions without side effects', async () => {
    const count = (await env.ctx.db.query('SELECT id FROM form_submissions')).length;
    for (const payload of [
      { values: {} }, { values: { name: 7 } }, { values: { name: 'plain', topic: 'In Progress' } },
      { values: { name: 'Include topic' } }, { values: { name: 'Include topic', topic: 'No' } },
      { values: { name: '=2+2' } }, { values: { name: 'plain', injected: true } },
      { values: { name: 'plain' }, website: 'bot' }, { values: { name: 'plain' }, files: { file: [] } },
      { values: { name: 'Include topic', topic: 'In Progress' }, files: { file: [{ name: 'x', data: '***' }] } },
    ]) assert.equal((await env.as(null).post(publicPath, payload)).statusCode, 400);
    assert.equal((await env.ctx.db.query('SELECT id FROM form_submissions')).length, count);
    assert.equal(uploads, 0);
  });

  it('appends a row, stores an attachment, delivers a notification, and audits intake separately', async () => {
    const r = await env.as(null).post(publicPath, { values: { name: 'Include topic', topic: 'In Progress' },
      files: { file: [{ name: 'note.txt', data: 'aGk=' }] }, copy: true });
    assert.equal(r.statusCode, 201, r.body);
    assert.match(r.body, /note.txt/);
    assert.ok(!r.body.includes('rowId'));
    const [submission] = await env.ctx.db.query<{ row_id: string; ip_hash: string; submitted_by: string | null }>('SELECT row_id,ip_hash,submitted_by FROM form_submissions WHERE form_id=$1', [saved.id]);
    assert.match(submission.ip_hash, /^[a-f0-9]{64}$/);
    assert.equal(submission.submitted_by, null);
    const [row] = await env.ctx.db.query<{ cells: Record<string, string>; created_by: string }>('SELECT cells,created_by FROM sheet_rows WHERE id=$1', [submission.row_id]);
    assert.equal(row.cells[col(sheet, 'Status')], 'In Progress');
    assert.equal(row.created_by, FORM_SUBMITTER);
    const [attachment] = await env.ctx.db.query<{ id: string }>('SELECT id FROM attachments WHERE row_id=$1', [submission.row_id]);
    const file = await env.as(JON).get('/api/sheets/' + env.scheduleId + '/attachments/' + attachment.id + '/download');
    assert.equal(file.body, 'hi');
    assert.equal(env.emails.sent.at(-1)?.to, 'queue@example.test');
    assert.equal((await env.ctx.db.query("SELECT id FROM audit_log WHERE row_id=$1 AND user_email=$2 AND via='form'", [submission.row_id, FORM_SUBMITTER])).length, 4);
  });

  it('enforces staff auth and CAPTCHA on POST and supports deactivation and deletion', async () => {
    const draft = seed();
    draft.settings = { ...draft.settings, access: 'internal', captcha: true };
    const { f, path } = await create(draft);
    assert.equal((await env.as(null).get(path)).statusCode, 401);
    assert.equal((await env.as(ALEX).get(path)).statusCode, 403);
    assert.equal((await env.as(SAM).get(path)).json<PublicForm>().captchaSiteKey, 'fixture-key');
    const body = { values: { name: 'Staff' }, captchaResponse: 'valid', copy: true };
    assert.equal((await env.as(ALEX).post(path, body)).statusCode, 403);
    assert.equal((await env.as(SAM).post(path, { ...body, captchaResponse: 'bad' })).statusCode, 400);
    const response = await env.as(SAM).post(path, body);
    assert.equal(response.statusCode, 201, response.body);
    assert.equal(env.emails.sent.at(-1)?.to, SAM);
    assert.equal((await env.as(SAM).patch(collection + '/' + f.id, { active: false })).statusCode, 200);
    assert.equal((await env.as(SAM).get(path)).statusCode, 404);
    assert.equal((await env.as(SAM).del(collection + '/' + f.id)).statusCode, 204);
    assert.equal((await env.as(SAM).get(collection + '/' + f.id)).statusCode, 404);
  });

  it('returns reload receipts and includes copy text only when requested', async () => {
    const draft = seed();
    draft.settings.reloadAfterSubmit = true;
    draft.settings.submitterCopyMessage = 'Copy header';
    const { path } = await create(draft);
    const page = await env.as(null).get(path);
    assert.equal(page.json<PublicForm>().settings.reloadAfterSubmit, true);
    assert.ok(!page.body.includes('Copy header'));
    const answer = { values: { name: 'Response' } };
    const noCopy = await env.as(null).post(path, answer);
    assert.equal(noCopy.statusCode, 201);
    assert.equal(noCopy.json<{ copy?: string }>().copy, undefined);
    const withCopy = await env.as(null).post(path, { ...answer, copy: true });
    assert.equal(withCopy.statusCode, 201);
    assert.deepEqual(withCopy.json<{ copy: string; reloadAfterSubmit: boolean }>().copy, 'Copy header\n\nName: Response');
  });

  it('blocks cyclic rules and insecure redirects; applies rate limits before parsing public bodies', async () => {
    const cyclic = seed();
    cyclic.definition.rules[0].targets.push('name');
    assert.equal((await env.as(SAM).post(collection, cyclic)).statusCode, 400);
    const redirect = seed();
    redirect.settings.redirectUrl = 'javascript:alert(1)';
    assert.equal((await env.as(SAM).post(collection, redirect)).statusCode, 400);
    paused = true;
    try {
      const denied = await env.as(null).post(publicPath, 'invalid', { 'content-type': 'application/json' });
      assert.equal(denied.statusCode, 429);
      assert.equal(denied.headers['retry-after'], '60');
    } finally { paused = false; }
    let now = 0;
    const limit = memoryFormLimiter(() => now);
    assert.ok(limit.allow('one', 1));
    assert.ok(!limit.allow('one', 1));
    assert.ok(limit.allow('two', 1));
    now = 60_000;
    assert.ok(limit.allow('one', 1));
  });
});
