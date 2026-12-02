import { useEffect, useState } from 'react';
import { api, type XRefInfo } from '../api';
import { ErrorNote, Modal } from './Modal';

interface Props {
  sheetId: string;
  onClose: () => void;
  /** Called with the reference name after one is created or chosen, so the caller can insert `{name}`. */
  onPick: (name: string) => void;
}

/** "Reference another sheet": pick a sheet and one or more columns, name the reference, and use it as {Name}. */
export function CrossSheetRefDialog({ sheetId, onClose, onPick }: Props) {
  const [search, setSearch] = useState('');
  const [sheets, setSheets] = useState<{ id: string; name: string; workspaceName: string }[]>([]);
  const [source, setSource] = useState<{ id: string; name: string } | null>(null);
  const [columns, setColumns] = useState<{ id: string; name: string; type: string }[]>([]);
  const [picked, setPicked] = useState<string[]>([]);
  const [name, setName] = useState('');
  const [existing, setExisting] = useState<XRefInfo[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.xrefs(sheetId).then((r) => setExisting(r.xrefs)).catch((e) => setError((e as Error).message));
  }, [sheetId]);

  useEffect(() => {
    if (source) return;
    const t = setTimeout(() => {
      api.xrefSheets(search).then((r) => setSheets(r.sheets.filter((s) => s.id !== sheetId))).catch((e) => setError((e as Error).message));
    }, 150);
    return () => clearTimeout(t);
  }, [search, source, sheetId]);

  const choose = async (s: { id: string; name: string }) => {
    setError(null);
    try {
      const r = await api.xrefSourceColumns(s.id);
      setSource(r.sheet);
      setColumns(r.columns);
      setPicked([]);
      setName('');
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const toggle = (c: { id: string; name: string }) => {
    const next = picked.includes(c.id) ? picked.filter((x) => x !== c.id) : [...picked, c.id];
    setPicked(next);
    // Default name like Smartsheet: "Sheet - Column" (or "Sheet Range 1" for several columns).
    const names = columns.filter((x) => next.includes(x.id)).map((x) => x.name);
    setName(source && names.length ? (names.length === 1 ? `${source.name} - ${names[0]}` : `${source.name} Range 1`) : '');
  };

  const create = async () => {
    if (!source) return;
    setBusy(true);
    setError(null);
    try {
      const r = await api.createXRef(sheetId, { name: name.trim(), sourceSheetId: source.id, columnIds: picked });
      onPick(r.xref.name);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const remove = async (x: XRefInfo) => {
    if (!confirm(`Delete reference "${x.name}"? Formulas that use it will show #INVALID REF.`)) return;
    try {
      await api.deleteXRef(sheetId, x.id);
      setExisting((list) => list.filter((y) => y.id !== x.id));
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <Modal title="Reference another sheet" onClose={onClose} wide>
      {!source ? (
        <>
          <label className="field">
            <span>Find a sheet</span>
            <input value={search} onChange={(e) => setSearch(e.target.value)} placeholder="Sheet name" autoFocus aria-label="Find a sheet" />
          </label>
          <ul className="xref-list" aria-label="Sheets">
            {sheets.map((s) => (
              <li key={s.id}>
                <button onClick={() => choose(s)}>
                  {s.name} <span className="muted">· {s.workspaceName}</span>
                </button>
              </li>
            ))}
            {!sheets.length && <li className="muted">No matching sheets you can access.</li>}
          </ul>
          {existing.length > 0 && (
            <>
              <h3 className="xref-h">References on this sheet</h3>
              <ul className="xref-list" aria-label="Existing references">
                {existing.map((x) => (
                  <li key={x.id} className={x.valid ? '' : 'xref-bad'}>
                    <button onClick={() => onPick(x.name)} title="Insert into the formula">
                      <code>{`{${x.name}}`}</code>
                    </button>
                    <span className="muted">
                      {x.sourceSheetName ? `${x.sourceSheetName}: ${x.sourceColumnNames.map((c) => c ?? '(deleted)').join(', ')}` : 'source not accessible'}
                      {!x.valid && ' — #INVALID REF'}
                    </span>
                    <button className="danger" onClick={() => remove(x)} aria-label={`Delete ${x.name}`}>
                      Delete
                    </button>
                  </li>
                ))}
              </ul>
            </>
          )}
        </>
      ) : (
        <>
          <p>
            <button onClick={() => setSource(null)}>← Change sheet</button> <strong>{source.name}</strong>
          </p>
          <fieldset className="xref-cols">
            <legend>Columns (pick one or more)</legend>
            {columns.map((c) => (
              <label key={c.id} className="check">
                <input type="checkbox" checked={picked.includes(c.id)} onChange={() => toggle(c)} /> {c.name}
              </label>
            ))}
          </fieldset>
          <label className="field">
            <span>Reference name</span>
            <input value={name} onChange={(e) => setName(e.target.value)} aria-label="Reference name" />
          </label>
          <p className="muted">
            Use it in a formula as <code>{`{${name || 'Name'}}`}</code>, e.g. <code>{`SUM({${name || 'Name'}})`}</code>.
          </p>
          <div className="modal-actions">
            <span className="spacer" />
            <button className="primary" disabled={busy || !picked.length || !name.trim()} onClick={create}>
              Create reference
            </button>
          </div>
        </>
      )}
      <ErrorNote error={error} />
    </Modal>
  );
}
