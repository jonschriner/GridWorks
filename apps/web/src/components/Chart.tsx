import type { ChartData, ChartType } from '@gridworks/shared';

export const PALETTE = ['#2f6fd1', '#e8833a', '#3aa57a', '#c2455a', '#8a63d2', '#d1a52f', '#2aa3b8', '#7a8794', '#a05c2f', '#4d9a2f', '#c25aa8', '#5662d6'];

export const fmtNumber = (n: number | null) => (n === null ? '–' : Math.abs(n) >= 1000 ? n.toLocaleString(undefined, { maximumFractionDigits: 1 }) : String(Math.round(n * 100) / 100));

function niceMax(v: number): number {
  if (v <= 0) return 1;
  const p = 10 ** Math.floor(Math.log10(v));
  const f = v / p;
  return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 5 ? 5 : 10) * p;
}

const W = 420;
const H = 280;

/** Dependency-free SVG chart: bar, column, line, pie and donut. Every mark has a <title> tooltip. */
export function Chart({ type, data }: { type: ChartType; data: ChartData }) {
  const empty = !data.categories.length || !data.series.length;
  const multi = data.series.length > 1;
  const round = type === 'pie' || type === 'donut';
  return (
    <div className="chart" role="img" aria-label={`${type} chart`}>
      {empty ? (
        <div className="chart-empty muted">No data</div>
      ) : (
        <>
          <svg viewBox={`0 0 ${W} ${H}`} preserveAspectRatio="xMidYMid meet">
            {round ? <Pie data={data} donut={type === 'donut'} /> : <Cartesian type={type} data={data} />}
          </svg>
          {(multi || round) && (
            <ul className="chart-legend">
              {(multi && !round ? data.series.map((s) => s.name) : data.categories).map((n, i) => (
                <li key={n + i}>
                  <i style={{ background: PALETTE[i % PALETTE.length] }} /> {n}
                </li>
              ))}
            </ul>
          )}
        </>
      )}
    </div>
  );
}

function Cartesian({ type, data }: { type: ChartType; data: ChartData }) {
  const horizontal = type === 'bar';
  const left = horizontal ? 90 : 44;
  const bottom = horizontal ? 24 : 46;
  const top = 10;
  const right = 12;
  const pw = W - left - right;
  const ph = H - top - bottom;
  const all = data.series.flatMap((s) => s.values).filter((v): v is number => v !== null);
  const min = Math.min(0, ...all);
  const max = niceMax(Math.max(0, ...all));
  const span = max - min || 1;
  const n = data.categories.length;
  const sn = data.series.length;
  const ticks = [0, 1, 2, 3, 4].map((i) => min + (span * i) / 4);
  const step = (horizontal ? ph : pw) / n;
  const label = (s: string) => (s.length > 14 ? s.slice(0, 13) + '…' : s);
  const scale = (v: number) => (horizontal ? left + ((v - min) / span) * pw : top + ph - ((v - min) / span) * ph);
  const zero = scale(0);
  const skip = Math.ceil(n / (horizontal ? 14 : 8));

  return (
    <g>
      {ticks.map((t) => (
        <g key={t}>
          {horizontal ? <line x1={scale(t)} x2={scale(t)} y1={top} y2={top + ph} className="chart-grid" /> : <line x1={left} x2={left + pw} y1={scale(t)} y2={scale(t)} className="chart-grid" />}
          {horizontal ? (
            <text x={scale(t)} y={top + ph + 14} textAnchor="middle" className="chart-tick">
              {fmtNumber(t)}
            </text>
          ) : (
            <text x={left - 6} y={scale(t) + 3} textAnchor="end" className="chart-tick">
              {fmtNumber(t)}
            </text>
          )}
        </g>
      ))}
      {data.categories.map((c, i) =>
        i % skip ? null : horizontal ? (
          <text key={c + i} x={left - 6} y={top + step * i + step / 2 + 3} textAnchor="end" className="chart-tick">
            {label(c)}
          </text>
        ) : (
          <text key={c + i} x={left + step * i + step / 2} y={top + ph + 14} textAnchor="end" className="chart-tick" transform={`rotate(-30 ${left + step * i + step / 2} ${top + ph + 14})`}>
            {label(c)}
          </text>
        ),
      )}
      {type === 'line'
        ? data.series.map((s, si) => {
            const color = PALETTE[si % PALETTE.length];
            const pts = s.values.map((v, i) => (v === null ? null : ([left + step * i + step / 2, scale(v)] as const)));
            let d = '';
            let pen = false;
            for (const p of pts) {
              if (!p) {
                pen = false;
                continue;
              }
              d += `${pen ? 'L' : 'M'}${p[0]},${p[1]} `;
              pen = true;
            }
            return (
              <g key={s.name} stroke={color} fill={color}>
                <path d={d} fill="none" strokeWidth={2} />
                {pts.map((p, i) =>
                  p ? (
                    <circle key={i} cx={p[0]} cy={p[1]} r={3.5}>
                      <title>{`${s.name} – ${data.categories[i]}: ${fmtNumber(s.values[i])}`}</title>
                    </circle>
                  ) : null,
                )}
              </g>
            );
          })
        : data.series.map((s, si) =>
            s.values.map((v, i) => {
              if (v === null) return null;
              const bw = (step * 0.78) / sn;
              const off = step * 0.11 + bw * si;
              const p = scale(v);
              const rect = horizontal ? { x: Math.min(p, zero), y: top + step * i + off, width: Math.abs(p - zero), height: bw } : { x: left + step * i + off, y: Math.min(p, zero), width: bw, height: Math.abs(p - zero) };
              return (
                <rect key={`${si}-${i}`} {...rect} fill={PALETTE[(sn > 1 ? si : i) % PALETTE.length]} rx={2}>
                  <title>{`${sn > 1 ? s.name + ' – ' : ''}${data.categories[i]}: ${fmtNumber(v)}`}</title>
                </rect>
              );
            }),
          )}
    </g>
  );
}

