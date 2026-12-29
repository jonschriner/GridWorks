import {
  applyFilter,
  atLeast,
  can,
  capRole,
  computeSheet,
  maxRole,
  mapReportColumns,
  orderTree,
  sortRows,
  summarize,
  MAX_REPORT_ROWS,
  type CellRaw,
  type CellValue,
  type Column,
  type ReportDefinition,
  type ReportResult,
  type ReportRow,
  type ReportSource,
  type Role,
  type UserType,
  isCalculatedType,
} from '@gridworks/shared';
import type { AuthUser } from '../auth/index.js';
import type { Queryable } from '../db/index.js';
import { loadColumns, loadRawRows, loadSummaryFields, withSystemCells } from './sheetData.js';

export interface VisibleSheet {
  id: string;
  workspaceId: string;
  name: string;
  workspaceName: string;
  role: Role;
  userType: UserType;
}

const placeholders = (n: number, from = 1) => Array.from({ length: n }, (_, i) => `$${i + from}`).join(', ');

/**
 * Sheets named by the sources (directly or via their workspace) that the user can see, with their
 * effective role. This is the single gate for report/dashboard data: a sheet the user has no share on
 * never reaches the row loader, so its rows, name and even existence stay hidden.
 */
export async function visibleSheets(q: Queryable, user: AuthUser, sources: readonly ReportSource[]): Promise<VisibleSheet[]> {
  const sheetIds = [...new Set(sources.filter((s) => s.type === 'sheet').map((s) => s.id))];
  const wsIds = [...new Set(sources.filter((s) => s.type === 'workspace').map((s) => s.id))];
  type SheetRow = { id: string; workspace_id: string; name: string; workspace_name: string };
  const found = new Map<string, SheetRow>();
  const base = 'SELECT s.id, s.workspace_id, s.name, w.name AS workspace_name FROM sheets s JOIN workspaces w ON w.id = s.workspace_id AND s.deleted_at IS NULL AND w.deleted_at IS NULL';
  if (sheetIds.length) for (const r of await q.query<SheetRow>(`${base} WHERE s.id IN (${placeholders(sheetIds.length)})`, sheetIds)) found.set(r.id, r);
  if (wsIds.length) for (const r of await q.query<SheetRow>(`${base} WHERE s.workspace_id IN (${placeholders(wsIds.length)})`, wsIds)) found.set(r.id, r);
  if (!found.size) return [];

  const shares = await q.query<{ workspace_id: string | null; sheet_id: string | null; role: Role; user_type: UserType }>(
    `SELECT workspace_id, sheet_id, role, user_type FROM access_shares WHERE email = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2)`,
    [user.email, new Date().toISOString()],
  );
  const out: VisibleSheet[] = [];
  for (const s of found.values()) {
    // Same rule as effectiveAccess(): only shares on this sheet or its workspace count, externals are capped.
    const relevant = shares.filter((x) => x.sheet_id === s.id || x.workspace_id === s.workspace_id);
    const userType: UserType = user.userType === 'external' || relevant.some((x) => x.user_type === 'external') ? 'external' : 'internal';
    const role = user.isSystemAdmin && userType === 'internal' ? 'owner' : capRole(maxRole(...relevant.map((x) => x.role)), userType);
    if (role) out.push({ id: s.id, workspaceId: s.workspace_id, name: s.name, workspaceName: s.workspace_name, role, userType });
  }
  return out.sort((a, b) => a.workspaceName.localeCompare(b.workspaceName) || a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
}

/** Is this sheet one of the report's sources (directly, or through a source workspace)? */
export async function sheetInSources(q: Queryable, sheetId: string, sources: readonly ReportSource[]): Promise<boolean> {
  if (sources.some((s) => s.type === 'sheet' && s.id === sheetId)) return true;
  const ws = sources.filter((s) => s.type === 'workspace').map((s) => s.id);
  if (!ws.length) return false;
  const rows = await q.query(`SELECT 1 FROM sheets WHERE id = $1 AND deleted_at IS NULL AND workspace_id IN (${placeholders(ws.length, 2)}) AND NOT EXISTS (SELECT 1 FROM workspaces w WHERE w.id = sheets.workspace_id AND w.deleted_at IS NOT NULL)`, [sheetId, ...ws]);
  return rows.length > 0;
}

export interface SheetValues {
  columns: Column[];
  rows: { id: string; cells: Record<string, CellRaw>; values: Record<string, CellValue>; locked: boolean }[];
}

/** Rows of one sheet with formulas computed (no comment/attachment counts: reports don't show them). */
export async function loadSheetValues(q: Queryable, sheetId: string, columns?: Column[]): Promise<SheetValues> {
  const cols = columns ?? (await loadColumns(q, sheetId));
  const ordered = orderTree(await loadRawRows(q, sheetId));
  const values = computeSheet(cols, withSystemCells(cols, ordered), { summary: await loadSummaryFields(q, sheetId) });
  return { columns: cols, rows: ordered.map((r) => ({ id: r.id, cells: r.cells, values: values.get(r.id) ?? {}, locked: r.locked })) };
}

/** Build the report rows of one visible sheet, mapping sheet columns to report columns by name. */
export function reportRowsForSheet(def: Pick<ReportDefinition, 'columns'>, sheet: VisibleSheet, data: SheetValues): ReportRow[] {
  const mapping = mapReportColumns(def.columns, data.columns);
  const canEditSheet = can(sheet.role, sheet.userType, 'editCells');
  const admin = atLeast(sheet.role, 'admin');
  return data.rows.map((r) => {
    const values: Record<string, CellValue> = {};
    const cells: Record<string, CellRaw> = {};
    const readOnly: string[] = [];
    for (const rc of def.columns) {
      if (rc.source === 'sheet') {
        values[rc.id] = sheet.name;
        readOnly.push(rc.id);
      } else if (rc.source === 'workspace') {
        values[rc.id] = sheet.workspaceName;
        readOnly.push(rc.id);
      } else {
        const sc = mapping[rc.id];
        values[rc.id] = sc ? (r.values[sc.id] ?? null) : null;
        cells[rc.id] = sc ? (r.cells[sc.id] ?? null) : null;
        if (!sc || isCalculatedType(sc.type)) readOnly.push(rc.id);
      }
    }
    return { id: r.id, sheetId: sheet.id, sheetName: sheet.name, workspaceName: sheet.workspaceName, values, cells, canEdit: canEditSheet && (!r.locked || admin), readOnly, locked: r.locked };
  });
}

export interface RunOptions {
  today: string;
  limit?: number;
}

/** Evaluate a report definition for one user. Everything below runs only over sheets they can see. */
export async function runReport(q: Queryable, user: AuthUser, def: ReportDefinition, opts: RunOptions): Promise<ReportResult> {
  const sheets = await visibleSheets(q, user, def.sources);
  const seen = new Set<string>();
  const all: ReportRow[] = [];
  for (const sheet of sheets) {
    for (const row of reportRowsForSheet(def, sheet, await loadSheetValues(q, sheet.id))) {
      if (!seen.has(row.id)) {
        seen.add(row.id);
        all.push(row);
      }
    }
  }

  const contactNames = new Map<string, string | null>();
  if (def.columns.some((c) => c.type === 'contact')) {
    for (const u of await q.query<{ email: string; display_name: string }>('SELECT email, display_name FROM users')) contactNames.set(u.email, u.display_name);
  }

  const cols = def.columns.map((c) => ({ id: c.id, type: c.type, options: c.options }));
  const flat = all.map((r) => ({ ...r, parentId: null as string | null }));
  let rows = applyFilter(flat, cols, def.filter, { today: opts.today, me: user.email, contactNames }).rows;
  // Sorting is stable, so sorting by the sort keys first and then the group keys gives group-major order.
  rows = sortRows(rows, cols, def.sort, { contactNames });
  if (def.group.length) rows = sortRows(rows, cols, def.group, { contactNames });
  const totals = summarize(rows, cols, def.summaries);

  const limit = Math.min(opts.limit ?? def.limit ?? MAX_REPORT_ROWS, MAX_REPORT_ROWS);
  const truncated = rows.length > limit;
  const kept = (truncated ? rows.slice(0, limit) : rows).map(({ parentId: _p, ...r }) => r as ReportRow);

  const names: Record<string, string> = {};
  const contactCols = def.columns.filter((c) => c.type === 'contact');
  for (const r of kept)
    for (const c of contactCols) {
      const v = r.values[c.id];
      const n = typeof v === 'string' ? contactNames.get(v) : null;
      if (n) names[v as string] = n;
    }
  return { columns: def.columns, rows: kept, totalRows: rows.length, truncated, sheetCount: sheets.length, totals, contactNames: names };
}
