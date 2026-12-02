import type { CellRaw } from './types.js';

/** A single cell change; `before`/`after` are raw stored values (null = empty). */
export interface CellDelta {
  rowId: string;
  columnId: string;
  before: CellRaw;
  after: CellRaw;
}

/** Enough of a row to recreate it in the same place in the outline. */
export interface RowSnapshot {
  id: string;
  parentId: string | null;
  prevSiblingId: string | null;
  /** Siblings that followed it when it was captured, nearest first. */
  nextSiblingIds: string[];
  cells: Record<string, CellRaw>;
}

export interface MoveStep {
  rowId: string;
  parentId: string | null;
  index: number;
}

export type StylePatch = Record<string, string | boolean | null>;
export interface FormatGroup {
  cells: { rowId: string; columnId: string }[];
  before: StylePatch;
  after: StylePatch;
}

export type TreeOp = 'indent' | 'outdent' | 'move-up' | 'move-down';

export type HistoryEntry =
  | { kind: 'cells'; label: string; deltas: CellDelta[]; created: RowSnapshot[] }
  | { kind: 'rows-deleted'; label: string; rows: RowSnapshot[] }
  | { kind: 'tree'; label: string; op: TreeOp; rowId: string; restore: MoveStep[] }
  | { kind: 'format'; label: string; groups: FormatGroup[] };

/**
 * Bounded undo/redo stacks. The stack only stores entries; the caller performs the (async) work and
 * then calls `settleUndo`/`settleRedo` on success or `drop*` when the server rejected the change.
 */
export class HistoryStack<E = HistoryEntry> {
  private undos: E[] = [];
  private redos: E[] = [];
  constructor(private limit = 100) {}

  get canUndo() {
    return this.undos.length > 0;
  }
  get canRedo() {
    return this.redos.length > 0;
  }
  get undoCount() {
    return this.undos.length;
  }
  get redoCount() {
    return this.redos.length;
  }
  peekUndo(): E | undefined {
    return this.undos[this.undos.length - 1];
  }
  peekRedo(): E | undefined {
    return this.redos[this.redos.length - 1];
  }
  /** Record a new action; redoing is no longer possible. */
  push(e: E) {
    this.undos.push(e);
    if (this.undos.length > this.limit) this.undos.shift();
    this.redos = [];
  }
  /** The top undo entry was reverted successfully: it becomes redoable. */
  settleUndo() {
    const e = this.undos.pop();
    if (e !== undefined) this.redos.push(e);
  }
  /** The top redo entry was re-applied successfully: it becomes undoable again. */
  settleRedo() {
    const e = this.redos.pop();
    if (e !== undefined) this.undos.push(e);
  }
  dropUndo() {
    this.undos.pop();
  }
  dropRedo() {
    this.redos.pop();
  }
  clear() {
    this.undos = [];
    this.redos = [];
  }
  /** Rewrite every entry (e.g. after rows were recreated with new ids). */
  mapAll(fn: (e: E) => E) {
    this.undos = this.undos.map(fn);
    this.redos = this.redos.map(fn);
  }
}

const mapId = (m: Map<string, string>, id: string) => m.get(id) ?? id;
const mapNullable = (m: Map<string, string>, id: string | null) => (id === null ? null : mapId(m, id));
const mapSnapshot = (m: Map<string, string>, s: RowSnapshot): RowSnapshot => ({
  ...s,
  id: mapId(m, s.id),
  parentId: mapNullable(m, s.parentId),
  prevSiblingId: mapNullable(m, s.prevSiblingId),
  nextSiblingIds: s.nextSiblingIds.map((x) => mapId(m, x)),
});

/** Replace row ids (old -> new) everywhere in an entry. */
export function remapRowIds(entry: HistoryEntry, map: Map<string, string>): HistoryEntry {
  if (map.size === 0) return entry;
  switch (entry.kind) {
    case 'cells':
      return { ...entry, deltas: entry.deltas.map((d) => ({ ...d, rowId: mapId(map, d.rowId) })), created: entry.created.map((s) => mapSnapshot(map, s)) };
    case 'rows-deleted':
      return { ...entry, rows: entry.rows.map((s) => mapSnapshot(map, s)) };
    case 'tree':
      return { ...entry, rowId: mapId(map, entry.rowId), restore: entry.restore.map((s) => ({ ...s, rowId: mapId(map, s.rowId), parentId: mapNullable(map, s.parentId) })) };
    case 'format':
      return { ...entry, groups: entry.groups.map((g) => ({ ...g, cells: g.cells.map((c) => ({ ...c, rowId: mapId(map, c.rowId) })) })) };
  }
}

