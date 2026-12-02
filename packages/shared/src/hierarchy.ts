/**
 * Pure hierarchy operations for rows stored as (parent_id, sort_order).
 * Planners return the minimal set of row updates; callers persist them.
 */
export interface TreeRow {
  id: string;
  parentId: string | null;
  sortOrder: number;
}
export interface RowPlacement {
  id: string;
  parentId: string | null;
  sortOrder: number;
}
export class HierarchyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'HierarchyError';
  }
}

export const SORT_GAP = 1024;
const MIN_GAP = 1e-6;

function childrenIndex<T extends TreeRow>(rows: T[]): Map<string | null, T[]> {
  const ids = new Set(rows.map((r) => r.id));
  const map = new Map<string | null, T[]>();
  for (const r of rows) {
    const key = r.parentId && ids.has(r.parentId) ? r.parentId : null;
    const list = map.get(key) ?? [];
    list.push(r);
    map.set(key, list);
  }
  for (const list of map.values()) list.sort((a, b) => a.sortOrder - b.sortOrder || (a.id < b.id ? -1 : 1));
  return map;
}

/** Depth-first order with derived depth (0 = top level). Orphans are treated as top-level. */
export function orderTree<T extends TreeRow>(rows: T[]): (T & { depth: number })[] {
  const kids = childrenIndex(rows);
  const out: (T & { depth: number })[] = [];
  const seen = new Set<string>();
  const visit = (parent: string | null, depth: number) => {
    for (const r of kids.get(parent) ?? []) {
      if (seen.has(r.id)) continue;
      seen.add(r.id);
      out.push({ ...r, depth });
      visit(r.id, depth + 1);
    }
  };
  visit(null, 0);
  return out;
}

export function descendantIds(rows: TreeRow[], id: string): string[] {
  const kids = childrenIndex(rows);
  const out: string[] = [];
  const stack = [...(kids.get(id) ?? [])];
  while (stack.length) {
    const r = stack.shift()!;
    out.push(r.id);
    stack.unshift(...(kids.get(r.id) ?? []));
  }
  return out;
}

/**
 * Place `movingId` at `index` within the ordered sibling list `siblings` (which must not contain it).
 * Uses the midpoint between neighbours when possible, otherwise renumbers the whole sibling list.
 */
function placeAt(siblings: TreeRow[], index: number, movingId: string, parentId: string | null): RowPlacement[] {
  const prev = siblings[index - 1];
  const next = siblings[index];
  let sortOrder: number | null;
  if (!prev && !next) sortOrder = SORT_GAP;
  else if (!prev) sortOrder = next.sortOrder - SORT_GAP;
  else if (!next) sortOrder = prev.sortOrder + SORT_GAP;
  else sortOrder = next.sortOrder - prev.sortOrder > MIN_GAP * 2 ? (prev.sortOrder + next.sortOrder) / 2 : null;
  if (sortOrder !== null) return [{ id: movingId, parentId, sortOrder }];
  const ordered = [...siblings.slice(0, index).map((s) => s.id), movingId, ...siblings.slice(index).map((s) => s.id)];
  return ordered.map((id, i) => ({ id, parentId, sortOrder: (i + 1) * SORT_GAP }));
}

function find<T extends TreeRow>(rows: T[], id: string): T {
  const r = rows.find((x) => x.id === id);
  if (!r) throw new HierarchyError('Row not found');
  return r;
}

export type InsertPosition = 'above' | 'below' | 'child' | 'top' | 'bottom';

/** Where a new row goes. `newId` is the id the new row will receive. */
export function planInsert(rows: TreeRow[], position: InsertPosition, anchorId: string | null, newId: string): RowPlacement[] {
  const kids = childrenIndex(rows);
  if (position === 'top' || position === 'bottom' || !anchorId) {
    const roots = kids.get(null) ?? [];
    return placeAt(roots, position === 'top' ? 0 : roots.length, newId, null);
  }
  const anchor = find(rows, anchorId);
  if (position === 'child') {
    const children = kids.get(anchor.id) ?? [];
    return placeAt(children, children.length, newId, anchor.id);
  }
  const parentKey = anchor.parentId && rows.some((r) => r.id === anchor.parentId) ? anchor.parentId : null;
  const siblings = kids.get(parentKey) ?? [];
  const idx = siblings.findIndex((s) => s.id === anchor.id);
  return placeAt(siblings, position === 'above' ? idx : idx + 1, newId, parentKey);
}

