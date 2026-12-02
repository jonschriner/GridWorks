import type { FastifyInstance } from 'fastify';
import type { AppContext } from '../context.js';
import { currentUser } from './util.js';

export function metaRoutes(app: FastifyInstance, ctx: AppContext) {
  app.get('/api/health', async () => ({ ok: true, db: ctx.db.kind, storage: ctx.storage.driver, email: ctx.email.driver }));

  /** Public, non-secret runtime config for the SPA (so one web build works in every environment). */
  app.get('/api/config', async () => ({
    productName: 'GridWorks',
    authMode: ctx.cfg.authMode,
    internalDomains: ctx.cfg.internalDomains,
    oidc: ctx.cfg.oidc
      .filter((o) => o.clientId)
      .map((o) => ({ kind: o.kind, clientId: o.clientId, authority: o.authority ?? o.issuer.replace(/\/v2\.0\/?$/, ''), scopes: o.scopes ?? [] })),
  }));

  if (ctx.cfg.authMode === 'dev') {
    app.get('/api/dev/users', async () => {
      const rows = await ctx.db.query<{ email: string; display_name: string; user_type: string }>(
        'SELECT email, display_name, user_type FROM users ORDER BY user_type DESC, email',
      );
      return rows.map((r) => ({ email: r.email, displayName: r.display_name, userType: r.user_type }));
    });
  }

  app.get('/api/me', async (req) => {
    const u = currentUser(req);
    return { email: u.email, displayName: u.displayName, userType: u.userType, isSystemAdmin: u.isSystemAdmin === true };
  });
}
