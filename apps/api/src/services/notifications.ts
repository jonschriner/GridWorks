import { randomUUID } from 'node:crypto';
import {
  NOTIFICATION_TYPES,
  classifyEmail,
  extractMentions,
  type CellRaw,
  type NotificationItem,
  type NotificationList,
  type NotificationPreference,
  type NotificationStreamEvent,
  type NotificationType,
} from '@gridworks/shared';
import type { AuthUser } from '../auth/index.js';
import { EMAIL_RE, nameFromEmail } from '../auth/index.js';
import type { Config } from '../config.js';
import { bool, iso, isoOrNull, json, type Db, type MutationBus, type MutationEvent } from '../db/index.js';
import type { EmailSender } from '../email/index.js';
import { effectiveAccess, getSheetRecord } from './access.js';
import type { RealtimeHub } from './realtime.js';
import { loadColumns } from './sheetData.js';

export interface NotifyInput {
  type: NotificationType;
  recipient: string;
  actorEmail?: string | null;
  sheetId?: string | null;
  rowId?: string | null;
  title: string;
  body?: string;
  link: string;
  /** false = never email (the caller already sends its own mail). */
  email?: boolean;
}

export interface NotificationDeps {
  db: Db;
  email: EmailSender;
  cfg: Config;
  hub: RealtimeHub;
  log?: (message: string, err?: unknown) => void;
}

const LIST_WINDOW = 200;
const MAX_ASSIGNMENT_NOTIFICATIONS = 1000;
const snippet = (s: string, n = 200) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const oneLine = (s: string) => s.replace(/[\r\n]+/g, ' ').trim();

const TYPES = new Set<string>(NOTIFICATION_TYPES.map((t) => t.type));
export const isNotificationType = (v: unknown): v is NotificationType => typeof v === 'string' && TYPES.has(v);

export class NotificationService {
  private readonly log: (message: string, err?: unknown) => void;
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();

  constructor(private readonly deps: NotificationDeps) {
    this.log = deps.log ?? ((m, e) => console.error(m, e));
  }

  /** Detect assignments (a contact cell now names someone) from the stream of writes. */
  attach(bus: MutationBus): () => void {
    return bus.subscribe((events) => {
      const cells = events.filter((e) => e.action === 'cell.update' && e.columnId && e.rowId && typeof e.newValue === 'string' && e.newValue !== e.oldValue);
      if (!cells.length) return;
      // Bulk writes (imports, large pastes) must not fan out a notification per row.
      if (cells.length > MAX_ASSIGNMENT_NOTIFICATIONS) return;
      // Wait out the writer's transaction; the handler re-checks the stored value, so rolled-back writes are ignored.
      const t = setTimeout(() => {
        this.timers.delete(t);
        this.handleAssignments(cells).catch((e) => this.log('assignment notifications failed', e));
      }, 75);
      t.unref?.();
      this.timers.add(t);
    });
  }

  close(): void {
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
  }

  /* ------------------------------ users and access ------------------------------ */

  async userFor(email: string): Promise<AuthUser> {
    const r = (await this.deps.db.query<{ id: string; display_name: string; user_type: AuthUser['userType']; issuer: AuthUser['issuer'] }>('SELECT id, display_name, user_type, issuer FROM users WHERE email = $1', [email]))[0];
    if (r) return { id: r.id, email, displayName: r.display_name, userType: r.user_type, issuer: r.issuer };
    return { id: email, email, displayName: nameFromEmail(email), userType: classifyEmail(email, this.deps.cfg.internalDomains), issuer: 'dev' };
  }

  /** True when `email` currently holds any role on the sheet (so the notification cannot leak a sheet they cannot open). */
  async canView(email: string, sheetId: string): Promise<boolean> {
    const sheet = await getSheetRecord(this.deps.db, sheetId);
    if (!sheet) return false;
    const access = await effectiveAccess(this.deps.db, await this.userFor(email), { workspaceId: sheet.workspaceId, sheetId });
    return access.role !== null;
  }

  private async actorName(email: string | null | undefined): Promise<string> {
    if (!email) return 'Someone';
    const r = (await this.deps.db.query<{ display_name: string }>('SELECT display_name FROM users WHERE email = $1', [email]))[0];
    return r?.display_name ?? nameFromEmail(email);
  }

  /* --------------------------------- creation --------------------------------- */