/** Indent: the row becomes the last child of its previous sibling. Visual order is unchanged. */
export function planIndent(rows: TreeRow[], id: string): RowPlacement[] {
  const kids = childrenIndex(rows);
  const row = find(rows, id);
  const parentKey = row.parentId && rows.some((r) => r.id === row.parentId) ? row.parentId : null;
  const siblings = kids.get(parentKey) ?? [];
  const idx = siblings.findIndex((s) => s.id === id);
  if (idx <= 0) throw new HierarchyError('Cannot indent: the row has no row above it at the same level.');
  const newParent = siblings[idx - 1];
  const newSiblings = kids.get(newParent.id) ?? [];
  return placeAt(newSiblings, newSiblings.length, id, newParent.id);
}

/**
 * Outdent: the row becomes the next sibling of its parent. Rows that followed it under the old
 * parent become its children (appended after its existing children) so visual order is unchanged.
 */
export function planOutdent(rows: TreeRow[], id: string): RowPlacement[] {
  const kids = childrenIndex(rows);
  const row = find(rows, id);
  if (!row.parentId || !rows.some((r) => r.id === row.parentId)) {
    throw new HierarchyError('Cannot outdent: the row is already at the top level.');
  }
  const parent = find(rows, row.parentId);
  const grandKey = parent.parentId && rows.some((r) => r.id === parent.parentId) ? parent.parentId : null;
  const oldSiblings = kids.get(parent.id) ?? [];
  const idx = oldSiblings.findIndex((s) => s.id === id);
  const following = oldSiblings.slice(idx + 1);

  const grandSiblings = (kids.get(grandKey) ?? []).filter((s) => s.id !== id);
  const pIdx = grandSiblings.findIndex((s) => s.id === parent.id);
  const updates = placeAt(grandSiblings, pIdx + 1, id, grandKey);

  if (following.length) {
    const ownChildren = kids.get(id) ?? [];
    let last = ownChildren.length ? ownChildren[ownChildren.length - 1].sortOrder : 0;
    for (const f of following) {
      last += SORT_GAP;
      updates.push({ id: f.id, parentId: id, sortOrder: last });
    }
  }
  return updates;
}

/** Move a row (with its subtree) to `index` among the children of `parentId`. */
export function planMove(rows: TreeRow[], id: string, parentId: string | null, index: number): RowPlacement[] {
  find(rows, id);
  if (parentId) {
    find(rows, parentId);
    if (parentId === id || descendantIds(rows, id).includes(parentId)) {
      throw new HierarchyError('Cannot move a row under itself or one of its descendants.');
    }
  }
  const kids = childrenIndex(rows);
  const siblings = (kids.get(parentId) ?? []).filter((s) => s.id !== id);
  const clamped = Math.max(0, Math.min(index, siblings.length));
  return placeAt(siblings, clamped, id, parentId);
}

/** Swap a row with its previous (-1) or next (+1) sibling. Returns [] when already at the edge. */
export function planShift(rows: TreeRow[], id: string, direction: -1 | 1): RowPlacement[] {
  const row = find(rows, id);
  const kids = childrenIndex(rows);
  const parentKey = row.parentId && rows.some((r) => r.id === row.parentId) ? row.parentId : null;
  const siblings = kids.get(parentKey) ?? [];
  const idx = siblings.findIndex((s) => s.id === id);
  const target = idx + direction;
  if (target < 0 || target >= siblings.length) return [];
  return planMove(rows, id, parentKey, target);
}

/**
 * Drop the descendants of collapsed rows. `rows` may be a filtered subset; `tree` (default `rows`)
 * supplies the full parent links so a collapsed grandparent still hides a match whose parent is filtered out.
 */
export function hideCollapsed<T extends { id: string; parentId: string | null }>(
  rows: readonly T[],
  collapsed: ReadonlySet<string>,
  tree: readonly { id: string; parentId: string | null }[] = rows,
): T[] {
  if (collapsed.size === 0) return [...rows];
  const parentOf = new Map(tree.map((r) => [r.id, r.parentId]));
  const hidden = new Map<string, boolean>();
  const isHidden = (id: string): boolean => {
    const known = hidden.get(id);
    if (known !== undefined) return known;
    hidden.set(id, false); // guards against parent cycles
    const parent = parentOf.get(id) ?? null;
    const result = parent !== null && parentOf.has(parent) && (collapsed.has(parent) || isHidden(parent));
    hidden.set(id, result);
    return result;
  };
  return rows.filter((r) => !isHidden(r.id));
}

/** Apply placements to an in-memory list (useful for tests and optimistic UI). */
export function applyPlacements<T extends TreeRow>(rows: T[], updates: RowPlacement[]): T[] {
  const byId = new Map(updates.map((u) => [u.id, u]));
  return rows.map((r) => {
    const u = byId.get(r.id);
    return u ? { ...r, parentId: u.parentId, sortOrder: u.sortOrder } : r;
  });
}
