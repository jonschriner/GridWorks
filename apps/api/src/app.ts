import Fastify, { type FastifyInstance } from 'fastify';
import { promisify } from 'node:util';
import { gzip, constants as zc } from 'node:zlib';
import type { AppContext } from './context.js';
import { HttpError } from './errors.js';
import { collabRoutes } from './routes/collab.js';
import { filterRoutes } from './routes/filters.js';
import { viewRoutes } from './routes/views.js';
import { formRoutes, type FormRouteOptions } from './routes/forms.js';
import { formattingRoutes } from './routes/formatting.js';
import { importExportRoutes } from './routes/importExport.js';
import { metaRoutes } from './routes/meta.js';
import { notificationRoutes } from './routes/notifications.js';
import { realtimeRoutes } from './routes/realtime.js';
import { shareRoutes } from './routes/shares.js';
import { sheetRoutes } from './routes/sheets.js';
import { updateRequestRoutes } from './routes/updateRequests.js';
import { proofRoutes } from './routes/proofs.js';
import { linkRoutes } from './routes/links.js';
import { lifecycleRoutes } from './routes/lifecycle.js';
import { groupRoutes } from './routes/groups.js';
import { browseRoutes } from './routes/browse.js';
import { folderRoutes } from './routes/folders.js';
import { tokenRoutes } from './routes/tokens.js';
import { webhookRoutes } from './routes/webhooks.js';
import { connectorRoutes } from './routes/connector.js';
import { approvalRoutes } from './routes/approvals.js';
import { authenticateToken } from './services/apiTokens.js';
import { automationRoutes } from './routes/automations.js';
import { workspaceRoutes } from './routes/workspaces.js';
import { xrefRoutes } from './routes/xrefs.js';
import { reportRoutes } from './routes/reports.js';
import { dashboardRoutes } from './routes/dashboards.js';
import { assetShareRoutes } from './routes/assetShares.js';
import { adminRoutes } from './routes/admin.js';
import { identify } from './services/adminIdentity.js';
import { requestOrigin } from './db/index.js';
import { staticHandler } from './static.js';

const PUBLIC_PREFIXES = ['/api/health', '/api/config', '/api/public/', '/api/dev/users'];
const gzipAsync = (b: string | Buffer) => promisify(gzip)(b, { level: zc.Z_BEST_SPEED });

export interface BuildOptions {
  forms?: FormRouteOptions;
  logger?: boolean | { level: string };
}

export async function buildApp(ctx: AppContext, opts: BuildOptions = {}): Promise<FastifyInstance> {
  const app = Fastify({ logger: opts.logger ? { ...(typeof opts.logger === 'object' ? opts.logger : {}), serializers: {
    req: (req) => ({ method: req.method, url: req.url?.startsWith('/api/public/forms/') || req.url?.startsWith('/forms/') ? '/forms/[redacted]' : req.url }),
  } } : false, bodyLimit: 2 * 1024 * 1024, trustProxy: ctx.cfg.trustedProxies?.length ? ctx.cfg.trustedProxies : false, maxParamLength: 500 });

  app.decorateRequest('user', null);

  // Attachments are uploaded as raw bytes.
  app.addContentTypeParser('application/octet-stream', { parseAs: 'buffer', bodyLimit: ctx.cfg.maxUploadBytes }, (_req, payload, done) => {
    done(null, payload);
  });

  app.addHook('onRequest', async (req) => {
    const path = (req.url ?? '').split('?')[0];
    if (!path.startsWith('/api/')) return;
    if (PUBLIC_PREFIXES.some((p) => path === p || path.startsWith(p))) return;
    const bearer = /^Bearer (gwt_\S+)$/.exec(String(req.headers.authorization ?? ''));
    req.user = bearer ? await identify(ctx, await authenticateToken(ctx.db, bearer[1], req.method, path)) : await identify(ctx, await ctx.auth.authenticate(req.headers));
  });

  app.addHook('preHandler', (req, _reply, done) => {
    const h = req.headers['x-gw-client'];
    requestOrigin.run(typeof h === 'string' && h.length <= 64 ? h : undefined, done);
  });

  app.addHook('onSend', async (req, reply, payload) => {
    reply.header('x-frame-options', 'DENY');
    reply.header('referrer-policy', 'no-referrer');
    // Sheet payloads run to tens of MB of JSON; gzip is the difference between seconds and minutes over a VPN.
    const type = String(reply.getHeader('content-type') ?? '');
    const compressible = /json|text\/|javascript/.test(type) && !type.includes('event-stream');
    const size = typeof payload === 'string' ? payload.length : Buffer.isBuffer(payload) ? payload.length : 0;
    if (compressible && size >= 2048 && !reply.getHeader('content-encoding') && /\bgzip\b/.test(String(req.headers['accept-encoding'] ?? ''))) {
      reply.header('content-encoding', 'gzip');
      reply.header('vary', 'accept-encoding');
      reply.removeHeader('content-length');
      return gzipAsync(payload as string | Buffer);
    }
    return payload;
  });

  app.setErrorHandler((err, req, reply) => {
    if (err instanceof HttpError) {
      return reply.code(err.statusCode).send({ error: err.message, code: err.code });
    }
    const status = (err as { statusCode?: number }).statusCode;
    if (status && status >= 400 && status < 500) {
      return reply.code(status).send({ error: (err as Error).message, code: (err as { code?: string }).code });
    }
    req.log.error({ err }, 'unhandled error');
    return reply.code(500).send({ error: 'Internal server error' });
  });

  metaRoutes(app, ctx);
  workspaceRoutes(app, ctx);
  sheetRoutes(app, ctx);
  formattingRoutes(app, ctx);
  shareRoutes(app, ctx);
  collabRoutes(app, ctx);
  filterRoutes(app, ctx);
  viewRoutes(app, ctx);
  updateRequestRoutes(app, ctx);
  proofRoutes(app, ctx);
  linkRoutes(app, ctx);
  lifecycleRoutes(app, ctx);
  groupRoutes(app, ctx);
  browseRoutes(app, ctx);
  folderRoutes(app, ctx);
  tokenRoutes(app, ctx);
  webhookRoutes(app, ctx);
  connectorRoutes(app, ctx);
  approvalRoutes(app, ctx);
  formRoutes(app, ctx, opts.forms);
  automationRoutes(app, ctx);
  importExportRoutes(app, ctx);
  xrefRoutes(app, ctx);
  realtimeRoutes(app, ctx);
  notificationRoutes(app, ctx);
  reportRoutes(app, ctx);
  dashboardRoutes(app, ctx);
  assetShareRoutes(app, ctx);
  adminRoutes(app, ctx);

  app.setNotFoundHandler(staticHandler(ctx.cfg.webDistDir));
  return app;
}
