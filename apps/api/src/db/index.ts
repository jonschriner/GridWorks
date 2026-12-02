import { AsyncLocalStorage } from 'node:async_hooks';

/** A write the application performed (mirrors audit entries plus comments etc.). Fired before the surrounding transaction commits. */
export interface MutationEvent {
  sheetId: string;
  rowId?: string | null;
  columnId?: string | null;
  action: string;
  userEmail: string;
  via?: string;
  /** Browser tab that made the request (x-gw-client), so that tab can ignore the echo of its own write. */
  origin?: string;
  oldValue?: unknown;
  newValue?: unknown;
}

/** The calling client's id for the duration of a request. */
export const requestOrigin = new AsyncLocalStorage<string | undefined>();

/** Per-database fan-out of writes; real-time push and notifications subscribe to it. */
export class MutationBus {
  private readonly listeners = new Set<(events: MutationEvent[]) => void>();
  subscribe(fn: (events: MutationEvent[]) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
  emit(events: MutationEvent[]): void {
    if (!events.length) return;
    const origin = requestOrigin.getStore();
    if (origin) events = events.map((e) => (e.origin || (e.via && e.via !== 'app' && e.via !== 'schedule') ? e : { ...e, origin }));
    for (const fn of this.listeners) {
      try {
        fn(events);
      } catch {
        // a faulty subscriber must never break a write
      }
    }
  }
}

export interface Queryable {
  query<T = Record<string, unknown>>(sql: string, params?: unknown[]): Promise<T[]>;
  exec(sql: string): Promise<void>;
  readonly mutations?: MutationBus;
}

export interface Db extends Queryable {
  readonly kind: 'pglite' | 'postgres';
  tx<T>(fn: (q: Queryable) => Promise<T>): Promise<T>;
  close(): Promise<void>;
}

export interface DbOptions {
  databaseUrl?: string;
  /** Directory for PGlite persistence; undefined/"memory://" = in-memory. */
  pgliteDataDir?: string;
  ssl?: boolean;
}

export async function createDb(opts: DbOptions): Promise<Db> {
  return opts.databaseUrl ? createPostgres(opts.databaseUrl, opts.ssl ?? false) : createPglite(opts.pgliteDataDir);
}

async function createPglite(dataDir?: string): Promise<Db> {
  const { PGlite } = await import('@electric-sql/pglite');
  const pg = dataDir && dataDir !== 'memory://' ? new PGlite(dataDir) : new PGlite();
  await pg.waitReady;
  const mutations = new MutationBus();
  const wrap = (q: { query: (s: string, p?: unknown[]) => Promise<{ rows: unknown[] }>; exec: (s: string) => Promise<unknown> }): Queryable => ({
    mutations,
    async query<T>(sql: string, params: unknown[] = []) {
      return (await q.query(sql, params)).rows as T[];
    },
    async exec(sql: string) {
      await q.exec(sql);
    },
  });
  const base = wrap(pg);
  return {
    kind: 'pglite',
    ...base,
    tx: (fn) => pg.transaction((t) => fn(wrap(t))),
    close: () => pg.close(),
  };
}

async function createPostgres(connectionString: string, ssl: boolean): Promise<Db> {
  // Loaded lazily so PGlite-only environments never need the native driver.
  type PoolCtor = new (cfg: object) => {
    query: (s: string, p?: unknown[]) => Promise<{ rows: unknown[] }>;
    connect: () => Promise<{ query: (s: string, p?: unknown[]) => Promise<{ rows: unknown[] }>; release: () => void }>;
    end: () => Promise<void>;
  };
  const mod = (await import('pg')) as unknown as { Pool?: PoolCtor; default?: { Pool: PoolCtor } };
  const pgMod = { Pool: (mod.default?.Pool ?? mod.Pool) as PoolCtor };
  const pool = new pgMod.Pool({ connectionString, ssl: ssl ? { rejectUnauthorized: true } : undefined, max: 10 });
  const mutations = new MutationBus();
  const wrap = (c: { query: (s: string, p?: unknown[]) => Promise<{ rows: unknown[] }> }): Queryable => ({
    mutations,
    async query<T>(sql: string, params: unknown[] = []) {
      return (await c.query(sql, params)).rows as T[];
    },
    async exec(sql: string) {
      await c.query(sql);
    },
  });
  return {
    kind: 'postgres',
    ...wrap(pool),
    async tx(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(wrap(client));
        await client.query('COMMIT');
        return result;
      } catch (e) {
        await client.query('ROLLBACK').catch(() => undefined);
        throw e;
      } finally {
        client.release();
      }
    },
    close: () => pool.end(),
  };
}

/* ---------- value normalisation (pg, PGlite and drivers differ slightly) ---------- */

export function json<T>(v: unknown, fallback: T): T {
  if (v === null || v === undefined) return fallback;
  if (typeof v === 'string') {
    try {
      return JSON.parse(v) as T;
    } catch {
      return fallback;
    }
  }
  return v as T;
}

/**
 * Decode a JSONB scalar that was selected as `column::text` (always JSON text on every driver),
 * so a stored JSON string like "123" is not confused with the number 123.
 */
export function jsonValue(v: unknown): unknown {
  if (v === null || v === undefined) return null;
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

export function iso(v: unknown): string {
  if (v === null || v === undefined) return '';
  if (v instanceof Date) return v.toISOString();
  const s = String(v);
  const d = new Date(s.includes('T') || s.endsWith('Z') ? s : s.replace(' ', 'T') + 'Z');
  return Number.isNaN(d.getTime()) ? s : d.toISOString();
}

export function isoOrNull(v: unknown): string | null {
  return v === null || v === undefined ? null : iso(v);
}

export function bool(v: unknown): boolean {
  return v === true || v === 1 || v === '1' || v === 't' || v === 'true';
}

export function num(v: unknown): number {
  return typeof v === 'bigint' ? Number(v) : Number(v ?? 0);
}

export const toJson = (v: unknown) => JSON.stringify(v ?? null);