  async create(input: NotifyInput): Promise<NotificationItem | null> {
    const { db, email: mailer, hub } = this.deps;
    const recipient = input.recipient.trim().toLowerCase();
    const actor = input.actorEmail?.toLowerCase() ?? null;
    if (!EMAIL_RE.test(recipient) || recipient === actor) return null;
    const prefs = await this.preferences(recipient);
    const pref = prefs.find((p) => p.type === input.type)!;
    let item: NotificationItem | null = null;
    if (pref.inApp) {
      const id = randomUUID();
      const now = new Date().toISOString();
      const title = snippet(oneLine(input.title), 300);
      const body = snippet(input.body ?? '', 500);
      await db.query(
        'INSERT INTO notifications (id, recipient, type, sheet_id, row_id, actor_email, title, body, link, created_at) VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)',
        [id, recipient, input.type, input.sheetId ?? null, input.rowId ?? null, actor, title, body, input.link, now],
      );
      item = { id, type: input.type, sheetId: input.sheetId ?? null, rowId: input.rowId ?? null, actorEmail: actor, actorName: actor ? await this.actorName(actor) : null, title, body, link: input.link, createdAt: now, readAt: null };
      const unread = (await this.list(recipient, { limit: 0 })).unread;
      hub.publishUser(recipient, { type: 'notification', notification: item, unread } satisfies NotificationStreamEvent);
    }
    if (pref.emailable && pref.email && input.email !== false) {
      const text = `${oneLine(input.title)}\n\n${input.body ?? ''}\n\nOpen: ${input.link}`.replace(/\n{3,}/g, '\n\n');
      void mailer.send({ to: recipient, subject: `${snippet(oneLine(input.title), 150)} (GridWorks)`, text }).catch((e) => this.log('notification email failed', e));
    }
    return item;
  }

  private linkFor(sheetId: string, rowId?: string | null) {
    return `${this.deps.cfg.publicBaseUrl}/sheets/${sheetId}${rowId ? `?row=${encodeURIComponent(rowId)}` : ''}`;
  }

  private async primaryLabel(sheetId: string, rowId: string): Promise<string> {
    const { db } = this.deps;
    const cols = await loadColumns(db, sheetId);
    const primary = cols.find((c) => c.isPrimary);
    const row = (await db.query<{ cells: unknown }>('SELECT cells FROM sheet_rows WHERE id = $1 AND sheet_id = $2', [rowId, sheetId]))[0];
    if (!row || !primary) return '';
    const v = json<Record<string, CellRaw>>(row.cells, {})[primary.id];
    return v === null || v === undefined ? '' : String(v);
  }

  /** @mentions in a comment. Only people who can open the sheet are notified. */
  async commentAdded(opts: { sheetId: string; rowId: string; author: AuthUser; text: string }): Promise<void> {
    const mentioned = extractMentions(opts.text).filter((e) => e !== opts.author.email);
    if (!mentioned.length) return;
    const sheet = await getSheetRecord(this.deps.db, opts.sheetId);
    if (!sheet) return;
    const label = await this.primaryLabel(opts.sheetId, opts.rowId);
    for (const email of mentioned) {
      if (!(await this.canView(email, opts.sheetId))) continue;
      await this.create({
        type: 'mention',
        recipient: email,
        actorEmail: opts.author.email,
        sheetId: opts.sheetId,
        rowId: opts.rowId,
        title: `${opts.author.displayName} mentioned you in "${sheet.name}"${label ? ` (${label})` : ''}`,
        body: opts.text,
        link: this.linkFor(opts.sheetId, opts.rowId),
      });
    }
  }

  private async handleAssignments(events: MutationEvent[]): Promise<void> {
    const { db } = this.deps;
    const seen = new Set<string>();
    const columnsBySheet = new Map<string, Awaited<ReturnType<typeof loadColumns>>>();
    for (const e of events) {
      const to = String(e.newValue).trim().toLowerCase();
      if (!EMAIL_RE.test(to) || to === e.userEmail.toLowerCase()) continue;
      const key = `${e.sheetId}|${e.rowId}|${to}`;
      if (seen.has(key)) continue;
      seen.add(key);
      let cols = columnsBySheet.get(e.sheetId);
      if (!cols) columnsBySheet.set(e.sheetId, (cols = await loadColumns(db, e.sheetId)));
      const col = cols.find((c) => c.id === e.columnId);
      if (col?.type !== 'contact') continue;
      const row = (await db.query<{ cells: unknown }>('SELECT cells FROM sheet_rows WHERE id = $1 AND sheet_id = $2', [e.rowId, e.sheetId]))[0];
      if (!row || json<Record<string, CellRaw>>(row.cells, {})[col.id] !== to) continue;
      const sheet = await getSheetRecord(db, e.sheetId);
      if (!sheet || !(await this.canView(to, e.sheetId))) continue;
      const label = await this.primaryLabel(e.sheetId, e.rowId!);
      await this.create({
        type: 'assignment',
        recipient: to,
        actorEmail: e.userEmail,
        sheetId: e.sheetId,
        rowId: e.rowId,
        title: `${await this.actorName(e.userEmail)} assigned you "${label || 'a row'}" in "${sheet.name}"`,
        body: `${col.name}: you were added to this row.`,
        link: this.linkFor(e.sheetId, e.rowId),
      });
    }
  }

