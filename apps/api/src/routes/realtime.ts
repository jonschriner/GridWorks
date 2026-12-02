import type { FastifyInstance, FastifyReply, FastifyRequest } from 'fastify';
import type { AppContext } from '../context.js';
import { badRequest, notFound } from '../errors.js';
import { requireSheet } from '../services/access.js';
import type { Subscriber } from '../services/realtime.js';
import { body, currentUser, params } from './util.js';

const HEARTBEAT_MS = 20_000;
const RECHECK_MS = 60_000;

export interface EventStream {
  send(event: string, data: unknown): void;
  close(): void;
  onClose(fn: () => void): void;
}

/** Take over the socket and speak text/event-stream. Authentication/authorisation must already have happened. */
export function openEventStream(req: FastifyRequest, reply: FastifyReply, heartbeatMs = HEARTBEAT_MS): EventStream {
  reply.hijack();
  const res = reply.raw;
  res.writeHead(200, {
    'content-type': 'text/event-stream; charset=utf-8',
    'cache-control': 'no-cache, no-transform',
    connection: 'keep-alive',
    'x-accel-buffering': 'no',
    'x-frame-options': 'DENY',
    'referrer-policy': 'no-referrer',
  });
  res.write('retry: 3000\n\n');
  let closed = false;
  const closers: (() => void)[] = [];
  const finish = () => {
    if (closed) return;
    closed = true;
    clearInterval(beat);
    for (const fn of closers) fn();
    if (!res.writableEnded) res.end();
  };
  const beat = setInterval(() => {
    if (!closed) res.write(': ping\n\n');
  }, heartbeatMs);
  beat.unref?.();
  req.raw.on('close', finish);
  return {
    send(event, data) {
      if (!closed) res.write(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`);
    },
    close: finish,
    onClose: (fn) => closers.push(fn),
  };
}

type SheetParams = { sheetId: string };

export function realtimeRoutes(app: FastifyInstance, ctx: AppContext) {
  const { db, realtime: hub } = ctx;
  const open = new Set<EventStream>();
  app.addHook('onClose', async () => {
    hub.close();
    ctx.notifications.close();
    for (const s of [...open]) s.close();
  });

  /** Server-sent events for one sheet. Sent with fetch+headers by the web app so it authenticates exactly like every other call. */
  app.get('/api/sheets/:sheetId/events', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'view');
    const stream = openEventStream(req, reply);
    open.add(stream);
    const sub: Subscriber = { id: hub.newConnectionId(), email: user.email, displayName: user.displayName, send: stream.send, close: stream.close };
    const leave = hub.join(sheetId, sub);
    // Re-verify access after sharing changes and periodically; a revoked user is cut off.
    const recheck = async () => {
      try {
        await requireSheet(db, user, sheetId, 'view');
      } catch {
        stream.send('revoked', { sheetId });
        stream.close();
      }
    };
    const unwatch = hub.onAccessMayHaveChanged(() => void recheck());
    const timer = setInterval(() => void recheck(), RECHECK_MS);
    timer.unref?.();
    stream.onClose(() => {
      clearInterval(timer);
      unwatch();
      leave();
      open.delete(stream);
    });
    stream.send('hello', { connectionId: sub.id, seq: hub.currentSeq, serverTime: new Date().toISOString(), presence: hub.presence(sheetId) });
  });

  /** Publish which cell this connection has selected (colored presence indicators). */
  app.post('/api/sheets/:sheetId/presence', async (req, reply) => {
    const user = currentUser(req);
    const { sheetId } = params<SheetParams>(req);
    await requireSheet(db, user, sheetId, 'view');
    const b = body<{ connectionId: string; cell: { rowId: string; columnId: string } | null }>(req);
    if (typeof b.connectionId !== 'string') throw badRequest('connectionId is required.');
    const cell = b.cell === null || b.cell === undefined ? null : b.cell;
    if (cell && (typeof cell.rowId !== 'string' || typeof cell.columnId !== 'string')) throw badRequest('cell must be { rowId, columnId } or null.');
    if (!hub.setCell(sheetId, b.connectionId, user.email, cell)) throw notFound('No open event stream with that connectionId.');
    return reply.code(204).send();
  });

  /** Per-user stream: live notification bell. */
  app.get('/api/notifications/stream', async (req, reply) => {
    const user = currentUser(req);
    const stream = openEventStream(req, reply);
    open.add(stream);
    const off = hub.subscribeUser(user.email, (e) => stream.send('notification', e));
    stream.onClose(() => {
      off();
      open.delete(stream);
    });
    stream.send('hello', { serverTime: new Date().toISOString(), unread: (await ctx.notifications.list(user.email, { limit: 0 })).unread });
  });
}
