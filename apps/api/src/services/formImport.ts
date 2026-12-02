import {
  DEFAULT_FORM_SETTINGS, FORM_LIMITS, formKindForColumn, formKindMatchesColumn, formLogicOrder, isFormInput, validFormValue,
  type Column, type FormCondition, type FormDraft, type FormElement, type FormInput, type FormOperator, type FormRule, type FormValue,
} from '@gridworks/shared';
import { asObject, parseFormDraft } from './forms.js';

export interface ConversionCounts {
  formsConverted: number; formsUnconvertible: number; formsWithGaps: number;
  fieldsConverted: number; fieldsUnconvertible: number; rulesConverted: number; rulesUnconvertible: number;
  settingsUnconvertible: number;
}
export const emptyCounts = (): ConversionCounts => ({ formsConverted: 0, formsUnconvertible: 0, formsWithGaps: 0,
  fieldsConverted: 0, fieldsUnconvertible: 0, rulesConverted: 0, rulesUnconvertible: 0, settingsUnconvertible: 0 });
const list = (v: unknown): unknown[] => Array.isArray(v) ? v : [];
const text = (v: unknown) => typeof v === 'string' ? v.trim() : '';
const strings = (v: unknown): string[] => list(v).filter((s): s is string => typeof s === 'string');
const labelKey = (v: string) => v.trim().replace(/\s+/g, ' ').toLowerCase();
const OPS = new Map<string, FormOperator>([['is', 'is'], ['is not', 'is-not'], ['is blank', 'is-blank'], ['is not blank', 'is-not-blank'],
  ['is any of', 'is-any-of'], ['has any of', 'has-any-of'], ['has all of', 'has-all-of'], ['contains', 'contains']]);

// Commas can be part of a single label or choice. Only accept an unambiguous complete partition.
function splitKnown(value: string, candidates: string[]): string[] | null {
  const key = labelKey(value);
  const byKey = new Map(candidates.map((c) => [labelKey(c), c]));
  const words = key.split(/,\s*/);
  if (words.length > FORM_LIMITS.elements) return null;
  const paths = new Map<number, string[][]>([[words.length, [[]]]]);
  for (let i = words.length - 1; i >= 0; i--) {
    const found: string[][] = [];
    for (let j = i + 1; j <= words.length && found.length < 2; j++) {
      const token = words.slice(i, j).join(', ');
      const original = byKey.get(token) ?? byKey.get(token.replace(/, /g, ','));
      if (original !== undefined) for (const tail of paths.get(j) ?? []) found.push([original, ...tail]);
    }
    paths.set(i, found);
  }
  const answers = paths.get(0);
  return answers?.length === 1 ? answers[0] : null;
}

function operand(field: FormInput, operator: FormOperator, raw: string): FormValue | undefined {
  const many = operator.endsWith('-of');
  if (operator === 'contains') return raw || undefined;
  if (many && field.options?.length) return splitKnown(raw, field.options) ?? undefined;
  if (many) return raw ? raw.split(/,\s*/) : undefined;
  if (field.kind === 'number' || field.kind === 'percent') {
    const pattern = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)%?$/;
    if (!pattern.test(raw)) return undefined;
    const n = Number(raw.replace(/%$/, '')) / (raw.endsWith('%') ? 100 : 1);
    return Number.isFinite(n) ? n : undefined;
  }
  if (field.kind === 'checkbox') return /^(true|checked|yes)$/i.test(raw) ? true : /^(false|unchecked|no)$/i.test(raw) ? false : undefined;
  if (field.kind === 'multi-select' || field.kind === 'multi-contact') {
    const values = field.options ? splitKnown(raw, field.options) : raw.split(/,\s*/);
    return values ?? undefined;
  }
  return raw || undefined;
}

