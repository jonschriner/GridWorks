import { useRef, useState } from 'react';
import { api, type ImportAnalysis, type ImportResult } from '../api';
import { ErrorNote, Modal } from './Modal';

const TYPES = ['text', 'number', 'date', 'checkbox', 'dropdown', 'contact', 'percent'];

export type ImportTarget = { kind: 'new'; workspaceId: string } | { kind: 'existing'; sheetId: string };

interface ColState {
  include: boolean;
  name: string;
  type: string;
  currency?: boolean;
  noSeparators?: boolean;
}

export function ImportDialog({ target, onClose, onDone }: { target: ImportTarget; onClose: () => void; onDone: (sheetId: string) => void }) {
  const [a, setA] = useState<ImportAnalysis | null>(null);
  const [cols, setCols] = useState<ColState[]>([]);
  const [mapping, setMapping] = useState<(string | null)[]>([]);
  const [name, setName] = useState('');
  const [primary, setPrimary] = useState(0);
  const [hierarchy, setHierarchy] = useState(true);
  const [mode, setMode] = useState<'append' | 'upsert'>('append');
  const [key, setKey] = useState('');
  const [clearBlanks, setClearBlanks] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [result, setResult] = useState<(ImportResult & { sheetId?: string }) | null>(null);
  const fileRef = useRef<HTMLInputElement>(null);

  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const adopt = (next: ImportAnalysis, keepName = false) => {
    setA(next);
    setCols(next.columns.map((c) => ({ include: !c.empty, name: c.name, type: c.type, currency: c.options.currency, noSeparators: c.options.noSeparators })));
    setPrimary(Math.max(0, next.columns.findIndex((c) => !c.empty)));
    setHierarchy(next.hasHierarchy);
    if (next.mapping) setMapping(next.mapping.map((m) => m.columnId));
    if (!keepName) setName(next.fileName.replace(/\.[^.]+$/, ''));
  };

  const upload = (file: File) =>
    run(async () => {
      const first = await api.uploadImport(file);
      adopt(target.kind === 'existing' ? await api.analyzeImport(first.token, { targetSheetId: target.sheetId }) : first);
    });

  const reanalyze = (patch: { sheet?: string; headerRow?: number }) =>
    a &&
    run(async () => adopt(await api.analyzeImport(a.token, { sheet: a.sheet, headerRow: a.headerRow, ...patch, targetSheetId: target.kind === 'existing' ? target.sheetId : undefined }), true));

  const commit = () =>
    a &&
    run(async () => {
      if (target.kind === 'new') {
        const columns = cols.map((c, index) => ({ index, include: c.include, name: c.name, type: c.type, currency: c.currency, noSeparators: c.noSeparators }));
        const r = await api.commitImportNew(a.token, { workspaceId: target.workspaceId, name, sheet: a.sheet, headerRow: a.headerRow, hierarchy, primaryIndex: primary, columns });
        setResult(r);
        if (!r.warningCount) onDone(r.sheetId);
      } else {
        const r = await api.commitImportExisting(a.token, {
          sheetId: target.sheetId,
          sheet: a.sheet,
          headerRow: a.headerRow,
          hierarchy,
          mode,
          keyColumnId: mode === 'upsert' ? key : undefined,
          clearBlanks,
          mapping: mapping.map((columnId, index) => ({ index, columnId: columnId || null })),
        });
        setResult(r);
        if (!r.warningCount) onDone(target.sheetId);
      }
    });

  const mappable = (a?.targetColumns ?? []).filter((c) => c.type !== 'formula');
  const ready = a && !busy && (target.kind === 'new' ? name.trim() && cols.some((c) => c.include) : mapping.some(Boolean) && (mode === 'append' || key));
  const summary = result && `${result.created} added${result.updated ? `, ${result.updated} updated` : ''}${result.unchanged ? `, ${result.unchanged} unchanged` : ''}${result.skipped ? `, ${result.skipped} skipped` : ''}`;

  return (
    <Modal title={target.kind === 'new' ? 'Import file as new sheet' : 'Import into this sheet'} onClose={onClose} wide>
      <ErrorNote error={error} />
      {!a && (
        <div className="import-drop">
          <p className="muted">Choose an Excel (.xlsx) or CSV file. Up to 50,000 rows.</p>
          <input ref={fileRef} type="file" accept=".xlsx,.csv,.tsv,.txt" aria-label="File to import" disabled={busy} onChange={(e) => e.target.files?.[0] && upload(e.target.files[0])} />
          {busy && <p className="muted">Reading file…</p>}
        </div>
      )}
      {a && !result && (
        <>
          <div className="import-opts">
            {a.sheets.length > 1 && (
              <label>
                Worksheet{' '}
                <select value={a.sheet} onChange={(e) => reanalyze({ sheet: e.target.value, headerRow: undefined })}>
                  {a.sheets.map((s) => (
                    <option key={s.name} value={s.name}>
                      {s.name} ({s.rows} rows)
                    </option>
                  ))}
                </select>
              </label>
            )}
            <label>
              Header row{' '}
              <input type="number" min={0} max={a.sheets.find((s) => s.name === a.sheet)?.rows ?? 1} value={a.headerRow} style={{ width: 70 }} onChange={(e) => reanalyze({ headerRow: Math.max(0, Number(e.target.value) || 0) })} />
              <span className="muted"> (0 = none)</span>
            </label>
            <span className="muted">{a.rowCount.toLocaleString()} data rows</span>
            {a.hasHierarchy && (
              <label>
                <input type="checkbox" checked={hierarchy} onChange={(e) => setHierarchy(e.target.checked)} /> Keep indentation as hierarchy
              </label>
            )}
          </div>
          {target.kind === 'new' && (
            <label className="import-name">
              Sheet name <input value={name} maxLength={200} onChange={(e) => setName(e.target.value)} />
            </label>
          )}
          {target.kind === 'existing' && (
            <div className="import-opts">
              <label>
                <input type="radio" checked={mode === 'append'} onChange={() => setMode('append')} /> Append as new rows
              </label>
              <label>
                <input type="radio" checked={mode === 'upsert'} onChange={() => setMode('upsert')} /> Update rows by key, add the rest
              </label>
              {mode === 'upsert' && (
                <>
                  <select value={key} onChange={(e) => setKey(e.target.value)} aria-label="Key column">
                    <option value="">Key column…</option>
                    {mappable.filter((c) => mapping.includes(c.id)).map((c) => (
                      <option key={c.id} value={c.id}>
                        {c.name}
                      </option>
                    ))}
                  </select>
                  <label>
                    <input type="checkbox" checked={clearBlanks} onChange={(e) => setClearBlanks(e.target.checked)} /> Blank cells clear existing values
                  </label>
                </>
              )}
            </div>
          )}
          <div className="import-table-wrap">
            <table className="import-table">
              <thead>
                <tr>
                  {target.kind === 'new' && <th>Include</th>}
                  <th>File column</th>
                  <th>{target.kind === 'new' ? 'Column name' : 'Import into'}</th>
                  {target.kind === 'new' && <th>Type</th>}
                  {target.kind === 'new' && <th>Primary</th>}
                  <th>Sample values</th>
                </tr>
              </thead>
              <tbody>
                {a.columns.map((c, i) => (
                  <tr key={c.index} className={cols[i]?.include === false && target.kind === 'new' ? 'import-off' : undefined}>
                    {target.kind === 'new' && (
                      <td>
                        <input type="checkbox" aria-label={`Include ${c.name}`} checked={cols[i]?.include ?? false} onChange={(e) => setCols(cols.map((x, k) => (k === i ? { ...x, include: e.target.checked } : x)))} />
                      </td>
                    )}
                    <td>{c.name}</td>
                    <td>
                      {target.kind === 'new' ? (
                        <input value={cols[i]?.name ?? ''} aria-label={`Name for ${c.name}`} onChange={(e) => setCols(cols.map((x, k) => (k === i ? { ...x, name: e.target.value } : x)))} />
                      ) : (
                        <select value={mapping[i] ?? ''} aria-label={`Map ${c.name}`} onChange={(e) => setMapping(mapping.map((x, k) => (k === i ? e.target.value || null : x)))}>
                          <option value="">(skip)</option>
                          {mappable.map((m) => (
                            <option key={m.id} value={m.id}>
                              {m.name}
                            </option>
                          ))}
                        </select>
                      )}
                    </td>
                    {target.kind === 'new' && (
                      <td>
                        <select value={cols[i]?.type ?? 'text'} aria-label={`Type of ${c.name}`} onChange={(e) => setCols(cols.map((x, k) => (k === i ? { ...x, type: e.target.value } : x)))}>
                          {TYPES.map((t) => (
                            <option key={t} value={t}>
                              {t}
                            </option>
                          ))}
                        </select>
                      </td>
                    )}
                    {target.kind === 'new' && (
                      <td>
                        <input type="radio" name="primary" aria-label={`Primary ${c.name}`} checked={primary === i} onChange={() => setPrimary(i)} />
                      </td>
                    )}
                    <td className="muted">{c.samples.join(' · ')}</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="modal-actions">
            <button onClick={onClose}>Cancel</button>
            <button className="primary" disabled={!ready} onClick={commit}>
              {busy ? 'Importing…' : 'Import'}
            </button>
          </div>
        </>
      )}
      {result && (
        <>
          <p>
            <strong>Import finished:</strong> {summary}.
          </p>
          {result.warningCount > 0 && (
            <>
              <p className="muted">{result.warningCount} values could not be converted and were left blank.</p>
              <ul className="import-warnings">
                {result.warnings.slice(0, 20).map((w, i) => (
                  <li key={i}>
                    Row {w.row}, {w.column}: {w.message}
                  </li>
                ))}
              </ul>
            </>
          )}
          <div className="modal-actions">
            <button className="primary" onClick={() => onDone(result.sheetId ?? (target.kind === 'existing' ? target.sheetId : ''))}>
              {target.kind === 'new' ? 'Open sheet' : 'Done'}
            </button>
          </div>
        </>
      )}
    </Modal>
  );
}
