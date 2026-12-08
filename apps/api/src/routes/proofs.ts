import { randomUUID } from 'node:crypto';
import type { FastifyInstance, FastifyReply } from 'fastify';
import {
  MAX_PROOF_MARKUP_CHARS,
  PROOF_DECISIONS,
  PROOF_TYPE_LABEL,
  atLeast,
  checkMarkupGeometry,
  detectProofType,
  type NewProofMarkup,
  type ProofDecision,
  type ProofMarkup,
  type ProofSummary,
  type PublicProofView,
} from '@gridworks/shared';
import { EMAIL_RE } from '../auth/index.js';
import type { AppContext } from '../context.js';
import { iso, num, type Queryable } from '../db/index.js';
import { badRequest, forbidden, gone, notFound } from '../errors.js';
import { getSheetRecord, requireSheet } from '../services/access.js';
import { writeAudit } from '../services/audit.js';
import { hasViewedLatest, listProofs, loadDecisions, loadMarkups, loadProofDetail, loadVersions, mapMarkup, markLatestViewed, refreshProofStatus } from '../services/proofs.js';
import { signToken, verifyToken } from '../services/tokens.js';
import { addDays, body, currentUser, nowIso, params, query, requireString } from './util.js';

type Row = Record<string, unknown>;

const DEFAULT_EXPIRY_DAYS = 14;
const MAX_EXPIRY_DAYS = 60;

function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? 'file';
  const cleaned = base.replace(/[^\w.\- ()]+/g, '_').replace(/^\.+/, '').slice(0, 180);
  return cleaned || 'file';
}

const stripExtension = (name: string) => name.replace(/\.[A-Za-z0-9]{1,5}$/, '') || name;

