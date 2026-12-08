import { useId, useState } from 'react';
import {
  ACTION_LABELS,
  ACTION_TYPES,
  CONDITION_OPS,
  DEFAULT_REQUEST_EXPIRY_DAYS,
  MAX_ACTIONS,
  OP_LABELS,
  APPROVAL_TRIGGER_OUTCOMES,
  ROW_TRIGGER_TYPES,
  SCHEDULE_FREQUENCIES,
  WEEKDAY_NAMES,
  isTransitionOp,
  opTakesValue,
  opTakesValues,
  type ActionType,
  type AutomationAction,
  type ApprovalTriggerOutcome,
  type AutomationDefinition,
  type AutomationTrigger,
  type CellRaw,
  type Column,
  type Condition,
  type ConditionGroup,
  type ConditionOp,
  type Recipient,
  type RowTriggerType,
} from '@gridworks/shared';
import { templateToText, textToTemplate } from './automationText';
import { ErrorNote } from './Modal';

export interface SheetChoice {
  id: string;
  name: string;
}

type TriggerKind = RowTriggerType | 'date_reached' | 'scheduled' | 'approval_decided';
const TRIGGER_KINDS: TriggerKind[] = [...ROW_TRIGGER_TYPES, 'date_reached', 'scheduled', 'approval_decided'];
const TRIGGER_LABELS: Record<TriggerKind, string> = {
  row_added: 'When rows are added',
  row_changed: 'When rows are changed',
  row_added_or_changed: 'When rows are added or changed',
  date_reached: 'When a date is reached',
  scheduled: 'On a schedule (daily, weekly or monthly)',
  approval_decided: 'When an approval is decided',
};
const OUTCOME_LABELS: Record<ApprovalTriggerOutcome, string> = { approved: 'approved by everyone', declined: 'declined by anyone', any: 'approved or declined' };
const FREQUENCY_LABELS = { daily: 'Every day', weekly: 'Every week', monthly: 'Every month' } as const;

export const blankDefinition = (columns: Column[]): AutomationDefinition => ({
  trigger: { type: 'row_changed', when: { match: 'all', conditions: [] } },
  conditions: { match: 'all', conditions: [] },
  actions: [defaultAction('notify', columns)],
});

function defaultAction(type: ActionType, columns: Column[]): AutomationAction {
  const first = columns[0]?.id ?? '';
  switch (type) {
    case 'notify':
      return { type, recipients: [], subject: '', message: '', includeColumnIds: 'all' };
    case 'request_update':
      return { type, recipients: [], columnIds: [], message: '', expiresInDays: DEFAULT_REQUEST_EXPIRY_DAYS };
    case 'set_cell':
      return { type, columnId: first, value: null };
    case 'clear_cell':
      return { type, columnIds: [] };
    case 'record':
      return { type, columnId: columns.find((c) => c.type === 'date')?.id ?? first, what: 'date' };
    case 'request_approval':
      return { type, recipients: [], message: '', statusColumnId: '', expiresInDays: DEFAULT_REQUEST_EXPIRY_DAYS };
    case 'move_row':
    case 'copy_row':
      return { type, destination: { sheetId: null, position: 'bottom' } };
    case 'lock_row':
    case 'unlock_row':
      return { type };
  }
}

function ColumnSelect({ label, columns, value, onChange, only, placeholder = 'Choose a column…' }: { label: string; columns: Column[]; value: string; onChange: (id: string) => void; only?: (c: Column) => boolean; placeholder?: string }) {
  return (
    <select aria-label={label} value={value} onChange={(e) => onChange(e.target.value)}>
      <option value="">{placeholder}</option>
      {columns.filter((c) => !only || only(c) || c.id === value).map((c) => (
        <option key={c.id} value={c.id}>
          {c.name}
        </option>
      ))}
    </select>
  );
}

