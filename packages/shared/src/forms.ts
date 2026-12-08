import { isCalculatedType, type Column } from './types.js';

export const FORM_INPUT_KINDS = ['text', 'textarea', 'number', 'percent', 'date', 'checkbox', 'select', 'multi-select', 'contact', 'multi-contact'] as const;
export const FORM_OPERATORS = ['is', 'is-not', 'is-blank', 'is-not-blank', 'is-any-of', 'has-any-of', 'has-all-of', 'contains'] as const;
export type FormInputKind = typeof FORM_INPUT_KINDS[number];
export type FormOperator = typeof FORM_OPERATORS[number];
export type FormValue = string | number | boolean | string[];
export type FormValues = Record<string, FormValue>;

interface FormElementBase { id: string; label: string; description?: string }
export interface FormInput extends FormElementBase {
  kind: FormInputKind;
  required?: boolean;
  options?: string[];
  choiceStyle?: 'radio' | 'checkboxes';
  defaultValue?: FormValue;
}
export interface FormUpload extends FormElementBase { kind: 'file'; required?: boolean }
export interface FormLayout extends FormElementBase { kind: 'heading' | 'description' | 'divider' }
export type PublicFormElement = FormInput | FormUpload | FormLayout;
export type FormElement = (FormInput & { columnId: string }) | FormUpload | FormLayout;
export interface FormCondition { fieldId: string; operator: FormOperator; value?: FormValue }
export interface FormRule { match: 'all' | 'any'; conditions: FormCondition[]; action: 'show' | 'hide'; targets: string[] }
export interface PublicFormDefinition { elements: PublicFormElement[]; rules: FormRule[] }
export interface FormDefinition extends PublicFormDefinition { elements: FormElement[] }
export interface PublicFormSettings { access: 'public' | 'internal'; confirmation: string; reloadAfterSubmit?: boolean; redirectUrl?: string; captcha: boolean; submitterCopy: boolean }
export interface FormSettings extends PublicFormSettings { notificationEmail?: string; submitterCopyMessage?: string }
export interface FormDraft { name: string; definition: FormDefinition; active: boolean; settings: FormSettings }
export interface FormRecord extends FormDraft { id: string; shareUrl: string }
export interface PublicForm { name: string; definition: PublicFormDefinition; settings: PublicFormSettings; captchaSiteKey?: string }
export interface FormFile { name: string; data: string }
export interface FormReceipt { confirmation: string; redirectUrl?: string; reloadAfterSubmit?: boolean; copy?: string }
export interface FormSubmission { values: FormValues; files?: Record<string, FormFile[]>; website?: string; captchaResponse?: string; copy?: boolean }

export const FORM_LIMITS = { elements: 250, rules: 500, conditions: 20, options: 4096, selections: 100, text: 10_000, files: 5, fileBytes: 2 * 1024 * 1024 } as const;
export const DEFAULT_FORM_SETTINGS: FormSettings = { access: 'public', confirmation: 'Thank you! Your response has been submitted.', captcha: false, submitterCopy: false };
export const FORM_EMAIL = /^[^\s@,;<>]+@[^\s@,;<>]+\.[^\s@,;<>]+$/;

export function formKindForColumn(c: Pick<Column, 'type' | 'options'>): FormInputKind | null {
  if (isCalculatedType(c.type)) return null;
  if (c.type === 'dropdown') return 'select';
  return c.type;
}

export function formKindMatchesColumn(kind: FormInputKind, column: Column): boolean {
  const base = formKindForColumn(column);
  return kind === base || (base === 'text' && kind === 'textarea') ||
    ((base === 'select' || base === 'text') && kind === 'multi-select') ||
    ((base === 'contact' || base === 'text') && kind === 'multi-contact');
}

export function isFormInput(element: PublicFormElement): element is FormInput {
  return (FORM_INPUT_KINDS as readonly string[]).includes(element.kind);
}

export function isBlankFormValue(value: unknown): boolean {
  return value == null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && !value.length);
}

