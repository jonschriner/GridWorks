import { useEffect, useMemo, useRef, useState } from 'react';
import {
  aggFnsFor,
  AGG_LABELS,
  CHART_SORTS,
  CHART_TYPES,
  DATE_BUCKETS,
  GRID_COLS,
  MAX_IMAGE_SRC,
  WIDGET_TYPES,
  defaultWidgetSize,
  isRowCount,
  layoutWidgets,
  nextFreeY,
  placeWidget,
  roleRank,
  usableConditions,
  type AggFn,
  type ColumnOptions,
  type ColumnType,
  type DashboardDefinition,
  type DataSource,
  type FilterDefinition,
  type Me,
  type Widget,
  type WidgetData,
  type WidgetType,
  type Workspace,
} from '@gridworks/shared';
import { api } from '../api';
import { ErrorNote, Modal } from '../components/Modal';
import { FilterDialog } from '../components/FilterDialog';
import { ShareDialog } from '../components/ShareDialog';
import { WidgetBody } from '../components/WidgetView';
import { relTime } from '../format';
import { navigate } from '../router';
import { reportsApi, type Asset, type AssetSummary, type SourceSheet } from '../reportsApi';
import { toColumn } from '../reportUi';
import './reports.css';

const ROW_H = 36;
const GAP = 8;
const newWidgetId = () => `w${Math.random().toString(36).slice(2, 9)}`;
const TYPE_LABEL: Record<WidgetType, string> = { chart: 'Chart', metric: 'Metric', report: 'Report', sheet: 'Sheet', text: 'Rich text', image: 'Image', shortcut: 'Shortcuts', title: 'Title' };

type Col = { id: string; name: string; type: ColumnType; options: ColumnOptions };

