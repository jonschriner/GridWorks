import { randomUUID } from 'node:crypto';
import {
  MAX_DROPDOWN_CHOICES,
  MAX_IMPORT_COLUMNS,
  SORT_GAP,
  atLeast,
  coerceImportValue,
  detectDateOrder,
  detectHeaderRow,
  distinctChoices,
  defaultNoSeparators,
  inferColumnType,
  isBlankCell,
  levelsToParents,
  normalizeHeaderNames,
  percentScale,
  validateFormula,
  type CellRaw,
  type Column,
  type ColumnOptions,
  type ImportCell,
  type ImportColumnType,
  type Role,
  isSystemType,
} from '@gridworks/shared';
import { type Queryable } from '../db/index.js';
import { badRequest, notFound } from '../errors.js';
import { writeAudit } from './audit.js';
import { insertRows, updateRowCells, type NewRow } from './rowBatch.js';
import { applySchedule } from './schedule.js';
import { loadColumns, loadRawRows } from './sheetData.js';
import type { ParsedFile, ParsedSheet } from './tabularFile.js';
import { createSheetRecord, type ColumnSeed } from '../routes/workspaces.js';

/* ------------------------- upload stash (in memory) ------------------------- */

interface Stashed {
  owner: string;
  fileName: string;
  file: ParsedFile;
  expires: number;
}

const TTL_MS = 20 * 60_000;
const MAX_PER_USER = 4;
const MAX_TOTAL = 40;

/** Parsed uploads wait here between "preview" and "import" so a large file is only sent once. Per process; expires after 20 minutes. */
export class ImportStash {
  private items = new Map<string, Stashed>();

  put(owner: string, fileName: string, file: ParsedFile): string {
    this.sweep();
    const mine = [...this.items.entries()].filter(([, v]) => v.owner === owner).sort((a, b) => a[1].expires - b[1].expires);
    while (mine.length >= MAX_PER_USER) this.items.delete(mine.shift()![0]);
    while (this.items.size >= MAX_TOTAL) this.items.delete(this.items.keys().next().value as string);
    const token = randomUUID();
    this.items.set(token, { owner, fileName, file, expires: Date.now() + TTL_MS });
    return token;
  }

  get(owner: string, token: string): Stashed {
    this.sweep();
    const it = this.items.get(token);
    if (!it || it.owner !== owner) throw notFound('This import has expired. Upload the file again.');
    it.expires = Date.now() + TTL_MS;
    return it;
  }

  delete(token: string) {
    this.items.delete(token);
  }

  private sweep() {
    const now = Date.now();
    for (const [k, v] of this.items) if (v.expires < now) this.items.delete(k);
  }
}

/* ------------------------------- analysis ------------------------------- */

export interface AnalyzedColumn {
  index: number;
  name: string;
  type: ImportColumnType;
  options: ColumnOptions;
  samples: string[];
  blanks: number;
  empty: boolean;
}

export interface Analysis {
  token: string;
  fileName: string;
  kind: 'xlsx' | 'csv';
  sheets: { name: string; rows: number }[];
  sheet: string;
  headerRow: number;
  rowCount: number;
  columns: AnalyzedColumn[];
  /** First data rows as display strings. */
  preview: string[][];
  hasHierarchy: boolean;
}

interface DataRow {
  cells: ImportCell[];
  level: number;
  /** 1-based row number in the file, for messages. */
  fileRow: number;
}

interface View {
  header: ImportCell[];
  width: number;
  rows: DataRow[];
  formats: (string | null)[];
}

export function pickSheet(file: ParsedFile, name?: string): ParsedSheet {
  const s = name === undefined ? file.sheets[0] : file.sheets.find((x) => x.name === name);
  if (!s) throw badRequest('Sheet not found in the uploaded file.');
  return s;
}

function lastFilled(row: readonly ImportCell[]): number {
  for (let i = row.length - 1; i >= 0; i--) if (!isBlankCell(row[i])) return i + 1;
  return 0;
}

export function viewOf(sheet: ParsedSheet, headerRow: number): View {
  if (!Number.isInteger(headerRow) || headerRow < 0 || headerRow > sheet.rows.length) throw badRequest('headerRow is outside the sheet.');
  const header = headerRow > 0 ? sheet.rows[headerRow - 1]! : [];
  const rows: DataRow[] = [];
  let width = lastFilled(header);
  for (let i = headerRow; i < sheet.rows.length; i++) {
    const cells = sheet.rows[i]!;
    const w = lastFilled(cells);
    if (w === 0) continue;
    width = Math.max(width, w);
    rows.push({ cells, level: sheet.levels[i] ?? 0, fileRow: i + 1 });
  }
  if (width > MAX_IMPORT_COLUMNS) throw badRequest(`Too many columns (limit ${MAX_IMPORT_COLUMNS}).`);
  return { header, width, rows, formats: sheet.formats };
}

