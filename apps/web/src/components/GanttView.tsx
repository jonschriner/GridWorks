import { useMemo, useState } from 'react';
import type { Column, Row, SheetSettings } from '@gridworks/shared';
import { formatDate } from '../format';

interface Props {
  columns: Column[];
  rows: Row[]; // visible rows in tree order
  hasChildren: Set<string>;
  collapsed: Set<string>;
  onToggle: (rowId: string) => void;
  settings: SheetSettings['gantt'];
  onSettings: (g: NonNullable<SheetSettings['gantt']>) => void;
  selectedRowId: string | null;
  onSelectRow: (rowId: string) => void;
}

const ROW_H = 32;
const HEAD_H = 48;
const LEFT_W = 300;
const DAY = 86_400_000;
const ZOOM = { day: 28, week: 10, month: 3.5 } as const;
const ISO = /^\d{4}-\d{2}-\d{2}$/;
const toDay = (s: string) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / DAY;
const fromDay = (d: number) => new Date(d * DAY);

export function GanttView(props: Props) {
  const { columns, rows } = props;
  const dateCols = columns.filter((c) => c.type === 'date' || (c.type === 'formula' && c.options.format === 'date'));
  const startId = props.settings?.startColumnId ?? dateCols[0]?.id;
  const endId = props.settings?.endColumnId ?? dateCols[1]?.id ?? dateCols[0]?.id;
  const primary = columns.find((c) => c.isPrimary);
  const pctCol = columns.find((c) => c.type === 'percent');
  const [zoom, setZoom] = useState<keyof typeof ZOOM>('week');
  const px = ZOOM[zoom];

  const spans = useMemo(
    () =>
      rows.map((r) => {
        const s = r.values[startId ?? ''];
        const e = r.values[endId ?? ''];
        const sd = typeof s === 'string' && ISO.test(s) ? toDay(s) : null;
        const ed = typeof e === 'string' && ISO.test(e) ? toDay(e) : sd;
        return { row: r, start: sd ?? ed, end: ed !== null && sd !== null && ed < sd ? sd : ed };
      }),
    [rows, startId, endId],
  );
  const days = spans.flatMap((s) => (s.start !== null ? [s.start, s.end!] : []));
  const todayDay = Math.floor(Date.now() / DAY);
  const min = (days.length ? Math.min(...days) : todayDay) - 7;
  const max = (days.length ? Math.max(...days) : todayDay + 30) + 14;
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

  if (dateCols.length === 0) return <div className="empty-view">Add a Date column to use the Gantt view.</div>;

  return (
    <div className="gantt-wrap">
      <div className="view-toolbar">
        <label>
          Start
          <select value={startId} onChange={(e) => props.onSettings({ startColumnId: e.target.value, endColumnId: endId })}>
            {dateCols.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          End
          <select value={endId} onChange={(e) => props.onSettings({ startColumnId: startId, endColumnId: e.target.value })}>
            {dateCols.map((c) => (
              <option key={c.id} value={c.id}>
                {c.name}
              </option>
            ))}
          </select>
        </label>
        <label>
          Zoom
          <select value={zoom} onChange={(e) => setZoom(e.target.value as keyof typeof ZOOM)}>
            <option value="day">Days</option>
            <option value="week">Weeks</option>
            <option value="month">Months</option>
          </select>
        </label>
      </div>
      <div className="gantt-scroll">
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
            {todayDay >= min && todayDay <= max && <line x1={x(todayDay)} x2={x(todayDay)} y1={HEAD_H} y2={HEAD_H + height} className="today" />}
            {spans.map(({ row, start, end }, i) => {
              if (start === null || end === null) return null;
              const y = HEAD_H + i * ROW_H;
              const x1 = x(start);
              const w = Math.max((end - start + 1) * px, 3);
              const label = `${formatDate(row.values[startId ?? ''])} – ${formatDate(row.values[endId ?? ''])}`;
              const pct = pctCol && typeof row.values[pctCol.id] === 'number' ? Math.max(0, Math.min(1, row.values[pctCol.id] as number)) : 0;
              if (props.hasChildren.has(row.id)) {
                return (
                  <g key={row.id} className="bar parent" onClick={() => props.onSelectRow(row.id)}>
                    <title>{label}</title>
                    <rect x={x1} y={y + 10} width={w} height={8} />
                    <path d={`M${x1},${y + 18} l0,6 l6,-6 z M${x1 + w},${y + 18} l0,6 l-6,-6 z`} />
                  </g>
                );
              }
              if (start === end) {
                return (
                  <g key={row.id} className="bar milestone" onClick={() => props.onSelectRow(row.id)}>
                    <title>{label}</title>
                    <path d={`M${x1 + px / 2},${y + 7} l9,9 l-9,9 l-9,-9 z`} />
                  </g>
                );
              }
              return (
                <g key={row.id} className="bar" onClick={() => props.onSelectRow(row.id)}>
                  <title>{`${label}${pctCol ? ` · ${Math.round(pct * 100)}%` : ''}`}</title>
                  <rect x={x1} y={y + 7} width={w} height={18} rx={3} className="bar-bg" />
                  {pct > 0 && <rect x={x1} y={y + 7} width={w * pct} height={18} rx={3} className="bar-done" />}
                </g>
              );
            })}
          </svg>
        </div>
      </div>
    </div>
  );
}
