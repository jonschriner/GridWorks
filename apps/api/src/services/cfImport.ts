import { createHash } from 'node:crypto';
import { convertSmartsheetArtifact, decodeCellFormat, type CellStyle, type ConvertFailureCode } from '@gridworks/shared';
import { toJson, type Db, type Queryable } from '../db/index.js';
import { insertRule, loadCfRules } from './formatting.js';
import { loadColumns } from './sheetData.js';

/** Namespace used by scripts/gridworks_import.py to derive stable ids from Smartsheet ids. */
const FORMAT_BATCH = 2000;

const IMPORT_NS = '6f1d2c1e-5b1a-4c55-9a53-0d6a6e0c9a11';

export function uuid5(name: string, namespace = IMPORT_NS): string {
  const hash = createHash('sha1').update(Buffer.from(namespace.replace(/-/g, ''), 'hex')).update(name).digest();
  hash[6] = (hash[6] & 0x0f) | 0x50;
  hash[8] = (hash[8] & 0x3f) | 0x80;
  const h = hash.subarray(0, 16).toString('hex');
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20)}`;
}

export interface SheetImportReport {
  sheetId: string;
  rulesTotal: number;
  rulesConverted: number;
  /** Source rule index (0-based, as listed in Smartsheet) with the reason it could not be converted. */
  failures: { index: number; code: ConvertFailureCode; message: string }[];
  formatsTotal: number;
  formatsStored: number;
  formatsSkipped: number;
}

interface ArtifactRow {
  id: string;
  kind: string;
  source_id: string;
  sheet_id: string;
  payload: unknown;
}

/**
 * Convert staged import_artifacts (conditional_formatting, cell_formats) into sheet_cf_rules and
 * sheet_cell_formats. Idempotent: previously imported rules/formats of a sheet are replaced; rules
 * created in the app are kept and ranked above the imported ones; formats are upserted.
 */
export async function importFormatting(db: Db, opts: { sheetId?: string; dryRun?: boolean } = {}): Promise<SheetImportReport[]> {
  const artifacts = await db.query<ArtifactRow>(
    `SELECT id, kind, source_id, sheet_id, payload FROM import_artifacts
      WHERE kind IN ('conditional_formatting', 'cell_formats') AND sheet_id IS NOT NULL ${opts.sheetId ? 'AND sheet_id = $1' : ''}
      ORDER BY sheet_id, kind, id`,
    opts.sheetId ? [opts.sheetId] : [],
  );
  const bySheet = new Map<string, ArtifactRow[]>();
  for (const a of artifacts) bySheet.set(a.sheet_id, [...(bySheet.get(a.sheet_id) ?? []), a]);

  const reports: SheetImportReport[] = [];
  for (const [sheetId, rows] of bySheet) {
    reports.push(await db.tx((q) => importSheet(q, sheetId, rows, opts.dryRun === true)));
  }
  return reports;
}

const asObject = (v: unknown): Record<string, unknown> => {
  const parsed = typeof v === 'string' ? (JSON.parse(v) as unknown) : v;
  return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
};

async function importSheet(q: Queryable, sheetId: string, artifacts: ArtifactRow[], dryRun: boolean): Promise<SheetImportReport> {
  const columns = await loadColumns(q, sheetId);
  const report: SheetImportReport = { sheetId, rulesTotal: 0, rulesConverted: 0, failures: [], formatsTotal: 0, formatsStored: 0, formatsSkipped: 0 };
  const now = new Date().toISOString();

  const staged: { index: number; rule: ReturnType<typeof convertSmartsheetArtifact>['converted'][number]['rule'] }[] = [];
  const formats = new Map<string, { rowId: string; columnId: string; style: CellStyle }>();
  const rowIds = new Set((await q.query<{ id: string }>('SELECT id FROM sheet_rows WHERE sheet_id = $1', [sheetId])).map((r) => r.id));
  const columnIds = new Set(columns.map((c) => c.id));

  for (const a of artifacts) {
    if (a.kind === 'conditional_formatting') {
      const res = convertSmartsheetArtifact(asObject(a.payload), columns);
      const offset = report.rulesTotal;
      report.rulesTotal += res.total;
      report.rulesConverted += res.converted.length;
      for (const c of res.converted) staged.push({ index: offset + c.index, rule: c.rule });
      for (const f of res.failures) report.failures.push({ ...f, index: offset + f.index });
    } else {
      const p = asObject(a.payload);
      const palette = Array.isArray(p.palette) ? (p.palette as unknown[]) : [];
      const decoded = palette.map((d) => (typeof d === 'string' ? decodeCellFormat(d) : null));
      for (const [srcRow, cols] of Object.entries(asObject(p.cells))) {
        for (const [srcCol, idx] of Object.entries(asObject(cols))) {
          report.formatsTotal++;
          const style = typeof idx === 'number' ? decoded[idx] : null;
          const rowId = uuid5(`row:${a.source_id}:${srcRow}`);
          const columnId = uuid5(`column:${a.source_id}:${srcCol}`);
          if (!style) report.formatsSkipped++; // default look: nothing to store
          else if (!rowIds.has(rowId) || !columnIds.has(columnId)) report.formatsSkipped++;
          else formats.set(`${rowId}:${columnId}`, { rowId, columnId, style });
        }
      }
    }
  }
  report.formatsStored = formats.size;
  if (dryRun) return report;

  const hasRules = artifacts.some((a) => a.kind === 'conditional_formatting');
  if (hasRules) {
    await q.query("DELETE FROM sheet_cf_rules WHERE sheet_id = $1 AND source = 'smartsheet-import'", [sheetId]);
    const base = (await loadCfRules(q, sheetId)).reduce((m, r) => Math.max(m, r.position), 0);
    for (const s of staged.sort((x, y) => x.index - y.index)) {
      await insertRule(q, sheetId, s.rule, base + (s.index + 1) * 1024, 'import', 'smartsheet-import');
    }
  }
  if (artifacts.some((a) => a.kind === 'cell_formats')) {
    const all = [...formats.values()];
    for (let i = 0; i < all.length; i += FORMAT_BATCH) {
      await q.query(
        `INSERT INTO sheet_cell_formats (sheet_id, row_id, column_id, format, updated_by, updated_at)
         SELECT $1::text, f->>'rowId', f->>'columnId', f->'style', 'import', $3::timestamptz FROM jsonb_array_elements($2::jsonb) AS f
         ON CONFLICT (row_id, column_id) DO UPDATE SET format = EXCLUDED.format, updated_by = EXCLUDED.updated_by, updated_at = EXCLUDED.updated_at`,
        [sheetId, toJson(all.slice(i, i + FORMAT_BATCH)), now],
      );
    }
  }  return report;
}