const colValues = (view: View, index: number): ImportCell[] => view.rows.map((r) => r.cells[index] ?? null);
const display = (v: ImportCell | undefined) => (v === null || v === undefined ? '' : typeof v === 'boolean' ? (v ? 'TRUE' : 'FALSE') : String(v));

export function analyze(token: string, fileName: string, file: ParsedFile, sheetName?: string, headerOverride?: number): Analysis {
  const sheet = pickSheet(file, sheetName);
  const headerRow = headerOverride ?? detectHeaderRow(sheet.rows);
  const view = viewOf(sheet, headerRow);
  const names = normalizeHeaderNames(view.header, view.width);
  const columns: AnalyzedColumn[] = names.map((name, index) => {
    const values = colValues(view, index);
    const blanks = values.filter(isBlankCell).length;
    const inferred = inferColumnType(values, view.formats[index]);
    const samples = values.filter((v) => !isBlankCell(v)).slice(0, 3).map(display);
    const options = inferred.type === 'number' && defaultNoSeparators(name) ? { ...inferred.options, noSeparators: true } : inferred.options;
    return { index, name, type: inferred.type, options, samples, blanks, empty: blanks === values.length };
  });
  return {
    token,
    fileName,
    kind: file.kind,
    sheets: file.sheets.map((s) => ({ name: s.name, rows: s.rows.length })),
    sheet: sheet.name,
    headerRow,
    rowCount: view.rows.length,
    columns,
    preview: view.rows.slice(0, 20).map((r) => Array.from({ length: view.width }, (_, i) => display(r.cells[i]))),
    hasHierarchy: view.rows.some((r) => r.level > 0),
  };
}

/* ------------------------------- shared prep ------------------------------- */

export interface ImportWarning {
  row: number;
  column: string;
  message: string;
}

const MAX_WARNINGS = 50;

class Warnings {
  list: ImportWarning[] = [];
  count = 0;
  add(row: number, column: string, message: string) {
    this.count++;
    if (this.list.length < MAX_WARNINGS) this.list.push({ row, column, message });
  }
}

interface TargetColumn {
  multi?: boolean;
  restrict?: boolean;
  index: number;
  name: string;
  type: ImportColumnType;
  choices?: string[];
  dateOrder: 'mdy' | 'dmy';
  scale: 'fraction' | 'whole';
}

function targetFor(view: View, index: number, name: string, type: ImportColumnType, choices: string[] | undefined): TargetColumn {
  const values = colValues(view, index);
  return { index, name, type, choices, dateOrder: detectDateOrder(values), scale: percentScale(values, view.formats[index]) };
}

/** Convert one cell for a target column; returns undefined (and records a warning) when it can't be used. */
function convert(t: TargetColumn, raw: ImportCell | undefined, fileRow: number, formulaNames: string[], warn: Warnings): CellRaw | undefined {
  if (typeof raw === 'string' && t.type !== 'checkbox' && raw.startsWith('=') && raw.length > 1) {
    const err = validateFormula(raw, formulaNames);
    if (!err) return raw;
    warn.add(fileRow, t.name, `formula skipped (${err})`);
    return undefined;
  }
  const res = coerceImportValue(t.type, raw, { dateOrder: t.dateOrder, percentScale: t.scale, choices: t.choices, multi: t.multi, restrict: t.restrict });
  if (res.ok) return res.value;
  warn.add(fileRow, t.name, `"${display(raw).slice(0, 40)}" ${res.error}; left blank`);
  return undefined;
}

/** Row cells + tree placement. Without hierarchy every row is top-level. */
function planTree(rows: DataRow[], hierarchy: boolean, startSort: number): { parent: number; sort: number }[] {
  if (!hierarchy) return rows.map((_, i) => ({ parent: -1, sort: startSort + (i + 1) * SORT_GAP }));
  const { parents } = levelsToParents(rows.map((r) => r.level));
  const next = new Map<number, number>();
  return parents.map((p) => {
    const n = (next.get(p) ?? 0) + 1;
    next.set(p, n);
    return { parent: p, sort: (p === -1 ? startSort : 0) + n * SORT_GAP };
  });
}

