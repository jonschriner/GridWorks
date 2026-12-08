import type { FastifyInstance } from 'fastify';
import { isCalculatedType, type CellChange, type Column } from '@gridworks/shared';
import { EMAIL_RE } from '../auth/index.js';
import type { AppContext } from '../context.js';
import { iso, isoOrNull, json } from '../db/index.js';
import { badRequest, conflict, gone, notFound } from '../errors.js';
import { getSheetRecord, requireSheet } from '../services/access.js';
import { updateCells } from '../services/cells.js';
import { loadColumns, loadRows } from '../services/sheetData.js';
import { createUpdateRequest } from '../services/updateRequests.js';
import { verifyToken } from '../services/tokens.js';
import { body, currentUser, nowIso, params } from './util.js';

const DEFAULT_EXPIRY_DAYS = 14;
const MAX_EXPIRY_DAYS = 60;

interface UpdateRequestRow {
  id: string;
  sheet_id: string;
  row_id: string;
  recipient_email: string;
  column_ids: unknown;
  message: string | null;
  created_by: string;
  created_at: unknown;
  expires_at: unknown;
  completed_at: unknown;
  revoked_at: unknown;
}

const mapRequest = (r: UpdateRequestRow) => ({
  id: r.id,
  sheetId: r.sheet_id,
  rowId: r.row_id,
  recipientEmail: r.recipient_email,
  columnIds: json<string[]>(r.column_ids, []),
  message: r.message,
  createdBy: r.created_by,
  createdAt: iso(r.created_at),
  expiresAt: iso(r.expires_at),
  completedAt: isoOrNull(r.completed_at),
  revokedAt: isoOrNull(r.revoked_at),
});

/** Respondents can fill in typed columns that are not locked; formula, system and locked columns are off limits. */
const editable = (c: Column) => !isCalculatedType(c.type) && !c.options.locked;

