import { randomUUID } from 'node:crypto';
import {
  APPROVAL_CELL_TEXT,
  APPROVAL_ESCALATE_DAYS,
  APPROVAL_REMINDER_DAYS,
  MAX_APPROVAL_REMINDERS,
  MAX_APPROVERS,
  displayValue,
  can,
  isCalculatedType,
  type ApprovalDecision,
  type ApprovalInfo,
  type ApprovalOrder,
  type ApprovalStatus,
  type ApproverStatus,
  type CellChange,
  type Column,
  type InboxApproval,
  type PublicApprovalView,
} from '@gridworks/shared';
import { EMAIL_RE, type AuthUser } from '../auth/index.js';
import type { Config } from '../config.js';
import { iso, isoOrNull, type Db, type Queryable } from '../db/index.js';
import type { EmailSender } from '../email/index.js';
import { badRequest, conflict, forbidden, gone, notFound } from '../errors.js';
import { effectiveAccess, getSheetRecord, type SheetRecord } from './access.js';
import { writeAudit } from './audit.js';
import { updateCells } from './cells.js';
import type { NotificationService } from './notifications.js';
import { loadColumns, loadRows } from './sheetData.js';
import { signToken } from './tokens.js';
import { LIVE_SHEET } from './trash.js';


type Row = Record<string, unknown>;

export interface ApprovalDeps {
  db: Db;
  cfg: Config;
  email: EmailSender;
  notifier?: NotificationService;
}

const DAY_MS = 86_400_000;

/** The lowest step that still has someone pending: the only step allowed to answer. */
const activeStepOf = (pending: { step: number }[]): number | null => (pending.length ? Math.min(...pending.map((p) => p.step)) : null);

/** Whether an approver at `step` may answer now. In a sequence only the lowest step still pending may. */
const isActiveStep = (order: ApprovalOrder, step: number, approvers: { status: unknown; step: unknown }[]): boolean => {
  if (order !== 'sequence') return true;
  return step === activeStepOf(approvers.filter((a) => a.status === 'pending').map((a) => ({ step: Number(a.step) })));
};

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
  const approvers = ids.length ? await q.query<Row>('SELECT * FROM approval_approvers WHERE approval_id = ANY($1::text[]) ORDER BY step, email', [ids]) : [];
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
      order: (r.approval_order as ApprovalOrder | null) ?? 'parallel',
      statusColumnId: (r.status_column_id as string | null) ?? null,
      createdAt: iso(r.created_at),
      expiresAt,
      resolvedAt: isoOrNull(r.resolved_at),
      escalatedAt: isoOrNull(r.escalated_at),
      approvers: approvers
        .filter((p) => p.approval_id === r.id)
        .map((p) => ({
          email: p.email as string,
          status: p.status as ApproverStatus,
          comment: (p.comment as string | null) ?? null,
          decidedAt: isoOrNull(p.decided_at),
          step: Number(p.step ?? 0),
          notifiedAt: isoOrNull(p.notified_at),
        })),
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
  order?: ApprovalOrder;
}

type MailKind = 'request' | 'turn' | 'reminder';

const CANNOT_VIEW_SHEET = 'You can no longer open this sheet, so this request cannot be answered.';

/** Whether this address can currently view the sheet. Matches shares by email, so people who have never signed in are covered. */
async function canViewSheet(q: Queryable, email: string, sheet: SheetRecord): Promise<boolean> {
  // Share rows carry the external flag, and effectiveAccess applies it, so the baseline user type here is fine.
  const access = await effectiveAccess(q, { email: email.toLowerCase(), userType: 'internal' }, { workspaceId: sheet.workspaceId, sheetId: sheet.id });
  return can(access.role, access.userType, 'view');
}

async function primaryLabel(q: Queryable, sheetId: string, rowId: string): Promise<string> {
  const columns = await loadColumns(q, sheetId);
  const primary = columns.find((c) => c.isPrimary);
  if (!primary) return '';
  const row = (await loadRows(q, sheetId, columns)).find((x) => x.id === rowId);
  return row ? displayValue(row.values[primary.id]) : '';
}