function ValueInput({ label, column, value, onChange }: { label: string; column: Column | undefined; value: CellRaw; onChange: (v: CellRaw) => void }) {
  if (column?.type === 'checkbox')
    return (
      <select aria-label={label} value={value === true ? 'yes' : 'no'} onChange={(e) => onChange(e.target.value === 'yes')}>
        <option value="yes">Checked</option>
        <option value="no">Unchecked</option>
      </select>
    );
  if (column?.type === 'dropdown' && column.options.choices?.length)
    return (
      <select aria-label={label} value={typeof value === 'string' ? value : ''} onChange={(e) => onChange(e.target.value)}>
        <option value="">Choose a value…</option>
        {column.options.choices.map((c) => (
          <option key={c}>{c}</option>
        ))}
      </select>
    );
  const numeric = column?.type === 'number' || column?.type === 'percent';
  return (
    <input
      aria-label={label}
      type={column?.type === 'date' ? 'date' : numeric ? 'number' : 'text'}
      value={value === null || value === undefined ? '' : String(value)}
      onChange={(e) => onChange(e.target.value === '' ? null : numeric ? Number(e.target.value) : e.target.value)}
    />
  );
}

function ConditionRow({ condition, columns, transitions, onChange, onRemove }: { condition: Condition; columns: Column[]; transitions: boolean; onChange: (c: Condition) => void; onRemove: () => void }) {
  const col = columns.find((c) => c.id === condition.columnId);
  const ops = CONDITION_OPS.filter((o) => transitions || !isTransitionOp(o));
  return (
    <div className="auto-row">
      <ColumnSelect label="Condition column" columns={columns} value={condition.columnId} onChange={(columnId) => onChange({ ...condition, columnId })} />
      <select aria-label="Condition" value={condition.op} onChange={(e) => onChange({ columnId: condition.columnId, op: e.target.value as ConditionOp })}>
        {ops.map((o) => (
          <option key={o} value={o}>
            {OP_LABELS[o]}
          </option>
        ))}
      </select>
      {opTakesValue(condition.op) && <ValueInput label="Condition value" column={col} value={condition.value ?? null} onChange={(value) => onChange({ ...condition, value })} />}
      {opTakesValues(condition.op) && (
        <input
          aria-label="Condition values (comma separated)"
          placeholder="Value, value, …"
          value={(condition.values ?? []).join(', ')}
          onChange={(e) => onChange({ ...condition, values: e.target.value.split(',').map((v) => v.trim()).filter(Boolean) })}
        />
      )}
      <button className="link danger" onClick={onRemove} aria-label="Remove condition">
        ✕
      </button>
    </div>
  );
}

function ConditionList({ group, columns, transitions, onChange, addLabel }: { group: ConditionGroup; columns: Column[]; transitions: boolean; onChange: (g: ConditionGroup) => void; addLabel: string }) {
  const set = (i: number, c: Condition) => onChange({ ...group, conditions: group.conditions.map((x, j) => (j === i ? c : x)) });
  return (
    <div className="auto-block">
      {group.conditions.length > 1 && (
        <label>
          Match{' '}
          <select value={group.match} onChange={(e) => onChange({ ...group, match: e.target.value as 'all' | 'any' })}>
            <option value="all">all of these</option>
            <option value="any">any of these</option>
          </select>
        </label>
      )}
      {group.conditions.map((c, i) => (
        <ConditionRow key={i} condition={c} columns={columns} transitions={transitions} onChange={(n) => set(i, n)} onRemove={() => onChange({ ...group, conditions: group.conditions.filter((_, j) => j !== i) })} />
      ))}
      <button className="link" onClick={() => onChange({ ...group, conditions: [...group.conditions, { columnId: '', op: transitions ? 'changes' : 'is_not_blank' }] })}>
        + {addLabel}
      </button>
    </div>
  );
}

