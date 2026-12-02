import type { Db } from '../db/index.js';
import { purgeAudit } from './auditQuery.js';
import { getPolicies, writeOrgAudit } from './orgSettings.js';

/** Apply the audit retention policy once. Returns what was deleted (zeros when no policy is set). */
export async function runAuditRetention(db: Db): Promise<{ data: number; admin: number }> {
  const days = (await getPolicies(db)).auditRetentionDays;
  if (days === null) return { data: 0, admin: 0 };
  const cutoff = new Date(Date.now() - days * 86_400_000).toISOString();
  const r = await purgeAudit(db, cutoff, false);
  if (r.data + r.admin > 0) await writeOrgAudit(db, { actor: 'system', action: 'audit.purge', details: { olderThan: cutoff, retentionDays: days, ...r } });
  return r;
}

/** Runs the retention policy shortly after start and then daily. Returns a stop function. */
export function startRetentionJob(db: Db, log: (msg: string, err?: unknown) => void): () => void {
  const run = () => runAuditRetention(db).catch((e) => log('audit retention failed', e));
  const first = setTimeout(run, 60_000);
  const timer = setInterval(run, 86_400_000);
  first.unref();
  timer.unref();
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