/** Mails the signed link to the given approvers and records when they were last mailed. */
async function mailApprovers(deps: ApprovalDeps, approvalId: string, approverIds: string[], kind: MailKind, at: Date, senderLabel?: string): Promise<void> {
  if (!approverIds.length) return;
  const { db, cfg, email } = deps;
  const a = (await db.query<Row>('SELECT * FROM approvals WHERE id = $1', [approvalId]))[0];
  if (!a) return;
  const sheet = await getSheetRecord(db, a.sheet_id as string);
  if (!sheet) return;
  const label = await primaryLabel(db, sheet.id, a.row_id as string);
  const expiresAt = iso(a.expires_at);
  const exp = Math.floor(Date.parse(expiresAt) / 1000);
  const from = senderLabel ?? (a.requested_by as string);
  const about = `${label ? ` "${label}"` : ' a row'} in "${sheet.name}"`;
  const message = (a.message as string | null) ?? null;
  const copy: Record<MailKind, { subject: string; lead: string }> = {
    request: { subject: 'Approval requested', lead: `${from} asked you to approve${about}.` },
    turn: { subject: 'Your approval is next', lead: `${from} asked you to approve${about}. The earlier approvers have approved, so it is your turn.` },
    reminder: { subject: 'Reminder: approval waiting', lead: `Your approval is still waiting${about}, requested by ${from}.` },
  };
  const approvers = await db.query<Row>('SELECT id, email FROM approval_approvers WHERE id = ANY($1::text[])', [approverIds]);
  await db.query('UPDATE approval_approvers SET notified_at = $2 WHERE id = ANY($1::text[])', [approverIds, at.toISOString()]);
  for (const p of approvers) {
    const link = `${cfg.publicBaseUrl}/approve/${signToken({ rid: p.id as string, exp }, cfg.updateRequestSecret)}`;
    await email.send({
      to: p.email as string,
      subject: `${copy[kind].subject}: ${label ? `${label} - ` : ''}${sheet.name}`,
      text: `${copy[kind].lead}${message ? `\n\n"${message}"` : ''}\n\nReview it and approve or decline (no sign-in needed, expires ${expiresAt.slice(0, 10)}):\n${link}`,
    });
  }
}

