import { randomUUID } from 'node:crypto';
import type { AppContext } from '../context.js';
import { addDays, nowIso } from '../routes/util.js';
import type { SheetRecord } from './access.js';
import { signToken } from './tokens.js';

export interface NewUpdateRequest {
  sheet: Pick<SheetRecord, 'id' | 'name'>;
  rowId: string;
  recipient: string;
  columnIds: string[];
  message: string | null;
  expiresInDays: number;
  createdBy: string;
  /** Who the email says asked, e.g. "Jane Doe (jane@example.com)". */
  senderLabel: string;
}

/** Records a signed, expiring single-row link and emails it. Callers validate access and columns. */
export async function createUpdateRequest(ctx: Pick<AppContext, 'db' | 'cfg' | 'email'>, r: NewUpdateRequest): Promise<{ id: string; link: string; expiresAt: string }> {
  const id = randomUUID();
  const expiresAt = addDays(r.expiresInDays);
  await ctx.db.query(
    `INSERT INTO update_requests (id, sheet_id, row_id, recipient_email, column_ids, message, created_by, created_at, expires_at)
     VALUES ($1, $2, $3, $4, $5::jsonb, $6, $7, $8, $9)`,
    [id, r.sheet.id, r.rowId, r.recipient, JSON.stringify(r.columnIds), r.message, r.createdBy, nowIso(), expiresAt],
  );
  const token = signToken({ rid: id, exp: Math.floor(Date.parse(expiresAt) / 1000) }, ctx.cfg.updateRequestSecret);
  const link = `${ctx.cfg.publicBaseUrl}/u/${token}`;
  await ctx.email.send({
    to: r.recipient,
    subject: `Update request: ${r.sheet.name}`,
    text: `${r.senderLabel} asked you to update a row in "${r.sheet.name}".${r.message ? `\n\n"${r.message}"` : ''}\n\nOpen this link (no sign-in needed, expires ${expiresAt.slice(0, 10)}):\n${link}`,
  });
  return { id, link, expiresAt };
}
