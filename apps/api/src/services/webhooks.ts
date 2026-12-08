import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import type { LookupFunction } from 'node:net';
import {
  WEBHOOK_DISABLE_AFTER_FAILURES,
  WEBHOOK_MAX_EVENTS_PER_DELIVERY,
  isPrivateAddress,
  toWebhookEvent,
  type WebhookDelivery,
  type WebhookEvent,
  type WebhookInfo,
  type WebhookPayload,
} from '@gridworks/shared';
import type { AuthUser } from '../auth/index.js';
import type { Config } from '../config.js';
import { iso, isoOrNull, type Db, type MutationBus, type MutationEvent, type Queryable } from '../db/index.js';
import { badRequest } from '../errors.js';
import { effectiveAccess, getSheetRecord } from './access.js';

type Row = Record<string, unknown>;

export const MAX_WEBHOOKS_PER_SHEET = 10;
/** Delay before each retry of a failed delivery. */
export const RETRY_DELAYS_MS = [30_000, 120_000, 600_000, 3_600_000, 21_600_000];
const BATCH_MS = 1500;
const REQUEST_TIMEOUT_MS = 10_000;

export const mapWebhook = (r: Row): WebhookInfo => ({
  id: r.id as string,
  sheetId: r.sheet_id as string,
  ...(r.sheet_name ? { sheetName: r.sheet_name as string } : {}),
  name: r.name as string,
  callbackUrl: r.callback_url as string,
  enabled: r.enabled as boolean,
  createdBy: r.created_by as string,
  createdAt: iso(r.created_at),
  failureStreak: Number(r.failure_streak),
  disabledReason: (r.disabled_reason as string | null) ?? null,
  lastSuccessAt: isoOrNull(r.last_success_at),
  lastFailureAt: isoOrNull(r.last_failure_at),
});

export const newSecret = () => 'whsec_' + randomBytes(24).toString('base64url');

/** A callback must be https (http only where private addresses are allowed, i.e. development), carry no credentials, and not point at an address we refuse. */
export function validateCallbackUrl(raw: string, allowPrivate: boolean): URL {
  let u: URL;
  try {
    u = new URL(raw);
  } catch {
    throw badRequest('callbackUrl must be a valid URL.');
  }
  if (u.protocol !== 'https:' && !(allowPrivate && u.protocol === 'http:')) throw badRequest('callbackUrl must use https.');
  if (u.username || u.password) throw badRequest('callbackUrl must not contain a user name or password.');
  if (raw.length > 2000) throw badRequest('callbackUrl is too long.');
  const host = u.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  if (!allowPrivate) {
    if (host === 'localhost' || host.endsWith('.localhost') || host.endsWith('.internal') || host.endsWith('.local')) throw badRequest('callbackUrl must point at a public address.');
    if (/^[\d.]+$/.test(host) || host.includes(':')) {
      if (isPrivateAddress(host)) throw badRequest('callbackUrl must point at a public address.');
    }
  }
  return u;
}

/** DNS lookup that refuses private addresses, used at connect time so a hostname cannot be re-pointed after it was checked. */
export const safeLookup = (allowPrivate: boolean): LookupFunction => (hostname, options, cb) => {
  dns.lookup(hostname, { all: true, family: options.family }, (err, addrs) => {
    const done = cb as unknown as (e: Error | null, address?: string | dns.LookupAddress[], family?: number) => void;
    if (err) return done(err);
    const ok = addrs.filter((a) => allowPrivate || !isPrivateAddress(a.address));
    if (!ok.length) return done(new Error('Refused: the address is private or internal.'));
    if (options.all) return done(null, ok);
    done(null, ok[0].address, ok[0].family);
  });
};

export interface SendResult {
  ok: boolean;
  statusCode: number | null;
  error: string | null;
}

/** POST a JSON body. Never follows redirects, caps the wait, and reads no more than a little of the reply. */
export function postJson(url: URL, body: string, headers: Record<string, string>, allowPrivate: boolean): Promise<SendResult> {
  return new Promise((resolve) => {
    const mod = url.protocol === 'https:' ? https : http;
    const finish = (r: SendResult) => resolve(r);
    const req = mod.request(
      url,
      { method: 'POST', lookup: safeLookup(allowPrivate), timeout: REQUEST_TIMEOUT_MS, headers: { 'content-type': 'application/json', 'content-length': String(Buffer.byteLength(body)), 'user-agent': 'GridWorks-Webhooks/1', ...headers } },
      (res) => {
        let seen = 0;
        res.on('data', (c: Buffer) => {
          seen += c.length;
          if (seen > 64 * 1024) res.destroy();
        });
        res.on('error', () => undefined);
        res.on('close', () => {
          const code = res.statusCode ?? 0;
          finish({ ok: code >= 200 && code < 300, statusCode: code, error: code >= 200 && code < 300 ? null : `The receiver answered ${code}.` });
        });
      },
    );
    req.on('timeout', () => req.destroy(new Error('Timed out waiting for the receiver.')));
    req.on('error', (e) => finish({ ok: false, statusCode: null, error: e.message.slice(0, 300) }));
    req.end(body);
  });
}

