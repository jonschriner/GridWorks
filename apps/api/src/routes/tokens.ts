import type { FastifyInstance } from 'fastify';
import { TOKEN_SCOPES, type ApiTokenInfo, type NewApiToken, type TokenScope } from '@gridworks/shared';
import type { AppContext } from '../context.js';
import { badRequest, forbidden, notFound } from '../errors.js';
import { requireSystemAdmin } from '../services/adminIdentity.js';
import { createToken, listTokens, revokeToken } from '../services/apiTokens.js';
import { writeOrgAudit } from '../services/orgSettings.js';
import { body, currentUser, params, requireString } from './util.js';

export function tokenRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db } = ctx;

  /** Tokens are managed only by a person who signed in, never by a token. */
  const interactive = (req: Parameters<typeof currentUser>[0]) => {
    const user = currentUser(req);
    if (user.viaToken) throw forbidden('API tokens cannot manage tokens.');
    if (user.userType !== 'internal') throw forbidden('API tokens are for HDR staff.');
    return user;
  };

  app.get('/api/tokens', async (req): Promise<ApiTokenInfo[]> => listTokens(db, interactive(req).email));

  app.post('/api/tokens', async (req, reply): Promise<unknown> => {
    const user = interactive(req);
    const b = body<{ name: string; scope: TokenScope; expiresInDays: number }>(req);
    const name = requireString(b.name, 'name', 100);
    const scope = b.scope as TokenScope;
    if (!TOKEN_SCOPES.includes(scope)) throw badRequest(`scope must be one of: ${TOKEN_SCOPES.join(', ')}.`);
    const token: NewApiToken = await db.tx(async (q) => {
      const t = await createToken(q, user.email, { name, scope, expiresInDays: b.expiresInDays });
      await writeOrgAudit(q, { actor: user.email, action: 'token.create', targetType: 'api_token', targetId: t.id, targetLabel: name, details: { scope } });
      return t;
    });
    reply.header('cache-control', 'no-store');
    return reply.code(201).send(token);
  });

  app.delete('/api/tokens/:tokenId', async (req, reply) => {
    const user = interactive(req);
    const { tokenId } = params<{ tokenId: string }>(req);
    const r = await db.tx(async (q) => {
      const done = await revokeToken(q, tokenId, user.email, user.email);
      if (done) await writeOrgAudit(q, { actor: user.email, action: 'token.revoke', targetType: 'api_token', targetId: tokenId, targetLabel: done.name });
      return done;
    });
    if (!r) throw notFound('Token not found');
    return reply.code(204).send();
  });

  /* ------------------------------ administrators ------------------------------ */

  app.get('/api/admin/api-tokens', async (req): Promise<ApiTokenInfo[]> => {
    requireSystemAdmin(req);
    return listTokens(db);
  });

  app.delete('/api/admin/api-tokens/:tokenId', async (req, reply) => {
    const admin = requireSystemAdmin(req);
    const { tokenId } = params<{ tokenId: string }>(req);
    const r = await db.tx(async (q) => {
      const done = await revokeToken(q, tokenId, admin.email);
      if (done) await writeOrgAudit(q, { actor: admin.email, action: 'token.revoke', targetType: 'api_token', targetId: tokenId, targetLabel: `${done.name} (${done.email})` });
      return done;
    });
    if (!r) throw notFound('Token not found');
    return reply.code(204).send();
  });
}
