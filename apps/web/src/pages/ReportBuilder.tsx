import { useEffect, useMemo, useRef, useState } from 'react';
import {
  aggFnsFor,
  AGG_LABELS,
  MAX_GROUP_KEYS,
  MAX_SORT_KEYS,
  emptyReportDefinition,
  roleRank,
  suggestReportColumns,
  usableConditions,
  type AggFn,
  type CfRuleDefinition,
  type FilterDefinition,
  type ReportColumn,
  type ReportDefinition,
  type ReportResult,
  type SortKey,
  type Workspace,
} from '@gridworks/shared';
import { api } from '../api';
import { ErrorNote, Modal } from '../components/Modal';
import { FilterDialog } from '../components/FilterDialog';
import { newRuleDefinition, RuleEditor } from '../components/RuleEditor';
import { ReportTable } from '../components/ReportTable';
import { describeRule } from '../formatting/operators';
import { styleToCss } from '../formatting/cellStyles';
import { navigate } from '../router';
import { reportsApi, type Asset, type SourceSheet } from '../reportsApi';
import { toColumn } from '../reportUi';
import './reports.css';

const newId = () => `c${Math.random().toString(36).slice(2, 9)}`;

interface Props {
  initial: Asset<ReportDefinition> | null;
}

/** Builds or edits a report: pick sources, map columns by name, then filter / sort / group / summarize / format. */
export function ReportBuilder({ initial }: Props) {
  const [name, setName] = useState(initial?.name ?? '');
  const [workspaceId, setWorkspaceId] = useState(initial?.workspaceId ?? '');
  const [def, setDef] = useState<ReportDefinition>(initial?.definition ?? emptyReportDefinition());
  const [catalog, setCatalog] = useState<SourceSheet[] | null>(null);
  const [workspaces, setWorkspaces] = useState<Workspace[]>([]);
  const [preview, setPreview] = useState<ReportResult | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [previewError, setPreviewError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [dialog, setDialog] = useState<'filter' | { rule: number | null; def: CfRuleDefinition } | null>(null);
  const [sourceFilter, setSourceFilter] = useState('');

  useEffect(() => {
    reportsApi.sourceCatalog().then(setCatalog, (e) => setError(e.message));
    if (!initial) {
      api.workspaces().then(
        (ws) => {
          const ok = ws.filter((w) => roleRank(w.role) >= roleRank('editor'));
          setWorkspaces(ok);
          setWorkspaceId((cur) => cur || ok[0]?.id || '');
        },
        (e) => setError(e.message),
      );
    }
  }, [initial]);

  const patch = (next: Partial<ReportDefinition>) => setDef((d) => ({ ...d, ...next }));
  const cols = useMemo(() => def.columns.map((c, i) => toColumn(c, i)), [def.columns]);

  // Sheets that feed the report (directly or through a workspace), used for column suggestions.
  const included = useMemo(() => {
    if (!catalog) return [];
    const ws = new Set(def.sources.filter((s) => s.type === 'workspace').map((s) => s.id));
    const sh = new Set(def.sources.filter((s) => s.type === 'sheet').map((s) => s.id));
    return catalog.filter((s) => sh.has(s.id) || ws.has(s.workspaceId));
  }, [catalog, def.sources]);
  const suggestions = useMemo(() => suggestReportColumns(included), [included]);

  // Live preview, debounced; ignores stale responses.
  const seq = useRef(0);
  useEffect(() => {
    if (!def.sources.length || !def.columns.length) {
      setPreview(null);
      setPreviewError(null);
      return;
    }
    const mine = ++seq.current;
    const t = setTimeout(() => {
      reportsApi.previewReport(def).then(
        (r) => mine === seq.current && (setPreview(r), setPreviewError(null)),
        (e) => mine === seq.current && setPreviewError(e.message),
      );
    }, 400);
    return () => clearTimeout(t);
  }, [def]);

  const toggleSource = (type: 'sheet' | 'workspace', id: string) =>
    patch({ sources: def.sources.some((s) => s.type === type && s.id === id) ? def.sources.filter((s) => !(s.type === type && s.id === id)) : [...def.sources, { type, id }] });

  const hasColumn = (n: string) => def.columns.some((c) => c.name.trim().toLowerCase() === n.trim().toLowerCase());
  const addColumn = (c: Omit<ReportColumn, 'id'>) => {
    if (hasColumn(c.name)) return;
    patch({ columns: [...def.columns, { ...c, id: newId() }] });
  };
  const removeColumn = (id: string) =>
    patch({
      columns: def.columns.filter((c) => c.id !== id),
      sort: def.sort.filter((k) => k.columnId !== id),
      group: def.group.filter((k) => k.columnId !== id),
      summaries: Object.fromEntries(Object.entries(def.summaries).filter(([k]) => k !== id)),
      filter: def.filter ? { ...def.filter, conditions: def.filter.conditions.filter((c) => c.columnId !== id) } : null,
      cfRules: def.cfRules.filter((r) => !JSON.stringify(r).includes(`"${id}"`)),
    });
  const editColumn = (id: string, next: Partial<ReportColumn>) => patch({ columns: def.columns.map((c) => (c.id === id ? { ...c, ...next } : c)) });
  const move = (i: number, d: -1 | 1) => {
    const next = [...def.columns];
    const j = i + d;
    if (j < 0 || j >= next.length) return;
    [next[i], next[j]] = [next[j], next[i]];
    patch({ columns: next });
  };

  const save = async () => {
    setError(null);
    if (!name.trim()) return setError('Give the report a name.');
    if (!def.sources.length) return setError('Choose at least one source sheet or workspace.');
    if (!def.columns.length) return setError('Choose at least one column.');
    setBusy(true);
    try {
      const saved = initial ? await reportsApi.updateReport(initial.id, { name: name.trim(), definition: def }) : await reportsApi.createReport(name.trim(), workspaceId, def);
      navigate(`/reports/${saved.id}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const byWorkspace = useMemo(() => {
    const m = new Map<string, { id: string; name: string; sheets: SourceSheet[] }>();
    for (const s of catalog ?? []) {
      if (sourceFilter && !`${s.name} ${s.workspaceName}`.toLowerCase().includes(sourceFilter.toLowerCase())) continue;
      const g = m.get(s.workspaceId) ?? { id: s.workspaceId, name: s.workspaceName, sheets: [] };
      g.sheets.push(s);
      m.set(s.workspaceId, g);
    }
    return [...m.values()];
  }, [catalog, sourceFilter]);

  const keyEditor = (label: string, keys: SortKey[], max: number, set: (k: SortKey[]) => void) => (
    <div className="rb-keys" role="group" aria-label={label}>
      {keys.map((k, i) => (
        <div key={i} className="rb-row">
          <select aria-label={`${label} column ${i + 1}`} value={k.columnId} onChange={(e) => set(keys.map((x, j) => (j === i ? { ...x, columnId: e.target.value } : x)))}>
            {cols.map((c) => (
              <option key={c.id} value={c.id} disabled={keys.some((x, j) => j !== i && x.columnId === c.id)}>
                {c.name}
              </option>
            ))}
          </select>
          <select aria-label={`${label} direction ${i + 1}`} value={k.direction} onChange={(e) => set(keys.map((x, j) => (j === i ? { ...x, direction: e.target.value as 'asc' | 'desc' } : x)))}>
            <option value="asc">Ascending</option>
            <option value="desc">Descending</option>
          </select>
          <button className="icon-btn" onClick={() => set(keys.filter((_, j) => j !== i))} aria-label={`Remove ${label.toLowerCase()} ${i + 1}`}>
            ✕
          </button>
        </div>
      ))}
      {keys.length < max && cols.length > keys.length && (
        <button className="link" onClick={() => set([...keys, { columnId: cols.find((c) => !keys.some((k) => k.columnId === c.id))!.id, direction: 'asc' }])}>
          + Add {label.toLowerCase()}
        </button>
      )}
    </div>
  );

  const filterCount = def.filter ? usableConditions(def.filter, cols).length : 0;

  return (
    <div className="builder">
      <div className="builder-head">
        <h1>{initial ? 'Edit report' : 'New report'}</h1>
        <span className="spacer" />
        <button onClick={() => navigate(initial ? `/reports/${initial.id}` : '/reports')}>Cancel</button>
        <button className="primary" onClick={save} disabled={busy}>
          {busy ? 'Saving…' : 'Save report'}
        </button>
      </div>
      <ErrorNote error={error} />
      <div className="builder-grid">
        <div className="builder-side">
          <label className="field">
            <span>Name</span>
            <input value={name} maxLength={200} onChange={(e) => setName(e.target.value)} placeholder="e.g. Open items across projects" aria-label="Report name" />
          </label>
          {!initial && (
            <label className="field">
              <span>Workspace</span>
              <select value={workspaceId} onChange={(e) => setWorkspaceId(e.target.value)} aria-label="Report workspace">
                {workspaces.map((w) => (
                  <option key={w.id} value={w.id}>
                    {w.name}
                  </option>
                ))}
              </select>
            </label>
          )}

          <fieldset className="rb-section">
            <legend>1. Sources</legend>
            <p className="muted small">Pick sheets, or a whole workspace (new sheets are included automatically). Viewers only ever see rows from sheets they can open.</p>
            <input placeholder="Search sheets…" value={sourceFilter} onChange={(e) => setSourceFilter(e.target.value)} aria-label="Search sheets" />
            <div className="rb-sources">
              {catalog === null && <p className="muted">Loading…</p>}
              {byWorkspace.map((w) => (
                <div key={w.id}>
                  <label className="check">
                    <input type="checkbox" checked={def.sources.some((s) => s.type === 'workspace' && s.id === w.id)} onChange={() => toggleSource('workspace', w.id)} />
                    <strong>📁 {w.name}</strong> <span className="muted small">(all sheets)</span>
                  </label>
                  {w.sheets.map((s) => (
                    <label key={s.id} className="check rb-indent">
                      <input type="checkbox" checked={def.sources.some((x) => x.type === 'sheet' && x.id === s.id)} onChange={() => toggleSource('sheet', s.id)} /> ▦ {s.name}
                    </label>
                  ))}
                </div>
              ))}
            </div>
          </fieldset>

          <fieldset className="rb-section">
            <legend>2. Columns</legend>
            <p className="muted small">Columns are matched to each sheet by name (case-insensitive), then by alias.</p>
            <ol className="rb-cols">
              {def.columns.map((c, i) => (
                <li key={c.id}>
                  <div className="rb-row">
                    <input aria-label={`Column ${i + 1} name`} value={c.name} onChange={(e) => editColumn(c.id, { name: e.target.value })} />
                    <span className="tag">{c.source === 'column' ? c.type : c.source}</span>
                    <button className="icon-btn" onClick={() => move(i, -1)} disabled={i === 0} aria-label={`Move ${c.name} up`}>
                      ↑
                    </button>
                    <button className="icon-btn" onClick={() => move(i, 1)} disabled={i === def.columns.length - 1} aria-label={`Move ${c.name} down`}>
                      ↓
                    </button>
                    <button className="icon-btn" onClick={() => removeColumn(c.id)} aria-label={`Remove ${c.name}`}>
                      ✕
                    </button>
                  </div>
                  {c.source === 'column' && (
                    <input
                      className="rb-alias"
                      aria-label={`Aliases for ${c.name}`}
                      placeholder="Also match these column names (comma separated)"
                      defaultValue={c.aliases.join(', ')}
                      onBlur={(e) => editColumn(c.id, { aliases: e.target.value.split(',').map((a) => a.trim()).filter(Boolean).slice(0, 10) })}
                    />
                  )}
                </li>
              ))}
            </ol>
            <div className="rb-suggest">
              {suggestions.length > 0 && <span className="muted small">Add:</span>}
              {suggestions
                .filter((s) => !hasColumn(s.name))
                .slice(0, 40)
                .map((s) => (
                  <button key={s.name} className="chip" onClick={() => addColumn({ name: s.name, type: s.type, options: s.options, source: 'column', aliases: [] })} title={`In ${s.sheets} of ${included.length} sheets`}>
                    + {s.name}{' '}
                    <span className="muted">
                      {s.sheets}/{included.length}
                    </span>
                  </button>
                ))}
              {!hasColumn('Sheet') && (
                <button className="chip" onClick={() => addColumn({ name: 'Sheet', type: 'text', options: {}, source: 'sheet', aliases: [] })}>
                  + Sheet name
                </button>
              )}
              {!hasColumn('Workspace') && (
                <button className="chip" onClick={() => addColumn({ name: 'Workspace', type: 'text', options: {}, source: 'workspace', aliases: [] })}>
                  + Workspace name
                </button>
              )}
            </div>
          </fieldset>

          <fieldset className="rb-section">
            <legend>3. Filter, sort, group</legend>
            <div className="rb-row">
              <button onClick={() => setDialog('filter')} disabled={!cols.length}>
                Filter{filterCount ? ` (${filterCount})` : ''}…
              </button>
              {def.filter && (
                <button className="link" onClick={() => patch({ filter: null })}>
                  Clear filter
                </button>
              )}
            </div>
            <h4>Sort</h4>
            {keyEditor('Sort', def.sort, MAX_SORT_KEYS, (sort) => patch({ sort }))}
            <h4>Group by</h4>
            {keyEditor('Group', def.group, MAX_GROUP_KEYS, (group) => patch({ group }))}
          </fieldset>

          <fieldset className="rb-section">
            <legend>4. Summaries</legend>
            {def.columns.map((c) => (
              <div key={c.id} className="rb-row">
                <span className="rb-sumname">{c.name}</span>
                <select
                  aria-label={`Summary for ${c.name}`}
                  value={def.summaries[c.id] ?? ''}
                  onChange={(e) => {
                    const s = { ...def.summaries };
                    if (e.target.value) s[c.id] = e.target.value as AggFn;
                    else delete s[c.id];
                    patch({ summaries: s });
                  }}
                >
                  <option value="">None</option>
                  {aggFnsFor(toColumn(c)).map((fn) => (
                    <option key={fn} value={fn}>
                      {AGG_LABELS[fn]}
                    </option>
                  ))}
                </select>
              </div>
            ))}
          </fieldset>

          <fieldset className="rb-section">
            <legend>5. Conditional formatting</legend>
            {def.cfRules.map((r, i) => (
              <div key={i} className="rb-row">
                <span className="cf-swatch" style={styleToCss(r.style)}>
                  Aa
                </span>
                <span className="rb-grow">{r.name || describeRule(r, (id) => cols.find((c) => c.id === id)?.name ?? '?')}</span>
                <button className="link" onClick={() => setDialog({ rule: i, def: r })}>
                  Edit
                </button>
                <button className="icon-btn" aria-label={`Delete rule ${i + 1}`} onClick={() => patch({ cfRules: def.cfRules.filter((_, j) => j !== i) })}>
                  ✕
                </button>
              </div>
            ))}
            <button className="link" disabled={!cols.length} onClick={() => setDialog({ rule: null, def: newRuleDefinition(cols) })}>
              + Add rule
            </button>
          </fieldset>
        </div>

        <div className="builder-preview">
          <h3>
            Preview{' '}
            {preview && (
              <span className="muted small">
                {preview.totalRows} row{preview.totalRows === 1 ? '' : 's'} from {preview.sheetCount} sheet{preview.sheetCount === 1 ? '' : 's'}
                {preview.truncated ? ' (first 200 shown)' : ''}
              </span>
            )}
          </h3>
          <ErrorNote error={previewError} />
          {!preview && !previewError && <p className="muted">Choose sources and columns to see a preview.</p>}
          {preview && <ReportTable columns={def.columns} rows={preview.rows} totals={preview.totals} summaries={def.summaries} group={def.group} cfRules={def.cfRules} contactNames={preview.contactNames} />}
        </div>
      </div>

      {dialog === 'filter' && (
        <FilterDialog
          columns={cols}
          contacts={[]}
          initial={{ id: null, name: '', shared: false, definition: (def.filter as FilterDefinition | null) ?? { match: 'all', showParents: false, conditions: [] } }}
          canShare={false}
          onClose={() => setDialog(null)}
          onApply={(f) => patch({ filter: { ...f, showParents: false } })}
        />
      )}
      {dialog && dialog !== 'filter' && (
        <Modal title={dialog.rule === null ? 'New conditional formatting rule' : 'Edit rule'} onClose={() => setDialog(null)} wide>
          <RuleEditor
            initial={dialog.def}
            columns={cols}
            rows={(preview?.rows ?? []).map((r) => ({ values: r.values }) as never)}
            onCancel={() => setDialog(null)}
            onSave={async (rule) => {
              const idx = dialog.rule;
              patch({ cfRules: idx === null ? [...def.cfRules, rule] : def.cfRules.map((r, j) => (j === idx ? rule : r)) });
              setDialog(null);
            }}
          />
        </Modal>
      )}
    </div>
  );
}
