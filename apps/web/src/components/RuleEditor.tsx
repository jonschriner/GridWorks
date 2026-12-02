import { useMemo, useState } from 'react';
import {
  STYLE_FLAGS,
  CF_UNITS,
  evalCondNode,
  isEmptyStyle,
  type CellStyle,
  type CfCondition,
  type CfRuleDefinition,
  type CfUnit,
  type Column,
  type Row,
} from '@gridworks/shared';
import { ColorPicker } from './ColorPicker';
import { ErrorNote } from './Modal';
import { localToday, styleToCss } from '../formatting/cellStyles';
import { OPERATOR_LABELS, operandKind, operatorsFor } from '../formatting/operators';

interface Props {
  initial: CfRuleDefinition;
  columns: Column[];
  rows: Row[];
  onSave: (def: CfRuleDefinition) => Promise<void>;
  onCancel: () => void;
}

const FLAG_LABELS = { bold: 'B', italic: 'I', underline: 'U', strikethrough: 'S' } as const;
const FLAG_NAMES = { bold: 'Bold', italic: 'Italic', underline: 'Underline', strikethrough: 'Strikethrough' } as const;

export function newRuleDefinition(columns: Column[]): CfRuleDefinition {
  const first = columns[0];
  return {
    name: null,
    enabled: true,
    condition: { type: 'group', op: 'and', items: first ? [{ type: 'condition', columnId: first.id, op: operatorsFor(first.type)[0], values: [''] }] : [] },
    scope: { type: 'row' },
    style: { background: '#FFEBEE' },
  };
}

/** Percent columns are typed as 50 but stored as 0.5. */
const toStored = (col: Column | undefined, text: string): string | number => {
  if (col && (col.type === 'number' || col.type === 'percent') && text.trim() !== '' && Number.isFinite(Number(text))) {
    return col.type === 'percent' ? Number(text) / 100 : Number(text);
  }
  return text;
};
const toDisplay = (col: Column | undefined, v: string | number | undefined): string => {
  if (v === undefined) return '';
  return col?.type === 'percent' && typeof v === 'number' ? String(Math.round(v * 10000) / 100) : String(v);
};