function RecipientsEditor({ recipients, columns, onChange }: { recipients: Recipient[]; columns: Column[]; onChange: (r: Recipient[]) => void }) {
  const contactCols = columns.filter((c) => c.type === 'contact' || c.type === 'text');
  const emails = recipients.flatMap((r) => (r.type === 'email' ? [r.email] : []));
  const colIds = recipients.flatMap((r) => (r.type === 'column' ? [r.columnId] : []));
  const emit = (e: string[], c: string[]) => onChange([...e.map((email): Recipient => ({ type: 'email', email })), ...c.map((columnId): Recipient => ({ type: 'column', columnId }))]);
  const [text, setText] = useState(emails.join(', '));
  return (
    <fieldset className="auto-block">
      <legend>Recipients</legend>
      {contactCols.filter((c) => c.type === 'contact').map((c) => (
        <label key={c.id} className="auto-check">
          <input type="checkbox" checked={colIds.includes(c.id)} onChange={(e) => emit(emails, e.target.checked ? [...colIds, c.id] : colIds.filter((x) => x !== c.id))} /> Contacts in “{c.name}”
        </label>
      ))}
      {colIds.filter((id) => !contactCols.some((c) => c.id === id)).map((id) => (
        <span key={id} className="auto-warn">
          A recipient column is missing or not chosen.{' '}
          <button className="link danger" onClick={() => emit(emails, colIds.filter((x) => x !== id))}>
            Remove
          </button>
        </span>
      ))}
      <input
        aria-label="Fixed email addresses (comma separated)"
        placeholder="Email addresses, comma separated"
        value={text}
        onChange={(e) => {
          setText(e.target.value);
          emit(e.target.value.split(/[,;\s]+/).filter(Boolean), colIds);
        }}
      />
    </fieldset>
  );
}

