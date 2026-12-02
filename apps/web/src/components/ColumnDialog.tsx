import { useRef, useState } from 'react';
import { COLUMN_TYPES, SUPPORTED_FUNCTIONS, type Column, type ColumnOptions, type ColumnType } from '@gridworks/shared';
import { CrossSheetRefDialog } from './CrossSheetRefDialog';
import { ErrorNote, Modal } from './Modal';

interface Props {
  column: Column | null; // null = new column
  columns: Column[];
  /** Needed for "Reference another sheet". */
  sheetId?: string;
  canEdit: boolean;
  onClose: () => void;
  onSave: (patch: { name: string; type: ColumnType; options: ColumnOptions; formula?: string; isPrimary?: boolean }) => Promise<void>;
  onDelete?: () => Promise<void>;
  onMove?: (dir: -1 | 1) => Promise<void>;
}

const TYPE_LABELS: Record<ColumnType, string> = {
  text: 'Text / Number',
  number: 'Number',
  date: 'Date',
  checkbox: 'Checkbox',
  dropdown: 'Dropdown list',
  contact: 'Contact (email)',
  percent: 'Percent',
  formula: 'Column formula',
};

export function ColumnDialog({ column, columns, sheetId, canEdit, onClose, onSave, onDelete, onMove }: Props) {
  const [name, setName] = useState(column?.name ?? '');
  const [type, setType] = useState<ColumnType>(column?.type ?? 'text');
  const [choices, setChoices] = useState((column?.options.choices ?? []).join('\n'));
  const [formula, setFormula] = useState(column?.formula ?? '');
  const [format, setFormat] = useState<ColumnOptions['format']>(column?.options.format ?? 'number');
  const [currency, setCurrency] = useState(!!column?.options.currency);
  const [noSeparators, setNoSeparators] = useState(column ? !!column.options.noSeparators : false);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const [refDialog, setRefDialog] = useState(false);
  const formulaInput = useRef<HTMLInputElement>(null);

  const insertRef = (refName: string) => {
    const el = formulaInput.current;
    const at = el?.selectionStart ?? formula.length;
    const end = el?.selectionEnd ?? at;
    setFormula(formula.slice(0, at) + `{${refName}}` + formula.slice(end));
  };
  const run = async (fn: () => Promise<void>) => {
    setBusy(true);
    setError(null);
    try {
      await fn();
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  const save = () =>
    run(() => {
      const options: ColumnOptions = {};
      if (type === 'dropdown') options.choices = choices.split('\n').map((c) => c.trim()).filter(Boolean);
      if (type === 'formula') options.format = format;
      if (type === 'number' && currency) options.currency = true;
      if ((type === 'number' || type === 'formula') && noSeparators) options.noSeparators = true;
      return onSave({ name: name.trim(), type, options, formula: type === 'formula' ? formula.replace(/^=/, '') : undefined });
    });

  const idx = column ? columns.findIndex((c) => c.id === column.id) : -1;
  return (
    <Modal title={column ? `Column: ${column.name}` : 'Add column'} onClose={onClose}>
      {!canEdit && <p className="muted">Only sheet admins can change columns.</p>}
      <label className="field">
        <span>Name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} disabled={!canEdit} autoFocus />
      </label>
      <label className="field">
        <span>Type</span>
        <select value={type} onChange={(e) => setType(e.target.value as ColumnType)} disabled={!canEdit || column?.isPrimary}>
          {COLUMN_TYPES.map((t) => (
            <option key={t} value={t} disabled={column?.isPrimary && (t === 'formula' || t === 'checkbox')}>
              {TYPE_LABELS[t]}
            </option>
          ))}
        </select>
      </label>
      {type === 'dropdown' && (
        <label className="field">
          <span>Options (one per line)</span>
          <textarea rows={5} value={choices} onChange={(e) => setChoices(e.target.value)} disabled={!canEdit} />
        </label>
      )}
      {type === 'number' && (
        <label className="check">
          <input type="checkbox" checked={currency} onChange={(e) => setCurrency(e.target.checked)} disabled={!canEdit} /> Show as currency
        </label>
      )}
      {(type === 'number' || type === 'formula') && (
        <label className="check">
          <input type="checkbox" checked={noSeparators} onChange={(e) => setNoSeparators(e.target.checked)} disabled={!canEdit} /> No thousands separators (for IDs and project numbers)
        </label>
      )}
      {type === 'formula' && (
        <>
          <label className="field">
            <span>Formula (applies to every row)</span>
            <input ref={formulaInput} className="mono" value={formula} onChange={(e) => setFormula(e.target.value)} placeholder="[Cost] * [Qty]" disabled={!canEdit} />
          </label>
          {canEdit && sheetId && (
            <p>
              <button type="button" onClick={() => setRefDialog(true)}>
                Reference another sheet…
              </button>
            </p>
          )}
          <label className="field">
            <span>Display as</span>
            <select value={format} onChange={(e) => setFormat(e.target.value as ColumnOptions['format'])} disabled={!canEdit}>
              <option value="number">Number</option>
              <option value="currency">Currency</option>
              <option value="percent">Percent</option>
              <option value="date">Date</option>
              <option value="text">Text</option>
            </select>
          </label>
          <details className="help">
            <summary>Formula help</summary>
            <p>
              Reference columns in the same row with <code>[Column Name]</code>. Hierarchy: <code>SUM(CHILDREN())</code>, <code>AVG(CHILDREN([Col]))</code>,{' '}
              <code>PARENT([Col])</code>, <code>CALCPERCENT(CHILDREN([% Complete]), CHILDREN([Duration]))</code>. Parent-only rollups can also be typed
              straight into a cell, e.g. <code>=MAX(CHILDREN())</code>.
            </p>
            <p className="muted">Functions: {SUPPORTED_FUNCTIONS.join(', ')}</p>
            <p>
              Other sheets: create a reference with <em>Reference another sheet…</em>, then use <code>{'{Reference Name}'}</code>, e.g.{' '}
              <code>{'INDEX(COLLECT({Costs - Amount}, {Costs - ID}, [ID]@row), 1)'}</code>. Ranges within a sheet: <code>[Col]:[Col]</code>.
            </p>
          </details>
        </>
      )}
      {refDialog && sheetId && (
        <CrossSheetRefDialog
          sheetId={sheetId}
          onClose={() => setRefDialog(false)}
          onPick={(refName) => {
            insertRef(refName);
            setRefDialog(false);
          }}
        />
      )}
      <ErrorNote error={error} />
      <div className="modal-actions">
        {column && canEdit && onMove && (
          <>
            <button disabled={busy || idx <= 0} onClick={() => run(() => onMove(-1))}>
              ← Move left
            </button>
            <button disabled={busy || idx >= columns.length - 1} onClick={() => run(() => onMove(1))}>
              Move right →
            </button>
          </>
        )}
        {column && canEdit && !column.isPrimary && type !== 'formula' && type !== 'checkbox' && (
          <button disabled={busy} onClick={() => run(() => onSave({ name: name.trim(), type, options: column.options, isPrimary: true }))}>
            Make primary
          </button>
        )}
        <span className="spacer" />
        {column && canEdit && onDelete && !column.isPrimary && (
          <button
            className="danger"
            disabled={busy}
            onClick={() => {
              if (confirm(`Delete column "${column.name}" and its data?`)) run(onDelete);
            }}
          >
            Delete
          </button>
        )}
        {canEdit && (
          <button className="primary" disabled={busy || !name.trim()} onClick={save}>
            {column ? 'Save' : 'Add column'}
          </button>
        )}
      </div>
    </Modal>
  );
}
