import { useState } from 'react';
import {
  columnKind,
  isFilterGroup,
  operandCount,
  operatorsFor,
  usableConditions,
  type Column,
  type FilterCondition,
  type FilterDefinition,
  type FilterGroup,
  type FilterItem,
  type FilterOperator,
} from '@gridworks/shared';
import type { Contact } from '../api';
import { defaultOperand, fromDraft, operatorLabel, toDraft } from '../filterUi';
import { ErrorNote, Modal } from './Modal';

export interface FilterDraftSource {
  /** Saved filter being edited; null for a new or ad-hoc filter. */
  id: string | null;
  name: string;
  shared: boolean;
  definition: FilterDefinition;
}

interface Props {
  columns: Column[];
  contacts: Contact[];
  initial: FilterDraftSource;
  canShare: boolean;
  onClose: () => void;
  /** Use the filter for this session without saving it. */
  onApply: (definition: FilterDefinition) => void;
  /** Omit to hide the save-as-named-filter section (used by reports and dashboards). */
  onSave?: (name: string, shared: boolean, definition: FilterDefinition) => Promise<void>;
}

export function FilterDialog({ columns, contacts, initial, canShare, onClose, onApply, onSave }: Props) {
  const [draft, setDraft] = useState<FilterDefinition>(() => {
    const d = toDraft(initial.definition, columns);
    return d.conditions.length || !columns.length ? d : { ...d, conditions: [{ columnId: columns[0].id, operator: operatorsFor(columnKind(columns[0]))[0] }] };
  });
  const [name, setName] = useState(initial.name);
  const [shared, setShared] = useState(initial.shared);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const byId = new Map(columns.map((c) => [c.id, c]));
  const patch = (i: number, next: Partial<FilterCondition>) =>
    setDraft((d) => ({ ...d, conditions: d.conditions.map((c, j) => (j === i && !isFilterGroup(c) ? { ...c, ...next } : c)) }));

  const changeColumn = (i: number, columnId: string) => {
    const col = byId.get(columnId)!;
    const ops = operatorsFor(columnKind(col));
    const current = draft.conditions[i];
    if (isFilterGroup(current)) return;
    const op = ops.includes(current.operator) ? current.operator : ops[0];
    patch(i, { columnId, operator: op, value: defaultOperand(op), value2: undefined });
  };
  const changeOperator = (i: number, operator: FilterOperator) => {
    const current = draft.conditions[i];
    if (isFilterGroup(current)) return;
    const keep = operandCount(operator) > 0 && operandCount(current.operator) > 0;
    patch(i, { operator, value: keep ? current.value ?? defaultOperand(operator) : defaultOperand(operator), value2: keep ? current.value2 : undefined });
  };

  const definition = fromDraft(draft, columns);
  const hasUsable = usableConditions(definition, columns).length > 0;

  const apply = () => {
    if (!hasUsable) return setError('Add at least one complete condition.');
    onApply(definition);
    onClose();
  };
  const save = async () => {
    if (!name.trim()) return setError('Give the filter a name to save it.');
    if (!hasUsable) return setError('Add at least one complete condition.');
    setBusy(true);
    setError(null);
    try {
      await onSave?.(name.trim(), shared, definition);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };

  return (
    <Modal title={initial.id ? `Edit filter: ${initial.name}` : 'Filter rows'} onClose={onClose} wide>
      <div className="filter-match">
        <span>Show rows that match</span>
        <select aria-label="Match all or any condition" value={draft.match} onChange={(e) => setDraft({ ...draft, match: e.target.value as 'all' | 'any' })}>
          <option value="all">all (AND)</option>
          <option value="any">any (OR)</option>
        </select>
        <span>of these conditions</span>
      </div>
      <div className="filter-conditions">
        {draft.conditions.map((c, i) => {
          if (isFilterGroup(c)) return <div className="filter-group" key={i}>
            <strong>{c.match === 'any' ? 'Any (OR)' : 'All (AND)'} group</strong>
            <NestedConditions group={c} columns={columns} />
            <button className="icon-btn" onClick={() => setDraft((d) => ({ ...d, conditions: d.conditions.filter((_, j) => j !== i) }))} aria-label={`Remove group ${i + 1}`}>✕</button>
          </div>;
          const col = byId.get(c.columnId);
          return (
            <div className="filter-cond" key={i} role="group" aria-label={`Condition ${i + 1}`}>
              <select aria-label="Column" value={c.columnId} onChange={(e) => changeColumn(i, e.target.value)}>
                {!col && <option value={c.columnId}>(deleted column)</option>}
                {columns.map((x) => (
                  <option key={x.id} value={x.id}>
                    {x.name}
                  </option>
                ))}
              </select>
              <select aria-label="Condition" value={c.operator} onChange={(e) => changeOperator(i, e.target.value as FilterOperator)} disabled={!col}>
                {(col ? operatorsFor(columnKind(col)) : [c.operator]).map((op) => (
                  <option key={op} value={op}>
                    {operatorLabel(op)}
                  </option>
                ))}
              </select>
              {col && <Operands column={col} cond={c} contacts={contacts} onChange={(next) => patch(i, next)} />}
              <button className="icon-btn" onClick={() => setDraft((d) => ({ ...d, conditions: d.conditions.filter((_, j) => j !== i) }))} aria-label={`Remove condition ${i + 1}`} title="Remove condition">
                ✕
              </button>
              <button className="link" disabled={!columns.length} onClick={() => setDraft((d) => ({
                ...d,
                conditions: [...d.conditions, { match: 'any', conditions: [{ columnId: columns[0].id, operator: operatorsFor(columnKind(columns[0]))[0] }] }],
              }))}>+ Add condition group</button>
            </div>
          );
        })}
      </div>
      <button
        className="link"
        disabled={!columns.length}
        onClick={() => setDraft((d) => ({ ...d, conditions: [...d.conditions, { columnId: columns[0].id, operator: operatorsFor(columnKind(columns[0]))[0] }] }))}
      >
        + Add condition
      </button>
      <label className="check">
        <input type="checkbox" checked={draft.showParents} onChange={(e) => setDraft({ ...draft, showParents: e.target.checked })} /> Show parent rows of matches
      </label>
      <p className="muted small">Conditions with a missing value are ignored.</p>

      {onSave && <fieldset className="filter-save">
        <legend>Save this filter</legend>
        <label className="field">
          <span>Name</span>
          <input value={name} maxLength={100} onChange={(e) => setName(e.target.value)} placeholder="e.g. My open tasks" />
        </label>
        <label className="check">
          <input type="radio" name="filter-scope" checked={!shared} onChange={() => setShared(false)} /> Personal (only you)
        </label>
        <label className="check">
          <input type="radio" name="filter-scope" checked={shared} disabled={!canShare} onChange={() => setShared(true)} /> Shared with everyone who can open this sheet
          {!canShare && <span className="muted small"> (editors and above)</span>}
        </label>
      </fieldset>}
      <ErrorNote error={error} />
      <div className="modal-actions">
        <button className="primary" onClick={apply} disabled={busy}>
          Apply
        </button>
        {onSave && (
          <button onClick={save} disabled={busy}>
            {initial.id ? 'Save changes & apply' : 'Save & apply'}
          </button>
        )}
        <span className="spacer" />
        <button onClick={onClose}>Cancel</button>
      </div>
    </Modal>
  );
}

function NestedConditions({ group, columns }: { group: FilterGroup; columns: Column[] }) {
  const byId = new Map(columns.map((c) => [c.id, c]));
  return <ul>{group.conditions.map((item, i) => isFilterGroup(item)
    ? <li key={i}><NestedConditions group={item} columns={columns} /></li>
    : <li key={i}>{byId.get(item.columnId)?.name ?? item.columnId} — {operatorLabel(item.operator)}{item.value === undefined ? '' : ` ${String(item.value)}`}</li>)}</ul>;
}

function Operands({ column, cond, contacts, onChange }: { column: Column; cond: FilterCondition; contacts: Contact[]; onChange: (next: Partial<FilterCondition>) => void }) {
  const kind = columnKind(column);
  const count = operandCount(cond.operator);
  if (count === 0) return null;
  const isDays = cond.operator === 'lastNDays' || cond.operator === 'nextNDays';
  const common = { 'aria-label': 'Value' } as const;
  const one = (key: 'value' | 'value2', label: string) => {
    const v = cond[key] ?? '';
    const set = (x: string) => onChange({ [key]: x });
    if (isDays) return <input {...common} type="number" min={0} step={1} value={v} onChange={(e) => set(e.target.value)} />;
    if (kind === 'date') return <input {...common} aria-label={label} type="date" value={String(v)} onChange={(e) => set(e.target.value)} />;
    if (kind === 'number') return <input {...common} aria-label={label} type="number" step="any" value={v} onChange={(e) => set(e.target.value)} />;
    if (column.type === 'dropdown' && column.options.choices?.length && (cond.operator === 'is' || cond.operator === 'isNot')) {
      return (
        <select {...common} value={String(v)} onChange={(e) => set(e.target.value)}>
          <option value="">Choose…</option>
          {column.options.choices.map((ch) => (
            <option key={ch} value={ch}>
              {ch}
            </option>
          ))}
        </select>
      );
    }
    if (kind === 'contact' && (cond.operator === 'is' || cond.operator === 'isNot')) {
      return (
        <select {...common} value={String(v)} onChange={(e) => set(e.target.value)}>
          <option value="">Choose…</option>
          {contacts.map((c) => (
            <option key={c.email} value={c.email}>
              {c.displayName ? `${c.displayName} (${c.email})` : c.email}
            </option>
          ))}
        </select>
      );
    }
    return <input {...common} type="text" value={String(v)} onChange={(e) => set(e.target.value)} />;
  };
  return (
    <>
      {one('value', count === 2 ? 'From' : 'Value')}
      {isDays && <span className="muted">days</span>}
      {count === 2 && (
        <>
          <span className="muted">and</span>
          {one('value2', 'To')}
        </>
      )}
    </>
  );
}
