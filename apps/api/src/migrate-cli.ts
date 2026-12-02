import { loadConfig, loadDotEnv } from './config.js';
import { createDb } from './db/index.js';
import { migrate } from './db/migrate.js';

loadDotEnv();
const cfg = loadConfig();
const db = await createDb({ databaseUrl: cfg.databaseUrl, pgliteDataDir: cfg.pgliteDataDir, ssl: cfg.databaseSsl });
const ran = await migrate(db, undefined, console.log);
console.log(ran.length ? `Applied ${ran.length} migration(s).` : 'Database is up to date.');
await db.close();
