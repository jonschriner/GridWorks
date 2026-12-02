import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { isErrorValue, orderTree, validateFormula, type CellValue } from '@gridworks/shared';
import { json, toJson, type Db, type Queryable } from '../db/index.js';
import { uuid5 } from './cfImport.js';
import { loadColumns, loadRawRows } from './sheetData.js';
import { computeWithXRefs, createXRef, loadXRefs } from './xrefs.js';

/** Raw Smartsheet sheet JSON (only the fields this step reads). */
interface RawSheet {
  id: number | string;
  name: string;
  columns: { id: number | string; title?: string; type?: string; formula?: string; primary?: boolean }[];
  rows: { id: number | string; cells: { columnId: number | string; formula?: string }[] }[];
  crossSheetReferences?: { id: number | string; name: string; status?: string; sourceSheetId: number | string; startColumnId?: number | string; endColumnId?: number | string; startRowId?: number | string; endRowId?: number | string }[];
}

type RawRef = NonNullable<RawSheet['crossSheetReferences']>[number];

export interface XRefImportOptions {
  /** Folder with a `sheets/<id>.json` per sheet, as written by the Smartsheet export. */
  exportDir: string;
  dryRun?: boolean;
  /** Restrict to these Smartsheet sheet ids. */
  sheetIds?: string[];
  /** Reuse a same-named reference definition from another exported sheet when a sheet lost its own (sheet copies). Off by default: it is a guess. */
  borrowReferences?: boolean;
}

export interface Conversion {
  sheet: string;
  target: 'column' | 'cell';
  column: string;
  /** Rows converted (cells only). */
  count: number;
  status: 'converted' | 'unconvertible' | 'already-formula';
  reason?: string;
  original?: string;
  converted?: string;
}

export interface XRefImportReport {
  dryRun: boolean;
  sheetsInExport: number;
  sheetsInDatabase: number;
  references: { sheet: string; name: string; source: string; status: 'created' | 'updated' | 'unresolved'; reason?: string; note?: string }[];
  conversions: Conversion[];
  /** Results of evaluating every converted formula after conversion. */
  evaluation: { cells: number; errors: number; byCode: Record<string, number> };
  totals: { referencesCreated: number; referencesUnresolved: number; columnsConverted: number; columnsUnconvertible: number; cellsConverted: number; cellsUnconvertible: number };
  reasons: Record<string, number>;
}

const DRY_RUN_ROLLBACK = Symbol('dry-run');

/** Port of gridworks_import.py `bracket_bare_columns`, plus `Name@row` -> `[Name]@row`. */
export function bracketBareColumns(s: string, titles: string[]): string {
  const byLower = new Map(titles.map((t) => [t.toLowerCase(), t]));
  const re = /"(?:[^"]|"")*"|\[[^\]]*\]|\{[^}]*\}|[A-Za-z_][A-Za-z0-9_.]*|[^"[{A-Za-z_]+|[\s\S]/g;
  let out = '';
  let prev = '';
  for (const m of s.matchAll(re)) {
    let tok = m[0];
    const rest = s.slice((m.index ?? 0) + tok.length);
    if (/^[A-Za-z_]/.test(tok) && !['TRUE', 'FALSE'].includes(tok.toUpperCase()) && prev !== '@' && byLower.has(tok.toLowerCase()) && !/^\s*\(/.test(rest)) {
      tok = `[${byLower.get(tok.toLowerCase())}]`;
    }
    out += tok;
    prev = tok.at(-1) ?? '';
  }
  return out;
}

export function translateFormula(formula: string, columnNames: string[], xrefNames: string[]): { formula: string } | { reason: string } {
  const bracketed = bracketBareColumns(formula.replace(/^\s*=/, ''), columnNames);
  const err = validateFormula(bracketed, columnNames, xrefNames);
  if (!err) return { formula: bracketed };
  if (/Unknown cross-sheet reference/.test(err)) return { reason: `unresolved reference: ${err.replace(/^.*reference /, '')}` };
  if (/Unknown function/i.test(err)) return { reason: err };
  return { reason: err };
}

const reasonCode = (reason: string) => reason.replace(/\{[^}]*\}/g, '{…}').replace(/\[[^\]]*\]/g, '[…]').replace(/:.*$/, '').slice(0, 80);

