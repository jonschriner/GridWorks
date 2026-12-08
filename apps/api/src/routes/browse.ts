import type { FastifyInstance } from 'fastify';
import { BROWSE_KINDS, type BrowseItem, type BrowseKind, type HomeData, type SearchResults } from '@gridworks/shared';
import type { AppContext } from '../context.js';
import { badRequest, notFound } from '../errors.js';
import { favoritesOf, homeData, recentsOf, recordRecent, resolveItems, search } from '../services/browse.js';
import { body, currentUser, params, query } from './util.js';

const kindOf = (v: unknown): BrowseKind => {
  if (!BROWSE_KINDS.includes(v as BrowseKind)) throw badRequest(`kind must be one of: ${BROWSE_KINDS.join(', ')}.`);
  return v as BrowseKind;
};

export function browseRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db } = ctx;

  /** What this person can see, matching names and (for three or more characters) cell contents. */
  app.get('/api/search', async (req): Promise<SearchResults> => {
    const q = query<{ q?: string; limit?: string; rows?: string }>(req);
    const text = String(q.q ?? '');
    if (text.length > 200) throw badRequest('Search text is too long.');
    return search(db, currentUser(req), text, { limit: q.limit ? Number(q.limit) : undefined, rows: q.rows === '0' ? false : undefined });
  });

  app.get('/api/home', async (req): Promise<HomeData> => homeData(db, currentUser(req)));

  app.get('/api/favorites', async (req): Promise<BrowseItem[]> => favoritesOf(db, currentUser(req)));

  app.put('/api/favorites/:kind/:id', async (req) => {
    const user = currentUser(req);
    const { kind, id } = params<{ kind: string; id: string }>(req);
    const k = kindOf(kind);
    if (!(await resolveItems(db, user, [{ kind: k, id }])).has(`${k}:${id}`)) throw notFound('Not found');
    await db.query('INSERT INTO favorites (email, kind, item_id) VALUES ($1, $2, $3) ON CONFLICT (email, kind, item_id) DO NOTHING', [user.email, k, id]);
    return { kind: k, id, favorite: true };
  });

  app.delete('/api/favorites/:kind/:id', async (req, reply) => {
    const { kind, id } = params<{ kind: string; id: string }>(req);
    await db.query('DELETE FROM favorites WHERE email = $1 AND kind = $2 AND item_id = $3', [currentUser(req).email, kindOf(kind), id]);
    return reply.code(204).send();
  });

  app.get('/api/recents', async (req): Promise<BrowseItem[]> => recentsOf(db, currentUser(req), Math.min(Number(query<{ limit?: string }>(req).limit ?? 20) || 20, 50)));

  /** Called when someone opens a sheet, report or dashboard. */
  app.post('/api/recents', async (req, reply) => {
    const user = currentUser(req);
    const b = body<{ kind: string; id: string }>(req);
    const k = kindOf(b.kind);
    const id = String(b.id ?? '');
    if (!id || !(await resolveItems(db, user, [{ kind: k, id }])).has(`${k}:${id}`)) throw notFound('Not found');
    await recordRecent(db, user.email, k, id);
    return reply.code(204).send();
  });
}
