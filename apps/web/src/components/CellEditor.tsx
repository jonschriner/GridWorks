import { useEffect, useRef, useState } from 'react';
import type { CellRaw, Column } from '@gridworks/shared';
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

/** Type-appropriate inline editor. Enter commits + moves down, Tab commits + moves right, Esc cancels. */
export function CellEditor({ column, raw, initialText, contacts, onCommit, onCancel }: Props) {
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

  // A cell formula (e.g. "=SUM(CHILDREN())") is always edited as text.
  if (!isFormulaText && !(initialText ?? '').startsWith('=')) {
    if (column.type === 'dropdown') {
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
          {(column.options.choices ?? []).map((c) => (
            <option key={c} value={c}>
              {c}
            </option>
          ))}
        </select>
      );
    }
    if (column.type === 'date' && !(initialText && !/^\d/.test(initialText))) {
      return (
        <input
          {...common}
          ref={(el) => {
            ref.current = el;
          }}
          type="date"
          value={/^\d{4}-\d{2}-\d{2}$/.test(text) ? text : ''}
          onChange={(e) => setText(e.target.value)}
        />
      );
    }
  }
  const listId = column.type === 'contact' ? `contacts-${column.id}` : undefined;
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
      {listId && (
        <datalist id={listId}>
          {contacts.map((c) => (
            <option key={c.email} value={c.email}>
              {c.displayName ?? c.email}
            </option>
          ))}
        </datalist>
      )}
    </>
  );
}
