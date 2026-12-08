import { buildApp } from './app.js';
import { createContext } from './bootstrap.js';
import { loadConfig, loadDotEnv } from './config.js';
import { startApprovalReminderJob } from './services/approvals.js';
import { startAutomationScheduler } from './services/automation/scheduler.js';
import { startRetentionJob } from './services/retention.js';
import { startTrashJob } from './services/trash.js';

loadDotEnv();
const cfg = loadConfig();
const ctx = await createContext(cfg);
const app = await buildApp(ctx, { logger: { level: cfg.logLevel } });
const stopScheduler = startAutomationScheduler(ctx.automations, cfg.automations.tickSeconds);
const stopRetention = startRetentionJob(ctx.db, (m, e) => app.log.error({ err: e }, m));
const stopTrash = startTrashJob({ db: ctx.db, storage: ctx.storage, retentionDays: cfg.trashRetentionDays }, (m, e) => app.log.error({ err: e }, m));
const stopApprovalReminders = startApprovalReminderJob({ db: ctx.db, cfg, email: ctx.email, notifier: ctx.notifications }, (m, e) => app.log.error({ err: e }, m));

const close = async () => {
  stopScheduler();
  stopRetention();
  stopTrash();
  stopApprovalReminders();
  ctx.webhooks.close();
  await app.close();
  await ctx.db.close();
  process.exit(0);
};
process.on('SIGINT', close);
process.on('SIGTERM', close);

await app.listen({ port: cfg.port, host: cfg.host });
app.log.info(
  `GridWorks API on :${cfg.port} (db=${ctx.db.kind}${cfg.databaseUrl ? '' : `:${cfg.pgliteDataDir ?? 'memory'}`}, auth=${cfg.authMode}, storage=${ctx.storage.driver}, email=${ctx.email.driver})`,
);
