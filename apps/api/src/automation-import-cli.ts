import { writeFile } from 'node:fs/promises';
import { loadConfig, loadDotEnv } from './config.js';
import { createDb } from './db/index.js';
import { migrate } from './db/migrate.js';
import { importWorkflowArtifacts } from './automation-import-run.js';

const USAGE = 'Usage: automation-import-cli [--sheet <sheetId>] [--owner <email>] [--dry-run] [--update] [--report <file.json>]';

function parseArgs(argv: string[]) {
  const out: { sheet?: string; owner?: string; dryRun: boolean; update: boolean; report?: string } = { dryRun: false, update: false };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--dry-run') out.dryRun = true;
    else if (a === '--update') out.update = true;
    else if (a === '--sheet' || a === '--owner' || a === '--report') {
      const v = argv[++i];
      if (!v) throw new Error(`${a} needs a value. ${USAGE}`);
      if (a === '--sheet') out.sheet = v;
      else if (a === '--owner') out.owner = v.toLowerCase();
      else out.report = v;
    } else throw new Error(`Unknown argument ${a}. ${USAGE}`);
  }
  return out;
}

loadDotEnv();
const args = parseArgs(process.argv.slice(2));
const cfg = loadConfig();
const db = await createDb({ databaseUrl: cfg.databaseUrl, pgliteDataDir: cfg.pgliteDataDir, ssl: cfg.databaseSsl });
try {
  await migrate(db, undefined, () => undefined);
  const report = await importWorkflowArtifacts(db, { sheetId: args.sheet, owner: args.owner, dryRun: args.dryRun, update: args.update });
  if (!report.available) {
    console.log('No import_artifacts table found: run the importer SQL (import_out/*/002_artifacts.sql) first. Nothing to do.');
  } else {
    const s = report.summary;
    console.log(`${args.dryRun ? '[dry run] ' : ''}Workflows: ${s.total} found across ${report.sheets.length} sheet(s).`);
    console.log(`  converted (complete, needs review only): ${s.converted}`);
    console.log(`  partial (rule created disabled; parameters or parts missing): ${s.partial}`);
    console.log(`  unconvertible (no rule created): ${s.unconvertible}`);
    console.log(`  rules ${args.dryRun ? 'that would be ' : ''}created (all disabled): ${report.created}`);
    const groups = report.sheets.flatMap((x) => x.routingGroups);
    if (groups.length) console.log(`Routing-table candidates: ${groups.length} group(s) of near-identical rules (largest: ${Math.max(...groups.map((g) => g.rules.length))}). See the report.`);
    if (args.report) {
      await writeFile(args.report, JSON.stringify(report, null, 2), 'utf8');
      console.log(`Full report written to ${args.report} (contains sheet and rule names: keep it out of version control).`);
    } else if (s.partial + s.unconvertible > 0) {
      console.log('Re-run with --report <file.json> for the per-rule details (what was dropped and what must be filled in).');
    }
  }
} finally {
  await db.close();
}
