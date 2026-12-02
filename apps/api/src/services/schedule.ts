import {
  DEFAULT_CALENDAR,
  formatDuration,
  formatLinks,
  makeCalendar,
  normalizeEdit,
  orderTree,
  parseDuration,
  relagDrivingLink,
  recalculate,
  resolvePredecessors,
  ScheduleError,
  scheduleColumnIds,
  validateScheduleSettings,
  isoToDay,
  type CellRaw,
  type Lag,
  type NodePatch,
  type SchedLink,
  type SchedNode,
  type ScheduleSettings,
  type SheetSettings,
} from '@gridworks/shared';
import { bool, json, num, toJson, type Queryable } from '../db/index.js';
import { badRequest, forbidden } from '../errors.js';
import { writeAudit, type AuditInput } from './audit.js';
import { loadColumns } from './sheetData.js';

const MAX_CHANGES = 10_000;
const CHUNK = 500;

export interface ScheduleHookOptions {
  sheetId: string;
  userEmail: string;
  via: NonNullable<AuditInput['via']>;
  canEditLocked: boolean;
  /** Columns the caller just changed, per row. Omit when only the structure changed. */
  edits?: Map<string, Iterable<string>>;
  /** Rows were inserted, moved, deleted or re-parented: refresh predecessor text and recalculate everything. */
  structural?: boolean;
  /** Re-resolve every Predecessors cell (enabling a schedule, imports) and recalculate everything. */
  rebuild?: boolean;
  /** Reject invalid predecessor text with a 400 (default). Imports and forms drop invalid links instead. */
  lenient?: boolean;
}

interface Loaded {
  id: string;
  parentId: string | null;
  sortOrder: number;
  locked: boolean;
  start: string | null;
  end: string | null;
  dur: string | null;
  pred: string | null;
  pct: string | null;
}

export const editsFromUpdates = (rowId: string, updates: Record<string, unknown>) => new Map([[rowId, Object.keys(updates)]]);

export async function loadScheduleSettings(q: Queryable, sheetId: string): Promise<ScheduleSettings | undefined> {
  const r = await q.query<{ settings: unknown }>('SELECT settings FROM sheets WHERE id = $1', [sheetId]);
  const s = json<SheetSettings>(r[0]?.settings, {}).schedule;
  return s?.enabled ? s : undefined;
}

/**
 * Keep a dependency-enabled sheet's dates consistent after a write. Call inside the writing transaction,
 * after the cells/rows were written. Cost is proportional to the rows the change affects (plus one
 * projected read of the sheet); returns the number of cells it changed.
 */
export async function applySchedule(q: Queryable, o: ScheduleHookOptions): Promise<number> {
  const sch = await loadScheduleSettings(q, o.sheetId);
  if (!sch) return 0;
  if (!o.structural && !o.rebuild) {
    const cols = new Set(scheduleColumnIds(sch));
    let touches = false;
    for (const set of o.edits?.values() ?? []) for (const c of set) if (cols.has(c)) touches = true;
    if (!touches) return 0;
  }
  await q.query('SELECT id FROM sheets WHERE id = $1 FOR UPDATE', [o.sheetId]);
  return run(q, sch, o);
}

/** Validate and apply a new schedule setting (call after the settings row was saved; same transaction). */
export async function rebuildSchedule(q: Queryable, sheetId: string, userEmail: string): Promise<number> {
  const sch = await loadScheduleSettings(q, sheetId);
  if (!sch) return 0;
  return run(q, sch, { sheetId, userEmail, via: 'schedule', canEditLocked: true, rebuild: true, lenient: true });
}

export async function checkScheduleSettings(q: Queryable, sheetId: string, raw: unknown): Promise<void> {
  const err = validateScheduleSettings(raw, await loadColumns(q, sheetId));
  if (err) throw badRequest(err);
}