export function RuleEditor({ initial, columns, rows, onSave, onCancel }: Props) {
  const [def, setDef] = useState<CfRuleDefinition>(initial);
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const byId = useMemo(() => new Map(columns.map((c) => [c.id, c])), [columns]);
  const flat = def.condition.items.every((n): n is CfCondition => n.type === 'condition');
  const conditions = def.condition.items.filter((n): n is CfCondition => n.type === 'condition');

  const patch = (p: Partial<CfRuleDefinition>) => setDef((d) => ({ ...d, ...p }));
  const setConditions = (items: CfCondition[]) => patch({ condition: { ...def.condition, items } });
  const setCondition = (i: number, c: CfCondition) => setConditions(conditions.map((x, j) => (j === i ? c : x)));
  const setStyle = (p: Partial<Record<keyof CellStyle, string | boolean | null>>) => {
    const next: Record<string, unknown> = { ...def.style };
    for (const [k, v] of Object.entries(p)) {
      if (v === null || v === false) delete next[k];
      else next[k] = v;
    }
    patch({ style: next as CellStyle });
  };

  const matches = useMemo(() => {
    if (!def.condition.items.length) return 0;
    const ctx = { today: localToday() };
    return rows.filter((r) => evalCondNode(def.condition, r.values, byId, ctx)).length;
  }, [def.condition, rows, byId]);

  const changeColumn = (i: number, columnId: string) => {
    const col = byId.get(columnId);
    const ops = col ? operatorsFor(col.type) : [];
    const op = ops.includes(conditions[i].op) ? conditions[i].op : ops[0];
    setCondition(i, { type: 'condition', columnId, op, values: operandKind(op) === 'values' || operandKind(op) === 'one' ? [''] : undefined, ...(operandKind(op) === 'range' ? { amount: 7, unit: 'day' as CfUnit } : {}) });
  };
  const changeOperator = (i: number, op: CfCondition['op']) => {
    const c = conditions[i];
    const kind = operandKind(op);
    setCondition(i, {
      type: 'condition',
      columnId: c.columnId,
      op,
      ...(kind === 'values' || kind === 'one' ? { values: c.values?.length ? (kind === 'one' ? [c.values[0]] : c.values) : [''] } : {}),
      ...(kind === 'range' ? { amount: c.amount ?? 7, unit: c.unit ?? 'day' } : {}),
    });
  };

  const save = async () => {
    const complete = conditions.every((c) => {
      const kind = operandKind(c.op);
      if (kind === 'values' || kind === 'one') return (c.values ?? []).length > 0 && (c.values ?? []).every((v) => String(v).trim() !== '');
      if (kind === 'range') return (c.amount ?? 0) > 0;
      return true;
    });
    if (flat && (!conditions.length || !complete)) return setError('Fill in every condition (a value is required).');
    if (def.scope.type === 'columns' && def.scope.columnIds.length === 0) return setError('Choose at least one column to format.');
    if (isEmptyStyle(def.style)) return setError('Choose a fill colour, text colour or text style.');
    setBusy(true);
    setError(null);
    try {
      await onSave({ ...def, name: def.name?.trim() || null });
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  const valueInput = (c: CfCondition, i: number, vi: number) => {
    const col = byId.get(c.columnId);
    const value = toDisplay(col, c.values?.[vi]);
    const set = (text: string) => setCondition(i, { ...c, values: (c.values ?? ['']).map((v, k) => (k === vi ? toStored(col, text) : v)) });
    const label = `Value ${vi + 1} for condition ${i + 1}`;
    if (col?.type === 'dropdown' && col.options.choices?.length) {
      return (
        <select aria-label={label} value={value} onChange={(e) => set(e.target.value)}>
          <option value="">Choose…</option>
          {col.options.choices.map((ch) => (
            <option key={ch}>{ch}</option>
          ))}
        </select>
      );
    }
    const type = col?.type === 'date' ? 'date' : col?.type === 'number' || col?.type === 'percent' ? 'number' : 'text';
    return <input aria-label={label} type={type} step="any" value={value} onChange={(e) => set(e.target.value)} />;
  };

  return (
    <div className="rule-editor">
      <label className="field">
        Rule name (optional)
        <input value={def.name ?? ''} maxLength={120} onChange={(e) => patch({ name: e.target.value })} placeholder="e.g. Overdue tasks" />
      </label>

      <fieldset className="rule-section">
        <legend>If</legend>
        {flat ? (
          <>
            {conditions.length > 1 && (
              <div className="rule-match">
                Match{' '}
                <select aria-label="Match all or any" value={def.condition.op} onChange={(e) => patch({ condition: { ...def.condition, op: e.target.value as 'and' | 'or' } })}>
                  <option value="and">all</option>
                  <option value="or">any</option>
                </select>{' '}
                of these conditions
              </div>
            )}
            {conditions.map((c, i) => {
              const col = byId.get(c.columnId);
              const kind = operandKind(c.op);
              return (
                <div className="cond-row" key={i}>
                  <select aria-label={`Column for condition ${i + 1}`} value={c.columnId} onChange={(e) => changeColumn(i, e.target.value)}>
                    {columns.map((k) => (
                      <option key={k.id} value={k.id}>
                        {k.name}
                      </option>
                    ))}
                  </select>
                  <select aria-label={`Operator for condition ${i + 1}`} value={c.op} onChange={(e) => changeOperator(i, e.target.value as CfCondition['op'])}>
                    {operatorsFor(col?.type ?? 'text').map((op) => (
                      <option key={op} value={op}>
                        {OPERATOR_LABELS[op]}
                      </option>
                    ))}
                  </select>
                  {kind === 'values' && (
                    <span className="cond-values">
                      {(c.values ?? ['']).map((_, vi) => (
                        <span key={vi} className="cond-value">
                          {vi > 0 && <span className="or">or</span>}
                          {valueInput(c, i, vi)}
                          {(c.values ?? []).length > 1 && (
                            <button type="button" className="icon-btn" aria-label={`Remove value ${vi + 1}`} onClick={() => setCondition(i, { ...c, values: (c.values ?? []).filter((_x, k) => k !== vi) })}>
                              ✕
                            </button>
                          )}
                        </span>
                      ))}
                      <button type="button" onClick={() => setCondition(i, { ...c, values: [...(c.values ?? []), ''] })}>
                        + or
                      </button>
                    </span>
                  )}
                  {kind === 'one' && valueInput(c, i, 0)}
                  {kind === 'range' && (
                    <>
                      <input aria-label={`Amount for condition ${i + 1}`} type="number" min={1} max={3660} value={c.amount ?? ''} onChange={(e) => setCondition(i, { ...c, amount: Number(e.target.value) })} />
                      <select aria-label={`Unit for condition ${i + 1}`} value={c.unit ?? 'day'} onChange={(e) => setCondition(i, { ...c, unit: e.target.value as CfUnit })}>
                        {CF_UNITS.map((u) => (
                          <option key={u} value={u}>
                            {u}s
                          </option>
                        ))}
                      </select>
                    </>
                  )}
                  <button type="button" className="icon-btn" aria-label={`Remove condition ${i + 1}`} disabled={conditions.length === 1} onClick={() => setConditions(conditions.filter((_x, j) => j !== i))}>
                    ✕
                  </button>
                </div>
              );
            })}
            <button
              type="button"
              onClick={() => {
                const col = columns[0];
                if (col) setConditions([...conditions, { type: 'condition', columnId: col.id, op: operatorsFor(col.type)[0], values: [''] }]);
              }}
            >
              + Add condition
            </button>
          </>
        ) : (
          <p className="muted small">This rule uses nested conditions, which the builder cannot edit. You can still change its scope and style.</p>
        )}
      </fieldset>

      <fieldset className="rule-section">
        <legend>Then format</legend>
        <div className="rule-scope">
          <label>
            <input type="radio" name="scope" checked={def.scope.type === 'row'} onChange={() => patch({ scope: { type: 'row' } })} /> The entire row
          </label>
          <label>
            <input type="radio" name="scope" checked={def.scope.type === 'columns'} onChange={() => patch({ scope: { type: 'columns', columnIds: columns[0] ? [columns[0].id] : [] } })} /> Specific columns
          </label>
        </div>
        {def.scope.type === 'columns' && (
          <div className="scope-columns">
            {columns.map((c) => {
              const ids = def.scope.type === 'columns' ? def.scope.columnIds : [];
              return (
                <label key={c.id}>
                  <input type="checkbox" checked={ids.includes(c.id)} onChange={(e) => patch({ scope: { type: 'columns', columnIds: e.target.checked ? [...ids, c.id] : ids.filter((x) => x !== c.id) } })} /> {c.name}
                </label>
              );
            })}
          </div>
        )}
        <div className="rule-style">
          <ColorPicker label="Fill colour" glyph="▨" value={def.style.background} onChange={(background) => setStyle({ background })} />
          <ColorPicker label="Text colour" glyph="A" value={def.style.color} onChange={(color) => setStyle({ color })} />
          {STYLE_FLAGS.map((f) => (
            <button key={f} type="button" className={`fmt-btn fmt-${f[0]}${def.style[f] ? ' on' : ''}`} aria-pressed={!!def.style[f]} aria-label={FLAG_NAMES[f]} title={FLAG_NAMES[f]} onClick={() => setStyle({ [f]: !def.style[f] })}>
              {FLAG_LABELS[f]}
            </button>
          ))}
          <span className="rule-preview" style={styleToCss(def.style)} aria-label="Preview">
            Sample text
          </span>
        </div>
        <div className="muted small" aria-live="polite">
          Matches {matches} of {rows.length} row{rows.length === 1 ? '' : 's'} right now.
        </div>
      </fieldset>

      <ErrorNote error={error} />
      <div className="modal-actions">
        <button className="primary" disabled={busy} onClick={save}>
          Save rule
        </button>
        <button onClick={onCancel} disabled={busy}>
          Cancel
        </button>
      </div>
    </div>
  );
}