/** Dashboard viewer and builder. Edit mode adds drag/resize and the widget editor. */
export function DashboardPage({ id, me, internalDomains, creating }: { id?: string; me: Me; internalDomains: string[]; creating?: boolean }) {
  const [asset, setAsset] = useState<Asset<DashboardDefinition> | null>(null);
  const [name, setName] = useState('');
  const [widgets, setWidgets] = useState<Widget[]>([]);
  const [data, setData] = useState<Record<string, WidgetData>>({});
  const [editing, setEditing] = useState(!!creating);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [sharing, setSharing] = useState(false);
  const [editor, setEditor] = useState<Widget | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [workspaceId, setWorkspaceId] = useState('');
  const [catalog, setCatalog] = useState<SourceSheet[]>([]);
  const [reports, setReports] = useState<AssetSummary[]>([]);
  const [dashboards, setDashboards] = useState<AssetSummary[]>([]);

  const load = async () => {
    if (!id) return;
    try {
      const [a, d] = await Promise.all([reportsApi.dashboard(id), reportsApi.dashboardData(id)]);
      setAsset(a);
      setName(a.name);
      setWidgets(a.definition.widgets);
      setData(d);
      setError(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };
  useEffect(() => {
    setAsset(null);
    load();
  }, [id, me.email]);

  const internal = me.userType === 'internal';
  const canEdit = creating || (!!asset && internal && roleRank(asset.role) >= roleRank('editor'));

  // Reference data for the widget editor is only needed while authoring.
  useEffect(() => {
    if (!editing) return;
    reportsApi.sourceCatalog().then(setCatalog, (e) => setError(e.message));
    reportsApi.reports().then(setReports, () => undefined);
    reportsApi.dashboards().then(setDashboards, () => undefined);
    if (creating) {
      api.workspaces().then((ws) => {
        const ok = ws.filter((w) => roleRank(w.role) >= roleRank('editor'));
        setWorkspaces(ok);
        setWorkspaceId((c) => c || ok[0]?.id || '');
      }, (e) => setError(e.message));
    }
  }, [editing, creating]);

  // Live data for unsaved edits (debounced).
  const seq = useRef(0);
  useEffect(() => {
    if (!editing) return;
    const mine = ++seq.current;
    const t = setTimeout(() => {
      reportsApi.previewDashboard({ widgets }).then(
        (d) => mine === seq.current && setData(d),
        () => undefined,
      );
    }, 500);
    return () => clearTimeout(t);
  }, [widgets, editing]);

  const addWidget = (type: WidgetType) => {
    const s = defaultWidgetSize[type];
    const base = { id: newWidgetId(), title: type === 'title' ? 'Dashboard title' : '', x: 0, y: nextFreeY(widgets), ...s };
    const w = (
      {
        chart: { ...base, type, chartType: 'column', source: { type: 'sheet', sheetId: '' }, spec: { categoryColumnId: '', agg: 'count' }, filter: null },
        metric: { ...base, type, source: { type: 'sheet', sheetId: '' }, agg: 'count', filter: null, format: 'number' },
        report: { ...base, type, reportId: '', maxRows: 25 },
        sheet: { ...base, type, sheetId: '', maxRows: 25 },
        text: { ...base, type, text: '## Notes\nWrite **rich text** here.' },
        image: { ...base, type, src: '', alt: '' },
        shortcut: { ...base, type, links: [] },
        title: { ...base, type, align: 'left' },
      } as Record<WidgetType, Widget>
    )[type];
    setEditor(w);
  };

  const commitWidget = (w: Widget) => {
    setWidgets((cur) => (cur.some((x) => x.id === w.id) ? layoutWidgets(cur.map((x) => (x.id === w.id ? w : x)), w.id) : layoutWidgets([...cur, w], w.id)));
    setEditor(null);
  };

  const save = async () => {
    setError(null);
    if (!name.trim()) return setError('Give the dashboard a name.');
    setBusy(true);
    try {
      const def = { widgets };
      const saved = creating || !id ? await reportsApi.createDashboard(name.trim(), workspaceId, def) : await reportsApi.updateDashboard(id, { name: name.trim(), definition: def });
      if (creating) return navigate(`/dashboards/${saved.id}`);
      setAsset(saved);
      setWidgets(saved.definition.widgets);
      setEditing(false);
      setData(await reportsApi.dashboardData(saved.id));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  if (!creating && error && !asset) return <div className="page-error">{error}</div>;
  if (!creating && !asset) return <div className="loading">Loading…</div>;

  return (
    <div className="asset-page">
      <div className="asset-head">
        <div>
          {editing ? <input className="dash-name" aria-label="Dashboard name" value={name} onChange={(e) => setName(e.target.value)} placeholder="Dashboard name" maxLength={200} /> : <h1>◫ {asset!.name}</h1>}
          {asset && !editing && (
            <p className="muted small">
              in {asset.workspaceName} · {asset.role} · updated {relTime(asset.updatedAt)}
            </p>
          )}
        </div>
        <span className="spacer" />
        {editing && creating && (
          <select aria-label="Dashboard workspace" value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)}>
            {workspaces.map((w) => (
              <option key={w.id} value={w.id}>
                {w.name}
              </option>
            ))}
          </select>
        )}
        {editing ? (
          <>
            <span className="menu-wrap">
              <select aria-label="Add widget" value="" onChange={(e) => e.target.value && addWidget(e.target.value as WidgetType)}>
                <option value="">+ Add widget…</option>
                {WIDGET_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {TYPE_LABEL[t]}
                  </option>
                ))}
              </select>
            </span>
            <button
              onClick={() => {
                if (creating) navigate('/dashboards');
                else {
                  setEditing(false);
                  load();
                }
              }}
            >
              Cancel
            </button>
            <button className="primary" onClick={save} disabled={busy}>
              {busy ? 'Saving…' : 'Save dashboard'}
            </button>
          </>
        ) : (
          <>
            <button onClick={load}>Refresh</button>
            {internal && asset && roleRank(asset.role) >= roleRank('admin') && <button onClick={() => setSharing(true)}>Share</button>}
            {canEdit && (
              <button className="primary" onClick={() => setEditing(true)}>
                Edit dashboard
              </button>
            )}
            {internal && asset?.role === 'owner' && (
              <button
                className="danger"
                onClick={async () => {
                  if (!confirm(`Delete dashboard "${asset.name}"?`)) return;
                  try {
                    await reportsApi.deleteDashboard(asset.id);
                    navigate('/dashboards');
                  } catch (e) {
                    setError((e as Error).message);
                  }
                }}
              >
                Delete
              </button>
            )}
          </>
        )}
      </div>
      <ErrorNote error={error} />
      {widgets.length === 0 && <p className="muted">{editing ? 'Use “Add widget” to start building.' : 'This dashboard is empty.'}</p>}
      <Grid widgets={widgets} data={data} editing={editing} onChange={setWidgets} onEdit={setEditor} />
      {editor && <WidgetEditor widget={editor} catalog={catalog} reports={reports} dashboards={dashboards} onCancel={() => setEditor(null)} onSave={commitWidget} />}
      {sharing && asset && <ShareDialog scope="dashboard" id={asset.id} name={asset.name} myRole={asset.role} myType={me.userType} internalDomains={internalDomains} onClose={() => setSharing(false)} />}
    </div>
  );
}

