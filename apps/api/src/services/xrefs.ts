import { EventEmitter } from 'node:events';
import { randomUUID } from 'node:crypto';
import {
  computeSheet,
  createEvalShared,
  createEvaluator,
  orderTree,
  type CellValue,
  type Column,
  type EngineRow,
  type SheetEvaluator,
  type SummaryField,
  type XRefResult,
} from '@gridworks/shared';
import { iso, json, toJson, type Queryable } from '../db/index.js';
import { badRequest } from '../errors.js';
import { loadColumns, loadRawRows, loadSummaryFields, withSystemCells, type RawRow } from './sheetData.js';

export interface XRef {
  id: string;
  sheetId: string;
  name: string;
  sourceSheetId: string;
  sourceColumnIds: string[];
  createdBy: string;
  createdAt: string;
}

/** Bounds on the work one evaluation pass may do. */
export const XSHEET_LIMITS = {
  refsPerSheet: 200,
  columnsPerRef: 20,
  sheets: 40,
  rows: 200_000,
  depth: 8,
  dependentSheets: 200,
};

const mapRef = (r: Record<string, unknown>): XRef => ({
  id: r.id as string,
  sheetId: r.sheet_id as string,
  name: r.name as string,
  sourceSheetId: r.source_sheet_id as string,
  sourceColumnIds: json<string[]>(r.source_column_ids, []),
  createdBy: r.created_by as string,
  createdAt: iso(r.created_at),
});

export async function loadXRefs(q: Queryable, sheetId: string): Promise<XRef[]> {
  const rows = await q.query<Record<string, unknown>>('SELECT * FROM sheet_xrefs WHERE sheet_id = $1 ORDER BY lower(name)', [sheetId]);
  return rows.map(mapRef);
}

export async function createXRef(q: Queryable, input: { sheetId: string; name: string; sourceSheetId: string; sourceColumnIds: string[]; createdBy: string }): Promise<XRef> {
  const id = randomUUID();
  await q.query('INSERT INTO sheet_xrefs (id, sheet_id, name, source_sheet_id, source_column_ids, created_by) VALUES ($1, $2, $3, $4, $5::jsonb, $6)', [
    id,
    input.sheetId,
    input.name,
    input.sourceSheetId,
    toJson(input.sourceColumnIds),
    input.createdBy,
  ]);
  return (await loadXRefs(q, input.sheetId)).find((r) => r.id === id)!;
}

export function validateXRefName(name: string): void {
  if (/[{}]/.test(name)) throw badRequest('Reference names cannot contain { or }.');
}

interface SheetNode {
  columns: Column[];
  rows: EngineRow[];
  refs: Map<string, XRef>;
  summary: SummaryField[];
}

type OrderedRow = RawRow & { depth: number };
const toEngineRows = (rows: OrderedRow[]): EngineRow[] => rows.map((r) => ({ id: r.id, parentId: r.parentId, cells: r.cells }));

/**
 * Loads the destination sheet's reference closure (bounded) and evaluates sheets lazily with shared
 * cycle detection. Evaluation runs with server authority: access to the source was checked when the
 * reference was created, and viewers only ever receive formula results.
 */
export class Workbook {
  private nodes = new Map<string, SheetNode>();
  private truncated = new Set<string>();
  private evaluators = new Map<string, SheetEvaluator>();
  private shared = createEvalShared();
  private today = new Date().toISOString().slice(0, 10);
  private rowTotal = 0;

  private constructor(private q: Queryable) {}

  static async load(q: Queryable, sheetId: string, columns: Column[], ordered: OrderedRow[], refs: XRef[]): Promise<Workbook> {
    const wb = new Workbook(q);
    wb.rowTotal = ordered.length;
    wb.nodes.set(sheetId, { columns, rows: toEngineRows(ordered), refs: new Map(refs.map((r) => [r.name.toLowerCase(), r])), summary: await loadSummaryFields(q, sheetId) });
    let frontier = [...new Set(refs.map((r) => r.sourceSheetId))];
    for (let depth = 1; frontier.length && depth <= XSHEET_LIMITS.depth + 1; depth++) {
      const next: string[] = [];
      for (const id of frontier) {
        if (wb.nodes.has(id) || wb.truncated.has(id)) continue;
        if (depth > XSHEET_LIMITS.depth || wb.nodes.size >= XSHEET_LIMITS.sheets) {
          wb.truncated.add(id);
          continue;
        }
        const exists = (await q.query('SELECT 1 FROM sheets s JOIN workspaces w ON w.id = s.workspace_id WHERE s.id = $1 AND s.deleted_at IS NULL AND w.deleted_at IS NULL', [id])).length > 0;
        if (!exists) continue;
        const count = Number((await q.query<{ n: unknown }>('SELECT COUNT(*) AS n FROM sheet_rows WHERE sheet_id = $1', [id]))[0]?.n ?? 0);
        if (wb.rowTotal + count > XSHEET_LIMITS.rows) {
          wb.truncated.add(id);
          continue;
        }
        wb.rowTotal += count;
        const cols = await loadColumns(q, id);
        const rows = orderTree(await loadRawRows(q, id));
        const sourceRefs = await loadXRefs(q, id);
        wb.nodes.set(id, { columns: cols, rows: toEngineRows(withSystemCells(cols, rows)), refs: new Map(sourceRefs.map((r) => [r.name.toLowerCase(), r])), summary: await loadSummaryFields(q, id) });
        next.push(...sourceRefs.map((r) => r.sourceSheetId));
      }
      frontier = next;
    }
    return wb;
  }

