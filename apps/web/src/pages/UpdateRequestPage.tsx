import { useEffect, useState } from 'react';
import type { Column } from '@gridworks/shared';
import { api, type PublicUpdateRequest } from '../api';
import { CellView } from '../components/CellView';
import { ErrorNote } from '../components/Modal';
import { editorText, parseEditorText } from '../format';
import { PRODUCT_NAME } from '../config';

/** Public page for update-request links. No sign-in: the signed token is the credential. */
export function UpdateRequestPage({ token }: { token: string }) {
  const [data, setData] = useState<PublicUpdateRequest | null>(null);
  const [values, setValues] = useState<Record<string, string | boolean>>({});
  const [error, setError] = useState<string | null>(null);
  const [done, setDone] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api.publicUpdateRequest(token).then(
      (d) => {
        setData(d);
        const init: Record<string, string | boolean> = {};
        for (const c of d.columns) if (c.editable) init[c.id] = c.type === 'checkbox' ? d.values[c.id] === true : editorText(c, d.values[c.id]);
        setValues(init);
      },
      (e) => setError(e.message),
    );
  }, [token]);

  const submit = async () => {
    if (!data) return;
    setBusy(true);
    setError(null);
    try {
      const cells: Record<string, unknown> = {};
      for (const c of data.columns) {
        if (!c.editable) continue;
        const v = values[c.id];
        cells[c.id] = typeof v === 'boolean' ? v : parseEditorText(c, v ?? '');
      }
      await api.submitUpdateRequest(token, cells);
      setDone(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const asCol = (c: PublicUpdateRequest['columns'][number]): Column => ({ ...c, sheetId: '', formula: null, position: 0, width: 0, isPrimary: false });

  return (
    <div className="public-page">
      <div className="public-card">
        <div className="brand">▦ {PRODUCT_NAME}</div>
        {error && !data && (
          <>
            <h1>Link unavailable</h1>
            <ErrorNote error={error} />
          </>
        )}
        {!data && !error && <p className="muted">Loading…</p>}
        {data && (done || data.completedAt) && (
          <>
            <h1>Thank you!</h1>
            <p>Your update to “{data.sheetName}” has been saved{done ? '' : ' already'}. You can close this page.</p>
          </>
        )}
        {data && !done && !data.completedAt && (
          <>
            <h1>Update request</h1>
            <p>
              <b>{data.requestedBy}</b> asked you ({data.recipientEmail}) to update a row in <b>{data.sheetName}</b>.
            </p>
            {data.message && <blockquote>{data.message}</blockquote>}
            {data.primaryColumnId && (
              <h2 className="row-title">{String(data.values[data.primaryColumnId] ?? '')}</h2>
            )}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                submit();
              }}
            >
              {data.columns
                .filter((c) => c.id !== data.primaryColumnId || c.editable)
                .map((c) => (
                  <label key={c.id} className="field">
                    <span>{c.name}</span>
                    {!c.editable ? (
                      <CellView column={asCol(c)} value={data.values[c.id] ?? null} readOnly />
                    ) : c.type === 'checkbox' ? (
                      <input type="checkbox" checked={values[c.id] === true} onChange={(e) => setValues({ ...values, [c.id]: e.target.checked })} />
                    ) : c.type === 'dropdown' && !c.options.multi ? (
                      <select value={String(values[c.id] ?? '')} onChange={(e) => setValues({ ...values, [c.id]: e.target.value })}>
                        <option value="">—</option>
                        {(c.options.choices ?? []).map((o) => (
                          <option key={o}>{o}</option>
                        ))}
                      </select>
                    ) : (
                      <input
                        type={c.type === 'date' ? 'date' : 'text'}
                        inputMode={c.type === 'number' || c.type === 'percent' ? 'decimal' : undefined}
                        value={String(values[c.id] ?? '')}
                        placeholder={c.type === 'percent' ? '0–100' : undefined}
                        onChange={(e) => setValues({ ...values, [c.id]: e.target.value })}
                      />
                    )}
                  </label>
                ))}
              <ErrorNote error={error} />
              <button className="primary" type="submit" disabled={busy}>
                Submit update
              </button>
              <p className="muted small">This link expires {new Date(data.expiresAt).toLocaleDateString()} and can be submitted once.</p>
            </form>
          </>
        )}
      </div>
    </div>
  );
}
