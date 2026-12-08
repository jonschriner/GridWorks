import { useEffect, useRef, useState } from 'react';
import type { BrowseItem, SearchResults } from '@gridworks/shared';
import { api } from '../api';
import { navigate } from '../router';

const hrefOf = (i: BrowseItem) => (i.kind === 'sheet' ? `/sheets/${i.id}` : i.kind === 'report' ? `/reports/${i.id}` : i.kind === 'dashboard' ? `/dashboards/${i.id}` : '/');
const KIND_LABEL = { sheet: 'Sheet', workspace: 'Workspace', report: 'Report', dashboard: 'Dashboard' } as const;

/** Search box in the top bar: names of sheets, workspaces, reports and dashboards, and the text inside sheets. Press / to focus. */
export function GlobalSearch() {
  const [text, setText] = useState('');
  const [results, setResults] = useState<SearchResults | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState(false);
  const box = useRef<HTMLInputElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const latest = useRef(0);

  useEffect(() => {
    const q = text.trim();
    if (!q) {
      setResults(null);
      return;
    }
    const mine = ++latest.current;
    const t = setTimeout(() => {
      api.search(q).then(
        (r) => {
          if (latest.current === mine) {
            setResults(r);
            setError(false);
          }
        },
        () => latest.current === mine && setError(true),
      );
    }, 250);
    return () => clearTimeout(t);
  }, [text]);

  useEffect(() => {
    const key = (e: KeyboardEvent) => {
      const el = e.target as HTMLElement | null;
      const typing = el && (el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable);
      if (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey && !e.altKey) {
        e.preventDefault();
        box.current?.focus();
        setOpen(true);
      }
    };
    const click = (e: MouseEvent) => {
      if (host.current && !host.current.contains(e.target as Node)) setOpen(false);
    };
    window.addEventListener('keydown', key);
    window.addEventListener('mousedown', click);
    return () => {
      window.removeEventListener('keydown', key);
      window.removeEventListener('mousedown', click);
    };
  }, []);

  const go = (href: string) => {
    setOpen(false);
    setText('');
    setResults(null);
    navigate(href);
  };
  const empty = results && results.items.length === 0 && results.rows.length === 0;

  return (
    <div className="gsearch" ref={host} role="search">
      <input
        ref={box}
        type="search"
        placeholder="Search  ( / )"
        aria-label="Search sheets, reports and cell contents"
        value={text}
        onFocus={() => setOpen(true)}
        onChange={(e) => {
          setText(e.target.value);
          setOpen(true);
        }}
        onKeyDown={(e) => {
          if (e.key === 'Escape') {
            setOpen(false);
            box.current?.blur();
          } else if (e.key === 'Enter') {
            const first = results?.items[0];
            if (first) go(hrefOf(first));
            else if (results?.rows[0]) go(`/sheets/${results.rows[0].sheetId}?row=${results.rows[0].rowId}`);
          }
        }}
      />
      {open && text.trim() && (
        <div className="gsearch-pop" role="listbox">
          {error && <div className="muted gs-note">Search is unavailable right now.</div>}
          {!results && !error && <div className="muted gs-note">Searching…</div>}
          {empty && <div className="muted gs-note">Nothing found for “{results!.query}”.</div>}
          {results && results.items.length > 0 && (
            <>
              <div className="gs-head">Names</div>
              {results.items.slice(0, 8).map((i) => (
                <button key={`${i.kind}-${i.id}`} className="gs-item" role="option" aria-selected={false} onClick={() => go(hrefOf(i))}>
                  <strong>{i.name}</strong>
                  <span className="muted">
                    {KIND_LABEL[i.kind]}
                    {i.workspaceName ? ` · ${i.workspaceName}${i.path ? ` / ${i.path}` : ''}` : ''}
                  </span>
                </button>
              ))}
            </>
          )}
          {results && results.rows.length > 0 && (
            <>
              <div className="gs-head">Inside sheets</div>
              {results.rows.slice(0, 8).map((r) => (
                <button key={`${r.sheetId}-${r.rowId}`} className="gs-item" role="option" aria-selected={false} onClick={() => go(`/sheets/${r.sheetId}?row=${r.rowId}`)}>
                  <strong>{r.title || '(untitled row)'}</strong>
                  <span className="muted">
                    {r.sheetName} · {r.columnName}: {r.snippet}
                  </span>
                </button>
              ))}
            </>
          )}
          {results?.truncated && <div className="muted gs-note">More matches exist. Try a more specific search.</div>}
        </div>
      )}
    </div>
  );
}
