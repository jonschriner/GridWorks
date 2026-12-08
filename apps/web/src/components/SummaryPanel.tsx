import { useState } from 'react';
import { COLUMN_TYPES, isCalculatedType, type Column, type ColumnType, type SummaryField } from '@gridworks/shared';
import { api } from '../api';
import { editorText, parseEditorText } from '../format';
import { CellView } from './CellView';
import { ErrorNote } from './Modal';

interface Props {
  sheetId: string;
  fields: SummaryField[];
  canEdit: boolean;
  canDefine: boolean;
  onFields: (f: SummaryField[]) => void;
  onClose: () => void;
}

const asColumn = (f: SummaryField): Column => ({
  id: f.id,
  sheetId: f.sheetId,
  name: f.name,
  type: f.type,
  options: f.options,
  formula: null,
  position: f.position,
  width: 200,
  isPrimary: false,
});

export function SummaryPanel({ sheetId, fields, canEdit, canDefine, onFields, onClose }: Props) {
  const [editing, setEditing] = useState<string | null>(null);
  const [text, setText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [newName, setNewName] = useState('');
  const [newType, setNewType] = useState<ColumnType>('text');
  const [newChoices, setNewChoices] = useState('');

  const save = async (f: SummaryField, value: unknown) => {
    setError(null);
    try {
      onFields(await api.updateSummaryField(sheetId, f.id, { value }));
      setEditing(null);
    } catch (e) {
      setError((e as Error).message);
    }
  };

  return (
    <aside className="side-panel">
      <div className="panel-head">
        <h3>Sheet summary</h3>
        <button className="icon-btn" onClick={onClose} aria-label="Close panel">
          ✕
        </button>
      </div>
      <div className="panel-body">
        <ErrorNote error={error} />
        <dl className="summary">
          {fields.map((f) => {
            const col = asColumn(f);
            return (
              <div key={f.id} className="summary-item">
                <dt>
                  {f.name}
                  {canDefine && (
                    <button
                      className="link danger"
                      onClick={async () => {
                        if (confirm(`Delete summary field "${f.name}"?`)) onFields(await api.deleteSummaryField(sheetId, f.id));
                      }}
                    >
                      ✕
                    </button>
                  )}
                </dt>
                <dd>
                  {editing === f.id ? (
                    f.type === 'dropdown' ? (
                      <select autoFocus defaultValue={String(f.value ?? '')} onChange={(e) => save(f, e.target.value || null)} onBlur={() => setEditing(null)}>
                        <option value="">—</option>
                        {(f.options.choices ?? []).map((c) => (
                          <option key={c}>{c}</option>
                        ))}
                      </select>
                    ) : (
                      <input
                        autoFocus
                        type={f.type === 'date' ? 'date' : 'text'}
                        value={text}
                        onChange={(e) => setText(e.target.value)}
                        onKeyDown={(e) => {
                          if (e.key === 'Enter') save(f, parseEditorText(col, text));
                          if (e.key === 'Escape') setEditing(null);
                        }}
                        onBlur={() => save(f, parseEditorText(col, text))}
                      />
                    )
                  ) : f.type === 'checkbox' ? (
                    <CellView column={col} value={f.value} readOnly={!canEdit} onToggleCheckbox={() => save(f, !(f.value === true))} />
                  ) : (
                    <button
                      className="summary-value"
                      disabled={!canEdit}
                      title={canEdit ? 'Click to edit' : undefined}
                      onClick={() => {
                        setText(editorText(col, f.value));
                        setEditing(f.id);
                      }}
                    >
                      {f.value === null || f.value === '' ? <span className="muted">—</span> : f.type === 'text' ? String(f.value) : <CellView column={col} value={f.value} />}
                    </button>
                  )}
                </dd>
              </div>
            );
          })}
        </dl>
        {fields.length === 0 && <p className="muted">No summary fields.</p>}
        {canDefine && (
          <div className="add-summary">
            <h4>Add field</h4>
            <input placeholder="Field name" value={newName} onChange={(e) => setNewName(e.target.value)} />
            <select value={newType} onChange={(e) => setNewType(e.target.value as ColumnType)}>
              {COLUMN_TYPES.filter((t) => !isCalculatedType(t)).map((t) => (
                <option key={t}>{t}</option>
              ))}
            </select>
            {newType === 'dropdown' && <input placeholder="Options, comma separated" value={newChoices} onChange={(e) => setNewChoices(e.target.value)} />}
            <button
              className="primary"
              disabled={!newName.trim()}
              onClick={async () => {
                setError(null);
                try {
                  onFields(
                    await api.addSummaryField(sheetId, {
                      name: newName.trim(),
                      type: newType,
                      options: newType === 'dropdown' ? { choices: newChoices.split(',').map((c) => c.trim()).filter(Boolean) } : {},
                    }),
                  );
                  setNewName('');
                  setNewChoices('');
                } catch (e) {
                  setError((e as Error).message);
                }
              }}
            >
              Add
            </button>
          </div>
        )}
      </div>
    </aside>
  );
}
