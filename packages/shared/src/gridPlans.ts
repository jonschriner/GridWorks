import { cellToText, parseCellText } from './clipboard.js';
import { fillSeries } from './fill.js';
import type { CellDelta } from './history.js';
import type { CellRange } from './range.js';
import { isCalculatedType, type CellRaw, type Column, type Row } from './types.js';

type PlanRow = Pick<Row, 'id' | 'cells' | 'values' | 'locked'>;
type PlanColumn = Pick<Column, 'id' | 'type' | 'options'>;

/** The cells an operation applies to: some rows (by index, possibly non-contiguous) x a column span. */
export interface SelectionTarget {
  rows: number[];
  c1: number;
  c2: number;
}

export const rangeTarget = (r: CellRange): SelectionTarget => ({ rows: Array.from({ length: r.r2 - r.r1 + 1 }, (_, i) => r.r1 + i), c1: r.c1, c2: r.c2 });
export const rowsTarget = (rows: number[], colCount: number): SelectionTarget => ({ rows: [...rows].sort((a, b) => a - b), c1: 0, c2: colCount - 1 });
export const targetBounds = (t: SelectionTarget): CellRange => ({ r1: t.rows[0], r2: t.rows[t.rows.length - 1], c1: t.c1, c2: t.c2 });

export interface SkipCounts {
  /** Formula (read-only) columns. */
  readOnly: number;
  /** Text that does not fit the column type. */
  invalid: number;
  /** Cells in locked rows. */
  locked: number;
  /** Rows beyond the end of the sheet the user cannot add. */
  noRows: number;
}

export interface EditPlan {
  deltas: CellDelta[];
  newRows: { cells: Record<string, CellRaw> }[];
  skipped: SkipCounts;
}

const emptyPlan = (): EditPlan => ({ deltas: [], newRows: [], skipped: { readOnly: 0, invalid: 0, locked: 0, noRows: 0 } });
const same = (col: PlanColumn, a: CellRaw | undefined, b: CellRaw | undefined) => (a ?? null) === (b ?? null) || (col.type === 'checkbox' && !a && !b);

/** Human description of skipped cells, or '' when nothing was skipped. */
export function describeSkips(s: SkipCounts): string {
  const parts: string[] = [];
  if (s.invalid) parts.push(`${s.invalid} didn’t fit their column type`);
  if (s.readOnly) parts.push(`${s.readOnly} in formula or system columns`);
  if (s.locked) parts.push(`${s.locked} in locked rows`);
  if (s.noRows) parts.push(`${s.noRows} below the last row (you can’t add rows)`);
  return parts.length ? `Skipped ${parts.join(', ')}.` : '';
}

/** Rows x columns of clipboard text for a selection (computed values, as displayed). */
export function copyGrid(rows: PlanRow[], columns: PlanColumn[], t: SelectionTarget): string[][] {
  return t.rows.map((ri) => {
    const row = rows[ri];
    const out: string[] = [];
    for (let c = t.c1; c <= t.c2; c++) out.push(row ? cellToText(columns[c], row.values[columns[c].id] ?? null) : '');
    return out;
  });
}

function setCell(plan: EditPlan, row: PlanRow, col: PlanColumn, after: CellRaw) {
  const before = row.cells[col.id] ?? null;
  if (same(col, before, after)) return;
  plan.deltas.push({ rowId: row.id, columnId: col.id, before, after });
}

export interface PasteInput {
  rows: PlanRow[];
  columns: PlanColumn[];
  target: SelectionTarget;
  grid: string[][];
  canAddRows: boolean;
  canEditLocked: boolean;
}

/**
 * Paste a block anchored at the top-left of the target. A single value pasted onto a larger selection
 * fills the whole selection. Rows past the end become new rows when the user may add rows.
 */
export function planPaste(input: PasteInput): EditPlan {
  const { rows, columns, target, grid } = input;
  const plan = emptyPlan();
  if (!grid.length || !columns.length) return plan;
  const single = grid.length === 1 && grid[0].length === 1;
  const targetCells = target.rows.length * (target.c2 - target.c1 + 1);
  const fillSelection = single && targetCells > 1;
  const rowIdx = fillSelection ? target.rows : Array.from({ length: grid.length }, (_, i) => target.rows[0] + i);
  const width = fillSelection ? target.c2 - target.c1 + 1 : Math.max(...grid.map((r) => r.length));
  const added = new Map<number, Record<string, CellRaw>>();
  rowIdx.forEach((ri, i) => {
    const text = (j: number) => (fillSelection ? grid[0][0] : grid[i][j] ?? '');
    const existing = rows[ri];
    if (!existing && !input.canAddRows) {
      plan.skipped.noRows += Math.min(width, columns.length - target.c1);
      return;
    }
    if (existing?.locked && !input.canEditLocked) {
      plan.skipped.locked += Math.min(width, columns.length - target.c1);
      return;
    }
    for (let j = 0; j < width; j++) {
      if (!fillSelection && j >= grid[i].length) break;
      const ci = target.c1 + j;
      if (ci >= columns.length) break;
      const col = columns[ci];
      const parsed = parseCellText(col, text(j));
      if (isCalculatedType(col.type)) {
        plan.skipped.readOnly++;
        continue;
      }
      if (!parsed.ok) {
        plan.skipped.invalid++;
        continue;
      }
      if (existing) setCell(plan, existing, col, parsed.value);
      else if (parsed.value !== null && parsed.value !== false) added.set(ri, { ...added.get(ri), [col.id]: parsed.value });
    }
  });
  for (const ri of [...added.keys()].sort((a, b) => a - b)) plan.newRows.push({ cells: added.get(ri)! });
  return plan;
}

