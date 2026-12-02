import { loadConfig, loadDotEnv } from './config.js';
import { createDb } from './db/index.js';
import { migrate } from './db/migrate.js';
import { isEmpty, seedDemo } from './seed.js';

loadDotEnv();
const cfg = loadConfig();
const db = await createDb({ databaseUrl: cfg.databaseUrl, pgliteDataDir: cfg.pgliteDataDir, ssl: cfg.databaseSsl });
await migrate(db, undefined, console.log);
if (!(await isEmpty(db)) && !process.argv.includes('--force')) {
  console.log('Database already has data; pass --force to seed anyway.');
} else {
  const ids = await seedDemo(db);
  console.log('Seeded demo data:', ids);
}
await db.close();
