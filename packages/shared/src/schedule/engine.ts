import { dayToIso, isoToDay, ScheduleError, type Calendar } from './calendar.js';
import { durationSpan, lagWorkDays, type SchedLink } from './predecessors.js';

/** One schedule row. Dates are ISO strings, duration is in working days. */
export interface SchedNode {
  id: string;
  parentId: string | null;
  start: string | null;
  end: string | null;
  duration: number | null;
  percent: number | null;
  links: SchedLink[];
  /** Rows whose schedule cells hold formulas are left alone (treated as undated). */
  manual?: boolean;
}

export interface NodePatch {
  start?: string | null;
  end?: string | null;
  duration?: number | null;
  percent?: number | null;
}

interface W {
  start: number | null;
  end: number | null;
  dur: number | null;
  pct: number | null;
}

const MAX_DEPTH = 200;

/** Graph of "u's values feed v's values" edges: link predecessor → successor, child → parent. */
export interface ScheduleGraph {
  byId: Map<string, SchedNode>;
  kids: Map<string, string[]>;
  dependents: Map<string, string[]>;
  /** Start-type links a leaf inherits from its ancestors. */
  inherited: Map<string, SchedLink[]>;
}

export function buildGraph(nodes: readonly SchedNode[]): ScheduleGraph {
  const byId = new Map(nodes.map((n) => [n.id, n]));
  const kids = new Map<string, string[]>();
  for (const n of nodes) {
    if (n.parentId && byId.has(n.parentId)) {
      const list = kids.get(n.parentId);
      if (list) list.push(n.id);
      else kids.set(n.parentId, [n.id]);
    }
  }
  const inherited = new Map<string, SchedLink[]>();
  const inheritedOf = (id: string): SchedLink[] => {
    const memo = inherited.get(id);
    if (memo) return memo;
    const chain: SchedNode[] = [];
    let cur = byId.get(id);
    while (cur && cur.parentId && byId.has(cur.parentId) && chain.length < MAX_DEPTH) {
      cur = byId.get(cur.parentId)!;
      chain.push(cur);
    }
    const out = chain.flatMap((p) => p.links.filter((l) => l.type === 'FS' || l.type === 'SS'));
    inherited.set(id, out);
    return out;
  };
  const dependents = new Map<string, Set<string>>();
  const add = (from: string, to: string) => {
    const s = dependents.get(from);
    if (s) s.add(to);
    else dependents.set(from, new Set([to]));
  };
  for (const n of nodes) {
    if (n.parentId && byId.has(n.parentId)) add(n.id, n.parentId);
    const isParent = kids.has(n.id);
    const links = isParent ? [] : [...n.links, ...inheritedOf(n.id)];
    for (const l of links) if (byId.has(l.predId) && l.predId !== n.id) add(l.predId, n.id);
  }
  return { byId, kids, dependents: new Map([...dependents].map(([k, v]) => [k, [...v]])), inherited };
}

const toW = (n: SchedNode): W => ({ start: isoToDay(n.start), end: isoToDay(n.end), dur: n.duration, pct: n.percent });
const sameW = (a: W, b: W) => a.start === b.start && a.end === b.end && a.dur === b.dur && a.pct === b.pct;

/** Candidate start day a link imposes on a successor of the given duration (in working days; null if the predecessor is undated). */
export function linkStart(cal: Calendar, link: SchedLink, pred: { start: number | null; end: number | null }, span: number): number | null {
  if (pred.start === null || pred.end === null) return null;
  const lag = lagWorkDays(link.lag);
  switch (link.type) {
    case 'FS':
      return cal.addWork(pred.end, 1 + lag);
    case 'SS':
      return cal.addWork(pred.start, lag);
    case 'FF':
      return cal.startFor(cal.addWorkEnd(pred.end, lag), span);
    case 'SF':
      return cal.startFor(cal.addWorkEnd(pred.start, lag - 1), span);
  }
}

export interface RecalcOptions {
  /** Rows whose own values changed; their dependents are recomputed. Ignored when `all` is set. */
  seeds?: Iterable<string>;
  /** Recompute every row (enabling dependencies, imports, structural edits). */
  all?: boolean;
  /** Abort when more rows than this would change. */
  maxChanges?: number;
}

export interface RecalcResult {
  patches: Map<string, NodePatch>;
  /** Rows examined (the affected closure). */
  visited: number;
}

/**
 * Recompute dates, durations and roll-ups for the rows affected by `seeds`, following successors and parents.
 * Work is proportional to the affected rows (cut off wherever a row's result does not change), not the sheet.
 * Throws ScheduleError('cycle') when the affected rows contain a dependency cycle.
 */
