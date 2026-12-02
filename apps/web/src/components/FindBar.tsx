import { useEffect, useRef } from 'react';

interface Props {
  query: string;
  caseSensitive: boolean;
  /** 0-based index of the current match, or -1 when none. */
  index: number;
  count: number;
  onQuery: (q: string) => void;
  onCase: (v: boolean) => void;
  onStep: (dir: 1 | -1) => void;
  onClose: () => void;
  focusToken: number;
}

export function FindBar({ query, caseSensitive, index, count, onQuery, onCase, onStep, onClose, focusToken }: Props) {
  const input = useRef<HTMLInputElement>(null);
  useEffect(() => {
    input.current?.focus();
    input.current?.select();
  }, [focusToken]);

  return (
    <div className="find-bar" role="search" aria-label="Find in sheet">
      <input
        ref={input}
        type="search"
        aria-label="Find in sheet"
        placeholder="Find"
        value={query}
        onChange={(e) => onQuery(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            onStep(e.shiftKey ? -1 : 1);
          } else if (e.key === 'Escape') {
            e.stopPropagation();
            onClose();
          }
        }}
      />
      <button className={`icon-btn${caseSensitive ? ' on' : ''}`} aria-pressed={caseSensitive} title="Match case" aria-label="Match case" onClick={() => onCase(!caseSensitive)}>
        Aa
      </button>
      <span className="find-count" aria-live="polite">
        {query ? (count ? `${index + 1} of ${count}` : 'No matches') : ''}
      </span>
      <button className="icon-btn" aria-label="Previous match" title="Previous (Shift+Enter)" disabled={!count} onClick={() => onStep(-1)}>
        ▲
      </button>
      <button className="icon-btn" aria-label="Next match" title="Next (Enter)" disabled={!count} onClick={() => onStep(1)}>
        ▼
      </button>
      <button className="icon-btn" aria-label="Close find" title="Close (Esc)" onClick={onClose}>
        ✕
      </button>
    </div>
  );
}
