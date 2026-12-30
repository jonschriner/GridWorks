import { randomUUID } from 'node:crypto';
import type { Db } from './db/index.js';
import { bool, iso, toJson } from './db/index.js';
import { loadColumns } from './services/sheetData.js';
import { insertRule } from './services/automation/store.js';
import { capturedWorkflows, convertWorkflow, findRoutingGroups, summarize, type ConvertedWorkflow, type ImportSummary, type RoutingGroup } from './automation-import.js';

export interface ImportOptions {
  /** Only this GridWorks sheet. */
  sheetId?: string;
  /** Rule owner; defaults to each sheet's creator. */
  owner?: string;
  dryRun?: boolean;
  /** Refresh existing rules that are still disabled and have never been edited. */
  update?: boolean;
}

export interface SheetImportReport {
  sheetId: string;
  sheetName: string;
  summary: ImportSummary;
  rules: (Omit<ConvertedWorkflow, 'definition' | 'signature' | 'slots'> & { created: boolean; updated?: boolean; skippedReason?: string })[];
  routingGroups: RoutingGroup[];
}

export interface ImportReport {
  available: boolean;
  summary: ImportSummary;
  created: number;
  sheets: SheetImportReport[];
}

const emptySummary = (): ImportSummary => ({ total: 0, converted: 0, partial: 0, unconvertible: 0 });

/** Convert the 'workflows' import artifacts into disabled automation rules. Never drops a workflow silently: every one appears in the report. */
export async function importWorkflowArtifacts(db: Db, opts: ImportOptions = {}): Promise<ImportReport> {
  // import_artifacts is created by the importer's generated SQL, not by a migration of ours.
  const exists = await db.query<{ t: string | null }>(`SELECT to_regclass('import_artifacts')::text AS t`);
  if (!exists[0]?.t) return { available: false, summary: emptySummary(), created: 0, sheets: [] };

  const artifacts = await db.query<{ sheet_id: string; name: string; payload: unknown; created_by: string }>(
    `SELECT a.sheet_id, a.name, a.payload, s.created_by FROM import_artifacts a JOIN sheets s ON s.id = a.sheet_id
      WHERE a.kind = 'workflows' AND ($1::text IS NULL OR a.sheet_id = $1) ORDER BY a.name, a.id`,
    [opts.sheetId ?? null],
  );
  const sheets: SheetImportReport[] = [];
  const all: ConvertedWorkflow[] = [];
  let created = 0;
  for (const art of artifacts) {
    const payload = typeof art.payload === 'string' ? (JSON.parse(art.payload) as unknown) : art.payload;
    const columns = await loadColumns(db, art.sheet_id);
    const existing = new Map((await db.query<{ id: string; name: string; enabled: unknown; created_at: unknown; updated_at: unknown }>('SELECT id, name, enabled, created_at, updated_at FROM automation_rules WHERE sheet_id = $1', [art.sheet_id])).map((r) => [r.name, r]));
    const converted = capturedWorkflows(payload).map((w) => convertWorkflow(w, columns));
    const taken = new Map<string, number>();
    const rules: SheetImportReport['rules'] = [];
    for (const r of converted) {
      const { definition, signature: _signature, slots: _slots, ...rest } = r;
      // Duplicate names within one sheet get a stable suffix so a re-run recognises its own rules.
      const seen = (taken.get(r.name) ?? 0) + 1;
      taken.set(r.name, seen);
      const name = seen === 1 ? r.name : `${r.name} (${seen})`;
      if (!definition) {
        rules.push({ ...rest, name, created: false, skippedReason: 'Unconvertible; see dropped.' });
      } else if (existing.has(name)) {
        const old = existing.get(name)!;
        const untouched = !bool(old.enabled) && iso(old.created_at) === iso(old.updated_at);
        if (opts.update && untouched) {
          if (!opts.dryRun) await db.query('UPDATE automation_rules SET definition = $2::jsonb, updated_at = created_at WHERE id = $1', [old.id, toJson(definition)]);
          rules.push({ ...rest, name, created: false, updated: !opts.dryRun });
        } else rules.push({ ...rest, name, created: false, skippedReason: opts.update ? 'Already edited or enabled; left alone.' : 'A rule with this name already exists on the sheet.' });
      } else {
        if (!opts.dryRun) await insertRule(db, { sheetId: art.sheet_id, name, enabled: false, definition, owner: opts.owner ?? art.created_by }, new Date().toISOString());
        created++;
        rules.push({ ...rest, name, created: !opts.dryRun });
      }
    }
    all.push(...converted);
    sheets.push({ sheetId: art.sheet_id, sheetName: art.name, summary: summarize(converted), rules, routingGroups: findRoutingGroups(converted) });
  }
  return { available: true, summary: summarize(all), created, sheets };
}
