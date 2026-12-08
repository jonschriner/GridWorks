import {
  FORM_EMAIL, FORM_INPUT_KINDS, FORM_LIMITS, FORM_OPERATORS, formDefaults, formKindMatchesColumn, formLogicOrder,
  isBlankFormValue, isFormInput, validFormValue, visibleFormElements,
  type CellRaw, type Column, type FormCondition, type FormDraft, type FormElement, type FormInput, type FormOperator,
  type FormRule, type FormValue, type FormValues, type PublicForm,
} from '@gridworks/shared';
import { badRequest } from '../errors.js';

export const FORM_SUBMITTER = 'form-submitter@gridworks.invalid';
export const FORM_BODY_LIMIT = 4 * 1024 * 1024;
const idPattern = /^[a-zA-Z0-9_-]{1,100}$/;
const ownId = (s: string) => idPattern.test(s) && !Object.hasOwn(Object.prototype, s) && s !== 'prototype';
export const asObject = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

function object(value: unknown, label: string) {
  const o = asObject(value);
  if (!o) throw badRequest(label + ' must be an object.');
  return o;
}
function array(value: unknown, label: string, limit: number, min = 0): unknown[] {
  if (!Array.isArray(value) || value.length > limit || value.length < min) throw badRequest('Invalid ' + label + '.');
  return value;
}
function str(value: unknown, label: string, limit: number, required = false): string {
  if (typeof value !== 'string' || value.length > limit || (required && !value.trim()) || value.includes('\0')) throw badRequest('Invalid ' + label + '.');
  return value;
}
function bool(value: unknown, label: string, fallback = false): boolean {
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') throw badRequest('Invalid ' + label + '.');
  return value;
}
function identifier(value: unknown): string {
  const id = str(value, 'field ID', 100, true);
  if (!ownId(id)) throw badRequest('Invalid field ID.');
  return id;
}
function enumValue<T extends string>(value: unknown, allowed: readonly T[], label: string): T {
  const found = allowed.find((s) => s === value);
  if (found === undefined) throw badRequest('Invalid ' + label + '.');
  return found;
}

export function validateMapping(field: FormInput & { columnId: string }, columns: Map<string, Column>) {
  const column = columns.get(field.columnId);
  if (!column || !formKindMatchesColumn(field.kind, column) ||
      (column.type === 'dropdown' && field.options?.some((choice) => !column.options.choices?.includes(choice)))) {
    throw badRequest('An input no longer matches an editable sheet column. Review the form in the builder.');
  }
}

function validateConditionValue(field: FormInput, operator: FormOperator, value: unknown): FormValue | undefined {
  if (operator === 'is-blank' || operator === 'is-not-blank') {
    if (value !== undefined) throw badRequest('Blank checks do not take a value.');
    return undefined;
  }
  if (operator === 'contains') {
    if (field.kind !== 'text' && field.kind !== 'textarea') throw badRequest('Contains is only supported for text.');
    return str(value, 'condition value', FORM_LIMITS.text, true);
  }
  if (operator === 'is-any-of' || operator === 'has-any-of' || operator === 'has-all-of') {
    const values = array(value, 'condition choices', FORM_LIMITS.selections, 1).map((v) => str(v, 'condition choice', FORM_LIMITS.text, true));
    if (!values.every((v) => validFormValue(field, field.kind === 'multi-select' || field.kind === 'multi-contact' ? [v] : v))) {
      throw badRequest('Invalid condition choices.');
    }
    return values;
  }
  if (!validFormValue(field, value)) throw badRequest('Invalid condition value.');
  return value;
}