export interface PlannedNewRow {
  cells: Record<string, CellRaw>;
  position: 'above' | 'below' | 'child' | 'top' | 'bottom';
  anchorRowId?: string;
  /** Index of an earlier row in the same batch to anchor to (its id is not known yet). */
  anchorIndex?: number;
}

/**
 * Placement for recreating `snapshots` (in outline order) in one batch. A row goes below its previous
 * sibling, else above its first surviving following sibling, else as the last child of its parent.
 */
export function planRestore(snapshots: RowSnapshot[], existing: Set<string>): PlannedNewRow[] {
  const batch = new Map(snapshots.map((s, i) => [s.id, i]));
  const anchor = (id: string): Pick<PlannedNewRow, 'anchorRowId' | 'anchorIndex'> | null => {
    if (existing.has(id)) return { anchorRowId: id };
    const i = batch.get(id);
    return i === undefined ? null : { anchorIndex: i };
  };
  return snapshots.map((s, i) => {
    const prev = s.prevSiblingId ? anchor(s.prevSiblingId) : null;
    if (prev && (prev.anchorIndex === undefined || prev.anchorIndex < i)) return { cells: s.cells, position: 'below', ...prev };
    for (const nid of s.nextSiblingIds) if (existing.has(nid)) return { cells: s.cells, position: 'above', anchorRowId: nid };
    const parent = s.parentId ? anchor(s.parentId) : null;
    if (parent && (parent.anchorIndex === undefined || parent.anchorIndex < i)) return { cells: s.cells, position: 'child', ...parent };
    return { cells: s.cells, position: 'top' };
  });
}

/**
 * Group cells by the style patch that would undo `patch`. `styleOf` returns the cell's current static
 * style (undefined when unformatted). Each undo patch sets previous values or null to clear.
 */
export function formatGroups(cells: { rowId: string; columnId: string }[], styleOf: (rowId: string, columnId: string) => Record<string, unknown> | undefined, patch: StylePatch): FormatGroup[] {
  const groups = new Map<string, FormatGroup>();
  for (const cell of cells) {
    const style = styleOf(cell.rowId, cell.columnId) ?? {};
    const before: StylePatch = {};
    let changes = false;
    for (const [k, v] of Object.entries(patch)) {
      const prev = (style[k] as string | boolean | undefined) ?? null;
      before[k] = prev;
      if (prev !== v) changes = true;
    }
    if (!changes) continue;
    const key = JSON.stringify(before);
    const g = groups.get(key) ?? { cells: [], before, after: patch };
    g.cells.push(cell);
    groups.set(key, g);
  }
  return [...groups.values()];
}

/** Steps that restore a row (and, for outdent, the siblings it adopted) to their previous place. */
export function planTreeRestore(
  rows: { id: string; parentId: string | null }[],
  rowId: string,
  op: TreeOp,
): MoveStep[] {
  const row = rows.find((r) => r.id === rowId);
  if (!row) return [];
  const siblings = rows.filter((r) => r.parentId === row.parentId);
  const index = siblings.findIndex((r) => r.id === rowId);
  const steps: MoveStep[] = [{ rowId, parentId: row.parentId, index }];
  if (op === 'outdent') siblings.slice(index + 1).forEach((f, i) => steps.push({ rowId: f.id, parentId: row.parentId, index: index + 1 + i }));
  return steps;
}

type OutlineRow = { id: string; parentId: string | null; depth: number; cells: Record<string, CellRaw> };

/** `ids` plus all of their descendants, in outline order (rows must be in outline order). */
export function withDescendants(rows: { id: string; depth: number }[], ids: Iterable<string>): string[] {
  const want = new Set(ids);
  const out: string[] = [];
  let rootDepth = -1;
  for (const r of rows) {
    if (rootDepth >= 0 && r.depth > rootDepth) {
      out.push(r.id);
      continue;
    }
    rootDepth = -1;
    if (want.has(r.id)) {
      rootDepth = r.depth;
      out.push(r.id);
    }
  }
  return out;
}

/** Snapshots (in outline order) of the given rows, with the sibling context needed to restore them. */
export function snapshotRows(rows: OutlineRow[], ids: Iterable<string>): RowSnapshot[] {
  const want = new Set(ids);
  const byParent = new Map<string | null, OutlineRow[]>();
  for (const r of rows) {
    const list = byParent.get(r.parentId);
    if (list) list.push(r);
    else byParent.set(r.parentId, [r]);
  }
  return rows
    .filter((r) => want.has(r.id))
    .map((r) => {
      const sibs = byParent.get(r.parentId)!;
      const i = sibs.indexOf(r);
      return { id: r.id, parentId: r.parentId, prevSiblingId: i > 0 ? sibs[i - 1].id : null, nextSiblingIds: sibs.slice(i + 1).map((x) => x.id), cells: { ...r.cells } };
    });
}