export const sign = (secret: string, timestamp: string, body: string) => 'sha256=' + createHmac('sha256', secret).update(`${timestamp}.${body}`).digest('hex');

interface Deps {
  db: Db;
  cfg: Config;
  log: (m: string, e?: unknown) => void;
}

/** Watches every write and tells subscribed webhooks what changed, batching bursts and retrying failures. */
export class WebhookService {
  private readonly pending = new Map<string, WebhookEvent[]>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private readonly retries = new Set<ReturnType<typeof setTimeout>>();
  private closed = false;
  /** Sheets that have at least one enabled webhook, so ordinary writes cost nothing. */
  private watched: Set<string> | null = null;

  constructor(private readonly deps: Deps) {}

  attach(bus: MutationBus): () => void {
    return bus.subscribe((events) => this.onEvents(events));
  }

  /** Called when webhooks are created, enabled, disabled or removed. */
  invalidate(): void {
    this.watched = null;
  }

  close(): void {
    this.closed = true;
    if (this.flushTimer) clearTimeout(this.flushTimer);
    for (const t of this.retries) clearTimeout(t);
    this.retries.clear();
  }

  private async watchedSheets(): Promise<Set<string>> {
    if (!this.watched) {
      const rows = await this.deps.db.query<{ sheet_id: string }>('SELECT DISTINCT sheet_id FROM webhooks WHERE enabled');
      this.watched = new Set(rows.map((r) => r.sheet_id));
    }
    return this.watched;
  }

  private onEvents(events: MutationEvent[]): void {
    if (this.closed) return;
    const at = new Date().toISOString();
    for (const e of events) {
      if (this.watched && !this.watched.has(e.sheetId)) continue;
      const list = this.pending.get(e.sheetId) ?? [];
      if (list.length < WEBHOOK_MAX_EVENTS_PER_DELIVERY * 4) list.push(toWebhookEvent(e, at));
      this.pending.set(e.sheetId, list);
    }
    if (this.pending.size && !this.flushTimer) {
      this.flushTimer = setTimeout(() => {
        this.flushTimer = null;
        this.flush().catch((e) => this.deps.log('webhook delivery failed', e));
      }, BATCH_MS);
      this.flushTimer.unref?.();
    }
  }

  async flush(): Promise<void> {
    const batches = [...this.pending.entries()];
    this.pending.clear();
    if (!batches.length) return;
    const watched = await this.watchedSheets();
    for (const [sheetId, events] of batches) {
      if (!watched.has(sheetId)) continue;
      const hooks = await this.deps.db.query<Row>('SELECT * FROM webhooks WHERE sheet_id = $1 AND enabled', [sheetId]);
      for (const hook of hooks) {
        for (let i = 0; i < events.length; i += WEBHOOK_MAX_EVENTS_PER_DELIVERY) {
          void this.deliver(hook, events.slice(i, i + WEBHOOK_MAX_EVENTS_PER_DELIVERY), 1, 'events');
        }
      }
    }
  }

  /** Make sure the person who set the hook up can still see the sheet; otherwise stop. */
  private async stillAllowed(hook: Row): Promise<string | null> {
    const q = this.deps.db;
    const sheet = await getSheetRecord(q, hook.sheet_id as string);
    if (!sheet || (await q.query('SELECT 1 FROM sheets WHERE id = $1 AND deleted_at IS NOT NULL', [sheet.id])).length) return 'The sheet was deleted.';
    const u = (await q.query<{ id: string; email: string; display_name: string; user_type: AuthUser['userType']; issuer: AuthUser['issuer']; deactivated_at: unknown }>('SELECT id, email, display_name, user_type, issuer, deactivated_at FROM users WHERE email = $1', [hook.created_by]))[0];
    if (!u || u.user_type !== 'internal' || u.deactivated_at) return 'The person who created this webhook no longer has access.';
    const access = await effectiveAccess(q, { id: u.id, email: u.email, displayName: u.display_name, userType: 'internal', issuer: u.issuer }, { workspaceId: sheet.workspaceId, sheetId: sheet.id });
    return access.role ? null : 'The person who created this webhook no longer has access to the sheet.';
  }

