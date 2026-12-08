import { randomUUID } from 'node:crypto';
import {
  APPROVAL_CELL_TEXT,
  MAX_APPROVERS,
  displayValue,
  isCalculatedType,
  type ApprovalDecision,
  type ApprovalInfo,
  type ApprovalStatus,
  type ApproverStatus,
  type CellChange,
  type Column,
  type PublicApprovalView,
} from '@gridworks/shared';
import { EMAIL_RE } from '../auth/index.js';
import type { Config } from '../config.js';
import { iso, isoOrNull, type Db, type Queryable } from '../db/index.js';
import type { EmailSender } from '../email/index.js';
import { badRequest, gone, notFound } from '../errors.js';
import { getSheetRecord, type SheetRecord } from './access.js';
import { writeAudit } from './audit.js';
import { updateCells } from './cells.js';
import type { NotificationService } from './notifications.js';
import { loadColumns, loadRows } from './sheetData.js';
import { signToken } from './tokens.js';

type Row = Record<string, unknown>;

export interface ApprovalDeps {
  db: Db;
  cfg: Config;
  email: EmailSender;
  notifier?: NotificationService;
}

/** A change to the row that automations should hear about. */
export interface ApprovalEvent {
  sheetId: string;
  rowId: string;
  changes: CellChange[];
}

const effective = (status: string, expiresAt: string): ApprovalStatus => (status === 'pending' && Date.parse(expiresAt) <= Date.now() ? 'expired' : (status as ApprovalStatus));

export async function loadApproval(q: Queryable, id: string): Promise<ApprovalInfo | null> {
  const a = (await q.query<Row>('SELECT * FROM approvals WHERE id = $1', [id]))[0];
  if (!a) return null;
  return (await build(q, [a]))[0];
}

export async function listApprovals(q: Queryable, sheetId: string, rowId: string): Promise<ApprovalInfo[]> {
  const rows = await q.query<Row>('SELECT * FROM approvals WHERE sheet_id = $1 AND row_id = $2 ORDER BY created_at DESC LIMIT 50', [sheetId, rowId]);
  return build(q, rows);
}

async function build(q: Queryable, rows: Row[]): Promise<ApprovalInfo[]> {
  const ids = rows.map((r) => r.id as string);
  const approvers = ids.length ? await q.query<Row>('SELECT * FROM approval_approvers WHERE approval_id = ANY($1::text[]) ORDER BY email', [ids]) : [];
  return rows.map((r) => {
    const expiresAt = iso(r.expires_at);
    return {
      id: r.id as string,
      sheetId: r.sheet_id as string,
      rowId: r.row_id as string,
      message: (r.message as string | null) ?? null,
      requestedBy: r.requested_by as string,
      viaAutomation: !!r.rule_id,
      status: effective(r.status as string, expiresAt),
      statusColumnId: (r.status_column_id as string | null) ?? null,
      createdAt: iso(r.created_at),
      expiresAt,
      resolvedAt: isoOrNull(r.resolved_at),
      approvers: approvers
        .filter((p) => p.approval_id === r.id)
        .map((p) => ({ email: p.email as string, status: p.status as ApproverStatus, comment: (p.comment as string | null) ?? null, decidedAt: isoOrNull(p.decided_at) })),
    };
  });
}

/** The status column must be somewhere we can write Pending / Approved / Declined. */
export function statusColumnProblem(col: Column | undefined): string | null {
  if (!col) return 'The status column no longer exists.';
  if (isCalculatedType(col.type) || !['text', 'dropdown'].includes(col.type)) return `"${col.name}" must be a text or dropdown column to hold the approval status.`;
  if (col.type === 'dropdown' && col.options.restrict !== false) {
    const have = new Set((col.options.choices ?? []).map((c) => c.toLowerCase()));
    const missing = Object.values(APPROVAL_CELL_TEXT).filter((t) => !have.has(t.toLowerCase()));
    if (missing.length) return `"${col.name}" needs the choices ${missing.join(', ')} (or allow other values).`;
  }
  return null;
}

async function writeStatus(db: Db, sheetId: string, rowId: string, columnId: string | null, text: string, by: string): Promise<CellChange[]> {
  if (!columnId) return [];
  try {
    return await updateCells(db, { sheetId, rowId, updates: { [columnId]: text }, userEmail: by, via: 'automation', canEditLocked: true });
  } catch {
    return [];
  }
}