/** Records a request, marks the row Pending and mails the first approvers: everyone in parallel, only step 0 in a sequence. Callers validate access. */
export async function createApproval(deps: ApprovalDeps, r: CreateApprovalInput): Promise<{ approval: ApprovalInfo; events: ApprovalEvent[] }> {
  const { db } = deps;
  const recipients = [...new Set(r.recipients.map((x) => x.trim().toLowerCase()))].filter((x) => EMAIL_RE.test(x));
  if (!recipients.length) throw badRequest('Add at least one approver with a valid email address.');
  if (recipients.length > MAX_APPROVERS) throw badRequest(`An approval can have at most ${MAX_APPROVERS} approvers.`);
  const unable: string[] = [];
  for (const e of recipients) if (!(await canViewSheet(db, e, r.sheet))) unable.push(e);
  if (unable.length) throw badRequest(`These approvers cannot view "${r.sheet.name}", so they cannot be asked to approve: ${unable.join(', ')}. Share the sheet with them first.`);
  if (r.statusColumnId) {
    const problem = statusColumnProblem((await loadColumns(db, r.sheet.id)).find((c) => c.id === r.statusColumnId));
    if (problem) throw badRequest(problem);
  }
  const order: ApprovalOrder = r.order ?? 'parallel';
  const id = randomUUID();
  const now = new Date();
  const expiresAt = new Date(now.getTime() + r.expiresInDays * DAY_MS).toISOString();
  const approvers = recipients.map((e, i) => ({ id: randomUUID(), email: e, step: order === 'sequence' ? i : 0 }));
  await db.tx(async (q) => {
    // A newer request replaces any that are still waiting on the same row.
    await q.query("UPDATE approvals SET status = 'cancelled', resolved_at = $3 WHERE sheet_id = $1 AND row_id = $2 AND status = 'pending'", [r.sheet.id, r.rowId, now.toISOString()]);
    await q.query(
      'INSERT INTO approvals (id, sheet_id, row_id, message, requested_by, rule_id, status_column_id, created_at, expires_at, approval_order) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
      [id, r.sheet.id, r.rowId, r.message, r.requestedBy, r.ruleId ?? null, r.statusColumnId, now.toISOString(), expiresAt, order],
    );
    for (const a of approvers) await q.query('INSERT INTO approval_approvers (id, approval_id, email, step) VALUES ($1, $2, $3, $4)', [a.id, id, a.email, a.step]);
    await writeAudit(q, [{ sheetId: r.sheet.id, rowId: r.rowId, action: 'approval.request', newValue: { approvers: recipients, order }, userEmail: r.requestedBy, via: r.ruleId ? 'automation' : 'app' }]);
  });
  const changes = await writeStatus(db, r.sheet.id, r.rowId, r.statusColumnId, APPROVAL_CELL_TEXT.pending, r.requestedBy);
  await mailApprovers(deps, id, approvers.filter((a) => a.step === 0).map((a) => a.id), 'request', now, r.senderLabel);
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

/** Records that the approver opened the request. Only the first open is kept. */
export async function markViewed(db: Db, approverId: string): Promise<void> {
  await db.query('UPDATE approval_approvers SET viewed_at = COALESCE(viewed_at, $2) WHERE id = $1', [approverId, new Date().toISOString()]);
}

export async function publicView(db: Db, approverId: string): Promise<PublicApprovalView> {
  const { approver, approval } = await approverRow(db, approverId);
  const sheet = await getSheetRecord(db, approval.sheet_id as string);
  if (!sheet) throw gone('This sheet no longer exists.');
  const canView = await canViewSheet(db, approver.email as string, sheet);
  const columns = await loadColumns(db, sheet.id);
  const row = canView ? (await loadRows(db, sheet.id, columns)).find((x) => x.id === approval.row_id) : undefined;
  const fields = row ? columns.map((c) => ({ name: c.name, value: displayValue(row.values[c.id]) })).filter((f) => f.value !== '').slice(0, 40) : [];
  const all = await db.query<Row>('SELECT status, step FROM approval_approvers WHERE approval_id = $1', [approval.id]);
  const order = (approval.approval_order as ApprovalOrder | null) ?? 'parallel';
  const expiresAt = iso(approval.expires_at);
  const myTurn = approver.status === 'pending' && effective(approval.status as string, expiresAt) === 'pending' && isActiveStep(order, Number(approver.step), all.map((a) => ({ status: a.status, step: a.step })));
  return {
    sheetName: canView ? sheet.name : null,
    requestedBy: approval.requested_by as string,
    message: canView ? ((approval.message as string | null) ?? null) : null,
    approverEmail: approver.email as string,
    myStatus: approver.status as ApproverStatus,
    myComment: (approver.comment as string | null) ?? null,
    myTurn,
    order,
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

/** Record one person's answer. Approved needs everyone; declined needs only one. In a sequence, the next step is mailed once the current one has approved. */
export async function decide(deps: ApprovalDeps, approverId: string, decision: ApprovalDecision, comment: string | null): Promise<DecisionResult> {
  const { db } = deps;
  const outcome = await db.tx(async (q) => {
    const { approver, approval } = await approverRow(q, approverId);
    const approvalSheet = await getSheetRecord(q, approval.sheet_id as string);
    if (!approvalSheet || !(await canViewSheet(q, approver.email as string, approvalSheet))) throw forbidden(CANNOT_VIEW_SHEET);
    const status = effective(approval.status as string, iso(approval.expires_at));
    if (status === 'expired') throw gone('This approval request has expired.');
    if (status === 'cancelled') throw gone('This approval request was cancelled or replaced by a newer one.');
    if (status !== 'pending') throw badRequest('This request has already been settled.');
    if (approver.status !== 'pending') throw badRequest('You have already answered this request.');
    if (!approver.viewed_at) throw badRequest('Open the request and review it before answering.');
    const all = await q.query<Row>('SELECT id, email, status, step FROM approval_approvers WHERE approval_id = $1', [approval.id]);
    if (!isActiveStep(approval.approval_order as ApprovalOrder, Number(approver.step), all.map((a) => ({ status: a.status, step: a.step })))) throw conflict('It is not your turn yet: the earlier approvers must approve first.');
    const now = new Date().toISOString();
    await q.query('UPDATE approval_approvers SET status = $2, comment = $3, decided_at = $4 WHERE id = $1', [approverId, decision, comment, now]);
    const states = (await q.query<Row>('SELECT id, status, step FROM approval_approvers WHERE approval_id = $1', [approval.id])).map((r) => r.status as string);
    const settled: ApprovalDecision | null = decision === 'declined' ? 'declined' : states.every((s) => s === 'approved') ? 'approved' : null;
    if (settled) await q.query('UPDATE approvals SET status = $2, resolved_at = $3 WHERE id = $1', [approval.id, settled, now]);
    await writeAudit(q, [{ sheetId: approval.sheet_id as string, rowId: approval.row_id as string, action: `approval.${decision}`, newValue: comment, userEmail: approver.email as string }]);
    // Sequence: when this step has approved, whoever is next in line is asked now.
    let advanceTo: string[] = [];
    if (!settled && approval.approval_order === 'sequence') {
      const pending = all.filter((p) => p.id !== approverId && p.status === 'pending');
      const next = activeStepOf(pending.map((p) => ({ step: Number(p.step) })));
      if (next !== null) advanceTo = pending.filter((p) => Number(p.step) === next).map((p) => p.id as string);
    }
    return { approval, approver, settled, advanceTo, now };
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
  await mailApprovers(deps, approval.id as string, outcome.advanceTo, 'turn', new Date(outcome.now));
  return { view: await publicView(db, approverId), resolved, events };
}

/**
 * Requests waiting on this person's answer right now, for the in-app inbox. Sheet, row and message
 * are only included when the person can currently view the sheet; access is re-checked on every call.
 */
export async function listInbox(db: Db, user: AuthUser): Promise<InboxApproval[]> {
  const rows = await db.query<Row>(
    `SELECT a.id, a.sheet_id, a.row_id, a.message, a.requested_by, a.created_at, a.expires_at, a.approval_order, s.name AS sheet_name, s.workspace_id
       FROM approval_approvers ap
       JOIN approvals a ON a.id = ap.approval_id
       JOIN sheets s ON s.id = a.sheet_id
       JOIN workspaces w ON w.id = s.workspace_id
      WHERE ${LIVE_SHEET} AND ap.email = $1 AND ap.status = 'pending' AND a.status = 'pending' AND a.expires_at > $2
        AND (a.approval_order = 'parallel' OR ap.step = (SELECT MIN(x.step) FROM approval_approvers x WHERE x.approval_id = a.id AND x.status = 'pending'))
      ORDER BY a.created_at DESC LIMIT 100`,
    [user.email.toLowerCase(), new Date().toISOString()],
  );
  const viewable = new Map<string, boolean>();
  const labels = new Map<string, string>();
  for (const r of rows) {
    const sheetId = r.sheet_id as string;
    if (viewable.has(sheetId)) continue;
    const access = await effectiveAccess(db, user, { workspaceId: r.workspace_id as string, sheetId });
    const ok = can(access.role, access.userType, 'view');
    viewable.set(sheetId, ok);
    if (!ok) continue;
    const columns = await loadColumns(db, sheetId);
    const primary = columns.find((c) => c.isPrimary);
    if (!primary) continue;
    for (const row of await loadRows(db, sheetId, columns)) labels.set(`${sheetId}/${row.id}`, displayValue(row.values[primary.id]));
  }
  return rows.map((r) => {
    const sheetId = r.sheet_id as string;
    const canOpenSheet = viewable.get(sheetId) === true;
    return {
      approvalId: r.id as string,
      canOpenSheet,
      sheetId: canOpenSheet ? sheetId : null,
      sheetName: canOpenSheet ? (r.sheet_name as string) : null,
      rowId: canOpenSheet ? (r.row_id as string) : null,
      rowLabel: canOpenSheet ? (labels.get(`${sheetId}/${r.row_id}`) ?? '') : null,
      requestedBy: r.requested_by as string,
      message: canOpenSheet ? ((r.message as string | null) ?? null) : null,
      createdAt: iso(r.created_at),
      expiresAt: iso(r.expires_at),
      order: (r.approval_order as ApprovalOrder | null) ?? 'parallel',
    };
  });
}

/** The signed-in approver's row for a request, if they can open the sheet. Throws otherwise. */
async function inAppApprover(db: Db, approvalId: string, user: AuthUser): Promise<string> {
  const approver = (await db.query<Row>('SELECT id FROM approval_approvers WHERE approval_id = $1 AND email = $2', [approvalId, user.email.toLowerCase()]))[0];
  if (!approver) throw notFound('You are not one of the approvers for this request.');
  const sheet = (await db.query<Row>('SELECT s.id, s.workspace_id FROM approvals a JOIN sheets s ON s.id = a.sheet_id WHERE a.id = $1', [approvalId]))[0];
  if (!sheet) throw notFound('Approval not found.');
  const access = await effectiveAccess(db, user, { workspaceId: sheet.workspace_id as string, sheetId: sheet.id as string });
  if (!can(access.role, access.userType, 'view')) throw forbidden(CANNOT_VIEW_SHEET);
  return approver.id as string;
}

/** Opens the request in the app. Answering is only allowed after this. */
export async function viewInApp(db: Db, approvalId: string, user: AuthUser): Promise<PublicApprovalView> {
  const approverId = await inAppApprover(db, approvalId, user);
  await markViewed(db, approverId);
  return publicView(db, approverId);
}

/** Answer from inside the app, as the signed-in person named on the request. Needs the same sheet view as the inbox. */
export async function decideInApp(deps: ApprovalDeps, approvalId: string, user: AuthUser, decision: ApprovalDecision, comment: string | null): Promise<DecisionResult> {
  return decide(deps, await inAppApprover(deps.db, approvalId, user), decision, comment);
}

export interface ReminderResult {
  reminders: number;
  escalations: number;
}

/**
 * Nudges approvers who are still waiting (every APPROVAL_REMINDER_DAYS, at most MAX_APPROVAL_REMINDERS times)
 * and tells requesters about requests left open for APPROVAL_ESCALATE_DAYS. Each send is claimed in the
 * database first, so overlapping runs do not send twice.
 */
export async function runApprovalReminders(deps: ApprovalDeps, now = new Date(), log: (msg: string, err?: unknown) => void = () => undefined): Promise<ReminderResult> {
  const { db, notifier } = deps;
  const nowIso = now.toISOString();
  const cutoff = new Date(now.getTime() - APPROVAL_REMINDER_DAYS * DAY_MS).toISOString();
  const due = await db.query<Row>(
    `SELECT ap.id, ap.approval_id, ap.reminder_count FROM approval_approvers ap JOIN approvals a ON a.id = ap.approval_id
      WHERE ap.status = 'pending' AND a.status = 'pending' AND a.expires_at > $1
        AND ap.reminder_count < $2 AND ap.notified_at IS NOT NULL AND COALESCE(ap.reminded_at, ap.notified_at) <= $3
        AND (a.approval_order = 'parallel' OR ap.step = (SELECT MIN(x.step) FROM approval_approvers x WHERE x.approval_id = a.id AND x.status = 'pending'))`,
    [nowIso, MAX_APPROVAL_REMINDERS, cutoff],
  );
  let reminders = 0;
  for (const d of due) {
    const claimed = await db.query(
      "UPDATE approval_approvers SET reminder_count = reminder_count + 1, reminded_at = $3 WHERE id = $1 AND reminder_count = $2 AND status = 'pending' RETURNING id",
      [d.id, d.reminder_count, nowIso],
    );
    if (!claimed.length) continue;
    try {
      await mailApprovers(deps, d.approval_id as string, [d.id as string], 'reminder', now);
      reminders++;
    } catch (e) {
      log('approval reminder failed', e);
    }
  }

  const escalateBefore = new Date(now.getTime() - APPROVAL_ESCALATE_DAYS * DAY_MS).toISOString();
  const stale = await db.query<Row>(
    "SELECT id, sheet_id, row_id, requested_by FROM approvals WHERE status = 'pending' AND escalated_at IS NULL AND expires_at > $1 AND created_at <= $2",
    [nowIso, escalateBefore],
  );
  let escalations = 0;
  for (const a of stale) {
    const claimed = await db.query("UPDATE approvals SET escalated_at = $2 WHERE id = $1 AND escalated_at IS NULL AND status = 'pending' RETURNING id", [a.id, nowIso]);
    if (!claimed.length) continue;
    const waiting = await db.query<Row>("SELECT email FROM approval_approvers WHERE approval_id = $1 AND status = 'pending' ORDER BY step, email", [a.id]);
    try {
      await notifier?.approvalEscalated({ sheetId: a.sheet_id as string, rowId: a.row_id as string, recipient: a.requested_by as string, waitingOn: [...new Set(waiting.map((w) => w.email as string))] });
      escalations++;
    } catch (e) {
      log('approval escalation failed', e);
    }
  }
  return { reminders, escalations };
}

/** Runs the reminder pass shortly after start and then hourly. Returns a stop function. */
export function startApprovalReminderJob(deps: ApprovalDeps, log: (msg: string, err?: unknown) => void): () => void {
  const run = () => runApprovalReminders(deps, new Date(), log).catch((e) => log('approval reminders failed', e));
  const first = setTimeout(run, 60_000);
  const timer = setInterval(run, 3_600_000);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}