function convertRule(parts: string[], lookup: (label: string) => FormElement | undefined, targetLabels: string[]): FormRule | null {
  const then = parts.indexOf('then');
  const action = parts[then + 1];
  if (then < 3 || (action !== 'show' && action !== 'hide') || !parts[then + 2]) return null;
  const labels = splitKnown(parts[then + 2], targetLabels);
  if (!labels) return null;
  const targets = labels.map((x) => lookup(x)?.id);
  if (!targets.every((x): x is string => x !== undefined) || new Set(targets).size !== targets.length) return null;
  const conditions: FormCondition[] = [];
  let join: string | undefined;
  for (let i = 1; i < then;) {
    const field = lookup(parts[i++]);
    const operator = OPS.get(parts[i++]);
    if (!field || !isFormInput(field) || !operator) return null;
    const takesValue = operator !== 'is-blank' && operator !== 'is-not-blank';
    const value = takesValue ? operand(field, operator, parts[i++] ?? '') : undefined;
    if (takesValue && value === undefined) return null;
    conditions.push({ fieldId: field.id, operator, value });
    if (i < then) {
      const next = parts[i++].toLowerCase();
      if ((next !== 'and' && next !== 'or') || (join && next !== join) || i === then) return null;
      join = next;
    }
  }
  return { match: join === 'or' ? 'any' : 'all', action, targets, conditions };
}