function Pie({ data, donut }: { data: ChartData; donut: boolean }) {
  const values = data.categories.map((_, i) => Math.max(0, data.series[0].values[i] ?? 0));
  const total = values.reduce((a, b) => a + b, 0);
  const cx = W / 2;
  const cy = H / 2;
  const r = Math.min(cx, cy) - 10;
  const inner = donut ? r * 0.58 : 0;
  if (total <= 0)
    return (
      <text x={cx} y={cy} textAnchor="middle" className="chart-tick">
        No data
      </text>
    );
  let angle = -Math.PI / 2;
  const point = (rad: number, a: number) => `${cx + rad * Math.cos(a)},${cy + rad * Math.sin(a)}`;
  return (
    <g>
      {values.map((v, i) => {
        if (v <= 0) return null;
        const share = v / total;
        const title = `${data.categories[i]}: ${fmtNumber(v)} (${Math.round(share * 1000) / 10}%)`;
        const fill = PALETTE[i % PALETTE.length];
        if (share >= 0.9999) {
          return (
            <g key={i}>
              <circle cx={cx} cy={cy} r={r} fill={fill}>
                <title>{title}</title>
              </circle>
              {donut && <circle cx={cx} cy={cy} r={inner} fill="#fff" />}
            </g>
          );
        }
        const a0 = angle;
        angle += share * Math.PI * 2;
        const large = share > 0.5 ? 1 : 0;
        const d = donut
          ? `M${point(r, a0)} A${r},${r} 0 ${large} 1 ${point(r, angle)} L${point(inner, angle)} A${inner},${inner} 0 ${large} 0 ${point(inner, a0)} Z`
          : `M${cx},${cy} L${point(r, a0)} A${r},${r} 0 ${large} 1 ${point(r, angle)} Z`;
        return (
          <path key={i} d={d} fill={fill} stroke="#fff" strokeWidth={1.5}>
            <title>{title}</title>
          </path>
        );
      })}
      {donut && (
        <text x={cx} y={cy + 5} textAnchor="middle" className="chart-total">
          {fmtNumber(total)}
        </text>
      )}
    </g>
  );
}