/* ---------------------------------- grid ---------------------------------- */

type Drag = { id: string; mode: 'move' | 'resize'; startX: number; startY: number; orig: Widget; colW: number };

function Grid({ widgets, data, editing, onChange, onEdit }: { widgets: Widget[]; data: Record<string, WidgetData>; editing: boolean; onChange: (w: Widget[]) => void; onEdit: (w: Widget) => void }) {
  const ref = useRef<HTMLDivElement>(null);
  const drag = useRef<Drag | null>(null);
  const [width, setWidth] = useState(1000);
  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    const ro = new ResizeObserver(() => setWidth(el.clientWidth));
    ro.observe(el);
    setWidth(el.clientWidth);
    return () => ro.disconnect();
  }, []);
  const colW = (width + GAP) / GRID_COLS;
  const height = widgets.reduce((m, w) => Math.max(m, w.y + w.h), 0) * (ROW_H + GAP);

  const start = (e: React.PointerEvent, w: Widget, mode: Drag['mode']) => {
    if (!editing) return;
    e.preventDefault();
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    drag.current = { id: w.id, mode, startX: e.clientX, startY: e.clientY, orig: w, colW };
  };
  const moveTo = (e: React.PointerEvent) => {
    const d = drag.current;
    if (!d) return;
    const dx = Math.round((e.clientX - d.startX) / d.colW);
    const dy = Math.round((e.clientY - d.startY) / (ROW_H + GAP));
    const o = d.orig;
    const rect = d.mode === 'move' ? { x: o.x + dx, y: o.y + dy, w: o.w, h: o.h } : { x: o.x, y: o.y, w: o.w + dx, h: o.h + dy };
    onChange(placeWidget(widgets, d.id, rect));
  };
  const end = () => (drag.current = null);

  return (
    <div ref={ref} className={`dash-grid${editing ? ' editing' : ''}`} style={{ height }} data-testid="dash-grid">
      {widgets.map((w) => (
        <section
          key={w.id}
          className={`widget wt-${w.type}`}
          aria-label={w.title || TYPE_LABEL[w.type]}
          data-widget-id={w.id}
          style={{ left: w.x * colW, top: w.y * (ROW_H + GAP), width: w.w * colW - GAP, height: w.h * (ROW_H + GAP) - GAP }}
        >
          {(w.type !== 'title' || editing) && (
            <header className={editing ? 'drag-handle' : ''} onPointerDown={(e) => start(e, w, 'move')} onPointerMove={moveTo} onPointerUp={end} onPointerCancel={end}>
              <span className="wtitle">{w.title || (editing ? TYPE_LABEL[w.type] : '')}</span>
              {editing && (
                <span className="wactions" onPointerDown={(e) => e.stopPropagation()}>
                  <button className="icon-btn" aria-label={`Edit ${w.title || TYPE_LABEL[w.type]}`} onClick={() => onEdit(w)}>
                    ✎
                  </button>
                  <button className="icon-btn" aria-label={`Remove ${w.title || TYPE_LABEL[w.type]}`} onClick={() => onChange(layoutWidgets(widgets.filter((x) => x.id !== w.id)))}>
                    ✕
                  </button>
                </span>
              )}
            </header>
          )}
          <div className="wbody">
            <WidgetBody widget={w} data={data[w.id]} />
          </div>
          {editing && <div className="resize-handle" role="separator" aria-label={`Resize ${w.title || TYPE_LABEL[w.type]}`} onPointerDown={(e) => start(e, w, 'resize')} onPointerMove={moveTo} onPointerUp={end} onPointerCancel={end} />}
        </section>
      ))}
    </div>
  );
}

