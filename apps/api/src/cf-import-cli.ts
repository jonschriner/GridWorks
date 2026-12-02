import { loadConfig, loadDotEnv } from './config.js';
import { createDb } from './db/index.js';
import { migrate } from './db/migrate.js';
import { importFormatting } from './services/cfImport.js';

/**
 * Convert staged Smartsheet formatting (import_artifacts) into native rules and cell formats.
 *   node dist/cf-import-cli.js [--sheet <id>] [--dry-run] [--details]
 * The report lists rule indexes and failure codes only; --details adds the converter's messages,
 * which can contain column names and values.
 */
loadDotEnv();
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const sheetIdx = args.indexOf('--sheet');
const sheetId = sheetIdx >= 0 ? args[sheetIdx + 1] : undefined;
if (sheetIdx >= 0 && !sheetId) {
  console.error('--sheet needs a sheet id');
  process.exit(2);
}

const cfg = loadConfig();
const db = await createDb({ databaseUrl: cfg.databaseUrl, pgliteDataDir: cfg.pgliteDataDir, ssl: cfg.databaseSsl });
await migrate(db, undefined, () => undefined);
const reports = await importFormatting(db, { sheetId, dryRun: flag('--dry-run') });

const byCode: Record<string, number> = {};
let total = 0;
let converted = 0;
let formats = 0;
let formatsSkipped = 0;
for (const r of reports) {
  total += r.rulesTotal;
  converted += r.rulesConverted;
  formats += r.formatsStored;
  formatsSkipped += r.formatsSkipped;
  console.log(`sheet ${r.sheetId}: rules ${r.rulesConverted}/${r.rulesTotal}, cell formats ${r.formatsStored} stored, ${r.formatsSkipped} skipped`);
  for (const f of r.failures) {
    byCode[f.code] = (byCode[f.code] ?? 0) + 1;
    console.log(`  rule #${f.index + 1} not converted: ${f.code}${flag('--details') ? ` - ${f.message}` : ''}`);
  }
}
console.log(`${flag('--dry-run') ? '[dry run] ' : ''}${reports.length} sheet(s); rules converted ${converted}/${total}; cell formats ${formats} stored, ${formatsSkipped} skipped.`);
if (Object.keys(byCode).length) console.log('Not converted by reason:', byCode);
await db.close();