function stripCsvIndent(sheet: ParsedSheet, view: View, hierarchy: boolean): void {
  if (!hierarchy) return;
  for (const r of view.rows) {
    const c = sheet.levelCols[r.fileRow - 1] ?? -1;
    if (c >= 0 && typeof r.cells[c] === 'string') r.cells[c] = (r.cells[c] as string).trimStart();
  }
}

export interface ImportResult {
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  warnings: ImportWarning[];
  warningCount: number;
}

/* ------------------------------ new sheet ------------------------------ */

export interface NewSheetSpec {
  sheet?: string;
  headerRow: number;
  name: string;
  hierarchy: boolean;
  primaryIndex?: number;
  columns: { index: number; name?: string; type: ImportColumnType; choices?: string[]; currency?: boolean; noSeparators?: boolean; include?: boolean }[];
}

const IMPORT_TYPES: ImportColumnType[] = ['text', 'number', 'date', 'checkbox', 'dropdown', 'contact', 'percent'];

export async function importAsNewSheet(
  q: Queryable,
  file: ParsedFile,
  spec: NewSheetSpec,
  target: { workspaceId: string; ownerEmail: string },
): Promise<ImportResult & { sheetId: string }> {
  const sheet = pickSheet(file, spec.sheet);
  const view = viewOf(sheet, spec.headerRow);
  const picked = spec.columns.filter((c) => c.include !== false);
  if (!picked.length) throw badRequest('Choose at least one column to import.');
  const seen = new Set<number>();
  for (const c of picked) {
    if (!Number.isInteger(c.index) || c.index < 0 || c.index >= view.width) throw badRequest('Unknown source column.');
    if (seen.has(c.index)) throw badRequest('A source column was listed twice.');
    seen.add(c.index);
    if (!IMPORT_TYPES.includes(c.type)) throw badRequest(`Invalid column type "${c.type}".`);
  }
  const primaryIndex = spec.primaryIndex !== undefined && seen.has(spec.primaryIndex) ? spec.primaryIndex : picked[0]!.index;
  const fallbackNames = normalizeHeaderNames(view.header, view.width);
  const names = normalizeHeaderNames(
    picked.map((c) => (c.name && c.name.trim() ? c.name : fallbackNames[c.index]!)),
    picked.length,
  );
  const warn = new Warnings();
  const targets: TargetColumn[] = picked.map((c, i) => {
    const type = c.index === primaryIndex && c.type === 'checkbox' ? 'text' : c.type;
    let choices: string[] | undefined;
    if (type === 'dropdown') {
      const all = distinctChoices(colValues(view, c.index), MAX_DROPDOWN_CHOICES + 1);
      choices = c.choices?.length ? c.choices.map((x) => String(x).trim()).filter(Boolean) : all;
      if (choices.length > MAX_DROPDOWN_CHOICES) throw badRequest(`"${names[i]}" has more than ${MAX_DROPDOWN_CHOICES} distinct values; use a text column instead.`);
    }
    return targetFor(view, c.index, names[i]!, type, choices);
  });
  const seeds: ColumnSeed[] = targets.map((t, i) => {
    const options: ColumnOptions = {};
    if (t.type === 'dropdown') options.choices = t.choices ?? [];
    if (t.type === 'number' && picked[i]!.currency) options.currency = true;
    if (t.type === 'number' && (picked[i]!.noSeparators ?? defaultNoSeparators(t.name))) options.noSeparators = true;
    return { name: t.name, type: t.type, options, isPrimary: t.index === primaryIndex, width: Math.max(90, Math.min(300, 40 + t.name.length * 9)) };
  });

  stripCsvIndent(sheet, view, spec.hierarchy);
  const { sheetId, columnIds } = await createSheetRecord(q, { workspaceId: target.workspaceId, name: spec.name, ownerEmail: target.ownerEmail, columns: seeds, blankRows: 0 });
  const ids = view.rows.map(() => randomUUID());
  const tree = planTree(view.rows, spec.hierarchy, 0);
  const newRows: NewRow[] = view.rows.map((r, i) => {
    const cells: Record<string, CellRaw> = {};
    targets.forEach((t, k) => {
      const v = convert(t, r.cells[t.index], r.fileRow, names, warn);
      if (v !== undefined && v !== null) cells[columnIds[k]!] = v;
    });
    return { id: ids[i]!, parentId: tree[i]!.parent < 0 ? null : ids[tree[i]!.parent]!, sortOrder: tree[i]!.sort, cells };
  });
  await insertRows(q, sheetId, newRows, target.ownerEmail);
  await writeAudit(q, [{ sheetId, action: 'sheet.import', newValue: { rows: newRows.length, columns: seeds.length }, userEmail: target.ownerEmail, via: 'api' }]);
  return { sheetId, created: newRows.length, updated: 0, unchanged: 0, skipped: 0, warnings: warn.list, warningCount: warn.count };
}

