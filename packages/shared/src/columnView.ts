import { MAX_FROZEN_COLUMNS, type Column, type SheetSettings } from './types.js';

/** Validate the column-view part of a settings patch; returns an error message or null. */
export function validateColumnViewSettings(s: Partial<SheetSettings>): string | null {
  if (s.frozenColumns !== undefined && (!Number.isInteger(s.frozenColumns) || s.frozenColumns < 0 || s.frozenColumns > MAX_FROZEN_COLUMNS)) {
    return `frozenColumns must be a whole number between 0 and ${MAX_FROZEN_COLUMNS}.`;
  }
  if (s.hiddenColumns !== undefined && (!Array.isArray(s.hiddenColumns) || s.hiddenColumns.length > 500 || !s.hiddenColumns.every((x) => typeof x === 'string'))) {
    return 'hiddenColumns must be a list of column ids.';
  }
  return null;
}

export interface ColumnView {
  /** Columns to render, in order. The primary column can never be hidden. */
  visible: Column[];
  /** Ids of visible columns that are frozen (a prefix of `visible`). */
  frozenIds: Set<string>;
}

/**
 * Resolve hidden/frozen settings against the sheet's columns. Frozen counts the leading columns of the
 * full column order; hidden columns inside that prefix simply drop out.
 */
export function resolveColumnView(columns: Column[], frozenColumns: number | undefined, hiddenColumns: string[] | undefined): ColumnView {
  const hidden = new Set(hiddenColumns ?? []);
  const isHidden = (c: Column) => hidden.has(c.id) && !c.isPrimary;
  const visible = columns.filter((c) => !isHidden(c));
  const frozen = columns.slice(0, Math.max(0, frozenColumns ?? 0)).filter((c) => !isHidden(c));
  return { visible, frozenIds: new Set(frozen.map((c) => c.id)) };
}
