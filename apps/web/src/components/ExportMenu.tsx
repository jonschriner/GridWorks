import { useEffect, useRef, useState } from 'react';
import type { FilterDefinition } from '@gridworks/shared';
import { localDayKey } from '@gridworks/shared';
import { api } from '../api';

type Fmt = 'xlsx' | 'xlsx-formulas' | 'csv' | 'print';

/** Download or print the sheet as currently filtered, with hidden columns left out. */
export function ExportMenu({
  sheetId,
  filter,
  columnIds,
  onError,
  onImport,
}: {
  sheetId: string;
  filter: FilterDefinition | null;
  columnIds: string[];
  onError: (m: string) => void;
  onImport?: () => void;
}) {
  const [open, setOpen] = useState(false);
  const [busy, setBusy] = useState(false);
  const [landscape, setLandscape] = useState(true);
  const [paper, setPaper] = useState('letter');
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const close = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    document.addEventListener('mousedown', close);
    return () => document.removeEventListener('mousedown', close);
  }, [open]);

  const go = async (fmt: Fmt) => {
    setBusy(true);
    setOpen(false);
    try {
      const body = {
        format: fmt === 'print' ? 'html' : fmt === 'csv' ? 'csv' : 'xlsx',
        includeFormulas: fmt === 'xlsx-formulas',
        filter: filter && filter.conditions.length ? filter : undefined,
        columnIds,
        today: localDayKey(new Date()),
        paper,
        orientation: landscape ? 'landscape' : 'portrait',
        hierarchy: 'indent',
      };
      const { blob, fileName } = await api.exportSheet(sheetId, body);
      if (fmt === 'print') {
        const frame = document.createElement('iframe');
        frame.style.cssText = 'position:fixed;width:0;height:0;border:0;visibility:hidden';
        frame.srcdoc = await blob.text();
        frame.onload = () => {
          frame.contentWindow?.focus();
          frame.contentWindow?.print();
          setTimeout(() => frame.remove(), 60_000);
        };
        document.body.appendChild(frame);
      } else {
        const url = URL.createObjectURL(blob);
        const a = document.createElement('a');
        a.href = url;
        a.download = fileName;
        a.click();
        setTimeout(() => URL.revokeObjectURL(url), 5000);
      }
    } catch (e) {
      onError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="menu-wrap" ref={ref}>
      <button aria-haspopup="menu" aria-expanded={open} disabled={busy} onClick={() => setOpen(!open)}>
        {busy ? 'Exporting…' : '⇩ Export / Import'}
      </button>
      {open && (
        <div className="popover export-menu" role="menu">
          <button role="menuitem" onClick={() => go('xlsx')}>
            Excel (.xlsx)
          </button>
          <button role="menuitem" onClick={() => go('xlsx-formulas')}>
            Excel with formulas
          </button>
          <button role="menuitem" onClick={() => go('csv')}>
            CSV
          </button>
          <button role="menuitem" onClick={() => go('print')}>
            Print / PDF…
          </button>
          <div className="export-page">
            <select value={paper} aria-label="Paper size" onChange={(e) => setPaper(e.target.value)}>
              {['letter', 'legal', 'a4', 'a3', 'tabloid'].map((p) => (
                <option key={p}>{p}</option>
              ))}
            </select>
            <label>
              <input type="checkbox" checked={landscape} onChange={(e) => setLandscape(e.target.checked)} /> Landscape
            </label>
          </div>
          {filter && filter.conditions.length > 0 && <div className="muted export-note">The current filter and visible columns are applied.</div>}
          {onImport && (
            <button
              role="menuitem"
              className="export-import"
              onClick={() => {
                setOpen(false);
                onImport();
              }}
            >
              Import from file…
            </button>
          )}
        </div>
      )}
    </div>
  );
}