export interface CreateApprovalInput {
  sheet: SheetRecord;
  rowId: string;
  recipients: string[];
  message: string | null;
  statusColumnId: string | null;
  expiresInDays: number;
  requestedBy: string;
  senderLabel: string;
  ruleId?: string | null;
  /** Row summary for the email, e.g. the primary column. */
  rowLabel?: string;
}

/** Records a request, mails each approver a signed link, and marks the row Pending. Callers validate access. */
export async function createApproval(deps: ApprovalDeps, r: CreateApprovalInput): Promise<{ approval: ApprovalInfo; events: ApprovalEvent[] }> {
  const { db, cfg, email } = deps;
  const recipients = [...new Set(r.recipients.map((x) => x.trim().toLowerCase()))].filter((x) => EMAIL_RE.test(x));
  if (!recipients.length) throw badRequest('Add at least one approver with a valid email address.');
  if (recipients.length > MAX_APPROVERS) throw badRequest(`An approval can have at most ${MAX_APPROVERS} approvers.`);
  if (r.statusColumnId) {
    const problem = statusColumnProblem((await loadColumns(db, r.sheet.id)).find((c) => c.id === r.statusColumnId));
    if (problem) throw badRequest(problem);
  }
  const id = randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + r.expiresInDays * 86_400_000).toISOString();
  const approvers = recipients.map((e) => ({ id: randomUUID(), email: e }));
  await db.tx(async (q) => {
    // A newer request replaces any that are still waiting on the same row.
    await q.query("UPDATE approvals SET status = 'cancelled', resolved_at = $3 WHERE sheet_id = $1 AND row_id = $2 AND status = 'pending'", [r.sheet.id, r.rowId, now.toISOString()]);
    await q.query('INSERT INTO approvals (id, sheet_id, row_id, message, requested_by, rule_id, status_column_id, created_at, expires_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9)', [
      id, r.sheet.id, r.rowId, r.message, r.requestedBy, r.ruleId ?? null, r.statusColumnId, now.toISOString(), expiresAt,
    ]);
    for (const a of approvers) await q.query('INSERT INTO approval_approvers (id, approval_id, email) VALUES ($1, $2, $3)', [a.id, id, a.email]);
    await writeAudit(q, [{ sheetId: r.sheet.id, rowId: r.rowId, action: 'approval.request', newValue: { approvers: recipients }, userEmail: r.requestedBy, via: r.ruleId ? 'automation' : 'app' }]);
  });
  const changes = await writeStatus(db, r.sheet.id, r.rowId, r.statusColumnId, APPROVAL_CELL_TEXT.pending, r.requestedBy);
  const exp = Math.floor(Date.parse(expiresAt) / 1000);
  for (const a of approvers) {
    const link = `${cfg.publicBaseUrl}/approve/${signToken({ rid: a.id, exp }, cfg.updateRequestSecret)}`;
    await email.send({
      to: a.email,
      subject: `Approval requested: ${r.rowLabel ? `${r.rowLabel} - ` : ''}${r.sheet.name}`,
      text: `${r.senderLabel} asked you to approve${r.rowLabel ? ` "${r.rowLabel}"` : ' a row'} in "${r.sheet.name}".${r.message ? `\n\n"${r.message}"` : ''}\n\nReview it and approve or decline (no sign-in needed, expires ${expiresAt.slice(0, 10)}):\n${link}`,
    });
  }
  return { approval: (await loadApproval(db, id))!, events: changes.length ? [{ sheetId: r.sheet.id, rowId: r.rowId, changes }] : [] };
}

export async function cancelApproval(db: Db, approvalId: string, by: string): Promise<ApprovalInfo | null> {
  const a = (await db.query<Row>("UPDATE approvals SET status = 'cancelled', resolved_at = $2 WHERE id = $1 AND status = 'pending' RETURNING *", [approvalId, new Date().toISOString()]))[0];
  if (!a) return null;
  await writeAudit(db, [{ sheetId: a.sheet_id as string, rowId: a.row_id as string, action: 'approval.cancel', userEmail: by }]);
  return (await loadApproval(db, approvalId))!;
}

/** Look up the approver behind a link. */
async function approverRow(q: Queryable, approverId: string): Promise<{ approver: Row; approval: Row }> {
  const approver = (await q.query<Row>('SELECT * FROM approval_approvers WHERE id = $1', [approverId]))[0];
  if (!approver) throw notFound('This approval link is not valid.');
  const approval = (await q.query<Row>('SELECT * FROM approvals WHERE id = $1', [approver.approval_id]))[0];
  if (!approval) throw notFound('This approval link is not valid.');
  return { approver, approval };
}