export function convertCapturedForms(payload: unknown, columns: Column[]) {
  const data = asObject(payload);
  const counts = emptyCounts();
  const forms: { key: string; draft: FormDraft }[] = [];
  const listings = list(data?.forms);
  const definitions = list(data?.definitions ?? data?.form_definitions);
  const seen = new Set<number>();
  for (const [fallbackIndex, raw] of definitions.entries()) {
    const source = asObject(raw);
    const index = typeof source?.index === 'number' && Number.isInteger(source.index) && source.index >= 0 ? source.index : fallbackIndex;
    if (seen.has(index)) { counts.formsUnconvertible++; continue; }
    seen.add(index);
    const name = text(asObject(listings[index])?.name ?? source?.name);
    if (!name || !Array.isArray(source?.fields) || !source.fields.length) { counts.formsUnconvertible++; continue; }
    const definition: FormDraft['definition'] = { elements: [], rules: [] };
    const draft: FormDraft = { name, definition, active: false, settings: { ...DEFAULT_FORM_SETTINGS } };
    const ofLabel = new Map<string, FormElement | null>();
    const capturedLabels = new Set<string>();
    const mapped = new Set<string>();
    const register = (label: string, element?: FormElement) => {
      capturedLabels.add(label);
      const key = labelKey(label);
      ofLabel.set(key, ofLabel.has(key) ? null : element ?? null);
    };
    const before = counts.fieldsUnconvertible + counts.rulesUnconvertible + counts.settingsUnconvertible;
    for (const [fieldIndex, rawField] of source.fields.entries()) {
      const f = asObject(rawField);
      const kinds = typeof f?.kind === 'string' ? [f.kind] : strings(f?.kind);
      const heading = text(f?.heading);
      const label = text(f?.label) || heading;
      const description = text(f?.description);
      const id = 'field-' + fieldIndex;
      const base = { id, label, description: description && description !== label ? description : undefined };
      let element: FormElement | undefined;
      if (f?.is_divider === true) element = { id, label: '', kind: 'divider' };
      else if (heading || kinds.includes('heading_title') || kinds.includes('heading_description')) {
        if (heading || description) element = { ...base, kind: heading ? 'heading' : 'description' };
      } else if (kinds.includes('browse-button') || strings(f?.input).includes('input:file')) {
        element = { ...base, label: label || 'Attachments', kind: 'file', required: f?.required === true };
      } else if (label) {
        const matching = columns.filter((c) => labelKey(c.name) === labelKey(label));
        const [column] = matching;
        if (matching.length === 1 && !mapped.has(column.id)) {
          const capturedKind = kinds.join(',');
          const inputs = strings(f?.input);
          const kind = capturedKind.includes('multi-contact-picker') ? 'multi-contact' : capturedKind.includes('multi-select') || capturedKind.includes('_multi_checkbox_') ? 'multi-select' :
            capturedKind.includes('single-contact-picker') ? 'contact' : capturedKind.includes('single-select') || inputs.includes('input:radio') ? 'select' :
              capturedKind.includes('hashmark-icon') ? 'number' : inputs.includes('input:checkbox') ? 'checkbox' :
                inputs.includes('textarea:') && column.type === 'text' ? 'textarea' : formKindForColumn(column);
          if (kind && formKindMatchesColumn(kind, column)) {
            const captured = strings(f?.options).filter(Boolean);
            const choices = kind === 'select' || kind === 'multi-select';
            const options = choices ? [...new Set(captured.length ? captured : column.options.choices ?? [])] : undefined;
            const legacyDefault = f?.defaultValue ?? f?.default_value;
            const choiceStyle = inputs.includes('input:radio') ? 'radio' as const : capturedKind.includes('_multi_checkbox_') ? 'checkboxes' as const : undefined;
            const input = { ...base, kind, columnId: column.id, options, choiceStyle, required: f?.required === true };
            if ((!choices || (options?.length && (column.type !== 'dropdown' || options.every((o) => column.options.choices?.includes(o))))) &&
              (legacyDefault === undefined || validFormValue(input, legacyDefault))) {
              element = { ...input, defaultValue: legacyDefault };
              mapped.add(column.id);
            }
          }
        }
      }
      if (!element || definition.elements.length >= FORM_LIMITS.elements) counts.fieldsUnconvertible++;
      else { counts.fieldsConverted++; definition.elements.push(element); }
      if (label) register(label, element);
      if (element?.kind === 'divider') register('Divider', element);
      if ((element?.kind === 'heading' || element?.kind === 'description' || kinds.includes('heading_title')) && labelKey(label) !== 'heading') register('Heading', element);
    }
    for (const rawField of source.fields) {
      const f = asObject(rawField);
      const captured = list(f?.logic_rules);
      // A logic badge can identify a target; an empty captured rule array is not a missing source rule.
      if (f?.has_logic === true && !Array.isArray(f.logic_rules)) counts.rulesUnconvertible++;
      for (const rawRule of captured) {
        const parts = strings(asObject(rawRule)?.parts);
        const starts = parts.flatMap((s, i) => s === 'When' && OPS.has(parts[i + 2]) ? [i] : []);
        if (!starts.length) { counts.rulesUnconvertible++; continue; }
        let clauses = 0;
        for (const [i, start] of starts.entries()) {
          const segment = parts.slice(start, starts[i + 1]);
          clauses += segment.filter((p, i) => p === 'then' && ['show', 'hide'].includes(segment[i + 1])).length;
          const rule = convertRule(segment, (s) => ofLabel.get(labelKey(s)) ?? undefined, [...capturedLabels]);
          if (rule && definition.rules.length < FORM_LIMITS.rules) {
            definition.rules.push(rule);
            try {
              if (!formLogicOrder(definition)) throw new Error('Cycle');
              parseFormDraft({ ...draft, definition: { elements: definition.elements, rules: [rule] } }, columns);
              counts.rulesConverted++;
            } catch { definition.rules.pop(); counts.rulesUnconvertible++; }
          } else counts.rulesUnconvertible++;
        }
        counts.rulesUnconvertible += Math.max(0, clauses - starts.length);
      }
    }
    const settings = asObject(source.settings);
    const controls = list(settings?.inputs).map(asObject);
    const input = (name: string) => controls.find((x) => x?.name === name);
    if (input('accessLevelAnyLoggedInUser')?.checked === true) draft.settings.access = 'internal';
    if (input('enableCaptcha')?.checked === true) draft.settings.captcha = true;
    if (input('emailConfirmation')?.checked === true) draft.settings.submitterCopy = true;
    const confirmation = text(input('message_tarea')?.value ?? input('reload_tarea')?.value);
    if (confirmation) draft.settings.confirmation = confirmation;
    if (input('select-confirmation')?.value === 'RELOAD') counts.settingsUnconvertible++;
    if (input('emailConfirmation')?.checked === true && text(input('emailConfirmationMessage')?.value)) counts.settingsUnconvertible++;
    const redirect = text(input('redirect_tarea')?.value);
    if (redirect) draft.settings.redirectUrl = redirect;
    try {
      if (!definition.elements.length) throw new Error('No mapped elements');
      forms.push({ key: text(source.form_id) || String(index), draft: parseFormDraft(draft, columns) });
      counts.formsConverted++;
      if (before < counts.fieldsUnconvertible + counts.rulesUnconvertible + counts.settingsUnconvertible) counts.formsWithGaps++;
    } catch { counts.formsUnconvertible++; }
  }
  counts.formsUnconvertible += listings.filter((_, i) => !seen.has(i)).length;
  return { forms, counts };
}
