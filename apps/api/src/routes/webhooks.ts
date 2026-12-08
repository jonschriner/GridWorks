import { randomUUID } from 'node:crypto';
import type { FastifyInstance } from 'fastify';
import type { NewWebhook, WebhookDelivery, WebhookInfo } from '@gridworks/shared';
import type { AppContext } from '../context.js';
import type { Queryable } from '../db/index.js';
import { notFound } from '../errors.js';
import { requireSheet } from '../services/access.js';
import { writeAudit } from '../services/audit.js';
import { MAX_WEBHOOKS_PER_SHEET, listDeliveries, mapWebhook, newSecret, validateCallbackUrl } from '../services/webhooks.js';
import { badRequest } from '../errors.js';
import { body, currentUser, params, requireString } from './util.js';

type Row = Record<string, unknown>;

export function webhookRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db, cfg, webhooks } = ctx;

  async function load(q: Queryable, id: string): Promise<Row> {
    const h = (await q.query<Row>('SELECT * FROM webhooks WHERE id = $1', [id]))[0];
    if (!h) throw notFound('Webhook not found');
    return h;
  }

  /** Whoever can manage webhooks on the hook's sheet can manage the hook; a stranger is told it does not exist. */
  async function authorise(req: Parameters<typeof currentUser>[0], id: string): Promise<Row> {
    const user = currentUser(req);
    const hook = await load(db, id);
    try {
      await requireSheet(db, user, hook.sheet_id as string, 'manageWebhooks');
    } catch (e) {
      if ((e as { statusCode?: number }).statusCode === 404) throw notFound('Webhook not found');
      throw e;
    }
    return hook;
  }

  async function create(req: Parameters<typeof currentUser>[0], sheetId: string, b: { name?: string; callbackUrl?: string }): Promise<NewWebhook> {
    const user = currentUser(req);
    const callbackUrl = requireString(b.callbackUrl, 'callbackUrl', 2000);
    validateCallbackUrl(callbackUrl, cfg.webhooksAllowPrivate);
    const name = b.name?.trim() ? requireString(b.name, 'name', 100) : new URL(callbackUrl).hostname;
    const secret = newSecret();
    const id = randomUUID();
    await db.tx(async (q) => {
      await requireSheet(q, user, sheetId, 'manageWebhooks');
      const n = Number((await q.query<{ n: unknown }>('SELECT COUNT(*) AS n FROM webhooks WHERE sheet_id = $1', [sheetId]))[0].n);
      if (n >= MAX_WEBHOOKS_PER_SHEET) throw badRequest(`A sheet can have at most ${MAX_WEBHOOKS_PER_SHEET} webhooks.`);
      await q.query('INSERT INTO webhooks (id, sheet_id, name, callback_url, secret, created_by) VALUES ($1, $2, $3, $4, $5, $6)', [id, sheetId, name, callbackUrl, secret, user.email]);
      await writeAudit(q, [{ sheetId, action: 'webhook.create', newValue: { name, callbackUrl }, userEmail: user.email, via: user.viaToken ? 'api' : 'app' }]);
    });
    webhooks.invalidate();
    return { ...mapWebhook(await load(db, id)), secret };
  }

  app.get('/api/sheets/:sheetId/webhooks', async (req): Promise<WebhookInfo[]> => {
    const { sheetId } = params<{ sheetId: string }>(req);
    await requireSheet(db, currentUser(req), sheetId, 'manageWebhooks');
    return (await db.query<Row>('SELECT * FROM webhooks WHERE sheet_id = $1 ORDER BY created_at', [sheetId])).map(mapWebhook);
  });

  app.post('/api/sheets/:sheetId/webhooks', async (req, reply) => {
    const { sheetId } = params<{ sheetId: string }>(req);
    reply.header('cache-control', 'no-store');
    return reply.code(201).send(await create(req, sheetId, body<{ name: string; callbackUrl: string }>(req)));
  });

  /** The flat form Power Automate and similar tools use: the sheet is named in the body. */
  app.post('/api/webhooks', async (req, reply) => {
    const b = body<{ sheetId: string; name: string; callbackUrl: string }>(req);
    reply.header('cache-control', 'no-store');
    const made = await create(req, requireString(b.sheetId, 'sheetId', 100), b);
    reply.header('location', `${cfg.publicBaseUrl}/api/webhooks/${made.id}`);
    return reply.code(201).send(made);
  });

  app.get('/api/webhooks', async (req): Promise<WebhookInfo[]> => {
    const user = currentUser(req);
    const rows = await db.query<Row>(
      `SELECT w.*, s.name AS sheet_name FROM webhooks w JOIN sheets s ON s.id = w.sheet_id
        WHERE w.created_by = $1 AND s.deleted_at IS NULL ORDER BY w.created_at DESC`,
      [user.email],
    );
    return rows.map(mapWebhook);
  });

  app.get('/api/webhooks/:webhookId', async (req): Promise<WebhookInfo> => mapWebhook(await authorise(req, params<{ webhookId: string }>(req).webhookId)));

  app.patch('/api/webhooks/:webhookId', async (req): Promise<WebhookInfo> => {
    const hook = await authorise(req, params<{ webhookId: string }>(req).webhookId);
    const b = body<{ name: string; callbackUrl: string; enabled: boolean }>(req);
    const sets: string[] = [];
    const vals: unknown[] = [hook.id];
    const set = (col: string, v: unknown) => {
      vals.push(v);
      sets.push(`${col} = $${vals.length}`);
    };
    if (b.name !== undefined) set('name', requireString(b.name, 'name', 100));
    if (b.callbackUrl !== undefined) {
      const url = requireString(b.callbackUrl, 'callbackUrl', 2000);
      validateCallbackUrl(url, cfg.webhooksAllowPrivate);
      set('callback_url', url);
    }
    if (b.enabled !== undefined) {
      if (typeof b.enabled !== 'boolean') throw badRequest('enabled must be true or false.');
      set('enabled', b.enabled);
      if (b.enabled) {
        sets.push('failure_streak = 0', 'disabled_reason = NULL');
      } else set('disabled_reason', 'Switched off by a person.');
    }
    if (sets.length) await db.query(`UPDATE webhooks SET ${sets.join(', ')} WHERE id = $1`, vals);
    webhooks.invalidate();
    return mapWebhook(await load(db, hook.id as string));
  });

  app.delete('/api/webhooks/:webhookId', async (req, reply) => {
    const user = currentUser(req);
    const hook = await authorise(req, params<{ webhookId: string }>(req).webhookId);
    await db.tx(async (q) => {
      await q.query('DELETE FROM webhooks WHERE id = $1', [hook.id]);
      await writeAudit(q, [{ sheetId: hook.sheet_id as string, action: 'webhook.delete', oldValue: { name: hook.name, callbackUrl: hook.callback_url }, userEmail: user.email, via: user.viaToken ? 'api' : 'app' }]);
    });
    webhooks.invalidate();
    return reply.code(204).send();
  });

  app.post('/api/webhooks/:webhookId/rotate-secret', async (req, reply) => {
    const hook = await authorise(req, params<{ webhookId: string }>(req).webhookId);
    const secret = newSecret();
    await db.query('UPDATE webhooks SET secret = $2 WHERE id = $1', [hook.id, secret]);
    reply.header('cache-control', 'no-store');
    return { ...mapWebhook(await load(db, hook.id as string)), secret } satisfies NewWebhook;
  });

  /** Send a "ping" so the receiver can be checked without waiting for a real change. */
  app.post('/api/webhooks/:webhookId/test', async (req) => {
    const hook = await authorise(req, params<{ webhookId: string }>(req).webhookId);
    const r = await webhooks.deliver(hook, [], 1, 'ping');
    return { ok: r.ok, statusCode: r.statusCode, error: r.error };
  });

  app.get('/api/webhooks/:webhookId/deliveries', async (req): Promise<WebhookDelivery[]> => {
    const hook = await authorise(req, params<{ webhookId: string }>(req).webhookId);
    return listDeliveries(db, hook.id as string);
  });
}