/* ------------------------------ widget editor ----------------------------- */

function WidgetEditor({ widget, catalog, reports, dashboards, onSave, onCancel }: { widget: Widget; catalog: SourceSheet[]; reports: AssetSummary[]; dashboards: AssetSummary[]; onSave: (w: Widget) => void; onCancel: () => void }) {
  const [w, setW] = useState<Widget>(widget);
  const [err, setErr] = useState<string | null>(null);
  const [reportCols, setReportCols] = useState<Col[]>([]);
  const [filtering, setFiltering] = useState(false);
  const set = (p: Record<string, unknown>) => setW((cur) => ({ ...cur, ...p }) as Widget);

  const source: DataSource | null = w.type === 'chart' || w.type === 'metric' ? w.source : null;
  const sheetCols: Col[] = useMemo(() => (source?.type === 'sheet' ? catalog.find((s) => s.id === source.sheetId)?.columns ?? [] : []), [catalog, source]);
  useEffect(() => {
    if (source?.type !== 'report' || !source.reportId) return setReportCols([]);
    reportsApi.report(source.reportId).then((r) => setReportCols(r.definition.columns.map((c) => ({ id: c.id, name: c.name, type: c.type, options: c.options }))), () => setReportCols([]));
  }, [source?.type, source?.type === 'report' ? source.reportId : '']);
  const cols = source?.type === 'report' ? reportCols : sheetCols;

  const sourcePicker = (
    <>
      <label className="field">
        <span>Data from</span>
        <select
          aria-label="Source type"
          value={source?.type}
          onChange={(e) => set({ source: e.target.value === 'sheet' ? { type: 'sheet', sheetId: '' } : { type: 'report', reportId: '' }, spec: w.type === 'chart' ? { ...w.spec, categoryColumnId: '', valueColumnId: undefined, seriesColumnId: undefined } : undefined, columnId: undefined, filter: null })}
        >
          <option value="sheet">A sheet</option>
          <option value="report">A report</option>
        </select>
      </label>
      <label className="field">
        <span>{source?.type === 'report' ? 'Report' : 'Sheet'}</span>
        <select
          aria-label="Source"
          value={source?.type === 'report' ? source.reportId : source?.type === 'sheet' ? source.sheetId : ''}
          onChange={(e) => set({ source: source?.type === 'report' ? { type: 'report', reportId: e.target.value } : { type: 'sheet', sheetId: e.target.value }, columnId: undefined, filter: null, ...(w.type === 'chart' ? { spec: { ...w.spec, categoryColumnId: '', valueColumnId: undefined, seriesColumnId: undefined } } : {}) })}
        >
          <option value="">Choose…</option>
          {source?.type === 'report'
            ? reports.map((r) => (
                <option key={r.id} value={r.id}>
                  {r.name}
                </option>
              ))
            : catalog.map((s) => (
                <option key={s.id} value={s.id}>
                  {s.workspaceName} / {s.name}
                </option>
              ))}
        </select>
      </label>
    </>
  );

  const colSelect = (label: string, value: string | undefined, onChange: (v: string) => void, optional = false, filter?: (c: Col) => boolean) => (
    <label className="field">
      <span>{label}</span>
      <select aria-label={label} value={value ?? ''} onChange={(e) => onChange(e.target.value)}>
        <option value="">{optional ? 'None' : 'Choose…'}</option>
        {cols.filter(filter ?? (() => true)).map((c) => (
          <option key={c.id} value={c.id}>
            {c.name}
          </option>
        ))}
      </select>
    </label>
  );

  const aggSelect = (agg: AggFn, columnId: string | undefined, onAgg: (a: AggFn) => void) => {
    const col = cols.find((c) => c.id === columnId);
    const fns = col ? aggFnsFor(col) : (['count'] as AggFn[]);
    return (
      <label className="field">
        <span>Calculation</span>
        <select aria-label="Calculation" value={agg} onChange={(e) => onAgg(e.target.value as AggFn)}>
          <option value="count">Row count</option>
          {fns
            .filter((f) => f !== 'count')
            .map((f) => (
              <option key={f} value={f}>
                {AGG_LABELS[f]}
              </option>
            ))}
        </select>
      </label>
    );
  };

  const filterRow = (cur: FilterDefinition | null) => (
    <div className="rb-row">
      <button onClick={() => setFiltering(true)} disabled={!cols.length}>
        Filter{cur ? ` (${usableConditions(cur, cols.map((c, i) => toColumn(c, i))).length})` : ''}…
      </button>
      {cur && (
        <button className="link" onClick={() => set({ filter: null })}>
          Clear
        </button>
      )}
    </div>
  );

  const submit = () => {
    setErr(null);
    if (w.type === 'chart' && (!w.source || !(w.source.type === 'sheet' ? w.source.sheetId : w.source.reportId) || !w.spec.categoryColumnId)) return setErr('Choose a source and a category column.');
    if (w.type === 'chart' && !isRowCount(w.spec.agg) && !w.spec.valueColumnId) return setErr('Choose a value column, or use Row count.');
    if (w.type === 'metric' && !(w.source.type === 'sheet' ? w.source.sheetId : w.source.reportId)) return setErr('Choose a data source.');
    if (w.type === 'metric' && !isRowCount(w.agg) && !w.columnId) return setErr('Choose a column.');
    if (w.type === 'report' && !w.reportId) return setErr('Choose a report.');
    if (w.type === 'sheet' && !w.sheetId) return setErr('Choose a sheet.');
    if (w.type === 'image' && !w.src) return setErr('Provide an image URL or upload one.');
    onSave(w);
  };

  const body = () => {
    switch (w.type) {
      case 'chart':
        return (
          <>
            <label className="field">
              <span>Chart type</span>
              <select aria-label="Chart type" value={w.chartType} onChange={(e) => set({ chartType: e.target.value })}>
                {CHART_TYPES.map((t) => (
                  <option key={t} value={t}>
                    {t}
                  </option>
                ))}
              </select>
            </label>
            {sourcePicker}
            {colSelect('Category', w.spec.categoryColumnId, (v) => set({ spec: { ...w.spec, categoryColumnId: v } }))}
            {cols.find((c) => c.id === w.spec.categoryColumnId && c.type === 'date') && (
              <label className="field">
                <span>Group dates by</span>
                <select aria-label="Group dates by" value={w.spec.dateBucket ?? ''} onChange={(e) => set({ spec: { ...w.spec, dateBucket: e.target.value || undefined } })}>
                  <option value="">Exact date</option>
                  {DATE_BUCKETS.map((b) => (
                    <option key={b} value={b}>
                      {b}
                    </option>
                  ))}
                </select>
              </label>
            )}
            {colSelect('Value column', w.spec.valueColumnId, (v) => set({ spec: { ...w.spec, valueColumnId: v || undefined } }), true)}
            {aggSelect(w.spec.agg, w.spec.valueColumnId, (agg) => set({ spec: { ...w.spec, agg } }))}
            {colSelect('Split into series by', w.spec.seriesColumnId, (v) => set({ spec: { ...w.spec, seriesColumnId: v || undefined } }), true)}
            <label className="field">
              <span>Sort</span>
              <select aria-label="Sort" value={w.spec.sort ?? 'natural'} onChange={(e) => set({ spec: { ...w.spec, sort: e.target.value } })}>
                {CHART_SORTS.map((s) => (
                  <option key={s} value={s}>
                    {s}
                  </option>
                ))}
              </select>
            </label>
            {filterRow(w.filter)}
          </>
        );
      case 'metric':
        return (
          <>
            {sourcePicker}
            {colSelect('Column', w.columnId, (v) => set({ columnId: v || undefined }), true)}
            {aggSelect(w.agg, w.columnId, (agg) => set({ agg }))}
            <label className="field">
              <span>Format</span>
              <select aria-label="Format" value={w.format} onChange={(e) => set({ format: e.target.value })}>
                <option value="number">Number</option>
                <option value="percent">Percent</option>
                <option value="currency">Currency</option>
              </select>
            </label>
            {filterRow(w.filter)}
          </>
        );
      case 'report':
        return (
          <>
            <label className="field">
              <span>Report</span>
              <select aria-label="Report" value={w.reportId} onChange={(e) => set({ reportId: e.target.value })}>
                <option value="">Choose…</option>
                {reports.map((r) => (
                  <option key={r.id} value={r.id}>
                    {r.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Max rows</span>
              <input type="number" min={1} max={200} value={w.maxRows} onChange={(e) => set({ maxRows: Number(e.target.value) })} />
            </label>
          </>
        );
      case 'sheet':
        return (
          <>
            <label className="field">
              <span>Sheet</span>
              <select aria-label="Sheet" value={w.sheetId} onChange={(e) => set({ sheetId: e.target.value })}>
                <option value="">Choose…</option>
                {catalog.map((s) => (
                  <option key={s.id} value={s.id}>
                    {s.workspaceName} / {s.name}
                  </option>
                ))}
              </select>
            </label>
            <label className="field">
              <span>Max rows</span>
              <input type="number" min={1} max={200} value={w.maxRows} onChange={(e) => set({ maxRows: Number(e.target.value) })} />
            </label>
          </>
        );
      case 'text':
        return (
          <label className="field">
            <span>Text (supports # headings, - lists, **bold**, *italic*, [links](https://…))</span>
            <textarea aria-label="Text" rows={8} value={w.text} onChange={(e) => set({ text: e.target.value })} />
          </label>
        );
      case 'image':
        return (
          <>
            <label className="field">
              <span>Image URL</span>
              <input aria-label="Image URL" value={w.src.startsWith('data:') ? '' : w.src} onChange={(e) => set({ src: e.target.value })} placeholder="https://…" />
            </label>
            <label className="field">
              <span>…or upload (PNG, JPEG, GIF, WebP)</span>
              <input
                type="file"
                accept="image/png,image/jpeg,image/gif,image/webp"
                aria-label="Upload image"
                onChange={(e) => {
                  const f = e.target.files?.[0];
                  if (!f) return;
                  const r = new FileReader();
                  r.onload = () => {
                    const s = String(r.result);
                    if (s.length > MAX_IMAGE_SRC) setErr('That image is too large (limit about 500 KB). Use a smaller image or a link.');
                    else (setErr(null), set({ src: s }));
                  };
                  r.readAsDataURL(f);
                }}
              />
            </label>
            <label className="field">
              <span>Alt text</span>
              <input value={w.alt} onChange={(e) => set({ alt: e.target.value })} />
            </label>
            <label className="field">
              <span>Link (optional)</span>
              <input value={w.href ?? ''} onChange={(e) => set({ href: e.target.value })} placeholder="https://…" />
            </label>
          </>
        );
      case 'shortcut':
        return (
          <>
            {w.links.map((l, i) => (
              <div key={i} className="rb-row">
                <input aria-label={`Link ${i + 1} label`} value={l.label} placeholder="Label" onChange={(e) => set({ links: w.links.map((x, j) => (j === i ? { ...x, label: e.target.value } : x)) })} />
                <select
                  aria-label={`Link ${i + 1} target`}
                  value={l.target.type === 'url' ? 'url' : `${l.target.type}:${l.target.id}`}
                  onChange={(e) => {
                    const v = e.target.value;
                    const target = v === 'url' ? { type: 'url' as const, url: 'https://' } : { type: v.split(':')[0] as 'sheet' | 'report' | 'dashboard', id: v.split(':')[1] };
                    set({ links: w.links.map((x, j) => (j === i ? { ...x, target } : x)) });
                  }}
                >
                  <option value="url">Web link</option>
                  <optgroup label="Sheets">
                    {catalog.map((s) => (
                      <option key={s.id} value={`sheet:${s.id}`}>
                        {s.name}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label="Reports">
                    {reports.map((r) => (
                      <option key={r.id} value={`report:${r.id}`}>
                        {r.name}
                      </option>
                    ))}
                  </optgroup>
                  <optgroup label="Dashboards">
                    {dashboards.map((d) => (
                      <option key={d.id} value={`dashboard:${d.id}`}>
                        {d.name}
                      </option>
                    ))}
                  </optgroup>
                </select>
                {l.target.type === 'url' && <input aria-label={`Link ${i + 1} URL`} value={l.target.url} onChange={(e) => set({ links: w.links.map((x, j) => (j === i ? { ...x, target: { type: 'url', url: e.target.value } } : x)) })} />}
                <button className="icon-btn" aria-label={`Remove link ${i + 1}`} onClick={() => set({ links: w.links.filter((_, j) => j !== i) })}>
                  ✕
                </button>
              </div>
            ))}
            {w.links.length < 20 && (
              <button className="link" onClick={() => set({ links: [...w.links, { label: '', target: { type: 'url', url: 'https://' } }] })}>
                + Add link
              </button>
            )}
          </>
        );
      case 'title':
        return (
          <>
            <label className="field">
              <span>Alignment</span>
              <select aria-label="Alignment" value={w.align} onChange={(e) => set({ align: e.target.value })}>
                <option value="left">Left</option>
                <option value="center">Center</option>
                <option value="right">Right</option>
              </select>
            </label>
            <label className="field">
              <span>Background</span>
              <input type="color" aria-label="Background" value={w.background ?? '#ffffff'} onChange={(e) => set({ background: e.target.value })} />
            </label>
          </>
        );
    }
  };

  const filterable = w.type === 'chart' || w.type === 'metric' ? w.filter : null;
  return (
    <Modal title={`${TYPE_LABEL[w.type]} widget`} onClose={onCancel} wide>
      <div className="widget-editor">
        <label className="field">
          <span>Title</span>
          <input aria-label="Widget title" value={w.title} maxLength={200} onChange={(e) => set({ title: e.target.value })} />
        </label>
        {body()}
        <ErrorNote error={err} />
        <div className="modal-actions">
          <button onClick={onCancel}>Cancel</button>
          <button className="primary" onClick={submit}>
            Apply
          </button>
        </div>
      </div>
      {filtering && (w.type === 'chart' || w.type === 'metric') && (
        <FilterDialog
          columns={cols.map((c, i) => toColumn(c, i))}
          contacts={[]}
          initial={{ id: null, name: '', shared: false, definition: filterable ?? { match: 'all', showParents: false, conditions: [] } }}
          canShare={false}
          onClose={() => setFiltering(false)}
          onApply={(f) => set({ filter: { ...f, showParents: false } })}
        />
      )}
    </Modal>
  );
}
