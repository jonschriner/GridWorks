import { useMemo } from 'react';
import { prepareRules, resolveRowStyles, type Column, type Widget, type WidgetData } from '@gridworks/shared';
import { styleToCss, localToday } from '../formatting/cellStyles';
import { fmtNumber, Chart } from './Chart';
import { CellView } from './CellView';
import { RichText } from './RichText';
import { Link } from '../router';
import { toColumn, withPositions } from '../reportUi';

const pathFor = (t: { type: 'sheet' | 'report' | 'dashboard'; id: string }) => `/${t.type}s/${t.id}`;

function formatMetric(w: Extract<Widget, { type: 'metric' }>, v: number | string | null): string {
  if (v === null) return '–';
  if (typeof v === 'string') return v;
  const d = w.decimals ?? (w.format === 'number' ? undefined : w.format === 'percent' ? 1 : 2);
  const s = d === undefined ? fmtNumber(v) : v.toLocaleString(undefined, { minimumFractionDigits: d, maximumFractionDigits: d });
  return w.format === 'percent' ? `${s}%` : w.format === 'currency' ? `$${s}` : s;
}

function TableBody({ data }: { data: Extract<WidgetData, { kind: 'table' }> }) {
  const cols: Column[] = useMemo(() => data.columns.map((c, i) => toColumn({ ...c, width: 140 }, i)), [data.columns]);
  const rules = useMemo(() => prepareRules(withPositions(data.cfRules)), [data.cfRules]);
  const today = localToday();
  return (
    <div className="wv-table">
      <table>
        <thead>
          <tr>
            {cols.map((c) => (
              <th key={c.id}>{c.name}</th>
            ))}
          </tr>
        </thead>
        <tbody>
          {data.rows.map((r) => {
            const styles = rules.length ? resolveRowStyles({ rules, columns: cols, values: r.values, ctx: { today } }) : {};
            return (
              <tr key={r.id}>
                {cols.map((c) => (
                  <td key={c.id} style={styles[c.id] ? styleToCss(styles[c.id]) : undefined}>
                    <CellView column={c} value={r.values[c.id] ?? null} contactName={undefined} onToggleCheckbox={() => undefined} readOnly />
                  </td>
                ))}
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="wv-foot muted small">
        {data.rows.length < data.totalRows ? `Showing ${data.rows.length} of ${data.totalRows} rows · ` : `${data.totalRows} rows · `}
        <Link to={data.link}>Open {data.name}</Link>
      </div>
    </div>
  );
}

/** Renders one widget's body. `data` is undefined while loading or for static widgets. */
export function WidgetBody({ widget, data }: { widget: Widget; data: WidgetData | undefined }) {
  switch (widget.type) {
    case 'text':
      return <RichText text={widget.text} />;
    case 'title':
      return (
        <div className="wv-title" style={{ textAlign: widget.align, background: widget.background }}>
          {widget.title}
        </div>
      );
    case 'image': {
      const img = <img src={widget.src} alt={widget.alt} className="wv-img" />;
      return widget.href ? (
        <a href={widget.href} target="_blank" rel="noopener noreferrer">
          {img}
        </a>
      ) : (
        img
      );
    }
    case 'shortcut':
      return (
        <ul className="wv-links">
          {widget.links.map((l, i) => (
            <li key={i}>
              {l.target.type === 'url' ? (
                <a href={l.target.url} target="_blank" rel="noopener noreferrer">
                  ↗ {l.label}
                </a>
              ) : (
                <Link to={pathFor(l.target)}>→ {l.label}</Link>
              )}
            </li>
          ))}
        </ul>
      );
    default:
  }
  if (!data) return <p className="muted small">Loading…</p>;
  if (data.kind === 'error') return <p className="wv-error">{data.error}</p>;
  if (data.kind === 'none') return <p className="muted small">No data.</p>;
  if (data.kind === 'chart') return data.chart.categories.length ? <Chart type={widget.type === 'chart' ? widget.chartType : 'column'} data={data.chart} /> : <p className="muted small">No data to chart.</p>;
  if (data.kind === 'metric') return <div className="wv-metric">{widget.type === 'metric' ? formatMetric(widget, data.value) : String(data.value ?? '–')}<div className="muted small">{data.label}</div></div>;
  return <TableBody data={data} />;
}
