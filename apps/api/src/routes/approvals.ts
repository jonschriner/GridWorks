import type { FastifyInstance } from 'fastify';
import { APPROVAL_DECISIONS, APPROVAL_ORDERS, DEFAULT_APPROVAL_DAYS, MAX_APPROVAL_COMMENT, MAX_APPROVAL_DAYS, type ApprovalDecision, type ApprovalInfo, type InboxApproval, type NewApproval, type PublicApprovalView } from '@gridworks/shared';
import type { AppContext } from '../context.js';
import { badRequest, gone, notFound } from '../errors.js';
import { requireSheet } from '../services/access.js';
import { cancelApproval, createApproval, decide, decideInApp, listApprovals, listInbox, markViewed, publicView, viewInApp, type DecisionResult } from '../services/approvals.js';
import { loadColumns, loadRows } from '../services/sheetData.js';
import { verifyToken } from '../services/tokens.js';
import { body, currentUser, params } from './util.js';

export function approvalRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db, cfg } = ctx;
  const deps = () => ({ db, cfg, email: ctx.email, notifier: ctx.notifications });

  /** Row-changing effects of a decision go to automations; a settled request also fires the decision trigger. */
  const dispatchDecision = async (r: DecisionResult) => {
    for (const e of r.events) await ctx.automations.dispatch({ sheetId: e.sheetId, rowId: e.rowId, kind: 'changed', changes: e.changes, actor: r.resolved?.requestedBy ?? '' });
    if (r.resolved) await ctx.automations.dispatchApproval({ sheetId: r.resolved.sheetId, rowId: r.resolved.rowId, outcome: r.resolved.outcome, approver: r.resolved.approver, comment: r.resolved.comment, actor: r.resolved.requestedBy });
  };

  app.get('/api/sheets/:sheetId/rows/:rowId/approvals', async (req): Promise<ApprovalInfo[]> => {
    const { sheetId, rowId } = params<{ sheetId: string; rowId: string }>(req);
    await requireSheet(db, currentUser(req), sheetId, 'view');
    return listApprovals(db, sheetId, rowId);
  });

  app.post('/api/sheets/:sheetId/rows/:rowId/approvals', async (req, reply): Promise<unknown> => {
    const user = currentUser(req);
    const { sheetId, rowId } = params<{ sheetId: string; rowId: string }>(req);
    const { sheet } = await requireSheet(db, user, sheetId, 'sendUpdateRequest');
    const b = body<NewApproval>(req);
    if (!Array.isArray(b.recipients) || b.recipients.some((r) => typeof r !== 'string')) throw badRequest('recipients must be a list of email addresses.');
    if (b.message !== undefined && (typeof b.message !== 'string' || b.message.length > 2000)) throw badRequest('message must be text of at most 2000 characters.');
    if (b.order !== undefined && !APPROVAL_ORDERS.includes(b.order)) throw badRequest(`order must be one of: ${APPROVAL_ORDERS.join(', ')}.`);
    const days = Math.round(Number(b.expiresInDays ?? DEFAULT_APPROVAL_DAYS));
    if (!Number.isFinite(days) || days < 1 || days > MAX_APPROVAL_DAYS) throw badRequest(`expiresInDays must be between 1 and ${MAX_APPROVAL_DAYS}.`);
    const columns = await loadColumns(db, sheetId);
    const row = (await loadRows(db, sheetId, columns)).find((r) => r.id === rowId);
    if (!row) throw notFound('Row not found');
    const { approval, events } = await createApproval(deps(), {
      sheet,
      rowId,
      recipients: b.recipients,
      message: b.message?.trim() || null,
      statusColumnId: b.statusColumnId || null,
      expiresInDays: days,
      order: b.order ?? 'parallel',
      requestedBy: user.email,
      senderLabel: `${user.displayName} (${user.email})`,
    });
    for (const e of events) await ctx.automations.dispatch({ sheetId: e.sheetId, rowId: e.rowId, kind: 'changed', changes: e.changes, actor: user.email });
    return reply.code(201).send(approval);
  });


  app.post('/api/sheets/:sheetId/approvals/:approvalId/cancel', async (req): Promise<ApprovalInfo> => {
    const user = currentUser(req);
    const { sheetId, approvalId } = params<{ sheetId: string; approvalId: string }>(req);
    await requireSheet(db, user, sheetId, 'sendUpdateRequest');
    const owned = await db.query('SELECT 1 FROM approvals WHERE id = $1 AND sheet_id = $2', [approvalId, sheetId]);
    if (!owned.length) throw notFound('Approval not found');
    const done = await cancelApproval(db, approvalId, user.email);
    if (!done) throw badRequest('Only a request that is still waiting can be cancelled.');
    return done;
  });

  /* ------------------------- the emailed link (no sign-in) ------------------------- */

  const approverOf = (token: string): string => {
    const v = verifyToken(token, cfg.updateRequestSecret);
    if (!v.ok) throw v.reason === 'expired' ? gone('This approval link has expired.') : notFound('This approval link is not valid.');
    return v.payload.rid;
  };

  app.get('/api/public/approvals/:token', async (req, reply): Promise<PublicApprovalView> => {
    reply.header('cache-control', 'no-store');
    const approverId = approverOf(params<{ token: string }>(req).token);
    await markViewed(db, approverId);
    return publicView(db, approverId);
  });

  app.post('/api/public/approvals/:token/decision', async (req, reply): Promise<PublicApprovalView> => {
    reply.header('cache-control', 'no-store');
    const approverId = approverOf(params<{ token: string }>(req).token);
    const b = body<{ decision: ApprovalDecision; comment: string }>(req);
    if (!APPROVAL_DECISIONS.includes(b.decision as ApprovalDecision)) throw badRequest(`decision must be one of: ${APPROVAL_DECISIONS.join(', ')}.`);
    if (b.comment !== undefined && (typeof b.comment !== 'string' || b.comment.length > MAX_APPROVAL_COMMENT)) throw badRequest(`comment must be text of at most ${MAX_APPROVAL_COMMENT} characters.`);
    const r = await decide(deps(), approverId, b.decision as ApprovalDecision, b.comment?.trim() || null);
    await dispatchDecision(r);
    return r.view;
  });

  /* ------------------------- the in-app inbox (signed in) ------------------------- */

  app.get('/api/approvals/inbox', async (req): Promise<InboxApproval[]> => listInbox(db, currentUser(req)));

  app.get('/api/approvals/:approvalId/review', async (req, reply): Promise<PublicApprovalView> => {
    reply.header('cache-control', 'no-store');
    return viewInApp(db, params<{ approvalId: string }>(req).approvalId, currentUser(req));
  });

  app.post('/api/approvals/:approvalId/decision', async (req, reply): Promise<PublicApprovalView> => {
    reply.header('cache-control', 'no-store');
    const user = currentUser(req);
    const { approvalId } = params<{ approvalId: string }>(req);
    const b = body<{ decision: ApprovalDecision; comment?: string }>(req);
    if (!APPROVAL_DECISIONS.includes(b.decision as ApprovalDecision)) throw badRequest(`decision must be one of: ${APPROVAL_DECISIONS.join(', ')}.`);
    if (b.comment !== undefined && (typeof b.comment !== 'string' || b.comment.length > MAX_APPROVAL_COMMENT)) throw badRequest(`comment must be text of at most ${MAX_APPROVAL_COMMENT} characters.`);
    const r = await decideInApp(deps(), approvalId, user, b.decision as ApprovalDecision, b.comment?.trim() || null);
    await dispatchDecision(r);
    return r.view;
  });
}