export async function publicView(db: Db, approverId: string): Promise<PublicApprovalView> {
  const { approver, approval } = await approverRow(db, approverId);
  const sheet = await getSheetRecord(db, approval.sheet_id as string);
  if (!sheet) throw gone('This sheet no longer exists.');
  const columns = await loadColumns(db, sheet.id);
  const row = (await loadRows(db, sheet.id, columns)).find((x) => x.id === approval.row_id);
  const fields = row ? columns.map((c) => ({ name: c.name, value: displayValue(row.values[c.id]) })).filter((f) => f.value !== '').slice(0, 40) : [];
  const all = await db.query<Row>('SELECT status FROM approval_approvers WHERE approval_id = $1', [approval.id]);
  const expiresAt = iso(approval.expires_at);
  return {
    sheetName: sheet.name,
    requestedBy: approval.requested_by as string,
    message: (approval.message as string | null) ?? null,
    approverEmail: approver.email as string,
    myStatus: approver.status as ApproverStatus,
    myComment: (approver.comment as string | null) ?? null,
    status: effective(approval.status as string, expiresAt),
    expiresAt,
    fields,
    answered: all.filter((a) => a.status !== 'pending').length,
    total: all.length,
  };
}

export interface DecisionResult {
  view: PublicApprovalView;
  /** Set when this answer settled the whole request. */
  resolved: { approvalId: string; sheetId: string; rowId: string; outcome: ApprovalDecision; requestedBy: string; ruleId: string | null; approver: string; comment: string | null } | null;
  events: ApprovalEvent[];
}

/** Record one person's answer. Approved needs everyone; declined needs only one. */
export async function decide(deps: ApprovalDeps, approverId: string, decision: ApprovalDecision, comment: string | null): Promise<DecisionResult> {
  const { db } = deps;
  const outcome = await db.tx(async (q) => {
    const { approver, approval } = await approverRow(q, approverId);
    const status = effective(approval.status as string, iso(approval.expires_at));
    if (status === 'expired') throw gone('This approval request has expired.');
    if (status === 'cancelled') throw gone('This approval request was cancelled or replaced by a newer one.');
    if (status !== 'pending') throw badRequest('This request has already been settled.');
    if (approver.status !== 'pending') throw badRequest('You have already answered this request.');
    const now = new Date().toISOString();
    await q.query('UPDATE approval_approvers SET status = $2, comment = $3, decided_at = $4 WHERE id = $1', [approverId, decision, comment, now]);
    const states = (await q.query<Row>('SELECT status FROM approval_approvers WHERE approval_id = $1', [approval.id])).map((r) => r.status as string);
    const settled: ApprovalDecision | null = decision === 'declined' ? 'declined' : states.every((s) => s === 'approved') ? 'approved' : null;
    if (settled) await q.query('UPDATE approvals SET status = $2, resolved_at = $3 WHERE id = $1', [approval.id, settled, now]);
    await writeAudit(q, [{ sheetId: approval.sheet_id as string, rowId: approval.row_id as string, action: `approval.${decision}`, newValue: comment, userEmail: approver.email as string }]);
    return { approval, approver, settled };
  });
  const { approval, approver, settled } = outcome;
  let events: ApprovalEvent[] = [];
  let resolved: DecisionResult['resolved'] = null;
  if (settled) {
    const changes = await writeStatus(db, approval.sheet_id as string, approval.row_id as string, (approval.status_column_id as string | null) ?? null, APPROVAL_CELL_TEXT[settled], approval.requested_by as string);
    if (changes.length) events = [{ sheetId: approval.sheet_id as string, rowId: approval.row_id as string, changes }];
    resolved = { approvalId: approval.id as string, sheetId: approval.sheet_id as string, rowId: approval.row_id as string, outcome: settled, requestedBy: approval.requested_by as string, ruleId: (approval.rule_id as string | null) ?? null, approver: approver.email as string, comment };
    await deps.notifier?.approvalDecided({ sheetId: resolved.sheetId, rowId: resolved.rowId, recipient: resolved.requestedBy, approver: resolved.approver, outcome: settled, comment }).catch(() => undefined);
  }
  return { view: await publicView(db, approverId), resolved, events };
}
