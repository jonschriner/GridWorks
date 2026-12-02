/** Pure cell-range math for the grid. Positions are indexes into the visible rows / visible columns. */
export interface CellPos {
  r: number;
  c: number;
}

/** Inclusive, normalised so that r1 <= r2 and c1 <= c2. */
export interface CellRange {
  r1: number;
  c1: number;
  r2: number;
  c2: number;
}

export function rangeOf(a: CellPos, b: CellPos): CellRange {
  return { r1: Math.min(a.r, b.r), c1: Math.min(a.c, b.c), r2: Math.max(a.r, b.r), c2: Math.max(a.c, b.c) };
}

export const inRange = (range: CellRange, r: number, c: number) => r >= range.r1 && r <= range.r2 && c >= range.c1 && c <= range.c2;
export const rangeRowCount = (range: CellRange) => range.r2 - range.r1 + 1;
export const rangeColCount = (range: CellRange) => range.c2 - range.c1 + 1;
export const rangeCellCount = (range: CellRange) => rangeRowCount(range) * rangeColCount(range);
export const isSingleCell = (range: CellRange) => range.r1 === range.r2 && range.c1 === range.c2;

/** Clamp a position into a grid of `rows` x `cols`; null when the grid is empty. */
export function clampPos(p: CellPos, rows: number, cols: number): CellPos | null {
  if (rows <= 0 || cols <= 0) return null;
  return { r: Math.max(0, Math.min(rows - 1, p.r)), c: Math.max(0, Math.min(cols - 1, p.c)) };
}

/** Move a position by (dr, dc), staying inside the grid. */
export function stepPos(p: CellPos, dr: number, dc: number, rows: number, cols: number): CellPos | null {
  return clampPos({ r: p.r + dr, c: p.c + dc }, rows, cols);
}

/** The range covering the entire grid, or null when empty. */
export function fullRange(rows: number, cols: number): CellRange | null {
  return rows > 0 && cols > 0 ? { r1: 0, c1: 0, r2: rows - 1, c2: cols - 1 } : null;
}

/** Inclusive slice of `ids` between two ids (either order). Falls back to just `to` when `from` is unknown. */
export function idRange(ids: string[], from: string, to: string): string[] {
  const a = ids.indexOf(from);
  const b = ids.indexOf(to);
  if (b < 0) return [];
  if (a < 0) return [to];
  return ids.slice(Math.min(a, b), Math.max(a, b) + 1);
}

/**
 * Where a fill-handle drag ends up. The fill extends the source range along the dominant axis only
 * (like Excel): vertical when the pointer moved further in rows than columns, otherwise horizontal.
 * Returns the extra target range (excluding the source) and the direction, or null for no fill.
 */
export function fillTarget(source: CellRange, pointer: CellPos): { target: CellRange; dir: 'down' | 'up' | 'right' | 'left' } | null {
  const dRow = pointer.r > source.r2 ? pointer.r - source.r2 : pointer.r < source.r1 ? pointer.r - source.r1 : 0;
  const dCol = pointer.c > source.c2 ? pointer.c - source.c2 : pointer.c < source.c1 ? pointer.c - source.c1 : 0;
  if (dRow === 0 && dCol === 0) return null;
  if (Math.abs(dRow) >= Math.abs(dCol) && dRow !== 0) {
    return dRow > 0
      ? { dir: 'down', target: { r1: source.r2 + 1, r2: pointer.r, c1: source.c1, c2: source.c2 } }
      : { dir: 'up', target: { r1: pointer.r, r2: source.r1 - 1, c1: source.c1, c2: source.c2 } };
  }
  return dCol > 0
    ? { dir: 'right', target: { c1: source.c2 + 1, c2: pointer.c, r1: source.r1, r2: source.r2 } }
    : { dir: 'left', target: { c1: pointer.c, c2: source.c1 - 1, r1: source.r1, r2: source.r2 } };
}