export function updateRequestRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db, cfg } = ctx;

  app.post('/api/sheets/:sheetId/rows/:rowId/update-requests', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId, rowId } = params<{ sheetId: string; rowId: string }>(req);
    const { sheet } = await requireSheet(db, user, sheetId, 'sendUpdateRequest');
    const b = body<{ email: string; columnIds: string[]; message: string; expiresInDays: number }>(req);
    const email = String(b.email ?? '').trim().toLowerCase();
    if (!EMAIL_RE.test(email)) throw badRequest('A valid recipient email is required.');
    const rowExists = await db.query('SELECT id FROM sheet_rows WHERE id = $1 AND sheet_id = $2', [rowId, sheetId]);
    if (!rowExists.length) throw notFound('Row not found');
    const cols = await loadColumns(db, sheetId);
    let columnIds = Array.isArray(b.columnIds) && b.columnIds.length ? b.columnIds : cols.filter(editable).map((c) => c.id);
    for (const id of columnIds) {
      const c = cols.find((x) => x.id === id);
      if (!c) throw badRequest(`Unknown column ${id}`);
      if (!editable(c)) throw badRequest(`"${c.name}" is a formula, system or locked column and cannot be requested.`);
    }
    columnIds = [...new Set(columnIds)];
    const days = b.expiresInDays ?? DEFAULT_EXPIRY_DAYS;
    if (!Number.isFinite(days) || days <= 0 || days > MAX_EXPIRY_DAYS) throw badRequest(`expiresInDays must be between 1 and ${MAX_EXPIRY_DAYS}.`);
    const message = b.message ? String(b.message).slice(0, 2000) : null;
    const { id, link, expiresAt } = await createUpdateRequest(ctx, {
      sheet,
      rowId,
      recipient: email,
      columnIds,
      message,
      expiresInDays: days,
      createdBy: user.email,
      senderLabel: `${user.displayName} (${user.email})`,
    });
    req.log.info({ updateRequest: id, link }, 'update request created');
    return reply.code(201).send({ id, link, expiresAt, columnIds });
  });

  app.get('/api/sheets/:sheetId/update-requests', async (req) => {
    const user = currentUser(req);
    const { sheetId } = params<{ sheetId: string }>(req);
    await requireSheet(db, user, sheetId, 'editCells');
    const rows = await db.query<UpdateRequestRow>('SELECT * FROM update_requests WHERE sheet_id = $1 ORDER BY created_at DESC', [sheetId]);
    return rows.map(mapRequest);
  });

  app.delete('/api/sheets/:sheetId/update-requests/:requestId', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId, requestId } = params<{ sheetId: string; requestId: string }>(req);
    await requireSheet(db, user, sheetId, 'editCells');
    const r = await db.query<{ id: string }>('UPDATE update_requests SET revoked_at = $3 WHERE id = $1 AND sheet_id = $2 RETURNING id', [requestId, sheetId, nowIso()]);
    if (!r.length) throw notFound('Update request not found');
    return reply.code(204).send();
  });

  /* ------------------ public (token-authenticated) endpoints ------------------ */

  async function resolve(token: string) {
    const v = verifyToken(token, cfg.updateRequestSecret);
    if (!v.ok) {
      if (v.reason === 'expired') throw gone('This update request link has expired.');
      throw notFound('This update request link is not valid.');
    }
    const r = (await db.query<UpdateRequestRow>('SELECT * FROM update_requests WHERE id = $1', [v.payload.rid]))[0];
    if (!r) throw notFound('This update request link is not valid.');
    const ur = mapRequest(r);
    if (ur.revokedAt) throw gone('This update request was cancelled by the sender.');
    if (Date.parse(ur.expiresAt) <= Date.now()) throw gone('This update request link has expired.');
    if (!(await getSheetRecord(db, ur.sheetId))) throw gone('The sheet for this request no longer exists.');
    return ur;
  }

  app.get('/api/public/update-requests/:token', async (req) => {
    const { token } = params<{ token: string }>(req);
    const ur = await resolve(token);
    const sheet = (await db.query<{ name: string }>('SELECT name FROM sheets WHERE id = $1', [ur.sheetId]))[0];
    const columns = await loadColumns(db, ur.sheetId);
    const row = (await loadRows(db, ur.sheetId, columns)).find((r) => r.id === ur.rowId);
    if (!row || !sheet) throw gone('The row for this request no longer exists.');
    const primary = columns.find((c) => c.isPrimary);
    const visible = columns.filter((c) => ur.columnIds.includes(c.id) || c.isPrimary);
    return {
      sheetName: sheet.name,
      requestedBy: ur.createdBy,
      recipientEmail: ur.recipientEmail,
      message: ur.message,
      expiresAt: ur.expiresAt,
      completedAt: ur.completedAt,
      primaryColumnId: primary?.id ?? null,
      columns: visible.map((c) => ({ id: c.id, name: c.name, type: c.type, options: c.options, editable: ur.columnIds.includes(c.id) })),
      // Only the requested columns (plus the primary column for context) ever leave the server.
      values: Object.fromEntries(visible.map((c) => [c.id, row.values[c.id] ?? null])),
    };
  });

  app.post('/api/public/update-requests/:token', async (req) => {
    const { token } = params<{ token: string }>(req);
    const ur = await resolve(token);
    if (ur.completedAt) throw conflict('This update request has already been submitted.');
    const cells = body<{ cells: Record<string, unknown> }>(req).cells;
    if (!cells || typeof cells !== 'object') throw badRequest('cells object is required');
    // Claim the request first so two concurrent submissions cannot both succeed.
    const claimed = await db.query<{ id: string }>('UPDATE update_requests SET completed_at = $2 WHERE id = $1 AND completed_at IS NULL RETURNING id', [ur.id, nowIso()]);
    if (!claimed.length) throw conflict('This update request has already been submitted.');
    let changes: CellChange[];
    try {
      changes = await updateCells(db, {
        sheetId: ur.sheetId,
        rowId: ur.rowId,
        updates: cells,
        userEmail: ur.recipientEmail,
        via: 'update_request',
        allowedColumnIds: ur.columnIds,
        canEditLocked: false,
      });
    } catch (e) {
      await db.query('UPDATE update_requests SET completed_at = NULL WHERE id = $1', [ur.id]);
      throw e;
    }
    await ctx.automations.dispatch({ sheetId: ur.sheetId, rowId: ur.rowId, kind: 'changed', changes, actor: ur.recipientEmail });
    await ctx.notifications.updateRequestCompleted({ sheetId: ur.sheetId, rowId: ur.rowId, requester: ur.createdBy, respondent: ur.recipientEmail, changed: changes.length }).catch((e) => req.log.warn({ err: e }, 'update request notification failed'));
    return { ok: true, changed: changes.length };
  });
}