/** Empty every editable cell in the target (checkboxes are unticked). */
export function planClear(rows: PlanRow[], columns: PlanColumn[], target: SelectionTarget, canEditLocked: boolean): EditPlan {
  const plan = emptyPlan();
  for (const ri of target.rows) {
    const row = rows[ri];
    if (!row) continue;
    for (let c = target.c1; c <= target.c2; c++) {
      const col = columns[c];
      if (!col) continue;
      if (isCalculatedType(col.type)) plan.skipped.readOnly++;
      else if (row.locked && !canEditLocked) plan.skipped.locked++;
      else setCell(plan, row, col, col.type === 'checkbox' ? false : null);
    }
  }
  return plan;
}

export type FillDir = 'down' | 'up' | 'right' | 'left';

/**
 * Fill `target` from `source`. Vertical fills continue a numeric/date series when the seeds in a column
 * show one and otherwise repeat them; horizontal fills copy the seeds (converted to the destination type).
 */
export function planFill(rows: PlanRow[], columns: PlanColumn[], source: CellRange, target: CellRange, dir: FillDir, canEditLocked: boolean): EditPlan {
  const plan = emptyPlan();
  if (dir === 'down' || dir === 'up') {
    const seedRows: number[] = [];
    for (let r = source.r1; r <= source.r2; r++) seedRows.push(r);
    const targetRows: number[] = [];
    for (let r = target.r1; r <= target.r2; r++) targetRows.push(r);
    if (dir === 'up') {
      seedRows.reverse();
      targetRows.reverse();
    }
    for (let c = source.c1; c <= source.c2; c++) {
      const col = columns[c];
      if (!col) continue;
      if (col.type === 'formula') {
        plan.skipped.readOnly += targetRows.length;
        continue;
      }
      const seeds = seedRows.map((r) => rows[r]?.cells[col.id] ?? null);
      const values = fillSeries(col, seeds, targetRows.length);
      targetRows.forEach((r, k) => {
        const row = rows[r];
        if (!row) return;
        if (row.locked && !canEditLocked) plan.skipped.locked++;
        else setCell(plan, row, col, values[k] ?? null);
      });
    }
    return plan;
  }
  const seedCols: number[] = [];
  for (let c = source.c1; c <= source.c2; c++) seedCols.push(c);
  const targetCols: number[] = [];
  for (let c = target.c1; c <= target.c2; c++) targetCols.push(c);
  if (dir === 'left') {
    seedCols.reverse();
    targetCols.reverse();
  }
  for (let r = source.r1; r <= source.r2; r++) {
    const row = rows[r];
    if (!row) continue;
    targetCols.forEach((c, k) => {
      const dst = columns[c];
      const src = columns[seedCols[k % seedCols.length]];
      if (!dst) return;
      if (isCalculatedType(dst.type)) plan.skipped.readOnly++;
      else if (row.locked && !canEditLocked) plan.skipped.locked++;
      else {
        const raw = row.cells[src.id] ?? null;
        const parsed = src.type === dst.type ? { ok: true as const, value: raw } : parseCellText(dst, typeof raw === 'string' && raw.startsWith('=') ? raw : cellToText(src, raw));
        if (parsed.ok) setCell(plan, row, dst, parsed.value);
        else plan.skipped.invalid++;
      }
    });
  }
  return plan;
}

/**
 * Ctrl+D / Ctrl+R: fill the first row (column) of a multi-row (column) selection across the rest; a
 * single row (column) copies from the one above (left).
 */
export function planFillKey(rows: PlanRow[], columns: PlanColumn[], range: CellRange, dir: 'down' | 'right', canEditLocked: boolean): EditPlan {
  if (dir === 'down') {
    if (range.r1 === range.r2) {
      if (range.r1 === 0) return emptyPlan();
      return planFill(rows, columns, { ...range, r1: range.r1 - 1, r2: range.r1 - 1 }, range, 'down', canEditLocked);
    }
    return planFill(rows, columns, { ...range, r2: range.r1 }, { ...range, r1: range.r1 + 1 }, 'down', canEditLocked);
  }
  if (range.c1 === range.c2) {
    if (range.c1 === 0) return emptyPlan();
    return planFill(rows, columns, { ...range, c1: range.c1 - 1, c2: range.c1 - 1 }, range, 'right', canEditLocked);
  }
  return planFill(rows, columns, { ...range, c2: range.c1 }, { ...range, c1: range.c1 + 1 }, 'right', canEditLocked);
}