export function parseFormDraft(value: unknown, columns: Column[]): FormDraft {
  const draft = object(value, 'Form');
  const name = str(draft.name, 'form name', 200, true).trim();
  const active = bool(draft.active, 'active');
  const definition = object(draft.definition, 'Definition');
  const settings = object(draft.settings, 'Settings');
  const columnMap = new Map(columns.map((c) => [c.id, c]));
  const mappedColumns = new Set<string>();
  const byId = new Map<string, FormElement>();
  const elements = array(definition.elements, 'elements', FORM_LIMITS.elements).map((value): FormElement => {
    const el = object(value, 'Element');
    const id = identifier(el.id);
    if (byId.has(id)) throw badRequest('Fields must have unique IDs.');
    const kind = enumValue(el.kind, [...FORM_INPUT_KINDS, 'file', 'heading', 'divider', 'description'] as const, 'field kind');
    const label = str(el.label, 'label', 500, kind !== 'divider' && kind !== 'description');
    const base = { id, label, description: el.description === undefined ? undefined : str(el.description, 'description', FORM_LIMITS.text) };
    let field: FormElement;
    if (kind === 'heading' || kind === 'divider' || kind === 'description') field = { ...base, kind };
    else if (kind === 'file') field = { ...base, kind, required: bool(el.required, 'required') };
    else {
      const columnId = str(el.columnId, 'column ID', 200, true);
      if (mappedColumns.has(columnId)) throw badRequest('A column can be used only once per form.');
      mappedColumns.add(columnId);
      const choices = kind === 'select' || kind === 'multi-select';
      const options = choices ? array(el.options, 'choices', FORM_LIMITS.options).map((o) => str(o, 'choice', 500, true)) : undefined;
      if (options && new Set(options).size !== options.length) throw badRequest('Choices must be unique.');
      if (active && choices && !options?.length) throw badRequest('Choice fields require at least one option.');
      const choiceStyle = el.choiceStyle === undefined ? undefined : enumValue(el.choiceStyle, ['radio', 'checkboxes'], 'choice presentation');
      if ((choiceStyle === 'radio' && kind !== 'select') || (choiceStyle === 'checkboxes' && kind !== 'multi-select')) throw badRequest('Invalid choice presentation.');
      const input = { ...base, columnId, kind, options, choiceStyle, required: bool(el.required, 'required') };
      validateMapping(input, columnMap);
      if (el.defaultValue !== undefined && !validFormValue(input, el.defaultValue)) throw badRequest('Invalid default value.');
      field = { ...input, defaultValue: el.defaultValue };
    }
    byId.set(id, field);
    return field;
  });
  if (active && !elements.some((f) => isFormInput(f) || f.kind === 'file')) throw badRequest('Add an input or file upload before publishing.');
  const rules = array(definition.rules, 'rules', FORM_LIMITS.rules).map((value): FormRule => {
    const r = object(value, 'Rule');
    const conditions = array(r.conditions, 'conditions', FORM_LIMITS.conditions, 1).map((value): FormCondition => {
      const c = object(value, 'Condition');
      const fieldId = identifier(c.fieldId);
      const source = byId.get(fieldId);
      if (!source || !isFormInput(source)) throw badRequest('Choose an input field for each condition.');
      const operator = enumValue(c.operator, FORM_OPERATORS, 'operator');
      return { fieldId, operator, value: validateConditionValue(source, operator, c.value) };
    });
    const targets = array(r.targets, 'targets', FORM_LIMITS.elements, 1).map(identifier);
    if (new Set(targets).size !== targets.length || targets.some((id) => !byId.has(id))) throw badRequest('Invalid rule targets.');
    return {
      match: enumValue(r.match, ['all', 'any'], 'condition matching'), conditions,
      action: enumValue(r.action, ['show', 'hide'], 'action'), targets,
    };
  });
  if (!formLogicOrder({ elements, rules })) throw badRequest('Rules cannot depend on themselves, directly or indirectly.');
  const reloadAfterSubmit = bool(settings.reloadAfterSubmit, 'reload after submission');
  const submitterCopyMessage = settings.submitterCopyMessage === undefined ? undefined : str(settings.submitterCopyMessage, 'submitter copy message', FORM_LIMITS.text);
  const notificationEmail = settings.notificationEmail === undefined ? undefined : str(settings.notificationEmail, 'notification email', 254, true);
  if (notificationEmail && !FORM_EMAIL.test(notificationEmail)) throw badRequest('Enter a single valid notification email.');
  const redirectUrl = settings.redirectUrl === undefined ? undefined : str(settings.redirectUrl, 'redirect URL', 2000, true);
  if (reloadAfterSubmit && redirectUrl) throw badRequest('Choose either reload or redirect after submission.');
  if (redirectUrl) {
    let parsed: URL;
    try { parsed = new URL(redirectUrl); } catch { throw badRequest('Use an absolute HTTPS redirect URL.'); }
    if (parsed.protocol !== 'https:' || parsed.username || parsed.password) throw badRequest('Use an absolute HTTPS redirect URL.');
  }
  return {
    name, active, definition: { elements, rules },
    settings: { access: enumValue(settings.access, ['public', 'internal'], 'access'),
      confirmation: str(settings.confirmation, 'confirmation message', FORM_LIMITS.text, true), redirectUrl, notificationEmail, reloadAfterSubmit: reloadAfterSubmit || undefined, submitterCopyMessage,
      captcha: bool(settings.captcha, 'captcha'), submitterCopy: bool(settings.submitterCopy, 'submitter copy') },
  };
}