  evaluator(sheetId: string): SheetEvaluator {
    let ev = this.evaluators.get(sheetId);
    if (!ev) {
      const node = this.nodes.get(sheetId)!;
      ev = createEvaluator(node.columns, node.rows, {
        today: this.today,
        shared: this.shared,
        scope: sheetId,
        summary: node.summary,
        xref: (name) => this.resolve(sheetId, name),
      });
      this.evaluators.set(sheetId, ev);
    }
    return ev;
  }

  private resolve(sheetId: string, name: string): XRefResult | undefined {
    const ref = this.nodes.get(sheetId)?.refs.get(name.trim().toLowerCase());
    if (!ref) return undefined;
    const source = this.nodes.get(ref.sourceSheetId);
    if (!source) return { error: this.truncated.has(ref.sourceSheetId) ? '#LIMIT' : '#INVALID REF' };
    const ids = ref.sourceColumnIds.filter((id) => source.columns.some((c) => c.id === id));
    if (!ids.length || ids.length !== ref.sourceColumnIds.length) return { error: '#INVALID REF' };
    const ev = this.evaluator(ref.sourceSheetId);
    const values: CellValue[] = [];
    for (const row of source.rows) for (const id of ids) values.push(ev.value(row.id, id));
    return { cols: ids.length, values };
  }

  values(sheetId: string): Map<string, Record<string, CellValue>> {
    const node = this.nodes.get(sheetId)!;
    const ev = this.evaluator(sheetId);
    const out = new Map<string, Record<string, CellValue>>();
    for (const r of node.rows) {
      const vals: Record<string, CellValue> = {};
      for (const c of node.columns) vals[c.id] = ev.value(r.id, c.id);
      out.set(r.id, vals);
    }
    return out;
  }

  cell(sheetId: string, rowId: string, columnId: string): CellValue {
    return this.evaluator(sheetId).value(rowId, columnId);
  }
}

/** Computed values for a sheet, resolving cross-sheet references when it has any. */
export async function computeWithXRefs(q: Queryable, sheetId: string, columns: Column[], ordered: OrderedRow[]): Promise<Map<string, Record<string, CellValue>>> {
  const refs = await loadXRefs(q, sheetId);
  if (!refs.length) return computeSheet(columns, ordered, { summary: await loadSummaryFields(q, sheetId) });
  return (await Workbook.load(q, sheetId, columns, ordered, refs)).values(sheetId);
}

/**
 * Save-time guard: after a formula was written inside the caller's transaction, re-evaluate the affected
 * cells and reject (rolling the transaction back) if they now depend on themselves through other sheets.
 */
export async function assertNoCrossSheetCycle(q: Queryable, sheetId: string, targets: { columnId: string; rowId?: string }[]): Promise<void> {
  if (!targets.length) return;
  const refs = await loadXRefs(q, sheetId);
  if (!refs.length) return;
  const columns = await loadColumns(q, sheetId);
  const ordered = orderTree(await loadRawRows(q, sheetId));
  const wb = await Workbook.load(q, sheetId, columns, withSystemCells(columns, ordered), refs);
  for (const t of targets) {
    const rowIds = t.rowId ? [t.rowId] : ordered.map((r) => r.id);
    for (const rowId of rowIds) {
      if (wb.cell(sheetId, rowId, t.columnId) === '#CIRCULAR REFERENCE') {
        throw badRequest('This formula would create a circular reference across sheets (#CIRCULAR REFERENCE).');
      }
    }
  }
}

/** Sheets (transitively, bounded) whose formulas read from `sheetId`. */
export async function dependentsOf(q: Queryable, sheetId: string): Promise<{ sheetId: string; refName: string; viaSheetId: string }[]> {
  const seen = new Set([sheetId]);
  const out: { sheetId: string; refName: string; viaSheetId: string }[] = [];
  let frontier = [sheetId];
  for (let depth = 0; frontier.length && depth < XSHEET_LIMITS.depth; depth++) {
    const next: string[] = [];
    for (const src of frontier) {
      const rows = await q.query<{ sheet_id: string; name: string }>('SELECT sheet_id, name FROM sheet_xrefs WHERE source_sheet_id = $1', [src]);
      for (const r of rows) {
        if (seen.has(r.sheet_id) || seen.size > XSHEET_LIMITS.dependentSheets) continue;
        seen.add(r.sheet_id);
        out.push({ sheetId: r.sheet_id, refName: r.name, viaSheetId: src });
        next.push(r.sheet_id);
      }
    }
    frontier = next;
  }
  return out;
}

export interface DependentsChanged {
  sourceSheetId: string;
  dependentSheetIds: string[];
}

/**
 * Emits `dependents-changed` after a sheet changed, so realtime consumers can refresh every sheet whose
 * formulas read from it. Values are computed on read, so correctness never depends on this event.
 * Bursts are coalesced and dependents are resolved asynchronously off the request path.
 */
export const xsheetEvents = new EventEmitter();

const pending = new Set<string>();
let flushing = false;

export function notifySheetChanged(db: Queryable, sheetId: string): void {
  pending.add(sheetId);
  if (flushing) return;
  flushing = true;
  setImmediate(async () => {
    try {
      while (pending.size) {
        const batch = [...pending];
        pending.clear();
        for (const id of batch) {
          const deps = await dependentsOf(db, id);
          if (deps.length) xsheetEvents.emit('dependents-changed', { sourceSheetId: id, dependentSheetIds: deps.map((d) => d.sheetId) } satisfies DependentsChanged);
        }
      }
    } catch {
      /* best effort: the db may be closing */
    } finally {
      flushing = false;
    }
  });
}
