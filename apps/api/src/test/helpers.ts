import { mkdir, rm } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import type { FastifyInstance } from 'fastify';
import type { Column, Row, SheetPayload } from '@gridworks/shared';
import { buildApp, type BuildOptions } from '../app.js';
import { createContext } from '../bootstrap.js';
import { loadConfig } from '../config.js';
import type { ConsoleEmailSender } from '../email/index.js';
import type { AppContext } from '../context.js';

export const JON = 'jon.developer@hdrinc.com'; // workspace + schedule owner
export const PAT = 'pat.manager@hdrinc.com'; // workspace admin
export const SAM = 'sam.scheduler@hdrinc.com'; // workspace editor
export const ALEX = 'alex.partner@fraserhealth.ca'; // external editor on schedule
export const CASEY = 'casey.reviewer@brwncald.com'; // external viewer on schedule
export const SECRET = 'test-secret-test-secret-test-secret-123';

export interface TestEnv {
  app: FastifyInstance;
  ctx: AppContext;
  emails: ConsoleEmailSender;
  as: (email: string | null) => Client;
  close: () => Promise<void>;
  scheduleId: string;
  trackerId: string;
  workspaceId: string;
}

export interface Client {
  get: (url: string) => Promise<Res>;
  post: (url: string, payload?: unknown, headers?: Record<string, string>) => Promise<Res>;
  patch: (url: string, payload?: unknown) => Promise<Res>;
  del: (url: string) => Promise<Res>;
}
export interface Res {
  statusCode: number;
  body: string;
  rawPayload: Buffer;
  headers: Record<string, unknown>;
  json<T = any>(): T;
}

export async function setup(options?: BuildOptions, extraEnv: Record<string, string> = {}): Promise<TestEnv> {
  const dir = fileURLToPath(new URL(`../../.test-data/${randomUUID()}/`, import.meta.url));
  await mkdir(dir, { recursive: true });
  const cfg = loadConfig({
    ...extraEnv,
    AUTH_MODE: 'dev',
    INTERNAL_DOMAINS: 'hdrinc.com',
    SEED_ON_EMPTY: 'true',
    STORAGE_LOCAL_DIR: dir,
    UPDATE_REQUEST_SECRET: SECRET,
    PUBLIC_BASE_URL: 'http://gridworks.test',
    WEB_DIST_DIR: dir,
  });
  const ctx = await createContext(cfg, () => {});
  const app = await buildApp(ctx, options);
  const as = (email: string | null): Client => {
    const headers = (extra: Record<string, string> = {}) => (email ? { 'x-dev-user': email, ...extra } : extra);
    return {
      get: (url) => app.inject({ method: 'GET', url, headers: headers() }) as Promise<Res>,
      post: (url, payload, extra) => app.inject({ method: 'POST', url, headers: headers(extra), payload: payload as never }) as Promise<Res>,
      patch: (url, payload) => app.inject({ method: 'PATCH', url, headers: headers(), payload: payload as never }) as Promise<Res>,
      del: (url) => app.inject({ method: 'DELETE', url, headers: headers() }) as Promise<Res>,
    };
  };
  const ws = (await as(JON).get('/api/workspaces')).json<{ id: string; sheets: { id: string; name: string }[] }[]>();
  const demo = ws[0];
  return {
    app,
    ctx,
    emails: ctx.email as ConsoleEmailSender,
    as,
    workspaceId: demo.id,
    scheduleId: demo.sheets.find((s) => s.name === 'DEC Project Schedule')!.id,
    trackerId: demo.sheets.find((s) => s.name === 'RFI & Issue Tracker')!.id,
    close: async () => {
      ctx.webhooks.close();
      await app.close();
      await ctx.db.close();
      await rm(dir, { recursive: true, force: true });
    },
  };
}

export const col = (p: { columns: Column[] }, name: string) => {
  const c = p.columns.find((x) => x.name === name);
  if (!c) throw new Error(`no column ${name}`);
  return c.id;
};
export const rowNamed = (p: SheetPayload, name: string): Row => {
  const primary = p.columns.find((c) => c.isPrimary)!.id;
  const r = p.rows.find((x) => x.values[primary] === name);
  if (!r) throw new Error(`no row ${name}`);
  return r;
};
export const outline = (p: { rows: Row[] }, primaryId: string) => p.rows.map((r) => `${'.'.repeat(r.depth)}${r.values[primaryId] ?? ''}`);
