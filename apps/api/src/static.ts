import { existsSync } from 'node:fs';
import { readFile, stat } from 'node:fs/promises';
import { extname, join, resolve, sep } from 'node:path';
import type { FastifyReply, FastifyRequest } from 'fastify';

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json',
  '.woff2': 'font/woff2',
  '.map': 'application/json',
  '.txt': 'text/plain; charset=utf-8',
};

/** Serve the built SPA (apps/web/dist) with index.html fallback for client-side routes. */
export function staticHandler(rootDir: string) {
  const root = resolve(rootDir);
  const enabled = existsSync(join(root, 'index.html'));
  return async function serve(req: FastifyRequest, reply: FastifyReply) {
    const url = (req.url ?? '/').split('?')[0];
    if (url.startsWith('/api/') || req.method !== 'GET' || !enabled) {
      return reply.code(404).send({ error: 'Not found' });
    }
    let file = resolve(join(root, decodeURIComponent(url)));
    if (!file.startsWith(root + sep) && file !== root) return reply.code(404).send({ error: 'Not found' });
    const st = await stat(file).catch(() => null);
    if (!st || st.isDirectory()) file = join(root, 'index.html');
    const ext = extname(file);
    reply.header('content-type', MIME[ext] ?? 'application/octet-stream');
    reply.header('cache-control', file.includes(`${sep}assets${sep}`) ? 'public, max-age=31536000, immutable' : 'no-cache');
    return reply.send(await readFile(file));
  };
}