  async updateRequestCompleted(opts: { sheetId: string; rowId: string; requester: string; respondent: string; changed: number }): Promise<void> {
    const sheet = await getSheetRecord(this.deps.db, opts.sheetId);
    if (!sheet || !(await this.canView(opts.requester, opts.sheetId))) return;
    const label = await this.primaryLabel(opts.sheetId, opts.rowId);
    await this.create({
      type: 'update_request',
      recipient: opts.requester,
      actorEmail: opts.respondent,
      sheetId: opts.sheetId,
      rowId: opts.rowId,
      title: `${opts.respondent} completed your update request on "${sheet.name}"${label ? ` (${label})` : ''}`,
      body: `${opts.changed} cell${opts.changed === 1 ? '' : 's'} changed.`,
      link: this.linkFor(opts.sheetId, opts.rowId),
    });
  }

  /** A reviewer approved a proof or sent it back: tell whoever uploaded it and whoever asked for the review. */
  async proofDecided(opts: { sheetId: string; rowId: string; proofName: string; recipients: string[]; reviewer: string; decision: 'approved' | 'changes_requested' }): Promise<void> {
    const sheet = await getSheetRecord(this.deps.db, opts.sheetId);
    if (!sheet) return;
    const verb = opts.decision === 'approved' ? 'approved' : 'requested changes to';
    for (const to of new Set(opts.recipients.map((r) => r.toLowerCase()))) {
      if (!(await this.canView(to, opts.sheetId))) continue;
      await this.create({
        type: 'proof',
        recipient: to,
        actorEmail: opts.reviewer,
        sheetId: opts.sheetId,
        rowId: opts.rowId,
        title: `${await this.actorName(opts.reviewer)} ${verb} the proof "${opts.proofName}" in "${sheet.name}"`,
        link: this.linkFor(opts.sheetId, opts.rowId),
      });
    }
  }

  /** An approval request was settled: tell whoever asked for it. */
  async approvalDecided(opts: { sheetId: string; rowId: string; recipient: string; approver: string; outcome: 'approved' | 'declined'; comment: string | null }): Promise<void> {
    const sheet = await getSheetRecord(this.deps.db, opts.sheetId);
    if (!sheet || !(await this.canView(opts.recipient, opts.sheetId))) return;
    const label = await this.primaryLabel(opts.sheetId, opts.rowId);
    await this.create({
      type: 'approval',
      recipient: opts.recipient,
      actorEmail: opts.approver,
      sheetId: opts.sheetId,
      rowId: opts.rowId,
      title: `${opts.outcome === 'approved' ? 'Approved' : 'Declined'}: ${label || 'a row'} in "${sheet.name}"`,
      body: opts.comment ? `${opts.approver}: ${opts.comment}` : `Decided by ${opts.approver}.`,
      link: this.linkFor(opts.sheetId, opts.rowId),
    });
  }

  /** An approval request has been open a long time without settling: tell whoever asked for it. */
  async approvalEscalated(opts: { sheetId: string; rowId: string; recipient: string; waitingOn: string[] }): Promise<void> {
    const sheet = await getSheetRecord(this.deps.db, opts.sheetId);
    if (!sheet || !(await this.canView(opts.recipient, opts.sheetId))) return;
    const label = await this.primaryLabel(opts.sheetId, opts.rowId);
    await this.create({
      type: 'approval',
      recipient: opts.recipient,
      sheetId: opts.sheetId,
      rowId: opts.rowId,
      title: `Still waiting for approval: ${label || 'a row'} in "${sheet.name}"`,
      body: `Still waiting on ${opts.waitingOn.join(', ')}.`,
      link: this.linkFor(opts.sheetId, opts.rowId),
    });
  }

  async shared(opts: { kind: 'sheet' | 'workspace'; id: string; name: string; grantee: string; granter: AuthUser; role: string }): Promise<void> {
    await this.create({
      type: 'share',
      recipient: opts.grantee,
      actorEmail: opts.granter.email,
      sheetId: opts.kind === 'sheet' ? opts.id : null,
      title: `${opts.granter.displayName} shared ${opts.kind === 'sheet' ? 'the sheet' : 'the workspace'} "${opts.name}" with you (${opts.role})`,
      link: opts.kind === 'sheet' ? this.linkFor(opts.id) : `${this.deps.cfg.publicBaseUrl}/`,
      email: false,
    });
  }

  /** Automation "notify" action: in-app copy for recipients who can open the sheet (the action sends the email itself). */
  async automationAlert(opts: { sheetId: string; rowId: string; owner: string; recipients: string[]; subject: string; text: string }): Promise<void> {
    for (const to of opts.recipients) {
      if (!(await this.canView(to, opts.sheetId))) continue;
      await this.create({ type: 'automation', recipient: to, actorEmail: opts.owner, sheetId: opts.sheetId, rowId: opts.rowId, title: opts.subject, body: opts.text, link: this.linkFor(opts.sheetId, opts.rowId), email: false });
    }
  }

