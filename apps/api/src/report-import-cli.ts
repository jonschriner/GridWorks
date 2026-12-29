import { loadConfig, loadDotEnv } from './config.js';
import { createDb } from './db/index.js';
import { migrate } from './db/migrate.js';
import { importReports } from './services/reportImport.js';

loadDotEnv();
const cfg = loadConfig();
if (!cfg.databaseUrl && !cfg.pgliteDataDir) throw new Error('Set DATABASE_URL or PGLITE_DATA_DIR to the imported database.');
const db = await createDb({ databaseUrl: cfg.databaseUrl, pgliteDataDir: cfg.pgliteDataDir, ssl: cfg.databaseSsl });
const dryRun = process.argv.includes('--dry-run');
const artifactArg = process.argv.find((arg) => arg.startsWith('--artifact='));
try {
  if (!dryRun) await migrate(db);
  const summary = await importReports(db, { dryRun, artifactId: artifactArg?.slice('--artifact='.length) });
  console.log(JSON.stringify({ dryRun, ...summary }));
} catch (error) {
  console.error('Report import failed:', error);
  process.exitCode = 1;
} finally {
  await db.close();
}