  /** Send one payload; on failure schedule the next retry. Returns the final outcome of this attempt. */
  async deliver(hook: Row, events: WebhookEvent[], attempt: number, type: WebhookPayload['type']): Promise<SendResult> {
    const q = this.deps.db;
    const id = hook.id as string;
    if (type === 'events') {
      const denied = await this.stillAllowed(hook);
      if (denied) {
        await this.disable(id, denied);
        return { ok: false, statusCode: null, error: denied };
      }
    }
    const payload: WebhookPayload = { webhookId: id, sheetId: hook.sheet_id as string, deliveredAt: new Date().toISOString(), type, events };
    const body = JSON.stringify(payload);
    const ts = String(Math.floor(Date.now() / 1000));
    let result: SendResult;
    try {
      const url = validateCallbackUrl(hook.callback_url as string, this.deps.cfg.webhooksAllowPrivate);
      result = await postJson(url, body, { 'x-gridworks-timestamp': ts, 'x-gridworks-signature': sign(hook.secret as string, ts, body), 'x-gridworks-webhook-id': id }, this.deps.cfg.webhooksAllowPrivate);
    } catch (e) {
      result = { ok: false, statusCode: null, error: e instanceof Error ? e.message : String(e) };
    }
    if (this.closed) return result;
    try {
      await q.query('INSERT INTO webhook_deliveries (id, webhook_id, ok, status_code, error, attempt, event_count) VALUES ($1, $2, $3, $4, $5, $6, $7)', [randomUUID(), id, result.ok, result.statusCode, result.error, attempt, events.length]);
      await q.query('DELETE FROM webhook_deliveries WHERE webhook_id = $1 AND id NOT IN (SELECT id FROM webhook_deliveries WHERE webhook_id = $1 ORDER BY created_at DESC LIMIT 100)', [id]);
      if (result.ok) {
        await q.query('UPDATE webhooks SET failure_streak = 0, last_success_at = $2 WHERE id = $1', [id, new Date().toISOString()]);
      } else {
        const streak = Number((await q.query<{ failure_streak: unknown }>('UPDATE webhooks SET failure_streak = failure_streak + 1, last_failure_at = $2 WHERE id = $1 RETURNING failure_streak', [id, new Date().toISOString()]))[0]?.failure_streak ?? 0);
        if (streak >= WEBHOOK_DISABLE_AFTER_FAILURES) await this.disable(id, `Switched off after ${streak} failed deliveries in a row. Last error: ${result.error ?? 'unknown'}`);
        else if (type === 'events' && attempt <= RETRY_DELAYS_MS.length) this.scheduleRetry(id, events, attempt + 1, RETRY_DELAYS_MS[attempt - 1]);
      }
    } catch (e) {
      this.deps.log('recording webhook delivery failed', e);
    }
    return result;
  }

  private scheduleRetry(id: string, events: WebhookEvent[], attempt: number, delayMs: number): void {
    const t = setTimeout(() => {
      this.retries.delete(t);
      this.deps.db
        .query<Row>('SELECT * FROM webhooks WHERE id = $1 AND enabled', [id])
        .then((rows) => (rows[0] ? this.deliver(rows[0], events, attempt, 'events') : undefined))
        .catch((e) => this.deps.log('webhook retry failed', e));
    }, delayMs);
    t.unref?.();
    this.retries.add(t);
  }

  async disable(id: string, reason: string): Promise<void> {
    await this.deps.db.query('UPDATE webhooks SET enabled = FALSE, disabled_reason = $2 WHERE id = $1', [id, reason]);
    this.invalidate();
  }
}

export async function listDeliveries(q: Queryable, webhookId: string): Promise<WebhookDelivery[]> {
  const rows = await q.query<Row>('SELECT * FROM webhook_deliveries WHERE webhook_id = $1 ORDER BY created_at DESC LIMIT 50', [webhookId]);
  return rows.map((r) => ({ id: r.id as string, ok: r.ok as boolean, statusCode: r.status_code == null ? null : Number(r.status_code), error: (r.error as string | null) ?? null, attempt: Number(r.attempt), eventCount: Number(r.event_count), createdAt: iso(r.created_at) }));
}