function ActionEditor({ action, columns, sheets, onChange, onRemove }: { action: AutomationAction; columns: Column[]; sheets: SheetChoice[]; onChange: (a: AutomationAction) => void; onRemove: () => void }) {
  const id = useId();
  return (
    <div className="auto-action">
      <div className="auto-row">
        <select aria-label="Action" value={action.type} onChange={(e) => onChange(defaultAction(e.target.value as ActionType, columns))}>
          {ACTION_TYPES.map((t) => (
            <option key={t} value={t}>
              {ACTION_LABELS[t]}
            </option>
          ))}
        </select>
        <button className="link danger" onClick={onRemove} aria-label="Remove action">
          ✕
        </button>
      </div>
      {action.type === 'notify' && (
        <>
          <RecipientsEditor recipients={action.recipients} columns={columns} onChange={(recipients) => onChange({ ...action, recipients })} />
          <input aria-label="Subject" placeholder="Subject (may use {{Column name}})" value={templateToText(action.subject, columns)} onChange={(e) => onChange({ ...action, subject: textToTemplate(e.target.value, columns) })} />
          <textarea aria-label="Message" rows={3} placeholder="Message (may use {{Column name}})" value={templateToText(action.message, columns)} onChange={(e) => onChange({ ...action, message: textToTemplate(e.target.value, columns) })} />
          <label className="auto-check">
            <input type="checkbox" checked={action.includeColumnIds === 'all'} onChange={(e) => onChange({ ...action, includeColumnIds: e.target.checked ? 'all' : [] })} /> Include all row values in the message
          </label>
        </>
      )}
      {action.type === 'request_update' && (
        <>
          <RecipientsEditor recipients={action.recipients} columns={columns} onChange={(recipients) => onChange({ ...action, recipients })} />
          <fieldset className="auto-block">
            <legend>Columns to update (none = all editable columns)</legend>
            {columns.filter((c) => c.type !== 'formula').map((c) => (
              <label key={c.id} className="auto-check">
                <input
                  type="checkbox"
                  checked={action.columnIds.includes(c.id)}
                  onChange={(e) => onChange({ ...action, columnIds: e.target.checked ? [...action.columnIds, c.id] : action.columnIds.filter((x) => x !== c.id) })}
                />{' '}
                {c.name}
              </label>
            ))}
          </fieldset>
          <textarea aria-label="Message" rows={2} placeholder="Message" value={templateToText(action.message, columns)} onChange={(e) => onChange({ ...action, message: textToTemplate(e.target.value, columns) })} />
          <label>
            Link expires after{' '}
            <input type="number" min={1} max={365} value={action.expiresInDays} onChange={(e) => onChange({ ...action, expiresInDays: Number(e.target.value) || DEFAULT_REQUEST_EXPIRY_DAYS })} /> days
          </label>
        </>
      )}
      {action.type === 'request_approval' && (
        <>
          <RecipientsEditor recipients={action.recipients} columns={columns} onChange={(recipients) => onChange({ ...action, recipients })} />
          <textarea aria-label="Message" rows={2} placeholder="Message to the approvers" value={templateToText(action.message, columns)} onChange={(e) => onChange({ ...action, message: textToTemplate(e.target.value, columns) })} />
          <label>
            Keep the status in{' '}
            <ColumnSelect label="Status column" columns={columns} only={(c) => (c.type === 'text' || c.type === 'dropdown') && !c.isPrimary} value={action.statusColumnId} onChange={(statusColumnId) => onChange({ ...action, statusColumnId })} placeholder="No column" />
          </label>
          <label>
            Link expires after{' '}
            <input type="number" min={1} max={60} value={action.expiresInDays} onChange={(e) => onChange({ ...action, expiresInDays: Number(e.target.value) || DEFAULT_REQUEST_EXPIRY_DAYS })} /> days
          </label>
          <p className="muted">Everyone must approve; one decline settles it. The status column shows Pending, Approved or Declined (a dropdown needs those three choices). Leave it unchosen to skip that.</p>
        </>
      )}
      {action.type === 'set_cell' && (
        <div className="auto-row">
          <ColumnSelect label="Column to change" columns={columns} only={(c) => c.type !== 'formula'} value={action.columnId} onChange={(columnId) => onChange({ ...action, columnId, value: null })} />
          <span>to</span>
          <ValueInput label="New value" column={columns.find((c) => c.id === action.columnId)} value={action.value} onChange={(value) => onChange({ ...action, value })} />
        </div>
      )}
      {action.type === 'clear_cell' && (
        <fieldset className="auto-block">
          <legend>Columns to clear</legend>
          {columns.filter((c) => c.type !== 'formula').map((c) => (
            <label key={c.id} className="auto-check">
              <input
                type="checkbox"
                checked={action.columnIds.includes(c.id)}
                onChange={(e) => onChange({ ...action, columnIds: e.target.checked ? [...action.columnIds, c.id] : action.columnIds.filter((x) => x !== c.id) })}
              />{' '}
              {c.name}
            </label>
          ))}
        </fieldset>
      )}
      {action.type === 'record' && (
        <div className="auto-row">
          <select aria-label="What to record" value={action.what} onChange={(e) => onChange({ ...action, what: e.target.value as 'date' | 'user' })}>
            <option value="date">Record the date</option>
            <option value="user">Record the user</option>
          </select>
          <span>in</span>
          <ColumnSelect
            label="Column to record in"
            columns={columns}
            only={(c) => (action.what === 'date' ? c.type === 'date' : c.type === 'contact' || c.type === 'text')}
            value={action.columnId}
            onChange={(columnId) => onChange({ ...action, columnId })}
          />
        </div>
      )}
      {(action.type === 'move_row' || action.type === 'copy_row') && (
        <div className="auto-row">
          <label htmlFor={`${id}-sheet`}>To</label>
          <select
            id={`${id}-sheet`}
            value={action.destination.sheetId ?? ''}
            onChange={(e) => onChange({ ...action, destination: { sheetId: e.target.value === '' ? null : e.target.value, position: action.destination.position } } as AutomationAction)}
          >
            <option value="">This sheet</option>
            {sheets.map((s) => (
              <option key={s.id} value={s.id}>
                {s.name}
              </option>
            ))}
          </select>
          <select
            aria-label="Position"
            value={action.destination.position === 'top' ? 'top' : 'bottom'}
            onChange={(e) => onChange({ ...action, destination: { ...action.destination, position: e.target.value as 'top' | 'bottom' } } as AutomationAction)}
          >
            <option value="bottom">at the bottom</option>
            <option value="top">at the top</option>
          </select>
        </div>
      )}
      {(action.type === 'lock_row' || action.type === 'unlock_row') && <p className="muted">Locked rows can be changed only by sheet admins.</p>}
    </div>
  );
}