/** Columns that must not be deleted or retyped while a schedule uses them. */
export async function scheduleColumnGuard(q: Queryable, sheetId: string, columnId: string): Promise<void> {
  const r = await q.query<{ settings: unknown }>('SELECT settings FROM sheets WHERE id = $1', [sheetId]);
  const s = json<SheetSettings>(r[0]?.settings, {}).schedule;
  if (s?.enabled && scheduleColumnIds(s).includes(columnId)) throw badRequest('This column is used by the sheet’s dependency schedule. Turn the schedule off first.');
}

function toHttp(e: unknown, rowNo: (id: string) => number | undefined): never {
  if (e instanceof ScheduleError) {
    const rows = (e.rowIds ?? []).map(rowNo).filter((n): n is number => !!n).sort((a, b) => a - b);
    const where = rows.length ? ` (rows ${rows.slice(0, 10).join(', ')}${rows.length > 10 ? ', …' : ''})` : '';
    if (e.code === 'locked') throw forbidden(e.message);
    throw badRequest(e.message + where);
  }
  throw e;
}

async function run(q: Queryable, sch: ScheduleSettings, o: ScheduleHookOptions): Promise<number> {
  const cols = await loadColumns(q, o.sheetId);
  const durType = cols.find((c) => c.id === sch.durationColumnId)?.type;
  const rows = await q.query<Record<string, unknown>>(
    `SELECT id, parent_id, sort_order, locked, cells->>$2 AS s, cells->>$3 AS e, cells->>$4 AS d, cells->>$5 AS p, cells->>$6 AS c FROM sheet_rows WHERE sheet_id = $1`,
    [o.sheetId, sch.startColumnId, sch.endColumnId, sch.durationColumnId, sch.predecessorColumnId, sch.percentColumnId ?? ''],
  );
  const loaded: Loaded[] = rows.map((r) => ({
    id: r.id as string,
    parentId: (r.parent_id as string | null) ?? null,
    sortOrder: num(r.sort_order),
    locked: bool(r.locked),
    start: (r.s as string | null) ?? null,
    end: (r.e as string | null) ?? null,
    dur: (r.d as string | null) ?? null,
    pred: (r.p as string | null) ?? null,
    pct: (r.c as string | null) ?? null,
  }));
  const ordered = orderTree(loaded);
  const rowNumber = new Map(ordered.map((r, i) => [r.id, i + 1]));
  const idForRow = new Map(ordered.map((r, i) => [i + 1, r.id]));
  const byId = new Map(loaded.map((r) => [r.id, r]));
  const parents = new Set(loaded.map((r) => r.parentId).filter((x): x is string => !!x && byId.has(x)));
  const rowNo = (id: string) => rowNumber.get(id);

  const linkRows = await q.query<Record<string, unknown>>('SELECT row_id, pred_row_id, link_type, lag_value, lag_unit FROM row_dependencies WHERE sheet_id = $1 ORDER BY row_id, position', [o.sheetId]);
  const links = new Map<string, SchedLink[]>();
  for (const l of linkRows) {
    const lag: Lag | null = num(l.lag_value) ? { value: num(l.lag_value), unit: l.lag_unit as Lag['unit'] } : null;
    const list = links.get(l.row_id as string) ?? [];
    list.push({ predId: l.pred_row_id as string, type: l.link_type as SchedLink['type'], lag });
    links.set(l.row_id as string, list);
  }

  const editedCols = (id: string) => new Set(o.edits?.get(id) ?? []);
  const linkDirty = new Set<string>();
  const lenient = o.lenient ?? false;
  if (o.rebuild) {
    links.clear();
    for (const r of loaded) linkDirty.add(r.id);
  }
  const parseIds = o.rebuild ? loaded.map((r) => r.id) : [...(o.edits?.keys() ?? [])].filter((id) => editedCols(id).has(sch.predecessorColumnId));
  for (const id of parseIds) {
    const row = byId.get(id);
    if (!row) continue;
    const { links: next, errors } = resolvePredecessors(row.pred ?? '', { selfId: id, idForRow: (n) => idForRow.get(n), isParent: parents.has(id) });
    if (errors.length && !lenient) throw badRequest(`Row ${rowNumber.get(id)} predecessors: ${errors[0]}`);
    linkDirty.add(id);
    if (next.length) links.set(id, next);
    else links.delete(id);
  }

  const cal = makeCalendar(sch.calendar ?? DEFAULT_CALENDAR);
  const nodes: SchedNode[] = loaded.map((r) => {
    const d = parseDuration(r.dur);
    const pct = r.pct === null || r.pct === '' ? null : Number(r.pct);
    return {
      id: r.id,
      parentId: r.parentId && byId.has(r.parentId) ? r.parentId : null,
      start: r.start && !r.start.startsWith('=') && isoToDay(r.start) !== null ? r.start : null,
      end: r.end && !r.end.startsWith('=') && isoToDay(r.end) !== null ? r.end : null,
      duration: d && 'days' in d ? d.days : null,
      percent: pct !== null && Number.isFinite(pct) ? pct : null,
      links: links.get(r.id) ?? [],
      manual: [r.start, r.end, r.dur].some((v) => typeof v === 'string' && v.startsWith('=')),
    };
  });
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const original = new Map(nodes.map((n) => [n.id, { start: n.start, end: n.end, duration: n.duration, percent: n.percent }]));

  try {
    // The caller's own edit: apply Smartsheet's start/end/duration rules to the edited row first.
    for (const [id, set] of o.edits ?? []) {
      const n = nodeById.get(id);
      if (!n || n.manual || parents.has(id)) continue;
      const cs = new Set(set);
      const edited = { start: cs.has(sch.startColumnId), end: cs.has(sch.endColumnId), duration: cs.has(sch.durationColumnId) };
      if (!edited.start && !edited.end && !edited.duration) continue;
      const next = normalizeEdit(cal, { start: n.start, end: n.end, duration: n.duration }, edited);
      n.start = next.start;
      n.end = next.end;
      n.duration = next.duration;
      if (n.links.length && next.start && next.end && !(edited.duration && !edited.start && !edited.end)) {
        const relag = relagDrivingLink(
          cal,
          n.links,
          (pid) => {
            const p = nodeById.get(pid);
            return p ? { start: isoToDay(p.start), end: isoToDay(p.end) } : undefined;
          },
          { start: next.start, end: next.end, duration: next.duration },
          edited,
        );
        if (relag) {
          n.links = relag;
          links.set(id, relag);
          linkDirty.add(id);
        }
      }
    }
    if (o.rebuild) {
      // Rows saved while dependencies were off may lack one of start/end/duration; derive it.
      for (const n of nodes) {
        if (n.manual || parents.has(n.id)) continue;
        const missing = [n.start, n.end, n.duration].filter((v) => v === null).length;
        if (missing !== 1) continue;
        const edited = n.end === null ? { start: true, end: false, duration: false } : n.start === null ? { start: false, end: true, duration: false } : { start: true, end: true, duration: false };
        try {
          Object.assign(n, normalizeEdit(cal, { start: n.start, end: n.end, duration: n.duration }, edited));
        } catch {
          // leave inconsistent rows as they are
        }
      }
    }
    const res = recalculate(nodes, cal, o.structural || o.rebuild ? { all: true, maxChanges: MAX_CHANGES } : { seeds: [...(o.edits?.keys() ?? [])], maxChanges: MAX_CHANGES });
    for (const [id, p] of res.patches) Object.assign(nodeById.get(id)!, p as NodePatch);
  } catch (e) {
    toHttp(e, rowNo);
  }

  const sets = new Map<string, Record<string, CellRaw>>();
  const unsets = new Map<string, string[]>();
  const audits: AuditInput[] = [];
  const put = (id: string, col: string, value: CellRaw | null, old: CellRaw | null, audit: boolean) => {
    if (value === null) unsets.set(id, [...(unsets.get(id) ?? []), col]);
    else sets.set(id, { ...sets.get(id), [col]: value });
    if (audit) audits.push({ sheetId: o.sheetId, rowId: id, columnId: col, action: 'cell.update', oldValue: old, newValue: value, userEmail: o.userEmail, via: 'schedule' });
  };
  for (const n of nodes) {
    const was = original.get(n.id)!;
    const row = byId.get(n.id)!;
    let changed = false;
    if (n.start !== was.start) (put(n.id, sch.startColumnId, n.start, row.start, true), (changed = true));
    if (n.end !== was.end) (put(n.id, sch.endColumnId, n.end, row.end, true), (changed = true));
    if (n.duration !== was.duration) {
      const v = n.duration === null ? null : durType === 'number' ? n.duration : formatDuration(n.duration);
      put(n.id, sch.durationColumnId, v, row.dur, true);
      changed = true;
    }
    if (sch.percentColumnId && n.percent !== was.percent) (put(n.id, sch.percentColumnId, n.percent, row.pct === null ? null : Number(row.pct), true), (changed = true));
    if (changed && row.locked && !o.canEditLocked && !parents.has(n.id) && !o.edits?.has(n.id)) throw forbidden('This change would move a locked row. Only sheet admins can change it.');
  }

  // Predecessor text always mirrors the stored links, using current row numbers.
  const renumber = o.structural || o.rebuild;
  const textIds = renumber ? loaded.filter((r) => r.pred || links.has(r.id)).map((r) => r.id) : [...linkDirty];
  for (const id of textIds) {
    const text = formatLinks(links.get(id) ?? [], (pid) => rowNumber.get(pid));
    const row = byId.get(id)!;
    if (text !== (row.pred ?? '')) put(id, sch.predecessorColumnId, text || null, row.pred, false);
  }

  if (linkDirty.size) {
    const ids = [...linkDirty];
    for (let i = 0; i < ids.length; i += CHUNK) await q.query('DELETE FROM row_dependencies WHERE row_id IN (SELECT jsonb_array_elements_text($1::jsonb))', [toJson(ids.slice(i, i + CHUNK))]);
    const recs = ids.flatMap((id) =>
      (links.get(id) ?? []).map((l, position) => ({ sheet_id: o.sheetId, row_id: id, pred_row_id: l.predId, link_type: l.type, lag_value: l.lag?.value ?? 0, lag_unit: l.lag?.unit ?? 'd', position })),
    );
    for (let i = 0; i < recs.length; i += CHUNK) {
      await q.query(
        `INSERT INTO row_dependencies (sheet_id, row_id, pred_row_id, link_type, lag_value, lag_unit, position)
         SELECT x.sheet_id, x.row_id, x.pred_row_id, x.link_type, x.lag_value, x.lag_unit, x.position
           FROM jsonb_to_recordset($1::jsonb) AS x(sheet_id text, row_id text, pred_row_id text, link_type text, lag_value double precision, lag_unit text, position int)`,
        [toJson(recs.slice(i, i + CHUNK))],
      );
    }
  }

  const touched = [...new Set([...sets.keys(), ...unsets.keys()])];
  const now = new Date().toISOString();
  for (let i = 0; i < touched.length; i += CHUNK) {
    const part = touched.slice(i, i + CHUNK).map((id) => ({ id, s: sets.get(id) ?? {}, u: unsets.get(id) ?? [] }));
    await q.query(
      `UPDATE sheet_rows r SET cells = (r.cells || x.s) - ARRAY(SELECT jsonb_array_elements_text(x.u)), updated_at = $2, updated_by = $3
         FROM jsonb_to_recordset($1::jsonb) AS x(id text, s jsonb, u jsonb) WHERE r.id = x.id AND r.sheet_id = $4`,
      [toJson(part), now, o.userEmail, o.sheetId],
    );
  }
  if (audits.length) await writeAudit(q, audits);
  return audits.length;
}
