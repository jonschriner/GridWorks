import { useRef, useState } from 'react';
import {
  COLUMN_TYPES,
  SUPPORTED_FUNCTIONS,
  SYMBOL_SETS,
  formatAutoNumber,
  isCalculatedType,
  isSystemType,
  symbolDefaultChoices,
  symbolSet,
  type Column,
  type ColumnOptions,
  type ColumnType,
} from '@gridworks/shared';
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
  autoNumber: 'Auto-number',
  createdBy: 'Created by',
  createdAt: 'Created date',
  modifiedBy: 'Modified by',
  modifiedAt: 'Modified date',
};

const SYSTEM_HELP: Record<string, string> = {
  autoNumber: 'Numbers every row automatically, in the order rows were added. Numbers are never reused.',
  createdBy: 'Shows who added the row. It fills in by itself and cannot be edited.',
  createdAt: 'Shows when the row was added. It fills in by itself and cannot be edited.',
  modifiedBy: 'Shows who last changed the row. It updates by itself and cannot be edited.',
  modifiedAt: 'Shows when the row was last changed. It updates by itself and cannot be edited.',
};

export function ColumnDialog({ column, columns, sheetId, canEdit, onClose, onSave, onDelete, onMove }: Props) {
  const o = column?.options ?? {};
  const [name, setName] = useState(column?.name ?? '');
  const [type, setType] = useState<ColumnType>(column?.type ?? 'text');
  const [choices, setChoices] = useState((o.choices ?? []).join('\n'));
  const [formula, setFormula] = useState(column?.formula ?? '');
  const [format, setFormat] = useState<ColumnOptions['format']>(o.format ?? 'number');
  const [currency, setCurrency] = useState(!!o.currency);
  const [noSeparators, setNoSeparators] = useState(column ? !!o.noSeparators : false);
  const [multi, setMulti] = useState(!!o.multi);
  const [restrict, setRestrict] = useState(o.restrict !== false);
  const [locked, setLocked] = useState(!!o.locked);
  const [symbol, setSymbol] = useState(o.symbol ?? '');
  const [contactList, setContactList] = useState((o.contactChoices ?? []).join('\n'));
  const [prefix, setPrefix] = useState(o.autoNumber?.prefix ?? '');
  const [suffix, setSuffix] = useState(o.autoNumber?.suffix ?? '');
  const [digits, setDigits] = useState(String(o.autoNumber?.digits ?? 0));
  const [start, setStart] = useState(String(o.autoNumber?.start ?? 1));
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

  const lines = (s: string) => s.split('\n').map((c) => c.trim()).filter(Boolean);
  const symbolsFor = SYMBOL_SETS.filter((s) => s.type === type);
  const pickSymbol = (id: string) => {
    setSymbol(id);
    const defaults = symbolDefaultChoices(id);
    const known = SYMBOL_SETS.filter((s) => s.type === 'dropdown').map((s) => s.levels.map((l) => l.label).join('\n'));
    if (type === 'dropdown' && defaults.length && (!choices.trim() || known.includes(choices.trim()))) setChoices(defaults.join('\n'));
  };

  const save = () =>
    run(() => {
      const options: ColumnOptions = {};
      if (type === 'dropdown') {
        options.choices = lines(choices);
        if (multi) options.multi = true;
        if (!restrict) options.restrict = false;
      }
      if (type === 'contact') {
        if (multi) options.multi = true;
        const list = lines(contactList);
        if (list.length) options.contactChoices = list;
        if (!restrict) options.restrict = false;
      }
      if (symbol && symbolSet(symbol)?.type === type) options.symbol = symbol;
      if (type === 'autoNumber') {
        options.autoNumber = { prefix: prefix || undefined, suffix: suffix || undefined, digits: Number(digits) || 0, start: Number(start) || 1 };
      }
      if (type === 'formula') options.format = format;
      if (type === 'number' && currency) options.currency = true;
      if ((type === 'number' || type === 'formula') && noSeparators) options.noSeparators = true;
      if (locked && !isCalculatedType(type)) options.locked = true;
      return onSave({ name: name.trim(), type, options, formula: type === 'formula' ? formula.replace(/^=/, '') : undefined });
    });

  const idx = column ? columns.findIndex((c) => c.id === column.id) : -1;
  const preview = type === 'autoNumber' ? [1, 2, 3].map((n) => String(formatAutoNumber({ prefix, suffix, digits: Number(digits) || 0, start: Number(start) || 1 }, n))).join(', ') : '';
  return (
    <Modal title={column ? `Column: ${column.name}` : 'Add column'} onClose={onClose}>
      {!canEdit && <p className="muted">Only sheet admins can change columns.</p>}
      <label className="field">
        <span>Name</span>
        <input value={name} onChange={(e) => setName(e.target.value)} disabled={!canEdit} autoFocus />
      </label>
      <label className="field">
        <span>Type</span>
        <select
          value={type}
          onChange={(e) => {
            setType(e.target.value as ColumnType);
            setSymbol('');
          }}
          disabled={!canEdit || column?.isPrimary}
        >
          {COLUMN_TYPES.filter((t) => !isSystemType(t)).map((t) => (
            <option key={t} value={t} disabled={column?.isPrimary && (t === 'formula' || t === 'checkbox')}>
              {TYPE_LABELS[t]}
            </option>
          ))}
          <optgroup label="System columns (filled in automatically)">
            {COLUMN_TYPES.filter(isSystemType).map((t) => (
              <option key={t} value={t} disabled={column?.isPrimary}>
                {TYPE_LABELS[t]}
              </option>
            ))}
          </optgroup>
        </select>
      </label>
      {isSystemType(type) && <p className="muted">{SYSTEM_HELP[type]}</p>}

      {type === 'autoNumber' && (
        <>
          <div className="field-row">
            <label className="field">
              <span>Prefix</span>
              <input value={prefix} maxLength={20} onChange={(e) => setPrefix(e.target.value)} disabled={!canEdit} placeholder="REQ-" />
            </label>
            <label className="field">
              <span>Suffix</span>
              <input value={suffix} maxLength={20} onChange={(e) => setSuffix(e.target.value)} disabled={!canEdit} />
            </label>
            <label className="field">
              <span>Digits</span>
              <input type="number" min={0} max={12} value={digits} onChange={(e) => setDigits(e.target.value)} disabled={!canEdit} title="Pad with zeros to this many digits (0 = no padding)" />
            </label>
            <label className="field">
              <span>Start at</span>
              <input type="number" min={0} value={start} onChange={(e) => setStart(e.target.value)} disabled={!canEdit} />
            </label>
          </div>
          <p className="muted">Looks like: {preview}</p>
        </>
      )}

      {type === 'dropdown' && (
        <>
          <label className="field">
            <span>Options (one per line)</span>
            <textarea rows={5} value={choices} onChange={(e) => setChoices(e.target.value)} disabled={!canEdit} />
          </label>
          <label className="check">
            <input type="checkbox" checked={multi} onChange={(e) => setMulti(e.target.checked)} disabled={!canEdit} /> Allow several selections in one cell
          </label>
          <label className="check">
            <input type="checkbox" checked={restrict} onChange={(e) => setRestrict(e.target.checked)} disabled={!canEdit} /> Only accept values from this list
          </label>
        </>
      )}
      {type === 'contact' && (
        <>
          <label className="check">
            <input type="checkbox" checked={multi} onChange={(e) => setMulti(e.target.checked)} disabled={!canEdit} /> Allow several people in one cell
          </label>
          <label className="field">
            <span>Contact list (optional, one email per line)</span>
            <textarea rows={4} value={contactList} onChange={(e) => setContactList(e.target.value)} disabled={!canEdit} placeholder="Leave empty to offer everyone on the sheet" />
          </label>
          {lines(contactList).length > 0 && (
            <label className="check">
              <input type="checkbox" checked={restrict} onChange={(e) => setRestrict(e.target.checked)} disabled={!canEdit} /> Only accept people from this list
            </label>
          )}
        </>
      )}
      {symbolsFor.length > 0 && (
        <label className="field">
          <span>Show as symbols</span>
          <select value={symbol} onChange={(e) => pickSymbol(e.target.value)} disabled={!canEdit}>
            <option value="">No, show the value</option>
            {symbolsFor.map((s) => (
              <option key={s.id} value={s.id}>
                {s.levels.map((l) => l.glyph).filter((g, i, a) => a.indexOf(g) === i).join(' ')} {s.label}
              </option>
            ))}
          </select>
        </label>
      )}
      {symbol && symbolSet(symbol)?.type === 'dropdown' && type === 'dropdown' && (
        <p className="muted">Symbols are assigned to the options in order: {symbolSet(symbol)!.levels.map((l, i) => `${i + 1} ${l.glyph}`).join('  ')}</p>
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
      {!isCalculatedType(type) && (
        <label className="check">
          <input type="checkbox" checked={locked} onChange={(e) => setLocked(e.target.checked)} disabled={!canEdit} /> Lock this column (only sheet admins can change its values)
        </label>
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
        {column && canEdit && !column.isPrimary && !isCalculatedType(type) && type !== 'checkbox' && (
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
