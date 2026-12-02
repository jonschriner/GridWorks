import type { CellFormats, CfRule } from './formatting/types.js';

export type ColumnType =
  | 'text'
  | 'number'
  | 'date'
  | 'checkbox'
  | 'dropdown'
  | 'contact'
  | 'percent'
  | 'formula';

export const COLUMN_TYPES: ColumnType[] = [
  'text',
  'number',
  'date',
  'checkbox',
  'dropdown',
  'contact',
  'percent',
  'formula',
];

export type Role = 'viewer' | 'commenter' | 'editor' | 'admin' | 'owner';
export type UserType = 'internal' | 'external';

/** Raw value stored in a cell. Strings starting with "=" are cell-level formulas. */
export type CellRaw = string | number | boolean | null;
/** Computed value returned to clients. Errors are strings like "#CIRCULAR". */
export type CellValue = string | number | boolean | null;

export interface ColumnOptions {
  /** Allowed values for dropdown columns. */
  choices?: string[];
  /** Display format for formula columns. */
  format?: 'text' | 'number' | 'percent' | 'date' | 'currency';
  /** Currency display for number columns. */
  currency?: boolean;
  /** Show numbers without thousands separators (IDs, project numbers). */
  noSeparators?: boolean;
}

export interface Column {
  id: string;
  sheetId: string;
  name: string;
  type: ColumnType;
  options: ColumnOptions;
  formula: string | null;
  position: number;
  width: number;
  isPrimary: boolean;
}

export interface Row {
  id: string;
  sheetId: string;
  parentId: string | null;
  sortOrder: number;
  depth: number;
  /** Raw stored cells keyed by column id. */
  cells: Record<string, CellRaw>;
  /** Computed display values keyed by column id (formulas evaluated). */
  values: Record<string, CellValue>;
  commentCount: number;
  attachmentCount: number;
  /** Locked rows can only be changed by admins and owners (and by automations). */
  locked: boolean;
  updatedAt: string;
}

/** Changed cells of one row after a cell edit; `values` holds only the recomputed columns. */
export interface RowDelta {
  id: string;
  cells: Record<string, CellRaw>;
  values: Record<string, CellValue>;
  updatedAt: string;
}

/** Patch rows in place of refetching them all; unknown ids are ignored and untouched rows keep their identity. */
export function applyRowDeltas(rows: Row[], deltas: RowDelta[]): Row[] {
  if (!deltas.length) return rows;
  const by = new Map(deltas.map((d) => [d.id, d]));
  return rows.map((r) => {
    const d = by.get(r.id);
    return d ? { ...r, cells: d.cells, values: { ...r.values, ...d.values }, updatedAt: d.updatedAt } : r;
  });
}

export interface SheetSettings {
  gantt?: { startColumnId?: string; endColumnId?: string; baselineStartColumnId?: string; baselineEndColumnId?: string };
  /** Dependency scheduling (predecessors, durations, working calendar). */
  schedule?: import('./schedule/settings.js').ScheduleSettings;
  card?: { groupColumnId?: string };
  /** Number of leading columns that stay in place while scrolling horizontally. */
  frozenColumns?: number;
  /** Columns hidden in the grid (data is untouched). */
  hiddenColumns?: string[];
}

export const MAX_FROZEN_COLUMNS = 20;

export interface Sheet {
  id: string;
  workspaceId: string;
  name: string;
  settings: SheetSettings;
  createdBy: string;
  createdAt: string;
  updatedAt: string;
}

export interface SummaryField {
  id: string;
  sheetId: string;
  name: string;
  type: Exclude<ColumnType, 'formula'>;
  options: ColumnOptions;
  value: CellRaw;
  position: number;
}

export interface SheetPayload {
  sheet: Sheet;
  role: Role;
  userType: UserType;
  columns: Column[];
  rows: Row[];
  summaryFields: SummaryField[];
  /** Conditional-formatting rules in priority order (top wins). */
  cfRules: CfRule[];
  /** Static per-cell formats keyed by row id then column id. */
  cellFormats: CellFormats;
}

export interface Share {
  id: string;
  scope: 'workspace' | 'sheet' | 'report' | 'dashboard';
  workspaceId: string | null;
  sheetId: string | null;
  email: string;
  role: Role;
  userType: UserType;
  invitedBy: string;
  createdAt: string;
  expiresAt: string | null;
  inherited?: boolean;
}

export interface Workspace {
  id: string;
  name: string;
  role: Role | null;
  sheets: { id: string; name: string; role: Role; updatedAt: string }[];
}

export interface AuditEntry {
  id: string;
  sheetId: string;
  rowId: string | null;
  columnId: string | null;
  action: string;
  oldValue: CellRaw;
  newValue: CellRaw;
  userEmail: string;
  via: string;
  createdAt: string;
}

export interface Comment {
  id: string;
  rowId: string;
  authorEmail: string;
  authorName: string | null;
  body: string;
  createdAt: string;
}

export interface Attachment {
  id: string;
  rowId: string;
  fileName: string;
  contentType: string;
  sizeBytes: number;
  uploadedBy: string;
  createdAt: string;
}

export interface Me {
  email: string;
  displayName: string;
  userType: UserType;
  /** True for system administrators (Admin Center access). Only used to show navigation; the API enforces it. */
  isSystemAdmin?: boolean;
}
