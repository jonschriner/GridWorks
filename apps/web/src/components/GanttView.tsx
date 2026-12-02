import { useEffect, useMemo, useRef, useState } from 'react';
import {
  DEFAULT_CALENDAR,
  criticalPath,
  dayToIso,
  formatDuration,
  makeCalendar,
  parseDuration,
  resolvePredecessors,
  type Column,
  type LinkType,
  type Row,
  type SchedNode,
  type ScheduleSettings,
  type SheetSettings,
} from '@gridworks/shared';
import { formatDate } from '../format';
import { ScheduleDialog } from './ScheduleDialog';

interface Props {
  columns: Column[];
  rows: Row[]; // visible rows in tree order
  allRows: Row[]; // every row in tree order (row numbers, dependencies)
  hasChildren: Set<string>;
  collapsed: Set<string>;
  onToggle: (rowId: string) => void;
  settings: SheetSettings['gantt'];
  onSettings: (g: NonNullable<SheetSettings['gantt']>) => void;
  selectedRowId: string | null;
  onSelectRow: (rowId: string) => void;
  schedule?: ScheduleSettings;
  canEdit: boolean;
  canEditColumns: boolean;
  canEditLocked: boolean;
  onUpdateRow: (rowId: string, cells: Record<string, unknown>) => Promise<unknown>;
  onSaveSchedule: (s: ScheduleSettings) => Promise<unknown>;
  onCreateColumn: (name: string, type: 'date' | 'text' | 'percent') => Promise<string | undefined>;
}

const ROW_H = 32;
const HEAD_H = 48;
const LEFT_W = 300;
const DAY = 86_400_000;
const ZOOM = { day: 28, week: 10, month: 3.5, quarter: 1.2 } as const;
type Zoom = keyof typeof ZOOM;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const toDay = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / DAY;
const fromDay = (d: number) => new Date(d * DAY);
const dayOf = (v: unknown) => (typeof v === 'string' && ISO.test(v) ? toDay(v) : null);

interface Drag {
  rowId: string;
  mode: 'move' | 'start' | 'end';
  x0: number;
  start: number;
  end: number;
  delta: number;
}