function readSheets(dir: string): Map<string, RawSheet> {
  const out = new Map<string, RawSheet>();
  const folder = join(dir, 'sheets');
  for (const f of readdirSync(folder).filter((x) => x.endsWith('.json'))) {
    try {
      const d = JSON.parse(readFileSync(join(folder, f), 'utf8')) as RawSheet;
      if (d && d.id !== undefined && Array.isArray(d.columns)) out.set(String(d.id), d);
    } catch {
      /* skip unreadable files */
    }
  }
  return out;
}

const colUuid = (sheetId: string, columnId: string | number) => uuid5(`column:${sheetId}:${columnId}`);
const sheetUuid = (sheetId: string | number) => uuid5(`sheet:${sheetId}`);
const rowUuid = (sheetId: string, rowId: string | number) => uuid5(`row:${sheetId}:${rowId}`);

/**
 * Converts the cross-sheet formulas that the Python importer had to store as plain values.
 * Creates `sheet_xrefs` from the export's `crossSheetReferences`, translates column and cell formulas
 * (bare column names, `@row`, ranges, `{references}`), and evaluates the result. Runs in one
 * transaction; with `dryRun` the transaction is rolled back after the report is built.
 */
export async function importXRefs(db: Db, opts: XRefImportOptions): Promise<XRefImportReport> {
  const raw = readSheets(opts.exportDir);
  let report!: XRefImportReport;
  try {
    await db.tx(async (q) => {
      report = await run(q, raw, opts);
      if (opts.dryRun) throw DRY_RUN_ROLLBACK;
    });
  } catch (e) {
    if (e !== DRY_RUN_ROLLBACK) throw e;
  }
  return report;
}

