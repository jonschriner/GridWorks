import { useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { MAX_MULTI_ITEMS, isMultiColumn, joinMulti, splitMulti, symbolFor, type CellRaw, type Column } from '@gridworks/shared';
import { editorText, parseEditorText } from '../format';

export type CommitMove = 'down' | 'right' | 'left' | 'none';

interface Props {
  column: Column;
  raw: CellRaw | undefined;
  initialText?: string;
  contacts: { email: string; displayName: string | null }[];
  onCommit: (value: unknown, move: CommitMove) => void;
  onCancel: () => void;
}

interface Choice {
  value: string;
  label: string;
}

/** What a dropdown or contact column offers: its own list, or (for contacts) people already on the sheet. */
function choicesFor(column: Column, contacts: Props['contacts']): { choices: Choice[]; free: boolean } {
  const names = new Map(contacts.map((c) => [c.email, c.displayName]));
  if (column.type === 'dropdown') {
    const list = column.options.choices ?? [];
    return { choices: list.map((c) => ({ value: c, label: c })), free: list.length === 0 || column.options.restrict === false };
  }
  const own = column.options.contactChoices ?? [];
  if (own.length) return { choices: own.map((e) => ({ value: e, label: names.get(e) ?? e })), free: column.options.restrict === false };
  return { choices: contacts.map((c) => ({ value: c.email, label: c.displayName ?? c.email })), free: true };
}

/** Type-appropriate inline editor. Enter commits + moves down, Tab commits + moves right, Esc cancels. */
export function CellEditor({ column, raw, initialText, contacts, onCommit, onCancel }: Props) {
  const isFormulaText = typeof raw === 'string' && raw.startsWith('=');
  const typingFormula = (initialText ?? '').startsWith('=');
  if (!isFormulaText && !typingFormula && isMultiColumn(column)) {
    return <MultiEditor column={column} raw={raw} initialText={initialText} contacts={contacts} onCommit={onCommit} onCancel={onCancel} />;
  }
  return <SingleEditor column={column} raw={raw} initialText={initialText} contacts={contacts} onCommit={onCommit} onCancel={onCancel} />;
}

function SingleEditor({ column, raw, initialText, contacts, onCommit, onCancel }: Props) {
  const isFormulaText = typeof raw === 'string' && raw.startsWith('=');
  const [text, setText] = useState(initialText ?? editorText(column, raw));
  const ref = useRef<HTMLInputElement | HTMLSelectElement | null>(null);
  const done = useRef(false);

  useEffect(() => {
    const el = ref.current;
    if (!el) return;
    el.focus();
    if (el instanceof HTMLInputElement && initialText === undefined && el.type === 'text') el.select();
  }, [initialText]);

  const commit = (move: CommitMove, valueText = text) => {
    if (done.current) return;
    done.current = true;
    onCommit(parseEditorText(column, valueText), move);
  };
  const onKeyDown = (e: React.KeyboardEvent) => {
    e.stopPropagation();
    if (e.key === 'Enter') {
      e.preventDefault();
      commit('down');
    } else if (e.key === 'Tab') {
      e.preventDefault();
      commit(e.shiftKey ? 'left' : 'right');
    } else if (e.key === 'Escape') {
      e.preventDefault();
      done.current = true;
      onCancel();
    }
  };
  const common = {
    className: 'cell-editor',
    onKeyDown,
    onBlur: () => commit('none'),
  };

  const { choices, free } = column.type === 'dropdown' || column.type === 'contact' ? choicesFor(column, contacts) : { choices: [], free: true };

  // A cell formula (e.g. "=SUM(CHILDREN())") is always edited as text.
  if (!isFormulaText && !(initialText ?? '').startsWith('=')) {
    if (column.type === 'dropdown' && !free) {
      return (
        <select
          {...common}
          ref={(el) => {
            ref.current = el;
          }}
          value={text}
          onChange={(e) => {
            setText(e.target.value);
            commit('none', e.target.value);
          }}
        >
          <option value="">—</option>
          {choices.map((c) => {
            const sym = symbolFor(column, c.value);
            return (
              <option key={c.value} value={c.value}>
                {sym ? `${sym.glyph} ${c.label}` : c.label}
              </option>
            );
          })}
        </select>
      );
    }
    // Dates are typed as text (3/4/2025, 2025-03-04, Mar 4); the native date input mangles typed-over text.
  }
  const listId = column.type === 'contact' || column.type === 'dropdown' ? `choices-${column.id}` : undefined;
  return (
    <>
      <input
        {...common}
        ref={(el) => {
          ref.current = el;
        }}
        type="text"
        inputMode={column.type === 'number' || column.type === 'percent' ? 'decimal' : undefined}
        list={listId}
        value={text}
        placeholder={column.type === 'percent' ? '0–100' : column.type === 'contact' ? 'name@company.com' : ''}
        onChange={(e) => setText(e.target.value)}
      />
      {listId && choices.length > 0 && (
        <datalist id={listId}>
          {choices.map((c) => (
            <option key={c.value} value={c.value}>
              {c.label}
            </option>
          ))}
        </datalist>
      )}
    </>
  );
}

/** Several values in one cell: chips for what is chosen, a type-ahead input, and a list to tick from. */
function MultiEditor({ column, raw, initialText, contacts, onCommit, onCancel }: Props) {
  const { choices, free } = useMemo(() => choicesFor(column, contacts), [column, contacts]);
  const byLower = useMemo(() => new Map(choices.map((c) => [c.value.toLowerCase(), c])), [choices]);
  const labelOf = (v: string) => byLower.get(v.toLowerCase())?.label ?? v;
  const [selected, setSelected] = useState<string[]>(() => splitMulti(raw).map((v) => byLower.get(v.toLowerCase())?.value ?? v));
  const [draft, setDraft] = useState(initialText ?? '');
  const [rect, setRect] = useState<{ left: number; top: number; width: number } | null>(null);
  const input = useRef<HTMLInputElement>(null);
  const host = useRef<HTMLDivElement>(null);
  const done = useRef(false);

  useEffect(() => input.current?.focus(), []);
  useLayoutEffect(() => {
    const r = host.current?.getBoundingClientRect();
    if (r) setRect({ left: r.left, top: r.bottom + 2, width: Math.max(r.width, 220) });
  }, []);

  const has = (v: string) => selected.some((s) => s.toLowerCase() === v.toLowerCase());
  const toggle = (v: string) => setSelected((cur) => (has(v) ? cur.filter((s) => s.toLowerCase() !== v.toLowerCase()) : cur.length < MAX_MULTI_ITEMS ? [...cur, v] : cur));
  const finish = (move: 'down' | 'right' | 'left' | 'none', extra?: string) => {
    if (done.current) return;
    done.current = true;
    const items = [...selected];
    for (const piece of splitMulti(extra ?? '')) if (!items.some((s) => s.toLowerCase() === piece.toLowerCase())) items.push(byLower.get(piece.toLowerCase())?.value ?? piece);
    onCommit(joinMulti(items), move);
  };
  const addDraft = () => {
    const pieces = splitMulti(draft);
    if (!pieces.length) return false;
    for (const p of pieces) {
      const hit = byLower.get(p.toLowerCase());
      if (hit) setSelected((cur) => (cur.some((s) => s.toLowerCase() === hit.value.toLowerCase()) ? cur : [...cur, hit.value]));
      else if (free) setSelected((cur) => (cur.some((s) => s.toLowerCase() === p.toLowerCase()) ? cur : [...cur, p]));
    }
    setDraft('');
    return true;
  };

  const needle = draft.trim().toLowerCase();
  const shown = choices.filter((c) => !needle || c.label.toLowerCase().includes(needle) || c.value.toLowerCase().includes(needle)).slice(0, 200);

  return (
    <div
      ref={host}
      className="multi-editor"
      onKeyDown={(e) => {
        e.stopPropagation();
        if (e.key === 'Enter') {
          e.preventDefault();
          if (draft.trim() && addDraft()) return;
          finish('down');
        } else if (e.key === 'Tab') {
          e.preventDefault();
          finish(e.shiftKey ? 'left' : 'right', draft);
        } else if (e.key === 'Escape') {
          e.preventDefault();
          done.current = true;
          onCancel();
        } else if (e.key === 'Backspace' && !draft && selected.length) {
          setSelected((cur) => cur.slice(0, -1));
        }
      }}
    >
      {selected.map((v) => (
        <span key={v} className="chip-edit" title={v}>
          {labelOf(v)}
          <button type="button" tabIndex={-1} aria-label={`Remove ${labelOf(v)}`} onMouseDown={(e) => e.preventDefault()} onClick={() => toggle(v)}>
            ×
          </button>
        </span>
      ))}
      <input
        ref={input}
        className="multi-input"
        type="text"
        value={draft}
        placeholder={selected.length ? '' : column.type === 'contact' ? 'name@company.com' : 'Choose…'}
        onChange={(e) => setDraft(e.target.value)}
        onBlur={() => finish('none', draft)}
      />
      {rect && shown.length > 0 && (
        <div className="multi-pop" role="listbox" aria-multiselectable="true" style={{ left: rect.left, top: rect.top, minWidth: rect.width }} onMouseDown={(e) => e.preventDefault()}>
          {shown.map((c) => (
            <button type="button" key={c.value} role="option" aria-selected={has(c.value)} className={has(c.value) ? 'on' : ''} tabIndex={-1} onClick={() => toggle(c.value)}>
              <span className="tick">{has(c.value) ? '✓' : ''}</span>
              {c.label}
            </button>
          ))}
        </div>
      )}
    </div>
  );
}
