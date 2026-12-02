import type { CellValue, Column } from './types.js';

export interface FindableRow {
  id: string;
  values: Record<string, CellValue>;
}

export interface FindMatch {
  rowId: string;
  columnId: string;
}

export interface FindOptions {
  caseSensitive?: boolean;
}

/** Cells whose displayed text contains `query`, in row-major (reading) order. */
export function findMatches(
  rows: readonly FindableRow[],
  columns: readonly Pick<Column, 'id'>[],
  query: string,
  displayText: (columnId: string, value: CellValue | undefined) => string,
  opts: FindOptions = {},
): FindMatch[] {
  if (query === '') return [];
  const needle = opts.caseSensitive ? query : query.toLowerCase();
  const out: FindMatch[] = [];
  for (const row of rows) {
    for (const col of columns) {
      const text = displayText(col.id, row.values[col.id]);
      if (text === '') continue;
      if ((opts.caseSensitive ? text : text.toLowerCase()).includes(needle)) out.push({ rowId: row.id, columnId: col.id });
    }
  }
  return out;
}

/** Next/previous match index with wrap-around; -1 when there are no matches. */
export function stepMatch(count: number, current: number, direction: 1 | -1): number {
  if (count <= 0) return -1;
  if (current < 0 || current >= count) return direction === 1 ? 0 : count - 1;
  return (current + direction + count) % count;
}