export function proofRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db, storage, cfg } = ctx;

  async function proofRow(q: Queryable, sheetId: string, proofId: string): Promise<Row> {
    const p = (await q.query<Row>('SELECT * FROM proofs WHERE id = $1 AND sheet_id = $2', [proofId, sheetId]))[0];
    if (!p) throw notFound('Proof not found');
    return p;
  }

  async function latestVersion(q: Queryable, proofId: string): Promise<Row> {
    const v = (await q.query<Row>('SELECT * FROM proof_versions WHERE proof_id = $1 ORDER BY version DESC LIMIT 1', [proofId]))[0];
    if (!v) throw notFound('Proof has no versions');
    return v;
  }

  /** Validate the upload and store its bytes; the caller records it. The file type comes from the bytes, not from the client. */
  async function storeVersion(sheetId: string, rowId: string, proofId: string, data: unknown, fileNameRaw: string | undefined) {
    if (!Buffer.isBuffer(data) || data.length === 0) throw badRequest('Send the file as the request body with Content-Type: application/octet-stream.');
    const contentType = detectProofType(data);
    if (!contentType) throw badRequest(`Proofs must be ${PROOF_TYPE_LABEL}.`);
    const fileName = safeFileName(fileNameRaw ?? 'proof');
    const versionId = randomUUID();
    const key = `${sheetId}/${rowId}/proofs/${proofId}/${versionId}/${fileName}`;
    await storage.put(key, data, contentType);
    return { versionId, key, fileName, contentType, size: data.length };
  }

  /** Shared by signed-in users and emailed-link reviewers. */
  async function addMarkup(proof: Row, author: string, input: Partial<NewProofMarkup>): Promise<ProofMarkup> {
    const text = requireString(input.body, 'body', MAX_PROOF_MARKUP_CHARS);
    const proofId = proof.id as string;
    let versionId: string;
    let parentId: string | null = null;
    let geo = { page: 1, x: null as number | null, y: null as number | null, w: null as number | null, h: null as number | null };
    if (input.parentId) {
      const parent = (await db.query<Row>('SELECT * FROM proof_markups WHERE id = $1 AND proof_id = $2', [input.parentId, proofId]))[0];
      if (!parent) throw notFound('Markup not found');
      if (parent.parent_id) throw badRequest('Reply to the original markup, not to a reply.');
      parentId = parent.id as string;
      versionId = parent.version_id as string;
      geo = { page: num(parent.page), x: null, y: null, w: null, h: null };
    } else {
      versionId = input.versionId ?? (await latestVersion(db, proofId)).id as string;
      const v = await db.query('SELECT id FROM proof_versions WHERE id = $1 AND proof_id = $2', [versionId, proofId]);
      if (!v.length) throw badRequest('Unknown version.');
      const g = checkMarkupGeometry(input);
      if (typeof g === 'string') throw badRequest(g);
      geo = g;
    }
    const id = randomUUID();
    await db.query(
      `INSERT INTO proof_markups (id, proof_id, version_id, parent_id, author_email, page, x, y, w, h, body, created_at)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12)`,
      [id, proofId, versionId, parentId, author, geo.page, geo.x, geo.y, geo.w, geo.h, text, nowIso()],
    );
    await db.query('UPDATE proofs SET updated_at = $2 WHERE id = $1', [proofId, nowIso()]);
    const row = (await db.query<Row>('SELECT m.*, u.display_name FROM proof_markups m LEFT JOIN users u ON u.email = m.author_email WHERE m.id = $1', [id]))[0];
    return mapMarkup(row);
  }

  /** Record (or change) one person's decision on the latest version, then refresh the proof status. */
  async function decide(proof: Row, email: string, decision: unknown, via: 'app' | 'proof') {
    if (!PROOF_DECISIONS.includes(decision as ProofDecision)) throw badRequest(`decision must be one of: ${PROOF_DECISIONS.join(', ')}.`);
    if (!(await hasViewedLatest(db, proof.id as string, email))) throw badRequest('Open the proof and review it before answering.');
    const v = await latestVersion(db, proof.id as string);
    await db.query(
      `INSERT INTO proof_decisions (id, proof_id, version_id, email, decision, created_at) VALUES ($1, $2, $3, $4, $5, $6)
       ON CONFLICT (version_id, email) DO UPDATE SET decision = EXCLUDED.decision, created_at = EXCLUDED.created_at`,
      [randomUUID(), proof.id, v.id, email, decision, nowIso()],
    );
    const status = await refreshProofStatus(db, proof.id as string);
    await writeAudit(db, [{ sheetId: proof.sheet_id as string, rowId: proof.row_id as string, action: 'proof.decision', oldValue: proof.name, newValue: decision as string, userEmail: email, via }]);
    const requesters = await db.query<{ requested_by: string }>('SELECT requested_by FROM proof_reviewers WHERE proof_id = $1', [proof.id]);
    await ctx.notifications
      .proofDecided({
        sheetId: proof.sheet_id as string,
        rowId: proof.row_id as string,
        proofName: proof.name as string,
        recipients: [proof.created_by as string, ...requesters.map((r) => r.requested_by)],
        reviewer: email,
        decision: decision as ProofDecision,
      })
      .catch((e) => console.error('proof notification failed', e));
    return status;
  }

  function sendInline(reply: FastifyReply, v: Row, stream: NodeJS.ReadableStream) {
    reply.header('content-type', v.content_type as string);
    reply.header('content-disposition', `inline; filename*=UTF-8''${encodeURIComponent(v.file_name as string)}`);
    reply.header('x-content-type-options', 'nosniff');
    reply.header('cache-control', 'private, max-age=3600');
    return reply.send(stream);
  }

  /* ------------------------------ signed-in users ------------------------------ */

  app.get('/api/sheets/:sheetId/rows/:rowId/proofs', async (req): Promise<ProofSummary[]> => {
    const user = currentUser(req);
    const { sheetId, rowId } = params<{ sheetId: string; rowId: string }>(req);
    await requireSheet(db, user, sheetId, 'view');
    return listProofs(db, sheetId, rowId);
  });

  app.post('/api/sheets/:sheetId/rows/:rowId/proofs', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId, rowId } = params<{ sheetId: string; rowId: string }>(req);
    await requireSheet(db, user, sheetId, 'attach');
    if (!(await db.query('SELECT id FROM sheet_rows WHERE id = $1 AND sheet_id = $2', [rowId, sheetId])).length) throw notFound('Row not found');
    const qs = query<{ fileName?: string; name?: string }>(req);
    const proofId = randomUUID();
    const f = await storeVersion(sheetId, rowId, proofId, req.body, qs.fileName);
    const name = (qs.name ?? '').trim().slice(0, 200) || stripExtension(f.fileName);
    const now = nowIso();
    try {
      await db.tx(async (q) => {
        await q.query('INSERT INTO proofs (id, sheet_id, row_id, name, created_by, created_at, updated_at) VALUES ($1, $2, $3, $4, $5, $6, $6)', [proofId, sheetId, rowId, name, user.email, now]);
        await q.query(
          'INSERT INTO proof_versions (id, proof_id, sheet_id, row_id, version, file_name, content_type, size_bytes, storage_key, uploaded_by, created_at) VALUES ($1, $2, $3, $4, 1, $5, $6, $7, $8, $9, $10)',
          [f.versionId, proofId, sheetId, rowId, f.fileName, f.contentType, f.size, f.key, user.email, now],
        );
      });
    } catch (e) {
      await storage.delete(f.key).catch(() => undefined);
      throw e;
    }
    await writeAudit(db, [{ sheetId, rowId, action: 'proof.add', newValue: name, userEmail: user.email }]);
    return reply.code(201).send((await listProofs(db, sheetId, rowId)).find((p) => p.id === proofId));
  });

  app.get('/api/sheets/:sheetId/proofs/:proofId', async (req) => {
    const user = currentUser(req);
    const { sheetId, proofId } = params<{ sheetId: string; proofId: string }>(req);
    await requireSheet(db, user, sheetId, 'view');
    const detail = await loadProofDetail(db, sheetId, proofId);
    if (!detail) throw notFound('Proof not found');
    await markLatestViewed(db, proofId, user.email);
    return detail;
  });

  app.post('/api/sheets/:sheetId/proofs/:proofId/versions', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId, proofId } = params<{ sheetId: string; proofId: string }>(req);
    await requireSheet(db, user, sheetId, 'attach');
    const proof = await proofRow(db, sheetId, proofId);
    const f = await storeVersion(sheetId, proof.row_id as string, proofId, req.body, query<{ fileName?: string }>(req).fileName);
    try {
      const next = num((await db.query<Row>('SELECT COALESCE(MAX(version), 0) + 1 AS n FROM proof_versions WHERE proof_id = $1', [proofId]))[0].n);
      await db.query(
        'INSERT INTO proof_versions (id, proof_id, sheet_id, row_id, version, file_name, content_type, size_bytes, storage_key, uploaded_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11)',
        [f.versionId, proofId, sheetId, proof.row_id, next, f.fileName, f.contentType, f.size, f.key, user.email, nowIso()],
      );
    } catch (e) {
      await storage.delete(f.key).catch(() => undefined);
      throw e;
    }
    await refreshProofStatus(db, proofId);
    await writeAudit(db, [{ sheetId, rowId: proof.row_id as string, action: 'proof.version', newValue: proof.name, userEmail: user.email }]);
    return reply.code(201).send(await loadProofDetail(db, sheetId, proofId));
  });

  app.get('/api/sheets/:sheetId/proofs/:proofId/versions/:versionId/file', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId, proofId, versionId } = params<{ sheetId: string; proofId: string; versionId: string }>(req);
    await requireSheet(db, user, sheetId, 'view');
    const v = (await db.query<Row>('SELECT * FROM proof_versions WHERE id = $1 AND proof_id = $2 AND sheet_id = $3', [versionId, proofId, sheetId]))[0];
    if (!v) throw notFound('Version not found');
    return sendInline(reply, v, await storage.get(v.storage_key as string));
  });

  app.delete('/api/sheets/:sheetId/proofs/:proofId', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId, proofId } = params<{ sheetId: string; proofId: string }>(req);
    await requireSheet(db, user, sheetId, 'attach');
    const proof = await proofRow(db, sheetId, proofId);
    const keys = await db.query<{ storage_key: string }>('SELECT storage_key FROM proof_versions WHERE proof_id = $1', [proofId]);
    await db.query('DELETE FROM proofs WHERE id = $1', [proofId]);
    for (const k of keys) await storage.delete(k.storage_key).catch(() => undefined);
    await writeAudit(db, [{ sheetId, rowId: proof.row_id as string, action: 'proof.delete', oldValue: proof.name, userEmail: user.email }]);
    return reply.code(204).send();
  });

  app.post('/api/sheets/:sheetId/proofs/:proofId/markups', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId, proofId } = params<{ sheetId: string; proofId: string }>(req);
    await requireSheet(db, user, sheetId, 'comment');
    const proof = await proofRow(db, sheetId, proofId);
    const m = await addMarkup(proof, user.email, body<NewProofMarkup>(req));
    await writeAudit(db, [{ sheetId, rowId: proof.row_id as string, action: 'proof.markup', oldValue: proof.name, newValue: m.body.slice(0, 200), userEmail: user.email }]);
    await ctx.notifications.commentAdded({ sheetId, rowId: proof.row_id as string, author: user, text: m.body }).catch((e) => req.log.warn({ err: e }, 'mention notifications failed'));
    return reply.code(201).send(m);
  });

  app.patch('/api/sheets/:sheetId/proofs/:proofId/markups/:markupId', async (req) => {
    const user = currentUser(req);
    const { sheetId, proofId, markupId } = params<{ sheetId: string; proofId: string; markupId: string }>(req);
    await requireSheet(db, user, sheetId, 'attach');
    const proof = await proofRow(db, sheetId, proofId);
    const resolved = body<{ resolved: boolean }>(req).resolved;
    if (typeof resolved !== 'boolean') throw badRequest('resolved (true or false) is required.');
    const m = (await db.query<Row>('SELECT * FROM proof_markups WHERE id = $1 AND proof_id = $2', [markupId, proofId]))[0];
    if (!m) throw notFound('Markup not found');
    if (m.parent_id) throw badRequest('Only the original markup can be resolved, not a reply.');
    await db.query('UPDATE proof_markups SET resolved_at = $2, resolved_by = $3 WHERE id = $1', [markupId, resolved ? nowIso() : null, resolved ? user.email : null]);
    await writeAudit(db, [{ sheetId, rowId: proof.row_id as string, action: resolved ? 'proof.resolve' : 'proof.reopen', oldValue: proof.name, userEmail: user.email }]);
    return (await loadMarkups(db, proofId)).find((x) => x.id === markupId);
  });

  app.delete('/api/sheets/:sheetId/proofs/:proofId/markups/:markupId', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId, proofId, markupId } = params<{ sheetId: string; proofId: string; markupId: string }>(req);
    const access = await requireSheet(db, user, sheetId, 'comment');
    const proof = await proofRow(db, sheetId, proofId);
    const m = (await db.query<Row>('SELECT author_email FROM proof_markups WHERE id = $1 AND proof_id = $2', [markupId, proofId]))[0];
    if (!m) throw notFound('Markup not found');
    if (m.author_email !== user.email && !(access.userType === 'internal' && atLeast(access.role, 'admin'))) throw forbidden('You can only delete your own markups.');
    await db.query('DELETE FROM proof_markups WHERE id = $1', [markupId]);
    await writeAudit(db, [{ sheetId, rowId: proof.row_id as string, action: 'proof.markup.delete', oldValue: proof.name, userEmail: user.email }]);
    return reply.code(204).send();
  });

  app.post('/api/sheets/:sheetId/proofs/:proofId/decision', async (req) => {
    const user = currentUser(req);
    const { sheetId, proofId } = params<{ sheetId: string; proofId: string }>(req);
    await requireSheet(db, user, sheetId, 'comment');
    const proof = await proofRow(db, sheetId, proofId);
    const status = await decide(proof, user.email, body<{ decision: string }>(req).decision, 'app');
    return { status, detail: await loadProofDetail(db, sheetId, proofId) };
  });

  app.post('/api/sheets/:sheetId/proofs/:proofId/reviewers', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId, proofId } = params<{ sheetId: string; proofId: string }>(req);
    const { sheet } = await requireSheet(db, user, sheetId, 'requestProof');
    const proof = await proofRow(db, sheetId, proofId);
    const b = body<{ email: string; message: string; expiresInDays: number }>(req);
    const email = String(b.email ?? '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw badRequest('A valid reviewer email is required.');
    const days = b.expiresInDays ?? DEFAULT_EXPIRY_DAYS;
    if (!Number.isFinite(days) || days <= 0 || days > MAX_EXPIRY_DAYS) throw badRequest(`expiresInDays must be between 1 and ${MAX_EXPIRY_DAYS}.`);
    const message = b.message ? String(b.message).slice(0, 2000) : null;
    const id = randomUUID();
    const expiresAt = addDays(days);
    await db.query('INSERT INTO proof_reviewers (id, proof_id, email, requested_by, message, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7)', [id, proofId, email, user.email, message, nowIso(), expiresAt]);
    const token = signToken({ rid: id, exp: Math.floor(Date.parse(expiresAt) / 1000) }, cfg.updateRequestSecret);
    const link = `${cfg.publicBaseUrl}/proof/${token}`;
    await ctx.email.send({
      to: email,
      subject: `Review requested: ${proof.name as string}`,
      text: `${user.displayName} (${user.email}) asked you to review "${proof.name as string}" (${sheet.name}).${message ? `\n\n"${message}"` : ''}\n\nOpen this link to add comments and approve or request changes (no sign-in needed, expires ${expiresAt.slice(0, 10)}):\n${link}`,
    });
    await refreshProofStatus(db, proofId);
    await writeAudit(db, [{ sheetId, rowId: proof.row_id as string, action: 'proof.review.request', oldValue: proof.name, newValue: email, userEmail: user.email }]);
    req.log.info({ proofReviewer: id }, 'proof review requested');
    return reply.code(201).send({ id, link, expiresAt });
  });

  app.delete('/api/sheets/:sheetId/proofs/:proofId/reviewers/:reviewerId', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId, proofId, reviewerId } = params<{ sheetId: string; proofId: string; reviewerId: string }>(req);
    await requireSheet(db, user, sheetId, 'requestProof');
    const proof = await proofRow(db, sheetId, proofId);
    const r = await db.query<{ id: string }>('UPDATE proof_reviewers SET revoked_at = $3 WHERE id = $1 AND proof_id = $2 RETURNING id', [reviewerId, proofId, nowIso()]);
    if (!r.length) throw notFound('Review request not found');
    await refreshProofStatus(db, proofId);
    await writeAudit(db, [{ sheetId, rowId: proof.row_id as string, action: 'proof.review.revoke', oldValue: proof.name, userEmail: user.email }]);
    return reply.code(204).send();
  });

  /* ------------------ public (emailed-link) reviewer endpoints ------------------ */

  async function resolve(token: string) {
    const v = verifyToken(token, cfg.updateRequestSecret);
    if (!v.ok) {
      if (v.reason === 'expired') throw gone('This review link has expired.');
      throw notFound('This review link is not valid.');
    }
    const r = (await db.query<Row>('SELECT * FROM proof_reviewers WHERE id = $1', [v.payload.rid]))[0];
    if (!r) throw notFound('This review link is not valid.');
    if (r.revoked_at) throw gone('This review request was cancelled by the sender.');
    if (Date.parse(iso(r.expires_at)) <= Date.now()) throw gone('This review link has expired.');
    const proof = (await db.query<Row>('SELECT * FROM proofs WHERE id = $1', [r.proof_id]))[0];
    if (!proof || !(await getSheetRecord(db, proof.sheet_id as string))) throw gone('This proof no longer exists.');
    return { reviewer: r, proof, email: r.email as string };
  }

  app.get('/api/public/proofs/:token', async (req): Promise<PublicProofView> => {
    const { reviewer, proof, email } = await resolve(params<{ token: string }>(req).token);
    const sheet = (await db.query<{ name: string }>('SELECT name FROM sheets WHERE id = $1', [proof.sheet_id]))[0];
    const proofId = proof.id as string;
    await markLatestViewed(db, proofId, email);
    // Other people's email addresses never leave the server on a reviewer link.
    const mask = (e: string) => (e === email ? e : '');
    return {
      sheetName: sheet?.name ?? '',
      proofName: proof.name as string,
      status: proof.status as PublicProofView['status'],
      reviewerEmail: email,
      requestedBy: reviewer.requested_by as string,
      message: (reviewer.message as string | null) ?? null,
      expiresAt: iso(reviewer.expires_at),
      versions: (await loadVersions(db, proofId)).map((v) => ({ ...v, uploadedBy: '' })),
      markups: (await loadMarkups(db, proofId)).map((m) => ({ ...m, authorEmail: mask(m.authorEmail) })),
      decisions: (await loadDecisions(db, proofId)).map((d) => ({ ...d, email: mask(d.email) })),
    };
  });

  app.get('/api/public/proofs/:token/versions/:versionId/file', async (req, reply) => {
    const { token, versionId } = params<{ token: string; versionId: string }>(req);
    const { proof } = await resolve(token);
    const v = (await db.query<Row>('SELECT * FROM proof_versions WHERE id = $1 AND proof_id = $2', [versionId, proof.id]))[0];
    if (!v) throw notFound('Version not found');
    return sendInline(reply, v, await storage.get(v.storage_key as string));
  });

  app.post('/api/public/proofs/:token/markups', async (req, reply) => {
    const { proof, email } = await resolve(params<{ token: string }>(req).token);
    const m = await addMarkup(proof, email, body<NewProofMarkup>(req));
    await writeAudit(db, [{ sheetId: proof.sheet_id as string, rowId: proof.row_id as string, action: 'proof.markup', oldValue: proof.name, newValue: m.body.slice(0, 200), userEmail: email, via: 'proof' }]);
    return reply.code(201).send({ ...m, authorEmail: email });
  });

  app.post('/api/public/proofs/:token/decision', async (req) => {
    const { proof, email } = await resolve(params<{ token: string }>(req).token);
    return { status: await decide(proof, email, body<{ decision: string }>(req).decision, 'proof') };
  });
}
