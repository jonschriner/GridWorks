import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { ProofDetail, ProofSummary, PublicProofView, SheetPayload } from '@gridworks/shared';
import { signToken } from '../services/tokens.js';
import { ALEX, CASEY, JON, SAM, SECRET, rowNamed, setup, type TestEnv } from './helpers.js';

const OCTET = { 'content-type': 'application/octet-stream' };
const pdf = (tag = 'a') => Buffer.from(`%PDF-1.4\n% ${tag}\n1 0 obj<<>>endobj\n`);
const png = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0, 0, 0, 0x0d, 0x49, 0x48, 0x44, 0x52]);

describe('API proofing', () => {
  let env: TestEnv;
  let sheet: SheetPayload;
  let rowId: string;
  let base: string;
  let proof: ProofSummary;
  let token: string;
  const tokenFrom = (link: string) => link.split('/proof/')[1];

  before(async () => {
    env = await setup();
    sheet = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json();
    rowId = rowNamed(sheet, 'Clinical equipment planning').id;
    base = `/api/sheets/${env.scheduleId}`;
  });
  after(() => env.close());

  it('an editor uploads a PDF; the type comes from the bytes and the name is cleaned', async () => {
    const r = await env.as(SAM).post(`${base}/rows/${rowId}/proofs?fileName=${encodeURIComponent('../Plan Rev A.pdf')}&name=Plan%20set`, pdf(), OCTET);
    assert.equal(r.statusCode, 201, r.body);
    proof = r.json();
    assert.equal(proof.name, 'Plan set');
    assert.equal(proof.status, 'open');
    assert.equal(proof.versionCount, 1);
    assert.equal(proof.currentVersion.fileName, 'Plan Rev A.pdf');
    assert.equal(proof.currentVersion.contentType, 'application/pdf');
  });

  it('rejects anything that is not a PDF or an allowed image, whatever the client claims', async () => {
    const svg = await env.as(SAM).post(`${base}/rows/${rowId}/proofs?fileName=x.png&contentType=image/png`, Buffer.from('<svg xmlns="http://www.w3.org/2000/svg" onload="alert(1)"/>'), OCTET);
    assert.equal(svg.statusCode, 400);
    const docx = await env.as(SAM).post(`${base}/rows/${rowId}/proofs?fileName=x.pdf`, Buffer.from([0x50, 0x4b, 3, 4, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0]), OCTET);
    assert.equal(docx.statusCode, 400);
    const empty = await env.as(SAM).post(`${base}/rows/${rowId}/proofs?fileName=x.pdf`, Buffer.alloc(0), OCTET);
    assert.equal(empty.statusCode, 400);
  });

  it('a viewer can list, open and download but cannot upload, mark up or delete', async () => {
    const list = (await env.as(CASEY).get(`${base}/rows/${rowId}/proofs`)).json<ProofSummary[]>();
    assert.equal(list.length, 1);
    const file = await env.as(CASEY).get(`${base}/proofs/${proof.id}/versions/${proof.currentVersion.id}/file`);
    assert.equal(file.statusCode, 200);
    assert.equal(file.headers['content-type'], 'application/pdf');
    assert.match(String(file.headers['content-disposition']), /^inline;/);
    assert.equal(file.headers['x-content-type-options'], 'nosniff');
    assert.deepEqual(file.rawPayload, pdf());
    assert.equal((await env.as(CASEY).post(`${base}/rows/${rowId}/proofs?fileName=b.pdf`, pdf('b'), OCTET)).statusCode, 403);
    assert.equal((await env.as(CASEY).post(`${base}/proofs/${proof.id}/markups`, { body: 'hi', page: 1 })).statusCode, 403);
    assert.equal((await env.as(CASEY).post(`${base}/proofs/${proof.id}/decision`, { decision: 'approved' })).statusCode, 403);
    assert.equal((await env.as(CASEY).del(`${base}/proofs/${proof.id}`)).statusCode, 403);
  });

  it('people with no access get 404 and cannot see that the proof exists', async () => {
    const r = await env.as('stranger@elsewhere.example').get(`${base}/proofs/${proof.id}`);
    assert.equal(r.statusCode, 404);
  });

  it('markups: pins, rectangles, general comments and replies; bad geometry is refused', async () => {
    const v = proof.currentVersion.id;
    const pin = await env.as(ALEX).post(`${base}/proofs/${proof.id}/markups`, { versionId: v, page: 2, x: 0.25, y: 0.4, body: 'Door swing conflicts' });
    assert.equal(pin.statusCode, 201, pin.body);
    assert.equal(pin.json().page, 2);
    const rect = await env.as(SAM).post(`${base}/proofs/${proof.id}/markups`, { page: 1, x: 0.1, y: 0.1, w: 0.3, h: 0.2, body: 'Update title block' });
    assert.equal(rect.statusCode, 201);
    const general = await env.as(SAM).post(`${base}/proofs/${proof.id}/markups`, { body: 'Overall looks good' });
    assert.equal(general.json().x, null);
    const reply = await env.as(SAM).post(`${base}/proofs/${proof.id}/markups`, { parentId: pin.json().id, body: 'Will fix' });
    assert.equal(reply.statusCode, 201);
    assert.equal(reply.json().page, 2, 'a reply sits on its parent’s page');
    assert.equal((await env.as(SAM).post(`${base}/proofs/${proof.id}/markups`, { parentId: reply.json().id, body: 'nested' })).statusCode, 400);
    for (const bad of [{ x: 0.5 }, { x: 2, y: 0.5 }, { page: 0, x: 0.1, y: 0.1 }, { x: 0.9, y: 0.1, w: 0.5, h: 0.1 }]) {
      const r = await env.as(SAM).post(`${base}/proofs/${proof.id}/markups`, { ...bad, body: 'bad' });
      assert.equal(r.statusCode, 400, JSON.stringify(bad));
    }
    assert.equal((await env.as(SAM).post(`${base}/proofs/${proof.id}/markups`, { body: '   ' })).statusCode, 400);
    assert.equal((await env.as(SAM).post(`${base}/proofs/${proof.id}/markups`, { versionId: 'not-a-version', body: 'x' })).statusCode, 400);
  });

  it('resolving needs editor; only the author or an admin deletes a markup', async () => {
    const detail = (await env.as(JON).get(`${base}/proofs/${proof.id}`)).json<ProofDetail>();
    const pin = detail.markups.find((m) => m.body === 'Door swing conflicts')!;
    assert.equal((await env.as(CASEY).patch(`${base}/proofs/${proof.id}/markups/${pin.id}`, { resolved: true })).statusCode, 403);
    const ok = await env.as(SAM).patch(`${base}/proofs/${proof.id}/markups/${pin.id}`, { resolved: true });
    assert.equal(ok.statusCode, 200);
    assert.ok(ok.json().resolvedAt);
    assert.equal((await env.as(SAM).patch(`${base}/proofs/${proof.id}/markups/${pin.id}`, { resolved: false })).json().resolvedAt, null);
    const reply = detail.markups.find((m) => m.parentId === pin.id)!;
    assert.equal((await env.as(SAM).patch(`${base}/proofs/${proof.id}/markups/${reply.id}`, { resolved: true })).statusCode, 400, 'replies are not resolvable');
    assert.equal((await env.as(SAM).del(`${base}/proofs/${proof.id}/markups/${pin.id}`)).statusCode, 403, 'SAM did not write it and is not an admin');
    const mine = detail.markups.find((m) => m.body === 'Overall looks good')!;
    assert.equal((await env.as(JON).del(`${base}/proofs/${proof.id}/markups/${mine.id}`)).statusCode, 204, 'owner can delete anyone’s');
  });

  it('review requests are internal-only, validated, and emailed with a /proof/ link', async () => {
    assert.equal((await env.as(ALEX).post(`${base}/proofs/${proof.id}/reviewers`, { email: 'r@x.example' })).statusCode, 403, 'external editors cannot request reviews');
    assert.equal((await env.as(SAM).post(`${base}/proofs/${proof.id}/reviewers`, { email: 'not-an-email' })).statusCode, 400);
    assert.equal((await env.as(SAM).post(`${base}/proofs/${proof.id}/reviewers`, { email: 'r@x.example', expiresInDays: 400 })).statusCode, 400);
    const r = await env.as(SAM).post(`${base}/proofs/${proof.id}/reviewers`, { email: 'Reviewer@Client.example', message: 'Please check the doors' });
    assert.equal(r.statusCode, 201, r.body);
    const { link } = r.json();
    assert.match(link, /^http:\/\/gridworks\.test\/proof\//);
    token = tokenFrom(link);
    const mail = env.emails.sent.at(-1)!;
    assert.equal(mail.to, 'reviewer@client.example');
    assert.ok(mail.text.includes(link));
    const detail = (await env.as(JON).get(`${base}/proofs/${proof.id}`)).json<ProofDetail>();
    assert.equal(detail.status, 'open');
    assert.equal(detail.reviewers.length, 1);
  });

  it('a reviewer link works without sign-in, shows the proof and hides other people’s emails', async () => {
    const r = await env.as(null).get(`/api/public/proofs/${token}`);
    assert.equal(r.statusCode, 200, r.body);
    const v = r.json<PublicProofView>();
    assert.equal(v.proofName, 'Plan set');
    assert.equal(v.reviewerEmail, 'reviewer@client.example');
    assert.equal(v.message, 'Please check the doors');
    assert.ok(v.markups.length >= 2);
    assert.ok(v.markups.every((m) => m.authorEmail === ''), 'no one else’s email is exposed');
    assert.ok(v.markups.every((m) => m.authorName));
    assert.ok(v.versions.every((x) => x.uploadedBy === ''));
    assert.ok(!('reviewers' in v) && !('sheetId' in v) && !('rowId' in v));
    const file = await env.as(null).get(`/api/public/proofs/${token}/versions/${v.versions[0].id}/file`);
    assert.equal(file.statusCode, 200);
    assert.deepEqual(file.rawPayload, pdf());
  });

  it('a reviewer can add markups and replies but cannot touch other proofs or invalid versions', async () => {
    const m = await env.as(null).post(`/api/public/proofs/${token}/markups`, { page: 1, x: 0.6, y: 0.7, body: 'Dimension missing' });
    assert.equal(m.statusCode, 201, m.body);
    assert.equal(m.json().authorEmail, 'reviewer@client.example');
    assert.equal((await env.as(null).post(`/api/public/proofs/${token}/markups`, { x: 3, y: 0.1, body: 'bad' })).statusCode, 400);
    assert.equal((await env.as(null).post(`/api/public/proofs/${token}/markups`, { versionId: 'nope', body: 'bad' })).statusCode, 400);
    const other = (await env.as(SAM).post(`${base}/rows/${rowId}/proofs?fileName=other.png`, png, OCTET)).json<ProofSummary>();
    const ov = await env.as(null).get(`/api/public/proofs/${token}/versions/${other.currentVersion.id}/file`);
    assert.equal(ov.statusCode, 404, 'a link only opens its own proof');
    const audit = (await env.as(JON).get(`${base}/history?rowId=${rowId}`)).json<{ action: string; via: string; userEmail: string }[]>();
    assert.ok(audit.some((a) => a.action === 'proof.markup' && a.via === 'proof' && a.userEmail === 'reviewer@client.example'));
  });

  it('decisions drive the status: approval, then changes requested, then a new version resets it', async () => {
    await env.as(null).get(`/api/public/proofs/${token}`);
    const approve = await env.as(null).post(`/api/public/proofs/${token}/decision`, { decision: 'approved' });
    assert.equal(approve.statusCode, 200, approve.body);
    assert.equal(approve.json().status, 'approved');
    assert.equal((await env.as(null).post(`/api/public/proofs/${token}/decision`, { decision: 'maybe' })).statusCode, 400);
    await env.as(SAM).get(`${base}/proofs/${proof.id}`);
    const sendBack = await env.as(SAM).post(`${base}/proofs/${proof.id}/decision`, { decision: 'changes_requested' });
    assert.equal(sendBack.json().status, 'changes_requested');
    const v2 = await env.as(SAM).post(`${base}/proofs/${proof.id}/versions?fileName=Plan%20Rev%20B.pdf`, pdf('b'), OCTET);
    assert.equal(v2.statusCode, 201, v2.body);
    const d = v2.json<ProofDetail>();
    assert.equal(d.versions.length, 2);
    assert.equal(d.versions[1].version, 2);
    assert.equal(d.status, 'open', 'decisions belong to a version; the reviewer is waiting again');
    assert.equal(d.reviewers[0].decision, null);
    assert.equal(d.decisions.length, 2, 'earlier decisions are kept');
    await env.as(null).get(`/api/public/proofs/${token}`);
    const again = await env.as(null).post(`/api/public/proofs/${token}/decision`, { decision: 'approved' });
    assert.equal(again.json().status, 'approved');
    assert.equal((await env.as(JON).get(`${base}/proofs/${proof.id}`)).json<ProofDetail>().status, 'approved');
  });

  it('refuses a decision until the reviewer has opened the current version, in the app and by link', async () => {
    const v3 = await env.as(SAM).post(`${base}/proofs/${proof.id}/versions?fileName=Plan%20Rev%20C.pdf`, pdf('c'), OCTET);
    assert.equal(v3.statusCode, 201, v3.body);
    const r = await env.as(SAM).post(`${base}/proofs/${proof.id}/reviewers`, { email: 'second@client.example' });
    const second = tokenFrom(r.json().link);
    const blind = await env.as(null).post(`/api/public/proofs/${second}/decision`, { decision: 'approved' });
    assert.equal(blind.statusCode, 400, blind.body);
    assert.match(blind.json().message ?? blind.body, /Open the proof and review it/);
    await env.as(null).get(`/api/public/proofs/${second}`);
    assert.equal((await env.as(null).post(`/api/public/proofs/${second}/decision`, { decision: 'approved' })).statusCode, 200);
    const inAppBlind = await env.as(JON).post(`${base}/proofs/${proof.id}/decision`, { decision: 'approved' });
    assert.equal(inAppBlind.statusCode, 400, 'an in-app answer also needs the proof opened first');
    await env.as(JON).get(`${base}/proofs/${proof.id}`);
    assert.equal((await env.as(JON).post(`${base}/proofs/${proof.id}/decision`, { decision: 'approved' })).statusCode, 200);
  });

  it('notifies the uploader when someone decides', async () => {
    const n = (await env.as(SAM).get('/api/notifications')).json<{ items: { type: string; title: string }[] }>();
    assert.ok(n.items.some((i) => i.type === 'proof' && /approved the proof "Plan set"/.test(i.title)), JSON.stringify(n.items.map((i) => i.title)));
  });

  it('revoked and expired links stop working; tampered ones are not valid', async () => {
    const [reviewer] = await env.ctx.db.query<{ id: string }>('SELECT id FROM proof_reviewers WHERE proof_id = $1', [proof.id]);
    const expired = signToken({ rid: reviewer.id, exp: Math.floor(Date.now() / 1000) - 60 }, SECRET);
    assert.equal((await env.as(null).get(`/api/public/proofs/${expired}`)).statusCode, 410);
    assert.equal((await env.as(null).get(`/api/public/proofs/${token.slice(0, -3)}abc`)).statusCode, 404);
    assert.equal((await env.as(null).get('/api/public/proofs/garbage')).statusCode, 404);
    assert.equal((await env.as(CASEY).del(`${base}/proofs/${proof.id}/reviewers/${reviewer.id}`)).statusCode, 403);
    assert.equal((await env.as(SAM).del(`${base}/proofs/${proof.id}/reviewers/${reviewer.id}`)).statusCode, 204);
    assert.equal((await env.as(null).get(`/api/public/proofs/${token}`)).statusCode, 410);
    assert.equal((await env.as(null).post(`/api/public/proofs/${token}/markups`, { body: 'late' })).statusCode, 410);
    assert.equal((await env.as(null).post(`/api/public/proofs/${token}/decision`, { decision: 'approved' })).statusCode, 410);
  });

  it('deleting a proof or its row removes the stored files', async () => {
    const files = async () => (await env.ctx.db.query<{ storage_key: string }>('SELECT storage_key FROM proof_versions')).map((r) => r.storage_key);
    const before = await files();
    assert.equal(before.length, 4);
    const keyOfDeleted = before.find((k) => k.includes(proof.id))!;
    assert.equal((await env.as(SAM).del(`${base}/proofs/${proof.id}`)).statusCode, 204);
    assert.equal((await files()).length, 1, 'versions cascade with the proof');
    await assert.rejects(env.ctx.storage.get(keyOfDeleted), 'the file is gone from storage');
    const [remaining] = await files();
    assert.equal((await env.as(JON).post(`${base}/rows/delete`, { rowIds: [rowId] })).statusCode, 200);
    assert.equal((await files()).length, 0, 'deleting the row removes its proofs');
    await assert.rejects(env.ctx.storage.get(remaining));
  });
});
