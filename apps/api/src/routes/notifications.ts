import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { badRequest, notFound } from '../errors.js';
import { isNotificationType } from '../services/notifications.js';
import { body, currentUser, params, query } from './util.js';

export function notificationRoutes(app: FastifyInstance, ctx: AppContext) {
  const svc = ctx.notifications;

  app.get('/api/notifications', async (req) => {
    const user = currentUser(req);
    const q = query<{ limit?: string; unread?: string }>(req);
    const limit = Math.min(Math.max(Number(q.limit) || 50, 1), 200);
    return svc.list(user.email, { limit, unreadOnly: q.unread === 'true' });
  });

  app.post('/api/notifications/read-all', async (req) => {
    const user = currentUser(req);
    return { unread: (await svc.markRead(user.email, 'all')).unread };
  });

  app.post('/api/notifications/:id/read', async (req) => {
    const user = currentUser(req);
    const { id } = params<{ id: string }>(req);
    const r = await svc.markRead(user.email, id);
    if (!r.found) throw notFound('Notification not found');
    return { unread: r.unread };
  });

  app.get('/api/notifications/preferences', async (req) => svc.preferences(currentUser(req).email));

  app.put('/api/notifications/preferences', async (req) => {
    const user = currentUser(req);
    const list = body<{ preferences: { type: string; inApp?: unknown; email?: unknown }[] }>(req).preferences;
    if (!Array.isArray(list)) throw badRequest('preferences must be an array.');
    const changes = list.map((p) => {
      if (!isNotificationType(p?.type)) throw badRequest(`Unknown notification type "${String(p?.type)}".`);
      if ((p.inApp !== undefined && typeof p.inApp !== 'boolean') || (p.email !== undefined && typeof p.email !== 'boolean')) throw badRequest('inApp and email must be booleans.');
      return { type: p.type, inApp: p.inApp as boolean | undefined, email: p.email as boolean | undefined };
    });
    return svc.setPreferences(user.email, changes);
  });
}
