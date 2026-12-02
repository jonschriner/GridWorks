import { useEffect, useRef, useState, type DragEvent } from 'react';
import {
  DEFAULT_FORM_SETTINGS, FORM_INPUT_KINDS, FORM_OPERATORS, formKindForColumn, formKindMatchesColumn, isFormInput,
  type Column, type FormCondition, type FormDraft, type FormElement, type FormInput, type FormOperator, type FormRecord, type FormRule, type FormValue,
} from '@gridworks/shared';
import { api } from '../api';
import { IntakeForm } from '../pages/FormPage';
import './formBuilder.css';

const newDraft = (): FormDraft => ({ name: 'Untitled form', active: false, definition: { elements: [], rules: [] }, settings: { ...DEFAULT_FORM_SETTINGS } });
const errorMessage = (e: unknown) => e instanceof Error ? e.message : 'Something went wrong.';
const words = (s: string) => s.replaceAll('-', ' ');
const uniqueLines = (s: string) => [...new Set(s.split(/\r?\n/).map((s) => s.trim()).filter(Boolean))];

export function FormBuilder({ sheetId, columns, onClose }: { sheetId: string; columns: Column[]; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [forms, setForms] = useState<FormRecord[] | null>(null);
  const [id, setId] = useState<string | null>(null);
  const [draft, setDraft] = useState<FormDraft | null>(null);
  const [tab, setTab] = useState<'fields' | 'logic' | 'settings' | 'preview'>('fields');
  const [selected, setSelected] = useState('');
  const [error, setError] = useState('');
  const [status, setStatus] = useState('');
  const [busy, setBusy] = useState(false);
  const [dirty, setDirty] = useState(false);
  const [search, setSearch] = useState('');
  const [dragging, setDragging] = useState(false);
  useEffect(() => {
    dialog.current?.showModal();
    let live = true;
    api.forms(sheetId).then((forms) => { if (live) setForms(forms); }, (e) => { if (live) setError(errorMessage(e)); });
    return () => { live = false; };
  }, [sheetId]);
  const confirmDiscard = () => !dirty || window.confirm('Discard unsaved form changes?');
  const close = () => { if (!busy && confirmDiscard()) onClose(); };
  const activeForm = forms?.find((f) => f.id === id);
  const open = (form?: FormRecord) => {
    if (!confirmDiscard()) return;
    setId(form?.id ?? null); setDraft(form ?? newDraft()); setDirty(false); setSelected(''); setTab('fields'); setError(''); setStatus('');
  };
  const back = () => { if (confirmDiscard()) { setDraft(null); setDirty(false); setError(''); setStatus(''); } };
  const update = (patch: Partial<FormDraft>) => {
    setDraft((prev) => prev ? { ...prev, ...patch } : prev);
    setDirty(true); setStatus('');
  };
  async function save() {
    if (!draft || busy) return;
    setError(''); setBusy(true);
    try {
      const f = await api.saveForm(sheetId, id, draft);
      setId(f.id); setDraft(f); setForms((list) => id ? (list ?? []).map((old) => old.id === id ? f : old) : [...(list ?? []), f]);
      setDirty(false); setStatus(f.active ? 'Published form saved.' : 'Draft saved.');
    } catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  }
  async function remove() {
    if (!id || !window.confirm('Delete this form and disable its link? Existing sheet rows will remain.')) return;
    setError(''); setBusy(true);
    try { await api.deleteForm(sheetId, id); setForms((prev) => (prev ?? []).filter((f) => f.id !== id)); setDraft(null); setDirty(false); }
    catch (e) { setError(errorMessage(e)); } finally { setBusy(false); }
  }
  async function copyLink() {
    if (!activeForm?.active) return;
    try { await navigator.clipboard.writeText(activeForm.shareUrl); setStatus('Link copied.'); }
    catch { setStatus('Select and copy the share link from Settings.'); }
  }

  const elements = draft?.definition.elements ?? [];
  const rules = draft?.definition.rules ?? [];
  const setElements = (next: FormElement[]) => update({ definition: { elements: next, rules } });
  const setRules = (next: FormRule[]) => update({ definition: { elements, rules: next } });
  const selectedField = elements.find((f) => f.id === selected);
  const available = columns.filter((c) => formKindForColumn(c) && !elements.some((e) => 'columnId' in e && e.columnId === c.id));
  const insert = (element: FormElement, before?: string) => {
    const at = elements.findIndex((e) => e.id === before);
    const next = [...elements];
    next.splice(at < 0 ? next.length : at, 0, element);
    setElements(next); setSelected(element.id);
  };
  const addColumn = (columnId: string, before?: string) => {
    const c = available.find((c) => c.id === columnId);
    if (!c) return;
    const kind = formKindForColumn(c);
    if (kind) insert({ id: crypto.randomUUID(), columnId, kind, label: c.name, options: kind === 'select' ? c.options.choices ?? [] : undefined }, before);
  };
  const addLayout = (kind: 'heading' | 'description' | 'divider' | 'file') => {
    insert({ id: crypto.randomUUID(), kind, label: { heading: 'Section heading', description: 'Instructions', divider: '', file: 'Attachments' }[kind] });
  };
  const reorder = (from: string, before?: string) => {
    const field = elements.find((e) => e.id === from);
    if (!field || from === before) return;
    const next = elements.filter((e) => e.id !== from);
    const idx = next.findIndex((e) => e.id === before);
    next.splice(idx < 0 ? next.length : idx, 0, field); setElements(next);
  };
  const drop = (e: DragEvent, before?: string) => {
    e.preventDefault(); e.stopPropagation(); setDragging(false);
    const column = e.dataTransfer.getData('application/gridworks-form-column');
    if (column) addColumn(column, before);
    else reorder(e.dataTransfer.getData('application/gridworks-form-field'), before);
  };
  function removeField(field: FormElement) {
    const refs = rules.filter((r) => r.targets.includes(field.id) || r.conditions.some((c) => c.fieldId === field.id));
    if (refs.length && !window.confirm('Remove this field and its associated logic rules?')) return;
    update({ definition: { elements: elements.filter((f) => f.id !== field.id), rules: rules.filter((r) => !refs.includes(r)) } });
    setSelected('');
  }
  const patchField = (field: FormElement) => setElements(elements.map((f) => f.id === field.id ? field : f));

  return <dialog ref={dialog} className="form-builder" aria-labelledby="form-builder-title" onCancel={(e) => { e.preventDefault(); close(); }}>
    <header className="builder-header"><h2 id="form-builder-title">{draft ? 'Form builder' : 'Manage forms'}</h2><button onClick={close} aria-label="Close forms">✕</button></header>
    {error && <p className="error-note builder-note" role="alert">{error}</p>}
    {!draft ? <section className="builder-list">
      <button className="primary" disabled={!forms} onClick={() => open()}>+ Create form</button>
      {!forms && !error && <p role="status">Loading…</p>}
      {forms?.length === 0 && <p className="muted">No forms yet. Create one to collect responses directly in this sheet.</p>}
      {forms?.map((f) => <div key={f.id} className="builder-form-entry">
        <button className="link" onClick={() => open(f)}>{f.name}</button><span className="muted">{f.active ? 'Published' : 'Inactive'}</span>
      </div>)}
    </section> : <fieldset className="builder-work" disabled={busy}>
      <div className="builder-actions"><button onClick={back}>← Forms</button>
        <label className="builder-name"><span>Form name</span><input value={draft.name} maxLength={200} onChange={(e) => update({ name: e.target.value })} /></label>
        <span className="muted">{draft.active ? 'Active' : 'Inactive'}{dirty ? ' · Unsaved' : ''}</span>
        <button disabled={!activeForm?.active} onClick={() => void copyLink()}>Copy link</button>
        <button className="primary" onClick={() => void save()}>{busy ? 'Saving…' : 'Save form'}</button>
      </div>
      <nav className="builder-tabs" aria-label="Form builder sections">{(['fields', 'logic', 'settings', 'preview'] as const).map((t) =>
        <button key={t} aria-pressed={tab === t} onClick={() => setTab(t)}>{t[0].toUpperCase() + t.slice(1)}{t === 'logic' && rules.length ? ' (' + rules.length + ')' : ''}</button>)}</nav>
      {status && <p className="builder-note" role="status">{status}</p>}
      {tab === 'fields' && <div className="builder-fields">
        <aside className="builder-palette"><h3>Sheet columns</h3><p className="muted small">Drag a column onto the form, or select it to add.</p>
          <input aria-label="Find columns" placeholder="Find columns" value={search} onChange={(e) => setSearch(e.target.value)} />
          {available.filter((c) => c.name.toLowerCase().includes(search.toLowerCase())).map((c) => <button key={c.id} draggable
            onDragStart={(e) => { e.dataTransfer.setData('application/gridworks-form-column', c.id); setDragging(true); }} onDragEnd={() => setDragging(false)} onClick={() => addColumn(c.id)}>+ {c.name}</button>)}
          <h3>Form elements</h3>{(['heading', 'description', 'divider', 'file'] as const).map((kind) => <button key={kind} onClick={() => addLayout(kind)}>+ {kind === 'file' ? 'File upload' : kind}</button>)}
        </aside>
        <section className={'builder-canvas' + (dragging ? ' dragging' : '')} aria-label="Form field order" onDragOver={(e) => e.preventDefault()} onDrop={(e) => drop(e)}>
          <h3>{draft.name || 'Untitled form'}</h3>
          {!elements.length && <p className="muted">Add fields to start building your form.</p>}
          {elements.map((f, index) => <div key={f.id} className="builder-field-row" onDragOver={(e) => e.preventDefault()} onDrop={(e) => drop(e, f.id)}>
            <button className="builder-field-name" aria-pressed={f.id === selected} draggable onDragStart={(e) => {
              e.dataTransfer.setData('application/gridworks-form-field', f.id); setDragging(true);
            }} onDragEnd={() => setDragging(false)} onClick={() => setSelected(f.id)}>
              <span aria-hidden="true">⠿ </span>{f.label || words(f.kind)}{'required' in f && f.required ? ' *' : ''}
              <small>{words(f.kind)}</small>
            </button>
            <button aria-label={'Move ' + (f.label || f.kind) + ' up'} disabled={index === 0} onClick={() => reorder(f.id, elements[index - 1]?.id)}>↑</button>
            <button aria-label={'Move ' + (f.label || f.kind) + ' down'} disabled={index === elements.length - 1} onClick={() => reorder(f.id, elements[index + 2]?.id)}>↓</button>
          </div>)}
        </section>
        <aside className="builder-inspector">{selectedField ? <FieldEditor key={selectedField.id} field={selectedField} columns={columns} onChange={patchField} onRemove={() => removeField(selectedField)} /> : <p className="muted">Select a field to edit it.</p>}</aside>
      </div>}
      {tab === 'logic' && <RuleEditor elements={elements} rules={rules} onChange={setRules} />}
      {tab === 'settings' && <section className="builder-settings">
        <label className="form-check"><input type="checkbox" checked={draft.active} onChange={(e) => update({ active: e.target.checked })} /> Active (accept responses)</label>
        <label className="field"><span>Who can fill out this form?</span><select value={draft.settings.access} onChange={(e) => update({ settings: { ...draft.settings, access: e.target.value === 'internal' ? 'internal' : 'public' } })}><option value="public">Anyone with the link</option><option value="internal">Signed-in HDR staff</option></select></label>
        <label className="field"><span>Confirmation message</span><textarea rows={3} value={draft.settings.confirmation} onChange={(e) => update({ settings: { ...draft.settings, confirmation: e.target.value } })} /></label>
        <label className="form-check"><input type="checkbox" checked={!!draft.settings.reloadAfterSubmit}
          onChange={(e) => update({ settings: { ...draft.settings, reloadAfterSubmit: e.target.checked, redirectUrl: e.target.checked ? undefined : draft.settings.redirectUrl } })} /> Reload the form after submission</label>
        <label className="field"><span>Redirect URL after submission (optional)</span><input disabled={!!draft.settings.reloadAfterSubmit} value={draft.settings.redirectUrl ?? ''} placeholder="https://" onChange={(e) => update({ settings: { ...draft.settings, redirectUrl: e.target.value.trim() || undefined } })} /></label>
        <label className="field"><span>Notify this email on each submission (optional)</span><input type="email" value={draft.settings.notificationEmail ?? ''} onChange={(e) => update({ settings: { ...draft.settings, notificationEmail: e.target.value.trim() || undefined } })} /></label>
        <label className="form-check"><input type="checkbox" checked={draft.settings.captcha} onChange={(e) => update({ settings: { ...draft.settings, captcha: e.target.checked } })} /> Require CAPTCHA (server setup required)</label>
        <label className="form-check"><input type="checkbox" checked={draft.settings.submitterCopy} onChange={(e) => update({ settings: { ...draft.settings, submitterCopy: e.target.checked } })} /> Offer submitters a copy</label>
        {draft.settings.submitterCopy && <label className="field"><span>Message to include with the response copy (optional)</span><textarea rows={3}
          value={draft.settings.submitterCopyMessage ?? ''} onChange={(e) => update({ settings: { ...draft.settings, submitterCopyMessage: e.target.value || undefined } })} /></label>}
        {activeForm?.active && <label className="field"><span>Share link</span><input readOnly value={activeForm.shareUrl} onFocus={(e) => e.target.select()} /></label>}
        {id && <button className="danger" onClick={() => void remove()}>Delete form</button>}
      </section>}
      {tab === 'preview' && <div className="builder-preview public-card"><p className="muted small">Preview · no responses are saved</p><IntakeForm form={draft} /></div>}
    </fieldset>}
  </dialog>;
}

function FieldEditor({ field, columns, onChange, onRemove }: { field: FormElement; columns: Column[]; onChange(f: FormElement): void; onRemove(): void }) {
  const input = 'columnId' in field ? field : undefined;
  const column = input ? columns.find((c) => c.id === input.columnId) : undefined;
  const [choices, setChoices] = useState(input?.options?.join('\n') ?? '');
  return <>
    <h3>Field settings</h3>
    {field.kind !== 'divider' && <>
      <label className="field"><span>Label</span><input value={field.label} maxLength={500} onChange={(e) => onChange({ ...field, label: e.target.value })} /></label>
      <label className="field"><span>Description / help text</span><textarea value={field.description ?? ''} onChange={(e) => onChange({ ...field, description: e.target.value })} /></label>
    </>}
    {('columnId' in field || field.kind === 'file') && <label className="form-check"><input type="checkbox" checked={!!field.required} onChange={(e) => onChange({ ...field, required: e.target.checked })} /> Required</label>}
    {input && <>
      <p className="muted small">Column: {column?.name ?? 'Missing — remove this field and add its replacement.'}</p>
      {column && <label className="field"><span>Input type</span><select value={input.kind} onChange={(e) => {
        const kind = FORM_INPUT_KINDS.find((k) => e.target.value === k);
        if (kind) onChange({ ...input, kind, choiceStyle: undefined, defaultValue: undefined, options: kind === 'select' || kind === 'multi-select' ? input.options ?? column.options.choices ?? [] : undefined });
      }}>{FORM_INPUT_KINDS.filter((kind) => formKindMatchesColumn(kind, column)).map((k) => <option value={k} key={k}>{words(k)}</option>)}</select></label>}
      {(input.kind === 'select' || input.kind === 'multi-select') && (column?.type === 'dropdown'
        ? <p className="muted small">Choices come from the sheet column.</p>
        : <label className="field"><span>Options (one per line)</span><textarea value={choices} onChange={(e) => { setChoices(e.target.value); onChange({ ...input, options: uniqueLines(e.target.value), defaultValue: undefined }); }} /></label>)}
      {(input.kind === 'select' || input.kind === 'multi-select') && <label className="field"><span>Display as</span>
        <select value={input.choiceStyle ?? ''} onChange={(e) => onChange({ ...input, choiceStyle: e.target.value ? (input.kind === 'select' ? 'radio' : 'checkboxes') : undefined })}>
          <option value="">{input.kind === 'select' ? 'Dropdown' : 'List'}</option><option value={input.kind === 'select' ? 'radio' : 'checkboxes'}>{input.kind === 'select' ? 'Radio buttons' : 'Checkboxes'}</option>
        </select></label>}
      {column?.type === 'dropdown' && (input.kind === 'select' || input.kind === 'multi-select') && <button onClick={() => onChange({ ...input, options: column.options.choices ?? [], defaultValue: undefined })}>Refresh column options</button>}
      <label className="field"><span>Default value</span><ValueControl field={input} value={input.defaultValue} onChange={(defaultValue) => onChange({ ...input, defaultValue })} /></label>
    </>}
    <button className="danger" onClick={onRemove}>Remove {field.kind === 'divider' ? 'divider' : 'field'}</button>
  </>;
}

function ValueControl({ field, value, many = false, onChange }: { field: FormInput; value?: FormValue; many?: boolean; onChange(v?: FormValue): void }) {
  const multi = many || field.kind === 'multi-select' || field.kind === 'multi-contact';
  if (field.options) {
    if (multi) return <select multiple value={Array.isArray(value) ? value : []} onChange={(e) => onChange(Array.from(e.target.selectedOptions, (o) => o.value))}>
      {field.options.map((o) => <option key={o}>{o}</option>)}
    </select>;
    return <select value={String(value ?? '')} onChange={(e) => onChange(e.target.value || undefined)}><option value="">None</option>{field.options.map((o) => <option key={o}>{o}</option>)}</select>;
  }
  if (multi) return <ListValueControl key={field.id} value={value} onChange={onChange} />;
  if (field.kind === 'checkbox') return <select value={String(value ?? '')} onChange={(e) => onChange(e.target.value ? e.target.value === 'true' : undefined)}><option value="">None</option><option value="true">Checked</option><option value="false">Unchecked</option></select>;
  const numeric = field.kind === 'number' || field.kind === 'percent';
  const percent = field.kind === 'percent';
  return <input type={numeric ? 'number' : field.kind === 'date' ? 'date' : 'text'} step={numeric ? 'any' : undefined}
    placeholder={percent ? 'Percent (e.g. 25)' : undefined}
    value={percent && typeof value === 'number' ? value * 100 : String(value ?? '')}
    onChange={(e) => onChange(e.target.value === '' ? undefined : numeric ? e.target.valueAsNumber / (percent ? 100 : 1) : e.target.value)} />;
}

function ListValueControl({ value, onChange }: { value?: FormValue; onChange(v?: FormValue): void }) {
  const [text, setText] = useState(Array.isArray(value) ? value.join('\n') : '');
  return <textarea value={text} placeholder="One value per line" onChange={(e) => { setText(e.target.value); onChange(uniqueLines(e.target.value)); }} />;
}

function RuleEditor({ elements, rules, onChange }: { elements: FormElement[]; rules: FormRule[]; onChange(rules: FormRule[]): void }) {
  const inputs = elements.filter((e) => isFormInput(e));
  const updateRule = (idx: number, patch: Partial<FormRule>) => onChange(rules.map((r, i) => i === idx ? { ...r, ...patch } : r));
  const blankCondition = (): FormCondition => ({ fieldId: inputs[0]?.id ?? '', operator: 'is-not-blank' });
  function conditionInput(condition: FormCondition, onChange: (condition: FormCondition) => void) {
    const field = inputs.find((f) => f.id === condition.fieldId);
    const operators = FORM_OPERATORS.filter((op) => {
      if (op === 'contains') return field?.kind === 'text' || field?.kind === 'textarea';
      if (op.endsWith('-of')) return !['number', 'percent', 'checkbox', 'date'].includes(field?.kind ?? '');
      return true;
    });
    return <>
      <select aria-label="Source field" value={condition.fieldId} onChange={(e) => onChange({ fieldId: e.target.value, operator: 'is-not-blank' })}>
        {inputs.map((f) => <option key={f.id} value={f.id}>{f.label}</option>)}
      </select>
      <select aria-label="Operator" value={condition.operator} onChange={(e) => onChange({ fieldId: condition.fieldId, operator: e.target.value as FormOperator })}>
        {operators.map((op) => <option key={op} value={op}>{words(op)}</option>)}
      </select>
      {field && condition.operator !== 'is-blank' && condition.operator !== 'is-not-blank' && <label className="field"><span>Value</span>
        <ValueControl key={field.id + condition.operator} field={field} value={condition.value} many={condition.operator.endsWith('-of')} onChange={(value) => onChange({ ...condition, value })} />
      </label>}
    </>;
  }
  return <section className="builder-rules">
    <h3>Conditional logic</h3><p className="muted">Fields targeted by a Show rule start hidden. A matching Hide rule wins. Hidden fields cannot trigger rules.</p>
    {rules.map((r, idx) => <fieldset className="builder-rule" key={idx}><legend>Rule {idx + 1}</legend>
      <label>When <select value={r.match} onChange={(e) => updateRule(idx, { match: e.target.value === 'all' ? 'all' : 'any' })}><option value="all">all conditions (AND)</option><option value="any">any condition (OR)</option></select> match</label>
      {r.conditions.map((c, i) => <div className="builder-condition" key={i}>
        {conditionInput(c, (next) => updateRule(idx, { conditions: r.conditions.map((c, j) => i === j ? next : c) }))}
        <button aria-label={'Remove condition ' + (i + 1)} disabled={r.conditions.length < 2} onClick={() => updateRule(idx, { conditions: r.conditions.filter((_, j) => i !== j) })}>Remove</button>
      </div>)}
      <button onClick={() => updateRule(idx, { conditions: [...r.conditions, blankCondition()] })}>+ Condition</button>
      <div className="builder-condition"><label>Then <select value={r.action} onChange={(e) => updateRule(idx, { action: e.target.value === 'hide' ? 'hide' : 'show' })}><option value="show">show</option><option value="hide">hide</option></select></label>
        <label className="field"><span>Target fields (select one or more)</span><select multiple value={r.targets} onChange={(e) => updateRule(idx, { targets: Array.from(e.target.selectedOptions, (option) => option.value) })}>
          {elements.map((f) => <option key={f.id} value={f.id} disabled={r.conditions.some((c) => c.fieldId === f.id)}>{f.label || words(f.kind)}</option>)}
        </select></label></div>
      <button className="danger" onClick={() => onChange(rules.filter((_, i) => i !== idx))}>Remove rule</button>
    </fieldset>)}
    <button disabled={!inputs.length || elements.length < 2} onClick={() => onChange([...rules, { match: 'all', conditions: [blankCondition()], action: 'show', targets: [] }])}>+ Add rule</button>
  </section>;
}