export function recalculate(nodes: readonly SchedNode[], cal: Calendar, opts: RecalcOptions = {}): RecalcResult {
  const g = buildGraph(nodes);
  const seedIds = opts.all ? nodes.map((n) => n.id) : [...(opts.seeds ?? [])].filter((id) => g.byId.has(id));
  const closure = new Set<string>();
  const stack = [...seedIds];
  for (const id of seedIds) closure.add(id);
  while (stack.length) {
    const id = stack.pop()!;
    for (const d of g.dependents.get(id) ?? []) {
      if (!closure.has(d)) {
        closure.add(d);
        stack.push(d);
      }
    }
  }
  const indeg = new Map<string, number>();
  for (const id of closure) indeg.set(id, 0);
  for (const id of closure) for (const d of g.dependents.get(id) ?? []) indeg.set(d, (indeg.get(d) ?? 0) + 1);
  const queue = [...closure].filter((id) => indeg.get(id) === 0);
  const order: string[] = [];
  for (let i = 0; i < queue.length; i++) {
    const id = queue[i];
    order.push(id);
    for (const d of g.dependents.get(id) ?? []) {
      const left = indeg.get(d)! - 1;
      indeg.set(d, left);
      if (left === 0) queue.push(d);
    }
  }
  if (order.length < closure.size) {
    const done = new Set(order);
    const cyc = [...closure].filter((id) => !done.has(id));
    throw new ScheduleError('cycle', 'These predecessors would create a circular dependency.', cyc.slice(0, 20));
  }

  const cur = new Map<string, W>();
  const get = (id: string): W => {
    let w = cur.get(id);
    if (!w) {
      w = toW(g.byId.get(id)!);
      cur.set(id, w);
    }
    return w;
  };
  const dirty = new Set<string>(opts.all ? closure : seedIds);
  for (const id of seedIds) for (const d of g.dependents.get(id) ?? []) dirty.add(d);

  const patches = new Map<string, NodePatch>();
  for (const id of order) {
    if (!dirty.has(id)) continue;
    const node = g.byId.get(id)!;
    if (node.manual) continue;
    const before = get(id);
    const after = g.kids.has(id) ? rollUp(g, cal, id, get) : leaf(g, cal, node, before, get);
    if (sameW(before, after)) continue;
    cur.set(id, after);
    for (const d of g.dependents.get(id) ?? []) dirty.add(d);
  }
  for (const [id, w] of cur) {
    const node = g.byId.get(id)!;
    const orig = toW(node);
    if (sameW(orig, w)) continue;
    const p: NodePatch = {};
    if (w.start !== orig.start) p.start = w.start === null ? null : dayToIso(w.start);
    if (w.end !== orig.end) p.end = w.end === null ? null : dayToIso(w.end);
    if (w.dur !== orig.dur) p.duration = w.dur;
    if (w.pct !== orig.pct) p.percent = w.pct;
    patches.set(id, p);
    if (opts.maxChanges !== undefined && patches.size > opts.maxChanges) {
      throw new ScheduleError('limit', `This change would recalculate more than ${opts.maxChanges} rows.`);
    }
  }
  return { patches, visited: closure.size };
}

function leaf(g: ScheduleGraph, cal: Calendar, node: SchedNode, w: W, get: (id: string) => W): W {
  const own = node.links;
  const inh = g.inherited.get(node.id) ?? [];
  if (!own.length && !inh.length) return w;
  const span = w.dur !== null ? durationSpan(w.dur) : w.start !== null && w.end !== null ? Math.max(1, cal.workdays(w.start, w.end)) : 1;
  let ownStart: number | null = null;
  for (const l of own) {
    if (!g.byId.has(l.predId)) continue;
    const s = linkStart(cal, l, get(l.predId), span);
    if (s !== null && (ownStart === null || s > ownStart)) ownStart = s;
  }
  let floor: number | null = null;
  for (const l of inh) {
    if (!g.byId.has(l.predId)) continue;
    const s = linkStart(cal, l, get(l.predId), span);
    if (s !== null && (floor === null || s > floor)) floor = s;
  }
  let start: number | null = ownStart;
  if (floor !== null) start = start === null ? (w.start === null ? floor : Math.max(w.start, floor)) : Math.max(start, floor);
  if (start === null) return w;
  start = cal.snapForward(start);
  return { start, end: cal.finish(start, span), dur: w.dur ?? span, pct: w.pct };
}

function rollUp(g: ScheduleGraph, cal: Calendar, id: string, get: (id: string) => W): W {
  const w = get(id);
  let start: number | null = null;
  let end: number | null = null;
  let weight = 0;
  let done = 0;
  let any = false;
  let plain = 0;
  let plainN = 0;
  const kids = g.kids.get(id)!.map(get);
  for (const k of kids) {
    if (k.start !== null && k.end !== null) {
      start = start === null ? k.start : Math.min(start, k.start);
      end = end === null ? k.end : Math.max(end, k.end);
    }
    if (k.pct !== null) any = true;
    const wt = Math.max(k.dur ?? 0, 0);
    weight += wt;
    done += wt * (k.pct ?? 0);
    plain += k.pct ?? 0;
    plainN++;
  }
  if (start === null || end === null) return { ...w, pct: any ? (weight > 0 ? done / weight : plain / plainN) : w.pct };
  const pct = any ? Math.round((weight > 0 ? done / weight : plain / plainN) * 10_000) / 10_000 : w.pct;
  return { start, end, dur: cal.workdays(start, end), pct };
}