/* --------------------------- existing sheet --------------------------- */

export interface ExistingSpec {
  sheet?: string;
  headerRow: number;
  mode: 'append' | 'upsert';
  hierarchy: boolean;
  keyColumnId?: string;
  clearBlanks?: boolean;
  mapping: { index: number; columnId: string | null }[];
}

/** Suggest a target column for every source column by (case/punctuation-insensitive) name. */
export function suggestMapping(sourceNames: readonly string[], columns: readonly Column[]): { index: number; columnId: string | null }[] {
  const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]+/g, '');
  const taken = new Set<string>();
  return sourceNames.map((n, index) => {
    const hit = columns.find((c) => c.type !== 'formula' && !taken.has(c.id) && norm(c.name) === norm(n));
    if (hit) taken.add(hit.id);
    return { index, columnId: hit?.id ?? null };
  });
}

const keyOf = (v: CellRaw | undefined): string | null => (v === null || v === undefined ? null : typeof v === 'string' ? `s:${v.trim().toLowerCase()}` : `${typeof v}:${v}`);

export async function importIntoSheet(
  q: Queryable,
  file: ParsedFile,
  spec: ExistingSpec,
  target: { sheetId: string; userEmail: string; role: Role | null },
): Promise<ImportResult> {
  const sheet = pickSheet(file, spec.sheet);
  const view = viewOf(sheet, spec.headerRow);
  if (spec.mode !== 'append' && spec.mode !== 'upsert') throw badRequest('mode must be "append" or "upsert".');
  const columns = await loadColumns(q, target.sheetId);
  const byId = new Map(columns.map((c) => [c.id, c]));
  const mapped = spec.mapping.filter((m) => m.columnId);
  if (!mapped.length) throw badRequest('Map at least one column.');
  const usedTargets = new Set<string>();
  for (const m of mapped) {
    const col = byId.get(m.columnId!);
    if (!col) throw badRequest('Unknown target column.');
    if (col.type === 'formula') throw badRequest(`"${col.name}" is a formula column and cannot be imported into.`);
    if (isSystemType(col.type)) throw badRequest(`"${col.name}" is a system column and cannot be imported into.`);
    if (usedTargets.has(col.id)) throw badRequest(`"${col.name}" is mapped more than once.`);
    if (!Number.isInteger(m.index) || m.index < 0 || m.index >= view.width) throw badRequest('Unknown source column.');
    usedTargets.add(col.id);
  }
  if (spec.mode === 'upsert') {
    if (!spec.keyColumnId || !usedTargets.has(spec.keyColumnId)) throw badRequest('Choose a key column that is also mapped, to update matching rows.');
  }
  const names = columns.map((c) => c.name);
  const warn = new Warnings();
  const targets = new Map<string, TargetColumn>();
  for (const m of mapped) {
    const col = byId.get(m.columnId!)!;
    targets.set(col.id, { ...targetFor(view, m.index, col.name, col.type as ImportColumnType, col.type === 'dropdown' ? col.options.choices : undefined), multi: col.options.multi, restrict: col.options.restrict });
  }
  stripCsvIndent(sheet, view, spec.hierarchy && spec.mode === 'append');

  const cellsOf = (r: DataRow): Map<string, CellRaw | undefined> => {
    const out = new Map<string, CellRaw | undefined>();
    for (const [id, t] of targets) out.set(id, convert(t, r.cells[t.index], r.fileRow, names, warn));
    return out;
  };

  const canEditLocked = atLeast(target.role, 'admin');
  const existing = await loadRawRows(q, target.sheetId);
  const roots = existing.filter((r) => !r.parentId || !existing.some((e) => e.id === r.parentId));
  const startSort = roots.reduce((m, r) => Math.max(m, r.sortOrder), 0);

  const updates = new Map<string, { id: string; cells: Record<string, CellRaw>; changed: { columnId: string; from: CellRaw; to: CellRaw }[]; row: number }>();
  const fresh: { row: DataRow; cells: Record<string, CellRaw> }[] = [];
  let unchanged = 0;
  let skipped = 0;

  if (spec.mode === 'append') {
    for (const r of view.rows) {
      const cells: Record<string, CellRaw> = {};
      for (const [id, v] of cellsOf(r)) if (v !== undefined && v !== null) cells[id] = v;
      fresh.push({ row: r, cells });
    }
  } else {
    const keyId = spec.keyColumnId!;
    const byKey = new Map<string, (typeof existing)[number]>();
    for (const r of existing) {
      const k = keyOf(r.cells[keyId]);
      if (k !== null && !byKey.has(k)) byKey.set(k, r);
    }
    const pendingNew = new Map<string, { row: DataRow; cells: Record<string, CellRaw> }>();
    for (const r of view.rows) {
      const values = cellsOf(r);
      const key = keyOf(values.get(keyId) ?? null);
      if (key === null) {
        skipped++;
        warn.add(r.fileRow, targets.get(keyId)!.name, 'row skipped: key value is blank');
        continue;
      }
      const match = byKey.get(key);
      if (!match) {
        const p = pendingNew.get(key);
        const cells = p?.cells ?? {};
        for (const [id, v] of values) {
          if (v === undefined) continue;
          if (v !== null) cells[id] = v;
          else if (spec.clearBlanks) delete cells[id];
        }
        if (!p) {
          const entry = { row: r, cells };
          pendingNew.set(key, entry);
          fresh.push(entry);
        }
        continue;
      }
      if (match.locked && !canEditLocked) {
        skipped++;
        warn.add(r.fileRow, targets.get(keyId)!.name, 'row skipped: it is locked');
        continue;
      }
      const u = updates.get(match.id) ?? { id: match.id, cells: { ...match.cells }, changed: [], row: r.fileRow };
      for (const [id, v] of values) {
        if (id === keyId || v === undefined) continue;
        if (v === null && !spec.clearBlanks) continue;
        const prev = u.cells[id] ?? null;
        if (prev === v) continue;
        if (v === null) delete u.cells[id];
        else u.cells[id] = v;
        u.changed.push({ columnId: id, from: prev, to: v });
      }
      updates.set(match.id, u);
    }
    for (const u of updates.values()) if (!u.changed.length) unchanged++;
  }

  const changedRows = [...updates.values()].filter((u) => u.changed.length);
  await updateRowCells(q, target.sheetId, changedRows, target.userEmail);
  await writeAudit(
    q,
    changedRows.flatMap((u) => u.changed.map((c) => ({ sheetId: target.sheetId, rowId: u.id, columnId: c.columnId, action: 'cell.update', oldValue: c.from, newValue: c.to, userEmail: target.userEmail, via: 'api' as const }))),
  );

  const ids = fresh.map(() => randomUUID());
  const tree = planTree(fresh.map((f) => f.row), spec.hierarchy && spec.mode === 'append', startSort);
  const newRows: NewRow[] = fresh.map((f, i) => ({ id: ids[i]!, parentId: tree[i]!.parent < 0 ? null : ids[tree[i]!.parent]!, sortOrder: tree[i]!.sort, cells: f.cells }));
  await insertRows(q, target.sheetId, newRows, target.userEmail);
  await writeAudit(q, [
    ...newRows.map((r) => ({ sheetId: target.sheetId, rowId: r.id, action: 'row.create', newValue: r.cells, userEmail: target.userEmail, via: 'api' as const })),
    { sheetId: target.sheetId, action: 'sheet.import', newValue: { mode: spec.mode, created: newRows.length, updated: changedRows.length }, userEmail: target.userEmail, via: 'api' as const },
  ]);
  if (newRows.length || changedRows.length) await q.query('UPDATE sheets SET updated_at = $2 WHERE id = $1', [target.sheetId, new Date().toISOString()]);
  const scheduleEdits = new Map<string, string[]>(changedRows.map((u) => [u.id, u.changed.map((c) => c.columnId)]));
  for (const r of newRows) scheduleEdits.set(r.id, Object.keys(r.cells));
  await applySchedule(q, { sheetId: target.sheetId, userEmail: target.userEmail, via: 'schedule', canEditLocked, edits: scheduleEdits, lenient: true });
  return { created: newRows.length, updated: changedRows.length, unchanged, skipped, warnings: warn.list, warningCount: warn.count };
}
