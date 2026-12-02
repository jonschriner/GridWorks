import type { Calendar } from './calendar.js';
import { isoToDay } from './calendar.js';
import { buildGraph, type SchedNode } from './engine.js';
import { durationSpan, lagWorkDays, type LinkType } from './predecessors.js';

interface Edge {
  from: string;
  to: string;
  type: LinkType;
  lag: number;
}

/**
 * Critical-path rows: dependent leaf tasks with no total float (they cannot slip without moving the project finish).
 * Links from a parent row count from the leaves that define the parent's start/finish. Cycles yield an empty set.
 */
export function criticalPath(nodes: readonly SchedNode[], cal: Calendar): Set<string> {
  const g = buildGraph(nodes);
  const span = new Map<string, number>();
  const es = new Map<string, number>();
  const ef = new Map<string, number>();
  const leaves: string[] = [];
  for (const n of nodes) {
    const s = isoToDay(n.start);
    const e = isoToDay(n.end);
    if (g.kids.has(n.id) || s === null || e === null) continue;
    leaves.push(n.id);
    es.set(n.id, s);
    ef.set(n.id, e);
    span.set(n.id, n.duration !== null ? durationSpan(n.duration) : Math.max(1, cal.workdays(s, e)));
  }
  const leafUnder = (id: string, out: string[] = []): string[] => {
    for (const k of g.kids.get(id) ?? []) {
      if (g.kids.has(k)) leafUnder(k, out);
      else if (es.has(k)) out.push(k);
    }
    return out;
  };
  const edges: Edge[] = [];
  for (const id of leaves) {
    const node = g.byId.get(id)!;
    for (const l of [...node.links, ...(g.inherited.get(id) ?? [])]) {
      if (!g.byId.has(l.predId)) continue;
      const lag = lagWorkDays(l.lag);
      const pred = g.byId.get(l.predId)!;
      let sources: string[];
      if (g.kids.has(l.predId)) {
        const useEnd = l.type === 'FS' || l.type === 'FF';
        const target = isoToDay(useEnd ? pred.end : pred.start);
        sources = leafUnder(l.predId).filter((k) => (useEnd ? ef.get(k) : es.get(k)) === target);
      } else sources = es.has(l.predId) ? [l.predId] : [];
      for (const from of sources) edges.push({ from, to: id, type: l.type, lag });
    }
  }
  if (!edges.length) return new Set();
  const out = new Map<string, Edge[]>();
  const indeg = new Map<string, number>(leaves.map((id) => [id, 0]));
  for (const e of edges) {
    (out.get(e.from) ?? out.set(e.from, []).get(e.from)!).push(e);
    indeg.set(e.to, (indeg.get(e.to) ?? 0) + 1);
  }
  const order = leaves.filter((id) => indeg.get(id) === 0);
  for (let i = 0; i < order.length; i++) {
    for (const e of out.get(order[i]) ?? []) {
      const left = indeg.get(e.to)! - 1;
      indeg.set(e.to, left);
      if (left === 0) order.push(e.to);
    }
  }
  if (order.length < leaves.length) return new Set();

  let projectEnd = -Infinity;
  for (const id of leaves) projectEnd = Math.max(projectEnd, ef.get(id)!);
  const lf = new Map<string, number>();
  const ls = new Map<string, number>();
  for (let i = order.length - 1; i >= 0; i--) {
    const id = order[i];
    const sp = span.get(id)!;
    let late = projectEnd;
    for (const e of out.get(id) ?? []) {
      const lsv = ls.get(e.to)!;
      const lfv = lf.get(e.to)!;
      let cand: number;
      switch (e.type) {
        case 'FS':
          cand = cal.addWorkEnd(lsv, -(1 + e.lag));
          break;
        case 'SS':
          cand = cal.finish(cal.addWork(lsv, -e.lag), sp);
          break;
        case 'FF':
          cand = cal.addWorkEnd(lfv, -e.lag);
          break;
        default:
          cand = cal.finish(cal.addWork(lfv, 1 - e.lag), sp);
      }
      late = Math.min(late, cand);
    }
    lf.set(id, late);
    ls.set(id, cal.startFor(late, sp));
  }
  const linked = new Set<string>();
  for (const e of edges) {
    linked.add(e.from);
    linked.add(e.to);
  }
  const critical = new Set<string>();
  for (const id of linked) if (cal.steps(ef.get(id)!, lf.get(id)!) <= 0 && lf.get(id)! <= ef.get(id)!) critical.add(id);
  return critical;
}
