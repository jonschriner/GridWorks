import { forEachNode, parseFormula, type Node } from './parser.js';
import type { EngineColumn } from './engine.js';

const CROSS_ROW_FUNCTIONS = new Set(['CHILDREN', 'PARENT', 'SIBLINGS', 'ANCESTORS', 'DESCENDANTS', 'HASCHILDREN']);

export interface DeltaColumnPlan {
  /** False when the edit can change values in rows other than the edited ones (or cannot be analysed). */
  ok: boolean;
  /** Columns whose values may change on the edited rows: the edited columns plus every formula column downstream. */
  columnIds: string[];
}

/**
 * Decides whether an edit to `editedColumnIds` can be answered by recomputing only the edited rows.
 * Column formulas that read other rows (column ranges, CHILDREN/PARENT, {cross-sheet} references) and everything
 * that depends on them are "wide"; if the edit reaches a wide column its values may change anywhere, so `ok` is false.
 * Cell-level formulas are not analysed: callers must fall back when any exist.
 */
export function planDeltaColumns(columns: EngineColumn[], editedColumnIds: Iterable<string>): DeltaColumnPlan {
  const byName = new Map(columns.map((c) => [c.name.trim().toLowerCase(), c.id]));
  const deps = new Map<string, Set<string>>();
  const wide = new Set<string>();
  for (const c of columns) {
    if (c.type !== 'formula' || !c.formula) continue;
    let node: Node;
    try {
      node = parseFormula(c.formula);
    } catch {
      wide.add(c.id);
      continue;
    }
    const d = new Set<string>();
    const add = (name: string) => {
      const id = byName.get(name.trim().toLowerCase());
      if (id) d.add(id);
    };
    forEachNode(node, (n) => {
      if (n.k === 'ref') add(n.name);
      else if (n.k === 'rowrange') {
        add(n.from);
        add(n.to);
      } else if (n.k === 'colrange') {
        wide.add(c.id);
        const i = columns.findIndex((x) => x.id === byName.get(n.from.trim().toLowerCase()));
        const j = columns.findIndex((x) => x.id === byName.get(n.to.trim().toLowerCase()));
        if (i >= 0 && j >= 0) for (let k = Math.min(i, j); k <= Math.max(i, j); k++) d.add(columns[k].id);
      } else if (n.k === 'xref') wide.add(c.id);
      else if (n.k === 'call' && CROSS_ROW_FUNCTIONS.has(n.name)) wide.add(c.id);
    });
    deps.set(c.id, d);
  }
  // Anything reading a wide column inherits its dependence on other rows.
  for (let changed = true; changed; ) {
    changed = false;
    for (const [id, d] of deps) if (!wide.has(id) && [...d].some((x) => wide.has(x))) wide.add(id), (changed = true);
  }
  const dirty = new Set(editedColumnIds);
  for (let changed = true; changed; ) {
    changed = false;
    for (const [id, d] of deps) if (!dirty.has(id) && [...d].some((x) => dirty.has(x))) dirty.add(id), (changed = true);
  }
  const ok = ![...dirty].some((id) => wide.has(id));
  return { ok, columnIds: [...dirty] };
}