export function publicForm(form: FormDraft, captchaSiteKey?: string): PublicForm {
  const { access, confirmation, redirectUrl, reloadAfterSubmit, captcha, submitterCopy } = form.settings;
  return {
    name: form.name, settings: { access, confirmation, redirectUrl, reloadAfterSubmit, captcha, submitterCopy },
    captchaSiteKey: captcha ? captchaSiteKey : undefined,
    definition: { rules: form.definition.rules, elements: form.definition.elements.map((e) => {
      const base = { id: e.id, label: e.label, description: e.description, kind: e.kind };
      if (isFormInput(e)) return { ...base, kind: e.kind, required: e.required, options: e.options, choiceStyle: e.choiceStyle, defaultValue: e.defaultValue };
      if (e.kind === 'file') return { ...base, kind: e.kind, required: e.required };
      return { ...base, kind: e.kind };
    }) },
  };
}

function parseUpload(value: unknown, maxBytes: number) {
  const file = object(value, 'File');
  const name = str(file.name, 'file name', 200, true).replace(/[\x00-\x1f\x7f<>:"/\\|?*]/g, '_');
  const data = str(file.data, 'file content', Math.ceil(maxBytes / 3) * 4, true);
  const bytes = Buffer.from(data, 'base64');
  if (!bytes.length || bytes.length > maxBytes || bytes.toString('base64') !== data) throw badRequest('Invalid or oversized file.');
  return { name, bytes };
}

export function validateSubmission(form: FormDraft, payload: Record<string, unknown>, columns: Column[], maxUploadBytes: number) {
  const { definition } = form;
  const fields = new Map(definition.elements.map((e) => [e.id, e]));
  const columnMap = new Map(columns.map((c) => [c.id, c]));
  const supplied = object(payload.values, 'Values');
  const suppliedFiles = payload.files === undefined ? {} : object(payload.files, 'Files');
  const effective: FormValues = formDefaults(definition);
  for (const [id, value] of Object.entries(supplied)) {
    const e = fields.get(id);
    if (!e || !isFormInput(e)) throw badRequest('Unknown input field.');
    if (value === null || (typeof value === 'string' && !value.trim())) {
      effective[id] = '';
    } else {
      if (!validFormValue(e, value)) throw badRequest('Invalid value for “' + e.label + '”.');
      effective[id] = value;
    }
  }
  const visible = visibleFormElements(definition, effective);
  for (const id of [...Object.keys(supplied), ...Object.keys(suppliedFiles)]) {
    if (!visible.has(id)) throw badRequest('Unknown or hidden field was submitted.');
  }
  for (const id of Object.keys(suppliedFiles)) if (fields.get(id)?.kind !== 'file') throw badRequest('Unknown file field.');
  const cells: Record<string, CellRaw> = Object.create(null);
  const answers: string[] = [];
  const files: ReturnType<typeof parseUpload>[] = [];
  const maxBytes = Math.min(maxUploadBytes, FORM_LIMITS.fileBytes);
  let bytes = 0;
  for (const e of definition.elements) {
    if (!visible.has(e.id)) continue;
    if (e.kind === 'file') {
      const uploads = Object.hasOwn(suppliedFiles, e.id) ? array(suppliedFiles[e.id], 'files', FORM_LIMITS.files) : [];
      if (!uploads.length && e.required) throw badRequest('“' + e.label + '” requires a file.');
      for (const upload of uploads) {
        const file = parseUpload(upload, maxBytes);
        bytes += file.bytes.length;
        if (files.length >= FORM_LIMITS.files || bytes > maxBytes) throw badRequest('The combined upload limit was exceeded.');
        files.push(file);
        answers.push(e.label + ': ' + file.name);
      }
    } else if ('columnId' in e) {
      validateMapping(e, columnMap);
      const value = effective[e.id];
      if (isBlankFormValue(value) || (e.required && e.kind === 'checkbox' && value !== true)) {
        if (e.required) throw badRequest('“' + e.label + '” is required.');
        continue;
      }
      if (!validFormValue(e, value)) throw badRequest('Invalid value for “' + e.label + '”.');
      const raw = Array.isArray(value) ? value.join(e.kind === 'multi-contact' || columnMap.get(e.columnId)?.options.multi ? ', ' : '\n') : value;
      // Intake cannot install a cell formula or smuggle invalid JSON text into Postgres.
      if (typeof raw === 'string' && (raw.startsWith('=') || raw.includes('\0'))) throw badRequest('A response contains unsupported text.');
      cells[e.columnId] = raw;
      answers.push(e.label + ': ' + String(raw));
    }
  }
  return { cells, answers, files, copy: bool(payload.copy, 'copy') };
}