export function validFormValue(field: FormInput, value: unknown): value is FormValue {
  const choice = (s: unknown) => typeof s === 'string' && (field.options ?? []).includes(s);
  const email = (s: unknown) => typeof s === 'string' && s.length <= 254 && FORM_EMAIL.test(s);
  switch (field.kind) {
    case 'checkbox': return typeof value === 'boolean';
    case 'number': case 'percent': return typeof value === 'number' && Number.isFinite(value);
    case 'text': case 'textarea': return typeof value === 'string' && value.length <= FORM_LIMITS.text;
    case 'select': return choice(value);
    case 'contact': return email(value);
    case 'multi-select': case 'multi-contact':
      return Array.isArray(value) && value.length <= FORM_LIMITS.selections && new Set(value).size === value.length &&
        value.every(field.kind === 'multi-select' ? choice : email);
    case 'date': {
      if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value) || value.startsWith('0000')) return false;
      const d = new Date(value);
      return Number.isFinite(d.getTime()) && d.toISOString().slice(0, 10) === value;
    }
  }
}

export function formDefaults(definition: PublicFormDefinition): FormValues {
  return Object.fromEntries(definition.elements.flatMap((f) => {
    if (!isFormInput(f)) return [];
    const value = f.defaultValue ?? (f.kind === 'checkbox' ? false : undefined);
    return value === undefined ? [] : [[f.id, value]];
  }));
}

function conditionMatches(c: FormCondition, actual: FormValue | undefined): boolean {
  const values = Array.isArray(actual) ? actual : [actual];
  const expected = Array.isArray(c.value) ? c.value : [c.value];
  switch (c.operator) {
    case 'is-blank': return isBlankFormValue(actual);
    case 'is-not-blank': return !isBlankFormValue(actual);
    case 'is': case 'is-not': {
      const equal = values.length === expected.length && expected.every((v) => values.some((a) => a === v));
      return c.operator === 'is' ? equal : !equal;
    }
    case 'is-any-of': case 'has-any-of': return expected.some((v) => values.some((a) => a === v));
    case 'has-all-of': return expected.every((v) => values.some((a) => a === v));
    case 'contains': return typeof actual === 'string' && typeof c.value === 'string' && actual.includes(c.value);
  }
}

export function formLogicOrder(definition: PublicFormDefinition): string[] | null {
  const dependencies = new Map(definition.elements.map((f) => [f.id, new Set<string>()]));
  for (const rule of definition.rules) {
    for (const target of rule.targets) {
      const sources = dependencies.get(target);
      if (!sources) return null;
      for (const c of rule.conditions) {
        if (!dependencies.has(c.fieldId)) return null;
        sources.add(c.fieldId);
      }
    }
  }
  const order: string[] = [];
  const pending = new Set<string>();
  const done = new Set<string>();
  function visit(id: string): boolean {
    if (done.has(id)) return true;
    if (pending.has(id)) return false;
    pending.add(id);
    for (const source of dependencies.get(id) ?? []) if (!visit(source)) return false;
    pending.delete(id);
    done.add(id);
    order.push(id);
    return true;
  }
  return [...dependencies.keys()].every(visit) ? order : null;
}

// A show target starts hidden; any matching show reveals it unless a matching hide wins.
// A hidden source never drives a rule (including blank and negative checks).
export function visibleFormElements(definition: PublicFormDefinition, supplied: FormValues): Set<string> {
  const order = formLogicOrder(definition);
  const values = { ...formDefaults(definition), ...supplied };
  const incoming = new Map<string, FormRule[]>();
  const visible = new Set<string>();
  for (const rule of definition.rules) for (const id of rule.targets) {
    const rules = incoming.get(id) ?? [];
    rules.push(rule);
    incoming.set(id, rules);
  }
  for (const id of order ?? []) {
    const rules = incoming.get(id) ?? [];
    const matches = (rule: FormRule) => {
      const checks = rule.conditions.map((c) => visible.has(c.fieldId) && conditionMatches(c, values[c.fieldId]));
      return rule.match === 'all' ? checks.every(Boolean) : checks.some(Boolean);
    };
    const shows = rules.filter((r) => r.action === 'show');
    if ((!shows.length || shows.some(matches)) && !rules.some((r) => r.action === 'hide' && matches(r))) visible.add(id);
  }
  return visible;
}