  async automationFailed(opts: { sheetId: string; rowId: string | null; owner: string; ruleName: string; error: string }): Promise<void> {
    const sheet = await getSheetRecord(this.deps.db, opts.sheetId);
    if (!sheet || !(await this.canView(opts.owner, opts.sheetId))) return;
    await this.create({
      type: 'automation',
      recipient: opts.owner,
      sheetId: opts.sheetId,
      rowId: opts.rowId,
      title: `Automation "${opts.ruleName}" failed on "${sheet.name}"`,
      body: opts.error,
      link: this.linkFor(opts.sheetId, opts.rowId),
      email: false,
    });
  }

  /* ---------------------------------- reading ---------------------------------- */

  /** Newest notifications for `email`, hiding any about sheets they can no longer open. */
  async list(email: string, opts: { limit?: number; unreadOnly?: boolean } = {}): Promise<NotificationList> {
    const { db } = this.deps;
    const rows = await db.query<Record<string, unknown>>(
      `SELECT n.*, u.display_name AS actor_name FROM notifications n LEFT JOIN users u ON u.email = n.actor_email
        WHERE n.recipient = $1 ORDER BY n.created_at DESC, n.id DESC LIMIT ${LIST_WINDOW}`,
      [email],
    );
    const access = new Map<string, boolean>();
    for (const sid of new Set(rows.map((r) => r.sheet_id as string | null).filter((s): s is string => !!s))) access.set(sid, await this.canView(email, sid));
    const visible = rows.filter((r) => !r.sheet_id || access.get(r.sheet_id as string));
    const items = visible.map(
      (r): NotificationItem => ({
        id: r.id as string,
        type: r.type as NotificationType,
        sheetId: (r.sheet_id as string | null) ?? null,
        rowId: (r.row_id as string | null) ?? null,
        actorEmail: (r.actor_email as string | null) ?? null,
        actorName: (r.actor_name as string | null) ?? (r.actor_email ? nameFromEmail(r.actor_email as string) : null),
        title: r.title as string,
        body: r.body as string,
        link: r.link as string,
        createdAt: iso(r.created_at),
        readAt: isoOrNull(r.read_at),
      }),
    );
    const unread = items.filter((i) => !i.readAt).length;
    const limit = opts.limit ?? 50;
    return { items: (opts.unreadOnly ? items.filter((i) => !i.readAt) : items).slice(0, limit), unread };
  }

  async markRead(email: string, id: string | 'all'): Promise<{ unread: number; found: boolean }> {
    const { db, hub } = this.deps;
    const now = new Date().toISOString();
    const res =
      id === 'all'
        ? await db.query<{ id: string }>('UPDATE notifications SET read_at = $2 WHERE recipient = $1 AND read_at IS NULL RETURNING id', [email, now])
        : await db.query<{ id: string }>('UPDATE notifications SET read_at = COALESCE(read_at, $3) WHERE id = $1 AND recipient = $2 RETURNING id', [id, email, now]);
    const unread = (await this.list(email, { limit: 0 })).unread;
    hub.publishUser(email, { type: 'unread', unread } satisfies NotificationStreamEvent);
    return { unread, found: id === 'all' || res.length > 0 };
  }

  async preferences(email: string): Promise<NotificationPreference[]> {
    const rows = await this.deps.db.query<{ type: string; in_app: unknown; email_enabled: unknown }>('SELECT type, in_app, email_enabled FROM notification_prefs WHERE email = $1', [email]);
    const byType = new Map(rows.map((r) => [r.type, r]));
    return NOTIFICATION_TYPES.map((t) => {
      const r = byType.get(t.type);
      return { type: t.type, label: t.label, emailable: t.emailable, inApp: r ? bool(r.in_app) : true, email: t.emailable && (r ? bool(r.email_enabled) : true) };
    });
  }

  async setPreferences(email: string, changes: { type: NotificationType; inApp?: boolean; email?: boolean }[]): Promise<NotificationPreference[]> {
    const current = new Map((await this.preferences(email)).map((p) => [p.type, p]));
    await this.deps.db.tx(async (q) => {
      for (const c of changes) {
        const base = current.get(c.type)!;
        await q.query(
          `INSERT INTO notification_prefs (email, type, in_app, email_enabled) VALUES ($1, $2, $3, $4)
           ON CONFLICT (email, type) DO UPDATE SET in_app = EXCLUDED.in_app, email_enabled = EXCLUDED.email_enabled`,
          [email, c.type, c.inApp ?? base.inApp, base.emailable ? (c.email ?? base.email) : true],
        );
      }
    });
    return this.preferences(email);
  }
}