async function run(q: Queryable, raw: Map<string, RawSheet>, opts: XRefImportOptions): Promise<XRefImportReport> {
  const report: XRefImportReport = {
    dryRun: !!opts.dryRun,
    sheetsInExport: raw.size,
    sheetsInDatabase: 0,
    references: [],
    conversions: [],
    evaluation: { cells: 0, errors: 0, byCode: {} },
    totals: { referencesCreated: 0, referencesUnresolved: 0, columnsConverted: 0, columnsUnconvertible: 0, cellsConverted: 0, cellsUnconvertible: 0 },
    reasons: {},
  };
  const why = (r: string) => {
    const k = reasonCode(r);
    report.reasons[k] = (report.reasons[k] ?? 0) + 1;
  };
  const inDb = async (id: string) => (await q.query('SELECT 1 FROM sheets WHERE id = $1', [sheetUuid(id)])).length > 0;
  const dbColumnIds = async (sheetId: string) => new Set((await loadColumns(q, sheetUuid(sheetId))).map((c) => c.id));
  const donors = new Map<string, { ref: RawRef; sheet: string }>();
  for (const s of raw.values()) for (const r of s.crossSheetReferences ?? []) if (!donors.has(r.name.toLowerCase())) donors.set(r.name.toLowerCase(), { ref: r, sheet: s.name });

  for (const [sid, sheet] of raw) {
    if (opts.sheetIds && !opts.sheetIds.includes(sid)) continue;
    if (!(await inDb(sid))) continue;
    report.sheetsInDatabase++;
    const destId = sheetUuid(sid);
    const dbCols = await loadColumns(q, destId);
    const names = dbCols.map((c) => c.name);

    // --- references
    const refList: (RawRef & { borrowedFrom?: string })[] = [...(sheet.crossSheetReferences ?? [])];
    if (opts.borrowReferences) {
      // Copies of a sheet can lose their reference definitions; reuse a same-named one from another exported sheet.
      const have = new Set(refList.map((r) => r.name.toLowerCase()));
      const used = new Set<string>();
      for (const text of [...sheet.columns.map((c) => c.formula), ...sheet.rows.flatMap((r) => r.cells.map((c) => c.formula))]) {
        if (text?.includes('{')) for (const m of text.matchAll(/\{([^}]*)\}/g)) used.add(m[1]);
      }
      for (const name of used) {
        const donor = donors.get(name.toLowerCase());
        if (!have.has(name.toLowerCase()) && donor) {
          have.add(name.toLowerCase());
          refList.push({ ...donor.ref, name, borrowedFrom: donor.sheet });
        }
      }
    }
    for (const ref of refList) {
      const srcSid = String(ref.sourceSheetId);
      const item: XRefImportReport['references'][number] = { sheet: sheet.name, name: ref.name, source: raw.get(srcSid)?.name ?? `#${srcSid}`, status: 'unresolved' };
      if (ref.borrowedFrom) item.note = `definition borrowed from "${ref.borrowedFrom}"`;
      report.references.push(item);
      const fail = (reason: string) => {
        item.reason = reason;
        report.totals.referencesUnresolved++;
        why(reason);
      };
      if (!(await inDb(srcSid))) {
        fail('source sheet not in GridWorks');
        continue;
      }
      const src = raw.get(srcSid);
      const startId = String(ref.startColumnId ?? ref.endColumnId ?? '');
      const endId = String(ref.endColumnId ?? ref.startColumnId ?? '');
      let columnIds: string[];
      if (src) {
        const ids = src.columns.map((c) => String(c.id));
        const a = ids.indexOf(startId);
        const b = ids.indexOf(endId);
        if (a < 0 || b < 0) {
          fail('source column not in export');
          continue;
        }
        columnIds = ids.slice(Math.min(a, b), Math.max(a, b) + 1).map((id) => colUuid(srcSid, id));
      } else if (startId === endId && startId) columnIds = [colUuid(srcSid, startId)];
      else {
        fail('source sheet export needed to resolve a multi-column range');
        continue;
      }
      const have = await dbColumnIds(srcSid);
      if (!columnIds.length || columnIds.some((id) => !have.has(id))) {
        fail('source column not in GridWorks');
        continue;
      }
      if (ref.startRowId !== undefined || ref.endRowId !== undefined) item.note = [item.note, 'row-bounded range imported as the whole column'].filter(Boolean).join('; ');
      const name = ref.name.replace(/[{}]/g, '').trim();
      const existing = (await loadXRefs(q, destId)).find((r) => r.name.toLowerCase() === name.toLowerCase());
      if (existing) {
        await q.query('UPDATE sheet_xrefs SET source_sheet_id = $2, source_column_ids = $3::jsonb WHERE id = $1', [existing.id, sheetUuid(srcSid), toJson(columnIds)]);
        item.status = 'updated';
      } else {
        const created = (await q.query<{ created_by: string }>('SELECT created_by FROM sheets WHERE id = $1', [destId]))[0]?.created_by ?? 'import@local';
        await createXRef(q, { sheetId: destId, name, sourceSheetId: sheetUuid(srcSid), sourceColumnIds: columnIds, createdBy: created });
        item.status = 'created';
      }
      report.totals.referencesCreated++;
    }
    const xrefNames = (await loadXRefs(q, destId)).map((r) => r.name);

    // --- column formulas
    const converted = new Set<string>();
    for (const rc of sheet.columns) {
      if (!rc.formula) continue;
      const dbCol = dbCols.find((c) => c.id === colUuid(sid, rc.id));
      if (!dbCol) continue;
      const entry: Conversion = { sheet: sheet.name, target: 'column', column: dbCol.name, count: 0, status: 'unconvertible', original: rc.formula };
      report.conversions.push(entry);
      if (dbCol.type === 'formula') {
        entry.status = 'already-formula';
        continue;
      }
      if (dbCol.isPrimary) {
        entry.reason = 'primary column cannot be a formula';
        why(entry.reason);
        report.totals.columnsUnconvertible++;
        continue;
      }
      const t = translateFormula(rc.formula, names, xrefNames);
      if ('reason' in t) {
        entry.reason = t.reason;
        why(t.reason);
        report.totals.columnsUnconvertible++;
        continue;
      }
      const options = { ...json<Record<string, unknown>>(dbCol.options, {}), format: rc.type === 'DATE' || rc.type === 'DATETIME' ? 'date' : dbCol.type === 'number' ? 'number' : 'text' };
      await q.query("UPDATE sheet_columns SET type = 'formula', formula = $2, options = $3::jsonb WHERE id = $1", [dbCol.id, t.formula, toJson(options)]);
      entry.status = 'converted';
      entry.converted = t.formula;
      converted.add(dbCol.id);
      report.totals.columnsConverted++;
    }

    // --- cell formulas that differ from their column's formula
    const rawRows = new Map((await loadRawRows(q, destId)).map((r) => [r.id, r]));
    const colFormula = new Map(sheet.columns.map((c) => [String(c.id), c.formula]));
    const groups = new Map<string, Conversion>();
    const touched: { rowId: string; columnId: string }[] = [];
    for (const rr of sheet.rows) {
      const row = rawRows.get(rowUuid(sid, rr.id));
      if (!row) continue;
      const cells = { ...row.cells };
      let changed = false;
      for (const c of rr.cells) {
        if (!c.formula || !String(c.formula).startsWith('=') || c.formula === colFormula.get(String(c.columnId))) continue;
        const dbCol = dbCols.find((x) => x.id === colUuid(sid, c.columnId));
        if (!dbCol || dbCol.type === 'formula' || converted.has(dbCol.id) || dbCol.type === 'checkbox') continue;
        if (typeof cells[dbCol.id] === 'string' && String(cells[dbCol.id]).startsWith('=')) continue;
        const t = translateFormula(c.formula, names, xrefNames);
        const key = `${dbCol.id}\u0000${'reason' in t ? reasonCode(t.reason) : 'ok'}`;
        let g = groups.get(key);
        if (!g) {
          g = { sheet: sheet.name, target: 'cell', column: dbCol.name, count: 0, status: 'reason' in t ? 'unconvertible' : 'converted', original: c.formula, reason: 'reason' in t ? t.reason : undefined, converted: 'formula' in t ? '=' + t.formula : undefined };
          groups.set(key, g);
          report.conversions.push(g);
        }
        g.count++;
        if ('reason' in t) {
          why(t.reason);
          report.totals.cellsUnconvertible++;
          continue;
        }
        cells[dbCol.id] = '=' + t.formula;
        touched.push({ rowId: row.id, columnId: dbCol.id });
        changed = true;
        report.totals.cellsConverted++;
      }
      if (changed) await q.query('UPDATE sheet_rows SET cells = $2::jsonb WHERE id = $1', [row.id, toJson(cells)]);
    }

    // --- evaluate what was converted
    if (converted.size || touched.length) {
      const columns = await loadColumns(q, destId);
      const ordered = orderTree(await loadRawRows(q, destId));
      const values = await computeWithXRefs(q, destId, columns, ordered);
      const check = (v: CellValue | undefined) => {
        report.evaluation.cells++;
        if (typeof v === 'string' && isErrorValue(v)) {
          report.evaluation.errors++;
          report.evaluation.byCode[v] = (report.evaluation.byCode[v] ?? 0) + 1;
        }
      };
      for (const r of ordered) for (const id of converted) check(values.get(r.id)?.[id]);
      for (const t of touched) check(values.get(t.rowId)?.[t.columnId]);
    }
  }
  return report;
}
