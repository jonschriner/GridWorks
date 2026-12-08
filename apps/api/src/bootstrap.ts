import { mkdir } from 'node:fs/promises';
import type { Config } from './config.js';
import type { AppContext } from './context.js';
import { createAuthenticator } from './auth/index.js';
import { createDb } from './db/index.js';
import { migrate } from './db/migrate.js';
import { createEmailSender } from './email/index.js';
import { createStorage } from './storage/index.js';
import { AutomationEngine } from './services/automation/engine.js';
import { NotificationService } from './services/notifications.js';
import { RealtimeHub } from './services/realtime.js';
import { WebhookService } from './services/webhooks.js';
import { isEmpty, seedDemo } from './seed.js';

/** Create DB + drivers, run migrations, and seed demo data when configured and empty. */
export async function createContext(cfg: Config, log: (m: string) => void = console.log): Promise<AppContext> {
  if (!cfg.databaseUrl && cfg.pgliteDataDir && cfg.pgliteDataDir !== 'memory://') {
    await mkdir(cfg.pgliteDataDir, { recursive: true });
  }
  const db = await createDb({ databaseUrl: cfg.databaseUrl, pgliteDataDir: cfg.pgliteDataDir, ssl: cfg.databaseSsl });
  await migrate(db, undefined, log);
  if (cfg.seedOnEmpty && (await isEmpty(db))) {
    await seedDemo(db);
    log('seeded demo data');
  }
  const email = createEmailSender(cfg.email, log);
  const realtime = new RealtimeHub();
  if (db.mutations) realtime.attach(db.mutations);
  const notifications = new NotificationService({ db, email, cfg, hub: realtime, log: (m, e) => log(`${m}: ${e instanceof Error ? e.message : String(e)}`) });
  if (db.mutations) notifications.attach(db.mutations);
  const webhooks = new WebhookService({ db, cfg, log: (m, e) => log(`${m}: ${e instanceof Error ? e.message : String(e)}`) });
  if (db.mutations) webhooks.attach(db.mutations);
  return {
    cfg,
    db,
    storage: createStorage(cfg.storage),
    email,
    auth: createAuthenticator(cfg, db),
    automations: new AutomationEngine({ db, email, cfg, notifier: notifications, log: (m, e) => log(`${m}: ${e instanceof Error ? e.message : String(e)}`) }),
    realtime,
    notifications,
    webhooks,
  };
}