export function GanttView(props: Props) {
  const { columns, rows, schedule } = props;
  const sched = schedule?.enabled ? schedule : undefined;
  const dateCols = columns.filter((c) => c.type === 'date' || (c.type === 'formula' && c.options.format === 'date'));
  const startId = sched?.startColumnId ?? props.settings?.startColumnId ?? dateCols[0]?.id;
  const endId = sched?.endColumnId ?? props.settings?.endColumnId ?? dateCols[1]?.id ?? dateCols[0]?.id;
  const baseStartId = props.settings?.baselineStartColumnId;
  const baseEndId = props.settings?.baselineEndColumnId;
  const primary = columns.find((c) => c.isPrimary);
  const pctCol = (sched?.percentColumnId && columns.find((c) => c.id === sched.percentColumnId)) || columns.find((c) => c.type === 'percent');
  const [zoom, setZoom] = useState<Zoom>('week');
  const [showCritical, setShowCritical] = useState(false);
  const [showLinks, setShowLinks] = useState(true);
  const [dialog, setDialog] = useState(false);
  const [drag, setDrag] = useState<Drag | null>(null);
  const [error, setError] = useState<string | null>(null);
  const scroller = useRef<HTMLDivElement>(null);
  const px = ZOOM[zoom];
  const cal = useMemo(() => makeCalendar(sched?.calendar ?? DEFAULT_CALENDAR), [sched?.calendar]);
  const gSettings = (patch: Partial<NonNullable<SheetSettings['gantt']>>) => props.onSettings({ ...props.settings, startColumnId: startId, endColumnId: endId, ...patch });

  const spans = useMemo(
    () =>
      rows.map((r, index) => {
        const sd = dayOf(r.values[startId ?? '']);
        const ed = dayOf(r.values[endId ?? '']) ?? sd;
        const bs = dayOf(r.values[baseStartId ?? '']);
        const be = dayOf(r.values[baseEndId ?? '']) ?? bs;
        return { row: r, index, start: sd ?? ed, end: ed !== null && sd !== null && ed < sd ? sd : ed, bStart: bs, bEnd: be };
      }),
    [rows, startId, endId, baseStartId, baseEndId],
  );
  const spanOf = useMemo(() => new Map(spans.map((s) => [s.row.id, s])), [spans]);

  // Dependencies, resolved from the Predecessors text with whole-sheet row numbers.
  const links = useMemo(() => {
    const out: { from: string; to: string; type: LinkType }[] = [];
    if (!sched) return out;
    const idForRow = (n: number) => props.allRows[n - 1]?.id;
    const parents = new Set(props.allRows.filter((r, i) => props.allRows[i + 1] && props.allRows[i + 1].depth > r.depth).map((r) => r.id));
    for (const r of props.allRows) {
      const text = r.values[sched.predecessorColumnId];
      if (typeof text !== 'string' || !text.trim()) continue;
      for (const l of resolvePredecessors(text, { selfId: r.id, idForRow, isParent: parents.has(r.id) }).links) out.push({ from: l.predId, to: r.id, type: l.type });
    }
    return out;
  }, [sched, props.allRows]);

  const critical = useMemo(() => {
    if (!sched || !showCritical) return new Set<string>();
    const idForRow = (n: number) => props.allRows[n - 1]?.id;
    const nodes: SchedNode[] = props.allRows.map((r) => {
      const d = parseDuration(r.values[sched.durationColumnId]);
      const text = r.values[sched.predecessorColumnId];
      const s = r.values[sched.startColumnId];
      const e = r.values[sched.endColumnId];
      return {
        id: r.id,
        parentId: r.parentId,
        start: dayOf(s) === null ? null : (s as string),
        end: dayOf(e) === null ? null : (e as string),
        duration: d && 'days' in d ? d.days : null,
        percent: null,
        links: typeof text === 'string' && text.trim() ? resolvePredecessors(text, { selfId: r.id, idForRow }).links : [],
      };
    });
    try {
      return criticalPath(nodes, cal);
    } catch {
      return new Set<string>();
    }
  }, [sched, showCritical, props.allRows, cal]);

  const days = spans.flatMap((s) => [...(s.start !== null ? [s.start, s.end!] : []), ...(s.bStart !== null ? [s.bStart, s.bEnd!] : [])]);
  const todayDay = Math.floor(Date.now() / DAY);
  const min = (days.length ? Math.min(...days, todayDay) : todayDay) - 7;
  const max = (days.length ? Math.max(...days, todayDay) : todayDay + 30) + 14;
  const width = (max - min + 1) * px;
  const height = rows.length * ROW_H;
  const x = (d: number) => (d - min) * px;

  const months: { x: number; label: string }[] = [];
  const ticks: { x: number; label: string }[] = [];
  for (let d = min; d <= max; d++) {
    const date = fromDay(d);
    const daysInMonth = new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth() + 1, 0)).getUTCDate();
    const roomForLabel = (daysInMonth - date.getUTCDate() + 1) * px > 80;
    if (date.getUTCDate() === 1 || (d === min && roomForLabel)) months.push({ x: x(d), label: date.toLocaleDateString(undefined, { month: 'short', year: 'numeric', timeZone: 'UTC' }) });
    if (zoom === 'day') ticks.push({ x: x(d), label: String(date.getUTCDate()) });
    else if (zoom === 'week' && date.getUTCDay() === 1) ticks.push({ x: x(d), label: `${date.getUTCMonth() + 1}/${date.getUTCDate()}` });
  }

  const goToday = () => {
    const el = scroller.current;
    if (el) el.scrollLeft = Math.max(0, LEFT_W + x(todayDay) - (el.clientWidth - LEFT_W) / 2);
  };
  useEffect(goToday, [zoom]); // eslint-disable-line react-hooks/exhaustive-deps

  async function commitDrag(d: Drag) {
    const s = d.mode === 'end' ? d.start : d.start + d.delta;
    const e = d.mode === 'start' ? d.end : d.end + d.delta;
    if (!startId || !endId) return;
    let cells: Record<string, unknown>;
    if (sched) {
      if (d.mode === 'move') cells = { [startId]: dayToIso(s) };
      else if (d.mode === 'end') cells = { [endId]: dayToIso(e) };
      else cells = { [startId]: dayToIso(s), [sched.durationColumnId]: formatDuration(Math.max(1, cal.workdays(cal.snapForward(s), cal.snapBack(e)))) };
    } else cells = d.mode === 'move' ? { [startId]: dayToIso(s), [endId]: dayToIso(e) } : d.mode === 'start' ? { [startId]: dayToIso(s) } : { [endId]: dayToIso(e) };
    setError(null);
    try {
      await props.onUpdateRow(d.rowId, cells);
    } catch (err) {
      setError((err as Error).message);
    }
  }

  const dragRef = useRef<Drag | null>(null);
  dragRef.current = drag;
  const commitRef = useRef(commitDrag);
  commitRef.current = commitDrag;
  const dragging = drag !== null;
  useEffect(() => {
    if (!dragging) return;
    const move = (e: PointerEvent) => setDrag((d) => (d ? { ...d, delta: Math.round((e.clientX - d.x0) / px) } : d));
    const up = () => {
      const d = dragRef.current;
      setDrag(null);
      if (d && d.delta !== 0) void commitRef.current(d);
    };
    window.addEventListener('pointermove', move);
    window.addEventListener('pointerup', up, { once: true });
    return () => {
      window.removeEventListener('pointermove', move);
      window.removeEventListener('pointerup', up);
    };
  }, [dragging, px]);

  const draggable = (r: Row) => props.canEdit && !props.hasChildren.has(r.id) && (!r.locked || props.canEditLocked);
  const startDrag = (e: React.PointerEvent, r: Row, mode: Drag['mode'], start: number, end: number) => {
    if (!draggable(r) || e.button !== 0) return;
    e.preventDefault();
    e.stopPropagation();
    setDrag({ rowId: r.id, mode, x0: e.clientX, start, end, delta: 0 });
  };

  if (dateCols.length === 0) return <div className="empty-view">Add a Date column to use the Gantt view.</div>;

  const bounds = (id: string) => {
    const s = spanOf.get(id);
    if (!s || s.start === null || s.end === null) return null;
    const shift = drag && drag.rowId === id ? drag : null;
    const st = shift && shift.mode !== 'end' ? s.start + shift.delta : s.start;
    const en = shift && shift.mode !== 'start' ? s.end + shift.delta : s.end;
    return { s: st, e: Math.max(en, st), y: HEAD_H + s.index * ROW_H + ROW_H / 2 };
  };

  const arrow = (l: { from: string; to: string; type: LinkType }) => {
    const a = bounds(l.from);
    const b = bounds(l.to);
    if (!a || !b) return null;
    const fromEnd = l.type === 'FS' || l.type === 'FF';
    const toEnd = l.type === 'FF' || l.type === 'SF';
    const x1 = fromEnd ? x(a.e + 1) : x(a.s);
    const x2 = toEnd ? x(b.e + 1) : x(b.s);
    const sdx = fromEnd ? 8 : -8;
    const tdx = toEnd ? 8 : -8;
    let d: string;
    if (l.type === 'FS' && x2 >= x1 + 16) d = `M${x1},${a.y} H${x1 + 8} V${b.y} H${x2}`;
    else {
      const mid = b.y > a.y ? a.y + ROW_H / 2 : a.y - ROW_H / 2;
      d = `M${x1},${a.y} h${sdx} V${mid} H${x2 + tdx} V${b.y} H${x2}`;
    }
    const hot = critical.has(l.from) && critical.has(l.to);
    return <path key={`${l.from}>${l.to}>${l.type}`} d={d} className={`dep-arrow${hot ? ' critical' : ''}`} markerEnd={hot ? 'url(#dep-head-hot)' : 'url(#dep-head)'} />;
  };

  const colOptions = (exclude: (string | undefined)[]) =>
    dateCols
      .filter((c) => !exclude.includes(c.id))
      .map((c) => (
        <option key={c.id} value={c.id}>
          {c.name}
        </option>
      ));

  return (
    <div className="gantt-wrap">
      <div className="view-toolbar">
        {!sched && (
          <>
            <label>
              Start
              <select value={startId} onChange={(e) => gSettings({ startColumnId: e.target.value })}>
                {colOptions([])}
              </select>
            </label>
            <label>
              End
              <select value={endId} onChange={(e) => gSettings({ endColumnId: e.target.value })}>
                {colOptions([])}
              </select>
            </label>
          </>
        )}
        <label>
          Baseline start
          <select value={baseStartId ?? ''} onChange={(e) => gSettings({ baselineStartColumnId: e.target.value || undefined, ...(e.target.value ? {} : { baselineEndColumnId: undefined }) })}>
            <option value="">None</option>
            {colOptions([startId, endId])}
          </select>
        </label>
        {baseStartId && (
          <label>
            Baseline finish
            <select value={baseEndId ?? ''} onChange={(e) => gSettings({ baselineEndColumnId: e.target.value || undefined })}>
              <option value="">(same day)</option>
              {colOptions([startId, endId, baseStartId])}
            </select>
          </label>
        )}
        <label>
          Zoom
          <select value={zoom} onChange={(e) => setZoom(e.target.value as Zoom)} aria-label="Zoom">
            <option value="day">Days</option>
            <option value="week">Weeks</option>
            <option value="month">Months</option>
            <option value="quarter">Quarters</option>
          </select>
        </label>
        <button onClick={goToday}>Today</button>
        {sched && (
          <>
            <label className="check">
              <input type="checkbox" checked={showLinks} onChange={(e) => setShowLinks(e.target.checked)} /> Dependencies
            </label>
            <label className="check">
              <input type="checkbox" checked={showCritical} onChange={(e) => setShowCritical(e.target.checked)} /> Critical path
            </label>
          </>
        )}
        {props.canEditColumns && <button onClick={() => setDialog(true)}>{sched ? 'Schedule settings…' : 'Enable dependencies…'}</button>}
        {error && (
          <span className="gantt-error" role="alert">
            {error}
          </span>
        )}
      </div>
      <div className="gantt-scroll" ref={scroller}>
        <div className="gantt" style={{ width: LEFT_W + width, height: HEAD_H + height }}>
          <div className="gantt-left" style={{ width: LEFT_W }}>
            <div className="gantt-left-head" style={{ height: HEAD_H }}>
              {primary?.name ?? 'Row'}
            </div>
            {rows.map((r) => (
              <div
                key={r.id}
                className={`gantt-label${props.selectedRowId === r.id ? ' selected' : ''}${props.hasChildren.has(r.id) ? ' parent' : ''}`}
                style={{ height: ROW_H, paddingLeft: 8 + r.depth * 16 }}
                onClick={() => props.onSelectRow(r.id)}
              >
                {props.hasChildren.has(r.id) ? (
                  <button className="toggle" onClick={() => props.onToggle(r.id)}>
                    {props.collapsed.has(r.id) ? '▸' : '▾'}
                  </button>
                ) : (
                  <span className="toggle-spacer" />
                )}
                <span className="ellipsis">{String(r.values[primary?.id ?? ''] ?? '')}</span>
              </div>
            ))}
          </div>
          <svg className="gantt-chart" width={width} height={HEAD_H + height} role="img" aria-label="Gantt chart">
            <defs>
              <marker id="dep-head" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
                <path d="M0,0 L8,4 L0,8 z" className="dep-head" />
              </marker>
              <marker id="dep-head-hot" viewBox="0 0 8 8" refX="7" refY="4" markerWidth="7" markerHeight="7" orient="auto">
                <path d="M0,0 L8,4 L0,8 z" className="dep-head critical" />
              </marker>
            </defs>
            <g className="gantt-head">
              <rect x={0} y={0} width={width} height={HEAD_H} className="head-bg" />
              {months.map((m, i) => (
                <g key={i}>
                  <line x1={m.x} x2={m.x} y1={0} y2={HEAD_H + height} className="month-line" />
                  <text x={m.x + 4} y={18} className="month-label">
                    {m.label}
                  </text>
                </g>
              ))}
              {ticks.map((t, i) => (
                <g key={i}>
                  <line x1={t.x} x2={t.x} y1={HEAD_H} y2={HEAD_H + height} className="tick-line" />
                  <text x={t.x + 2} y={40} className="tick-label">
                    {t.label}
                  </text>
                </g>
              ))}
            </g>
            {rows.map((r, i) => (
              <rect key={r.id} x={0} y={HEAD_H + i * ROW_H} width={width} height={ROW_H} className={props.selectedRowId === r.id ? 'row-bg selected' : i % 2 ? 'row-bg odd' : 'row-bg'} />
            ))}
            {todayDay >= min && todayDay <= max && <line x1={x(todayDay)} x2={x(todayDay)} y1={HEAD_H} y2={HEAD_H + height} className="today" data-testid="today-line" />}
            {spans.map(({ row, index, start: s0, end: e0, bStart, bEnd }) => {
              if (s0 === null || e0 === null) return null;
              const b = bounds(row.id)!;
              const y = HEAD_H + index * ROW_H;
              const x1 = x(b.s);
              const w = Math.max((b.e - b.s + 1) * px, 3);
              const label = `${formatDate(dayToIso(b.s))} – ${formatDate(dayToIso(b.e))}`;
              const pct = pctCol && typeof row.values[pctCol.id] === 'number' ? Math.max(0, Math.min(1, row.values[pctCol.id] as number)) : 0;
              const hot = critical.has(row.id);
              const can = draggable(row);
              const base =
                bStart !== null && bEnd !== null ? (
                  <rect x={x(bStart)} y={y + 25} width={Math.max((bEnd - bStart + 1) * px, 3)} height={4} className="baseline-bar">
                    <title>{`Baseline ${formatDate(dayToIso(bStart))} – ${formatDate(dayToIso(bEnd))}`}</title>
                  </rect>
                ) : null;
              if (props.hasChildren.has(row.id)) {
                return (
                  <g key={row.id} className="bar parent" onClick={() => props.onSelectRow(row.id)}>
                    <title>{label}</title>
                    <rect x={x1} y={y + 10} width={w} height={8} />
                    <path d={`M${x1},${y + 18} l0,6 l6,-6 z M${x1 + w},${y + 18} l0,6 l-6,-6 z`} />
                    {base}
                  </g>
                );
              }
              if (s0 === e0 && (!sched || b.s === b.e)) {
                return (
                  <g key={row.id} className={`bar milestone${hot ? ' critical' : ''}${can ? ' draggable' : ''}`} data-row-id={row.id} onClick={() => props.onSelectRow(row.id)} onPointerDown={(e) => startDrag(e, row, 'move', s0, e0)}>
                    <title>{label}</title>
                    <path d={`M${x1 + px / 2},${y + 7} l9,9 l-9,9 l-9,-9 z`} />
                    {base}
                  </g>
                );
              }
              return (
                <g key={row.id} className={`bar${hot ? ' critical' : ''}${can ? ' draggable' : ''}${drag?.rowId === row.id ? ' dragging' : ''}`} data-row-id={row.id} onClick={() => props.onSelectRow(row.id)}>
                  <title>{`${label}${pctCol ? ` · ${Math.round(pct * 100)}%` : ''}`}</title>
                  <rect x={x1} y={y + 5} width={w} height={18} rx={3} className="bar-bg" onPointerDown={(e) => startDrag(e, row, 'move', s0, e0)} />
                  {pct > 0 && <rect x={x1} y={y + 5} width={w * pct} height={18} rx={3} className="bar-done" pointerEvents="none" />}
                  {can && (
                    <>
                      <rect x={x1} y={y + 5} width={6} height={18} className="bar-handle" data-handle="start" onPointerDown={(e) => startDrag(e, row, 'start', s0, e0)} />
                      <rect x={x1 + w - 6} y={y + 5} width={6} height={18} className="bar-handle" data-handle="end" onPointerDown={(e) => startDrag(e, row, 'end', s0, e0)} />
                    </>
                  )}
                  {base}
                </g>
              );
            })}
            {sched && showLinks && <g className="dep-layer">{links.map(arrow)}</g>}
          </svg>
        </div>
      </div>
      {dialog && (
        <ScheduleDialog
          columns={columns}
          current={schedule}
          onClose={() => setDialog(false)}
          onSave={async (s) => {
            await props.onSaveSchedule(s);
            setDialog(false);
          }}
          onCreateColumn={props.onCreateColumn}
        />
      )}
    </div>
  );
}
