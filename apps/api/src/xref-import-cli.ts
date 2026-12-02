import { writeFileSync } from 'node:fs';
import { loadConfig, loadDotEnv } from './config.js';
import { createDb } from './db/index.js';
import { migrate } from './db/migrate.js';
import { importXRefs } from './services/xrefImport.js';

/**
 * Turn the Smartsheet cross-sheet formulas that were imported as plain values into real formulas.
 *   node dist/xref-import-cli.js --export-dir <sample_export/workspaceId> [--dry-run] [--borrow-references] [--sheet <smartsheetId>]... [--report file.json] [--details]
 * --borrow-references: when a sheet copy lost its reference definitions, reuse same-named ones from other exported sheets.
 * Run it after the SQL produced by scripts/gridworks_import.py has been loaded. Console output lists
 * counts and reasons only; --details and the --report file also include sheet and column names and
 * formulas, so keep the report out of version control.
 */
loadDotEnv();
const args = process.argv.slice(2);
const flag = (name: string) => args.includes(name);
const values = (name: string) => args.flatMap((a, i) => (a === name && args[i + 1] ? [args[i + 1]] : []));
const exportDir = values('--export-dir')[0];
if (!exportDir) {
  console.error('Usage: xref-import-cli --export-dir <dir containing sheets/*.json> [--dry-run] [--sheet <id>]... [--report file.json] [--details]');
  process.exit(2);
}

const cfg = loadConfig();
const db = await createDb({ databaseUrl: cfg.databaseUrl, pgliteDataDir: cfg.pgliteDataDir, ssl: cfg.databaseSsl });
await migrate(db, undefined, () => undefined);
const report = await importXRefs(db, { exportDir, dryRun: flag('--dry-run'), sheetIds: values('--sheet').length ? values('--sheet') : undefined, borrowReferences: flag('--borrow-references') });

const t = report.totals;
console.log(`${report.dryRun ? '[dry run, nothing saved] ' : ''}${report.sheetsInDatabase} of ${report.sheetsInExport} exported sheet(s) found in the database.`);
console.log(`References: ${t.referencesCreated} created/updated, ${t.referencesUnresolved} unresolved.`);
console.log(`Column formulas: ${t.columnsConverted} converted, ${t.columnsUnconvertible} not convertible. Cell formulas: ${t.cellsConverted} converted, ${t.cellsUnconvertible} not convertible.`);
console.log(`Evaluation of converted formulas: ${report.evaluation.cells} cells, ${report.evaluation.errors} errors`, report.evaluation.errors ? report.evaluation.byCode : '');
if (Object.keys(report.reasons).length) console.log('Not converted by reason:', report.reasons);
if (flag('--details')) {
  for (const r of report.references.filter((x) => x.status === 'unresolved')) console.log(`  reference "${r.name}" on "${r.sheet}": ${r.reason}`);
  for (const c of report.conversions.filter((x) => x.status === 'unconvertible')) console.log(`  ${c.target} "${c.column}" on "${c.sheet}" (${c.count || 1}): ${c.reason}`);
}
const reportPath = values('--report')[0];
if (reportPath) {
  writeFileSync(reportPath, JSON.stringify(report, null, 2));
  console.log(`Full report (contains sheet names and formulas) written to ${reportPath}`);
}
await db.close();