interface Props {
  columns: Column[];
  sheets: SheetChoice[];
  initial: { name: string; definition: AutomationDefinition; gaps: string[] } | null;
  onSave: (name: string, definition: AutomationDefinition) => Promise<void>;
  onCancel: () => void;
}

export function AutomationRuleEditor({ columns, sheets, initial, onSave, onCancel }: Props) {
  const [name, setName] = useState(initial?.name ?? '');
  const [def, setDef] = useState<AutomationDefinition>(initial?.definition ?? blankDefinition(columns));
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  const dateCols = columns.filter((c) => c.type === 'date' || c.type === 'formula');
  const t = def.trigger;

  const changeTrigger = (type: TriggerKind) => {
    let trigger: AutomationTrigger;
    if (type === 'date_reached') trigger = { type, columnId: dateCols[0]?.id ?? '', offsetDays: 0, time: '09:00' };
    else if (type === 'scheduled') trigger = { type, frequency: 'daily', weekdays: [], dayOfMonth: 1, time: '08:00' };
    else if (type === 'approval_decided') trigger = { type, outcome: 'any' };
    else trigger = { type, when: 'when' in t ? t.when : { match: 'all', conditions: [] } };
    setDef({ ...def, trigger });
  };

  const save = async () => {
    setError(null);
    if (!name.trim()) return setError('Give the rule a name.');
    setBusy(true);
    try {
      await onSave(name.trim(), def);
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };

  return (
    <div className="auto-editor">
      <label className="auto-field">
        Name
        <input value={name} onChange={(e) => setName(e.target.value)} placeholder="e.g. Alert owner when status changes" maxLength={200} />
      </label>
      {initial && initial.gaps.length > 0 && (
        <div className="auto-warn" role="status">
          <strong>Still to fill in before this rule can be turned on:</strong>
          <ul>
            {initial.gaps.map((g) => (
              <li key={g}>{g}</li>
            ))}
          </ul>
        </div>
      )}

      <section aria-label="Trigger">
        <h3>1 · Trigger</h3>
        <select aria-label="Trigger type" value={t.type} onChange={(e) => changeTrigger(e.target.value as TriggerKind)}>
          {TRIGGER_KINDS.map((k) => (
            <option key={k} value={k}>
              {TRIGGER_LABELS[k]}
            </option>
          ))}
        </select>
        {t.type === 'date_reached' ? (
          <div className="auto-row">
            <input aria-label="Days" type="number" min={0} value={Math.abs(t.offsetDays)} onChange={(e) => setDef({ ...def, trigger: { ...t, offsetDays: (t.offsetDays < 0 ? -1 : 1) * Math.max(0, Number(e.target.value) || 0) } })} />
            <span>days</span>
            <select aria-label="Before or after" value={t.offsetDays < 0 ? 'before' : 'after'} onChange={(e) => setDef({ ...def, trigger: { ...t, offsetDays: (e.target.value === 'before' ? -1 : 1) * Math.abs(t.offsetDays) } })}>
              <option value="before">before</option>
              <option value="after">after</option>
            </select>
            <span>the date in</span>
            <ColumnSelect label="Date column" columns={columns} only={(c) => c.type === 'date' || c.type === 'formula'} value={t.columnId} onChange={(columnId) => setDef({ ...def, trigger: { ...t, columnId } })} />
            <span>at</span>
            <input aria-label="Time" type="time" value={t.time} onChange={(e) => setDef({ ...def, trigger: { ...t, time: e.target.value } })} />
          </div>
        ) : t.type === 'scheduled' ? (
          <div className="auto-schedule">
            <div className="auto-row">
              <select aria-label="Frequency" value={t.frequency} onChange={(e) => setDef({ ...def, trigger: { ...t, frequency: e.target.value as typeof t.frequency, weekdays: e.target.value === 'weekly' && t.weekdays.length === 0 ? [1] : t.weekdays } })}>
                {SCHEDULE_FREQUENCIES.map((f) => (
                  <option key={f} value={f}>
                    {FREQUENCY_LABELS[f]}
                  </option>
                ))}
              </select>
              <span>at</span>
              <input aria-label="Time" type="time" value={t.time} onChange={(e) => setDef({ ...def, trigger: { ...t, time: e.target.value } })} />
              {t.frequency === 'monthly' && (
                <label>
                  on day{' '}
                  <select aria-label="Day of the month" value={t.dayOfMonth} onChange={(e) => setDef({ ...def, trigger: { ...t, dayOfMonth: Number(e.target.value) } })}>
                    {Array.from({ length: 30 }, (_, i) => i + 1).map((d) => (
                      <option key={d} value={d}>
                        {d}
                      </option>
                    ))}
                    <option value={31}>the last day</option>
                  </select>
                </label>
              )}
            </div>
            {t.frequency === 'weekly' && (
              <div className="auto-row" role="group" aria-label="Days of the week">
                {WEEKDAY_NAMES.map((n, d) => (
                  <label key={n} className="auto-check">
                    <input type="checkbox" checked={t.weekdays.includes(d)} onChange={(e) => setDef({ ...def, trigger: { ...t, weekdays: e.target.checked ? [...t.weekdays, d].sort() : t.weekdays.filter((x) => x !== d) } })} /> {n.slice(0, 3)}
                  </label>
                ))}
              </div>
            )}
            <p className="muted">Acts on every row that meets the conditions below. An alert is sent as one list per person, not one email per row.</p>
          </div>
        ) : t.type === 'approval_decided' ? (
          <div className="auto-row">
            <span>When a request on a row is</span>
            <select aria-label="Approval outcome" value={t.outcome} onChange={(e) => setDef({ ...def, trigger: { ...t, outcome: e.target.value as ApprovalTriggerOutcome } })}>
              {APPROVAL_TRIGGER_OUTCOMES.map((o) => (
                <option key={o} value={o}>
                  {OUTCOME_LABELS[o]}
                </option>
              ))}
            </select>
            <p className="muted">Messages can use {'{{approval}}'}, {'{{approver}}'} and {'{{approvalComment}}'}.</p>
          </div>
        ) : (
          <ConditionList group={t.when} columns={columns} transitions onChange={(when) => setDef({ ...def, trigger: { ...t, when } })} addLabel="Add a trigger condition (e.g. Status changes to …)" />
        )}
      </section>

      <section aria-label="Conditions">
        <h3>2 · Only if (optional)</h3>
        <ConditionList group={def.conditions} columns={columns} transitions={false} onChange={(conditions) => setDef({ ...def, conditions })} addLabel="Add a condition on the row’s values" />
      </section>

      <section aria-label="Actions">
        <h3>3 · Actions</h3>
        {def.actions.map((a, i) => (
          <ActionEditor
            key={i}
            action={a}
            columns={columns}
            sheets={sheets}
            onChange={(n) => setDef({ ...def, actions: def.actions.map((x, j) => (j === i ? n : x)) })}
            onRemove={() => setDef({ ...def, actions: def.actions.filter((_, j) => j !== i) })}
          />
        ))}
        {def.actions.length < MAX_ACTIONS && (
          <button className="link" onClick={() => setDef({ ...def, actions: [...def.actions, defaultAction('notify', columns)] })}>
            + Add an action
          </button>
        )}
      </section>

      <ErrorNote error={error} />
      <div className="modal-actions">
        <button className="primary" onClick={save} disabled={busy}>
          Save rule
        </button>
        <button onClick={onCancel}>Cancel</button>
      </div>
    </div>
  );
}
