import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import { atLeast, type Attachment, type Comment } from '@gridworks/shared';
import type { AppContext } from '../context.js';
import { iso, num, type Queryable } from '../db/index.js';
import { badRequest, forbidden, notFound } from '../errors.js';
import { requireSheet } from '../services/access.js';
import { writeAudit } from '../services/audit.js';
import { body, currentUser, nowIso, params, query, requireString } from './util.js';

type RowParams = { sheetId: string; rowId: string };

async function assertRow(q: Queryable, sheetId: string, rowId: string) {
  const r = await q.query('SELECT id FROM sheet_rows WHERE id = $1 AND sheet_id = $2', [rowId, sheetId]);
  if (!r.length) throw notFound('Row not found');
}

function safeFileName(name: string): string {
  const base = name.split(/[\\/]/).pop() ?? 'file';
  const cleaned = base.replace(/[^\w.\- ()]+/g, '_').replace(/^\.+/, '').slice(0, 180);
  return cleaned || 'file';
}

export function collabRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db, storage } = ctx;

  /* ------------------------------ comments ----------------------------- */

  app.get('/api/sheets/:sheetId/rows/:rowId/comments', async (req): Promise<Comment[]> => {
    const user = currentUser(req);
    const { sheetId, rowId } = params<RowParams>(req);
    await requireSheet(db, user, sheetId, 'view');
    const rows = await db.query<Record<string, unknown>>(
      `SELECT c.id, c.row_id, c.author_email, c.body, c.created_at, u.display_name
         FROM comments c LEFT JOIN users u ON u.email = c.author_email
        WHERE c.sheet_id = $1 AND c.row_id = $2 ORDER BY c.created_at, c.id`,
      [sheetId, rowId],
    );
    return rows.map((r) => ({
      id: r.id as string,
      rowId: r.row_id as string,
      authorEmail: r.author_email as string,
      authorName: (r.display_name as string | null) ?? null,
      body: r.body as string,
      createdAt: iso(r.created_at),
    }));
  });

  app.post('/api/sheets/:sheetId/rows/:rowId/comments', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId, rowId } = params<RowParams>(req);
    await requireSheet(db, user, sheetId, 'comment');
    await assertRow(db, sheetId, rowId);
    const text = requireString(body<{ body: string }>(req).body, 'body', 10_000);
    const id = randomUUID();
    const now = nowIso();
    await db.query('INSERT INTO comments (id, sheet_id, row_id, author_email, body, created_at) VALUES ($1, $2, $3, $4, $5, $6)', [id, sheetId, rowId, user.email, text, now]);
    db.mutations?.emit([{ sheetId, rowId, action: 'comment.add', userEmail: user.email }]);
    await ctx.notifications.commentAdded({ sheetId, rowId, author: user, text }).catch((e) => req.log.warn({ err: e }, 'mention notifications failed'));
    return reply.code(201).send({ id, rowId, authorEmail: user.email, authorName: user.displayName, body: text, createdAt: now } satisfies Comment);
  });

  app.delete('/api/sheets/:sheetId/comments/:commentId', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId, commentId } = params<{ sheetId: string; commentId: string }>(req);
    const access = await requireSheet(db, user, sheetId, 'comment');
    const c = (await db.query<{ author_email: string }>('SELECT author_email FROM comments WHERE id = $1 AND sheet_id = $2', [commentId, sheetId]))[0];
    if (!c) throw notFound('Comment not found');
    if (c.author_email !== user.email && !(access.userType === 'internal' && atLeast(access.role, 'admin'))) {
      throw forbidden('You can only delete your own comments.');
    }
    await db.query('DELETE FROM comments WHERE id = $1', [commentId]);
    db.mutations?.emit([{ sheetId, rowId: null, action: 'comment.delete', userEmail: user.email }]);
    return reply.code(204).send();
  });

  /* ----------------------------- attachments --------------------------- */

  const mapAttachment = (r: Record<string, unknown>): Attachment => ({
    id: r.id as string,
    rowId: r.row_id as string,
    fileName: r.file_name as string,
    contentType: r.content_type as string,
    sizeBytes: num(r.size_bytes),
    uploadedBy: r.uploaded_by as string,
    createdAt: iso(r.created_at),
  });

  app.get('/api/sheets/:sheetId/rows/:rowId/attachments', async (req) => {
    const user = currentUser(req);
    const { sheetId, rowId } = params<RowParams>(req);
    await requireSheet(db, user, sheetId, 'view');
    const rows = await db.query<Record<string, unknown>>('SELECT * FROM attachments WHERE sheet_id = $1 AND row_id = $2 ORDER BY created_at', [sheetId, rowId]);
    return rows.map(mapAttachment);
  });

  /**
   * Upload: raw request body (Content-Type: application/octet-stream) with ?fileName=&contentType=.
   * Avoids a multipart dependency and streams straight from browser File objects.
   */
  app.post('/api/sheets/:sheetId/rows/:rowId/attachments', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId, rowId } = params<RowParams>(req);
    await requireSheet(db, user, sheetId, 'attach');
    await assertRow(db, sheetId, rowId);
    const data = req.body;
    if (!Buffer.isBuffer(data) || data.length === 0) throw badRequest('Send the file as the request body with Content-Type: application/octet-stream.');
    const qs = query<{ fileName?: string; contentType?: string }>(req);
    const fileName = safeFileName(qs.fileName ?? 'file');
    const contentType = /^[\w.+-]+\/[\w.+-]+$/.test(qs.contentType ?? '') ? qs.contentType! : 'application/octet-stream';
    const id = randomUUID();
    const key = `${sheetId}/${rowId}/${id}/${fileName}`;
    await storage.put(key, data, contentType);
    const now = nowIso();
    await db.query(
      'INSERT INTO attachments (id, sheet_id, row_id, file_name, content_type, size_bytes, storage_key, uploaded_by, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)',
      [id, sheetId, rowId, fileName, contentType, data.length, key, user.email, now],
    );
    await writeAudit(db, [{ sheetId, rowId, action: 'attachment.add', newValue: fileName, userEmail: user.email }]);
    return reply.code(201).send({ id, rowId, fileName, contentType, sizeBytes: data.length, uploadedBy: user.email, createdAt: now } satisfies Attachment);
  });

  app.get('/api/sheets/:sheetId/attachments/:attachmentId/download', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId, attachmentId } = params<{ sheetId: string; attachmentId: string }>(req);
    await requireSheet(db, user, sheetId, 'view');
    const a = (await db.query<Record<string, unknown>>('SELECT * FROM attachments WHERE id = $1 AND sheet_id = $2', [attachmentId, sheetId]))[0];
    if (!a) throw notFound('Attachment not found');
    const stream = await storage.get(a.storage_key as string);
    reply.header('content-type', a.content_type as string);
    reply.header('content-disposition', `attachment; filename*=UTF-8''${encodeURIComponent(a.file_name as string)}`);
    reply.header('x-content-type-options', 'nosniff');
    return reply.send(stream);
  });

  app.delete('/api/sheets/:sheetId/attachments/:attachmentId', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId, attachmentId } = params<{ sheetId: string; attachmentId: string }>(req);
    await requireSheet(db, user, sheetId, 'attach');
    const a = (await db.query<Record<string, unknown>>('SELECT * FROM attachments WHERE id = $1 AND sheet_id = $2', [attachmentId, sheetId]))[0];
    if (!a) throw notFound('Attachment not found');
    await db.query('DELETE FROM attachments WHERE id = $1', [attachmentId]);
    await storage.delete(a.storage_key as string).catch(() => undefined);
    await writeAudit(db, [{ sheetId, rowId: a.row_id as string, action: 'attachment.delete', oldValue: a.file_name, userEmail: user.email }]);
    return reply.code(204).send();
  });
}
