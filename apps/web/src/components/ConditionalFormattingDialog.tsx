import { useState } from 'react';
import type { CfRule, CfRuleDefinition, Column, Row } from '@gridworks/shared';
import { api } from '../api';
import { describeRule } from '../formatting/operators';
import { styleToCss } from '../formatting/cellStyles';
import { ErrorNote, Modal } from './Modal';
import { newRuleDefinition, RuleEditor } from './RuleEditor';

interface Props {
  sheetId: string;
  rules: CfRule[];
  columns: Column[];
  rows: Row[];
  canEdit: boolean;
  onRules: (rules: CfRule[]) => void;
  onClose: () => void;
}

type Editing = { rule: CfRule | null; def: CfRuleDefinition };

export function ConditionalFormattingDialog({ sheetId, rules, columns, rows, canEdit, onRules, onClose }: Props) {
  const [editing, setEditing] = useState<Editing | null>(null);
  const [error, setError] = useState<string | null>(null);
  const columnName = (id: string) => columns.find((c) => c.id === id)?.name ?? 'Unknown column';

  const act = async (fn: () => Promise<{ rules: CfRule[] }>) => {
    setError(null);
    try {
      onRules((await fn()).rules);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  const move = (i: number, dir: -1 | 1) => {
    const ids = rules.map((r) => r.id);
    [ids[i], ids[i + dir]] = [ids[i + dir], ids[i]];
    return act(() => api.reorderCfRules(sheetId, ids));
  };

  if (editing) {
    return (
      <Modal title={editing.rule ? 'Edit rule' : 'New conditional formatting rule'} onClose={onClose} wide>
        <RuleEditor
          initial={editing.def}
          columns={columns}
          rows={rows}
          onCancel={() => setEditing(null)}
          onSave={async (def) => {
            const r = editing.rule ? await api.updateCfRule(sheetId, editing.rule.id, def) : await api.addCfRule(sheetId, def);
            onRules(r.rules);
            setEditing(null);
          }}
        />
      </Modal>
    );
  }

  return (
    <Modal title="Conditional formatting" onClose={onClose} wide>
      <p className="muted small">Rules apply from top to bottom. When rules conflict, the rule higher in the list takes priority; properties it does not set fall through to the rules below.</p>
      <ErrorNote error={error} />
      {rules.length === 0 && <p className="muted">No rules yet.</p>}
      <ol className="cf-list">
        {rules.map((r, i) => {
          const { id: _id, sheetId: _sheet, position: _position, ...def } = r;
          const summary = describeRule(def, columnName);
          const target = r.scope.type === 'row' ? 'entire row' : r.scope.columnIds.map(columnName).join(', ');
          return (
            <li key={r.id} className={`cf-item${r.enabled ? '' : ' off'}`}>
              <span className="cf-swatch" style={styleToCss(r.style)} aria-hidden="true">
                Aa
              </span>
              <span className="cf-text">
                <strong>{r.name ?? `Rule ${i + 1}`}</strong>
                <span className="small muted cf-summary" title={summary}>
                  If {summary} → {target}
                </span>
              </span>
              <label className="cf-enable">
                <input type="checkbox" checked={r.enabled} disabled={!canEdit} onChange={(e) => act(() => api.updateCfRule(sheetId, r.id, { enabled: e.target.checked }))} /> On
              </label>
              <button className="icon-btn" aria-label={`Move ${r.name ?? `rule ${i + 1}`} up`} disabled={!canEdit || i === 0} onClick={() => move(i, -1)}>
                ↑
              </button>
              <button className="icon-btn" aria-label={`Move ${r.name ?? `rule ${i + 1}`} down`} disabled={!canEdit || i === rules.length - 1} onClick={() => move(i, 1)}>
                ↓
              </button>
              <button disabled={!canEdit} onClick={() => setEditing({ rule: r, def })}>
                Edit
              </button>
              <button
                className="danger"
                disabled={!canEdit}
                onClick={() => {
                  if (confirm(`Delete "${r.name ?? `Rule ${i + 1}`}"?`)) act(() => api.deleteCfRule(sheetId, r.id));
                }}
              >
                Delete
              </button>
            </li>
          );
        })}
      </ol>
      <div className="modal-actions">
        <button className="primary" disabled={!canEdit || columns.length === 0} onClick={() => setEditing({ rule: null, def: newRuleDefinition(columns) })}>
          + New rule
        </button>
        <button onClick={onClose}>Close</button>
      </div>
    </Modal>
  );
}
