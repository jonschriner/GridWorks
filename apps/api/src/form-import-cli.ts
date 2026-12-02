import { createHash, randomUUID } from 'node:crypto';
import { loadConfig, loadDotEnv } from './config.js';
import { createDb, type Db } from './db/index.js';
import { migrate } from './db/migrate.js';
import { convertCapturedForms, emptyCounts, importerColumnId, type ConversionCounts } from './services/formImport.js';
import { loadColumns } from './services/sheetData.js';

async function contactResolver(db: Db) {
  const byName = new Map<string, Set<string>>();
  for (const u of await db.query<{ email: string; display_name: string | null }>('SELECT email, display_name FROM users')) {
    const name = u.display_name?.trim().replace(/\s+/g, ' ').toLowerCase();
    if (name) byName.set(name, (byName.get(name) ?? new Set()).add(u.email));
  }
  return (name: string) => {
    const emails = byName.get(name.trim().replace(/\s+/g, ' ').toLowerCase());
    return emails?.size === 1 ? [...emails][0] : undefined;
  };
}

async function run(db: Db, dryRun: boolean) {
  const counts = emptyCounts();
  let artifacts = 0;
  let inserted = 0;
  let duplicateRuleCaptures = 0;
  const ruleFailures: Record<string, number> = {};
  const [table] = await db.query<{ exists: boolean }>("SELECT to_regclass('import_artifacts') IS NOT NULL AS exists");
  if (table.exists) {
    const contactEmail = await contactResolver(db);
    const rows = await db.query<{ id: string; source_id: string; sheet_id: string | null; payload: unknown }>("SELECT id, source_id, sheet_id, payload FROM import_artifacts WHERE kind = 'forms' ORDER BY id");
    artifacts = rows.length;
    for (const a of rows) {
      const options = { contactEmail, columnId: (column: string) => importerColumnId(a.source_id, column) };
      const { forms, counts: result, ruleFailures: failures, duplicateRuleCaptures: duplicates } = convertCapturedForms(a.payload, a.sheet_id ? await loadColumns(db, a.sheet_id) : [], options);
      for (const key of Object.keys(counts) as (keyof ConversionCounts)[]) counts[key] += result[key];
      duplicateRuleCaptures += duplicates;
      for (const [reason, count] of Object.entries(failures)) ruleFailures[reason] = (ruleFailures[reason] ?? 0) + count;
      if (!a.sheet_id) {
        counts.formsConverted -= forms.length;
        counts.formsUnconvertible += forms.length;
        counts.formsWithGaps -= result.formsWithGaps;
        continue;
      }
      if (!dryRun) for (const { key, draft } of forms) {
        const id = createHash('sha256').update(JSON.stringify([a.id, key])).digest('hex');
        const rows = await db.query('INSERT INTO forms (id,sheet_id,slug,name,definition,settings,active) VALUES ($1,$2,$3,$4,$5::jsonb,$6::jsonb,FALSE) ON CONFLICT (id) DO NOTHING RETURNING id',
          [id, a.sheet_id, randomUUID(), draft.name, JSON.stringify(draft.definition), JSON.stringify(draft.settings)]);
        inserted += rows.length;
      }
    }
  }
  console.log(JSON.stringify({ artifacts, ...counts, duplicateRuleCaptures, ruleFailures, inserted }));
}

loadDotEnv();
const cfg = loadConfig();
const dryRun = process.argv.includes('--dry-run');
if (!cfg.databaseUrl && !cfg.pgliteDataDir) throw new Error('Set DATABASE_URL or PGLITE_DATA_DIR to the imported database.');
const db = await createDb({ databaseUrl: cfg.databaseUrl, pgliteDataDir: cfg.pgliteDataDir, ssl: cfg.databaseSsl });
try {
  if (!dryRun) await migrate(db);
  await run(db, dryRun);
} catch {
  console.error('Form import failed. Check migrations and the import_artifacts schema.');
  process.exitCode = 1;
} finally { await db.close(); }
