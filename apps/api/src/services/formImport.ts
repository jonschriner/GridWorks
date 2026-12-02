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

const aliasKey = (label: string) => labelKey(label).replace(/[^\p{L}\p{N}]+/gu, '');
const commaKey = (label: string) => labelKey(label).replace(/\s*,\s*/g, ',');
const CHROME = new Set(['no logic icon', 'empty logic icon', 'add logic', 'learn more', 'expand kebab menu', 'edit rule', 'delete rule', 'add']);

type Failure = 'capture_missing_parts' | 'malformed_clause' | 'unsupported_operator' | 'unsupported_action' |
  'source_not_captured' | 'source_ambiguous' | 'source_unmapped' | 'source_not_input' | 'invalid_operand' | 'contact_identity_not_captured' |
  'target_not_captured' | 'target_layout_identity_missing' | 'target_layout_ambiguous' | 'target_label_ambiguous' |
  'target_unmapped' | 'target_list_ambiguous' | 'cycle' | 'rule_limit';
type CountsByReason = Partial<Record<Failure, number>>;
type CapturedField = { id: string; label: string; element?: FormElement; layout?: 'Heading' | 'Divider' | 'File Upload' };
type RawCondition = { label: string; operator: FormOperator; operand?: string };
type ParsedClause = { conditions: RawCondition[]; match: 'all' | 'any'; action: 'show' | 'hide'; targets: string };

// A comma can separate targets or be part of a label. Keep up to two complete partitions to detect ambiguity.
function splitKnown(value: string, candidates: Iterable<string>): string[][] {
  const tokens = commaKey(value).split(',');
  if (tokens.length > FORM_LIMITS.elements) return [];
  const known = new Set(candidates);
  const paths = new Map<number, string[][]>([[tokens.length, [[]]]]);
  for (let i = tokens.length - 1; i >= 0; i--) {
    const found: string[][] = [];
    for (let j = i + 1; j <= tokens.length && found.length < 2; j++) {
      const token = tokens.slice(i, j).join(',');
      if (!known.has(token)) continue;
      for (const tail of paths.get(j) ?? []) {
        found.push([token, ...tail]);
        if (found.length === 2) break;
      }
    }
    paths.set(i, found);
  }
  return paths.get(0) ?? [];
}

function operand(field: FormInput, operator: FormOperator, raw: string): FormValue | undefined {
  if (!raw) return undefined;
  if (operator === 'contains') return field.kind === 'text' || field.kind === 'textarea' ? raw : undefined;
  const many = operator.endsWith('-of');
  const arrayField = field.kind === 'multi-select' || field.kind === 'multi-contact';
  if (field.options) {
    const byKey = new Map<string, string[]>();
    for (const choice of field.options) {
      const key = commaKey(choice);
      byKey.set(key, [...(byKey.get(key) ?? []), choice]);
    }
    if (!many && !arrayField) {
      if (field.options.includes(raw)) return raw;
      const candidates = byKey.get(commaKey(raw));
      return candidates?.length === 1 ? candidates[0] : undefined;
    }
    const partitions = splitKnown(raw, byKey.keys());
    if (partitions.length !== 1) return undefined;
    const values = partitions[0].map((key) => {
      const options = byKey.get(key) ?? [];
      return options.length === 1 ? options[0] : undefined;
    });
    return values.every((v): v is string => v !== undefined) ? [...new Set(values)] : undefined;
  }
  if (many || arrayField) return [...new Set(raw.split(/,\s*/))];
  if (field.kind === 'number' || field.kind === 'percent') {
    if (!/^[+-]?(?:\d+(?:\.\d*)?|\.\d+)%?$/.test(raw)) return undefined;
    const n = Number(raw.replace(/%$/, '')) / (raw.endsWith('%') ? 100 : 1);
    return Number.isFinite(n) ? n : undefined;
  }
  if (field.kind === 'checkbox') return /^(true|checked|yes)$/i.test(raw) ? true : /^(false|unchecked|no)$/i.test(raw) ? false : undefined;
  return raw;
}

function parseRules(parts: string[]): (ParsedClause | Failure)[] {
  const results: (ParsedClause | Failure)[] = [];
  const token = (i: number) => labelKey(parts[i] ?? '');
  const skipChrome = (i: number) => {
    while (CHROME.has(token(i))) i++;
    return i;
  };
  for (let i = 0; i < parts.length;) {
    if (token(i++) !== 'when') continue;
    const conditions: RawCondition[] = [];
    let join: 'and' | 'or' | undefined;
    let failure: Failure | undefined;
    while (true) {
      const label = parts[i++];
      i = skipChrome(i);
      const operator = OPS.get(token(i++));
      if (!label || !operator) { failure = label && parts[i - 1] ? 'unsupported_operator' : 'malformed_clause'; break; }
      const takesValue = operator !== 'is-blank' && operator !== 'is-not-blank';
      const value = takesValue ? parts[i++] : undefined;
      if (takesValue && !value) { failure = 'malformed_clause'; break; }
      conditions.push({ label, operator, operand: value });
      i = skipChrome(i);
      const next = token(i);
      if (next === 'then') { i++; break; }
      if ((next !== 'and' && next !== 'or') || (join && join !== next)) { failure = 'malformed_clause'; break; }
      join = next;
      i++;
    }
    if (failure) { results.push(failure); continue; }
    i = skipChrome(i);
    const action = token(i++);
    if (action !== 'show' && action !== 'hide') { results.push('unsupported_action'); continue; }
    const targets = parts[i++];
    if (!targets) { results.push('malformed_clause'); continue; }
    results.push({ conditions, match: join === 'or' ? 'any' : 'all', action, targets });
  }
  return results;
}

function convertRule(raw: ParsedClause, fields: CapturedField[]): FormRule | Failure {
  const conditions: FormCondition[] = [];
  for (const c of raw.conditions) {
    const candidates = fields.filter((f) => labelKey(f.label) === labelKey(c.label));
    if (!candidates.length) return 'source_not_captured';
    if (candidates.length > 1) return 'source_ambiguous';
    const field = candidates[0].element;
    if (!field) return 'source_unmapped';
    if (!isFormInput(field)) return 'source_not_input';
    const value = c.operand === undefined ? undefined : operand(field, c.operator, c.operand);
    if (c.operand !== undefined && value === undefined) return 'invalid_operand';
    if (value !== undefined) {
      const many = c.operator.endsWith('-of');
      const valid = many ? Array.isArray(value) && value.length <= FORM_LIMITS.selections && value.every((v) => v.trim() &&
        validFormValue(field, field.kind === 'multi-select' || field.kind === 'multi-contact' ? [v] : v)) : validFormValue(field, value);
      if (!valid) return field.kind === 'contact' || field.kind === 'multi-contact' ? 'contact_identity_not_captured' : 'invalid_operand';
    }
    conditions.push({ fieldId: field.id, operator: c.operator, value });
  }
  const aliases = new Map<string, Map<string, CapturedField>>();
  function register(label: string, f: CapturedField) {
    if (!label) return;
    const key = commaKey(label);
    const group = aliases.get(key) ?? new Map();
    group.set(f.id, f);
    aliases.set(key, group);
  }
  for (const f of fields) {
    register(f.label, f);
    if (f.layout) register(f.layout, f);
  }
  const targetLists = splitKnown(raw.targets, aliases.keys());
  if (targetLists.length > 1) return 'target_list_ambiguous';
  if (!targetLists.length) return /(?:^|,)\s*(?:divider|heading)(?:-|\s)/i.test(raw.targets) ? 'target_layout_identity_missing' : 'target_not_captured';
  const targets = new Set<string>();
  for (const label of targetLists[0]) {
    const group = aliases.get(label)!;
    if (group.size > 1) return [...group.values()].every((f) => f.layout) ? 'target_layout_ambiguous' : 'target_label_ambiguous';
    const field = group.values().next().value?.element;
    if (!field) return 'target_unmapped';
    targets.add(field.id);
  }
  return { match: raw.match, conditions, action: raw.action, targets: [...targets].sort() };
}

export function convertCapturedForms(payload: unknown, columns: Column[]) {
  const data = asObject(payload);
  const counts = emptyCounts();
  const forms: { key: string; draft: FormDraft }[] = [];
  const ruleFailures: CountsByReason = {};
  let duplicateRuleCaptures = 0;
  const failRule = (reason: Failure) => {
    ruleFailures[reason] = (ruleFailures[reason] ?? 0) + 1;
    counts.rulesUnconvertible++;
  };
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
    const fields: CapturedField[] = [];
    const mapped = new Set<string>();
    const reservedLabels = new Set(source.fields.map((f) => labelKey(text(asObject(f)?.label))));
    const before = counts.fieldsUnconvertible + counts.rulesUnconvertible + counts.settingsUnconvertible;
    for (const [fieldIndex, rawField] of source.fields.entries()) {
      const f = asObject(rawField);
      const kinds = typeof f?.kind === 'string' ? [f.kind] : strings(f?.kind);
      const heading = text(f?.heading);
      const label = text(f?.label) || heading;
      const logicLabel = text(f?.logic_label ?? f?.logicLabel) || label;
      const columnLabel = text(f?.column_label ?? f?.columnLabel) || text(f?.label);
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
        const exact = columns.filter((c) => labelKey(c.name) === labelKey(columnLabel));
        const alias = aliasKey(columnLabel);
        const matching = exact.length || !alias ? exact : columns.filter((c) => !reservedLabels.has(labelKey(c.name)) && aliasKey(c.name) === alias);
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
      if (!element || definition.elements.length >= FORM_LIMITS.elements) {
        counts.fieldsUnconvertible++;
        element = undefined;
      } else { counts.fieldsConverted++; definition.elements.push(element); }
      const layout = f?.is_divider === true ? 'Divider' : heading || kinds.includes('heading_title') || kinds.includes('heading_description') ? 'Heading' :
        element?.kind === 'file' ? 'File Upload' : undefined;
      fields.push({ id, label: logicLabel, element, layout });
    }
    const seenCaptures = new Set<string>();
    const seenRules = new Set<string>();
    for (const rawField of source.fields) {
      const f = asObject(rawField);
      if (f?.has_logic === true && !Array.isArray(f.logic_rules)) failRule('capture_missing_parts');
      for (const record of list(f?.logic_rules)) {
        const parts = strings(asObject(record)?.parts).map(text).filter(Boolean);
        // Unlike the concatenated display text, parts retain operand and target boundaries.
        const clauses = parseRules(parts);
        if (!clauses.length) { failRule('capture_missing_parts'); continue; }
        for (const clause of clauses) {
          if (typeof clause === 'string') { failRule(clause); continue; }
          const capturedKey = JSON.stringify([clause.match, clause.conditions.map((c) => [labelKey(c.label), c.operator, c.operand]), clause.action, commaKey(clause.targets)]);
          if (seenCaptures.has(capturedKey)) { duplicateRuleCaptures++; continue; }
          seenCaptures.add(capturedKey);
          const rule = convertRule(clause, fields);
          if (typeof rule === 'string') { failRule(rule); continue; }
          const ruleKey = JSON.stringify([rule.match, rule.conditions.map((c) => JSON.stringify([c.fieldId, c.operator, Array.isArray(c.value) ? [...c.value].sort() : c.value])).sort(), rule.action, rule.targets]);
          if (seenRules.has(ruleKey)) { duplicateRuleCaptures++; continue; }
          seenRules.add(ruleKey);
          if (definition.rules.length >= FORM_LIMITS.rules || rule.conditions.length > FORM_LIMITS.conditions) { failRule('rule_limit'); continue; }
          definition.rules.push(rule);
          if (!formLogicOrder(definition)) { definition.rules.pop(); failRule('cycle'); continue; }
          counts.rulesConverted++;
        }
      }
    }
    const settings = asObject(source.settings);
    const controls = list(settings?.inputs).map(asObject);
    const input = (name: string) => controls.find((x) => x?.name === name);
    if (input('accessLevelAnyLoggedInUser')?.checked === true) draft.settings.access = 'internal';
    if (input('enableCaptcha')?.checked === true) draft.settings.captcha = true;
    if (input('emailConfirmation')?.checked === true) draft.settings.submitterCopy = true;
    const mode = input('select-confirmation')?.value;
    const confirmation = text(input(mode === 'RELOAD' ? 'reload_tarea' : 'message_tarea')?.value);
    const copyMessage = draft.settings.submitterCopy ? text(input('emailConfirmationMessage')?.value) : '';
    const validText = (message: string) => message.length <= FORM_LIMITS.text && !message.includes('\0');
    if (confirmation && validText(confirmation)) draft.settings.confirmation = confirmation;
    else if (confirmation) counts.settingsUnconvertible++;
    if (copyMessage && validText(copyMessage)) draft.settings.submitterCopyMessage = copyMessage;
    else if (copyMessage) counts.settingsUnconvertible++;
    if (mode === 'RELOAD') draft.settings.reloadAfterSubmit = true;
    else if (mode === 'REDIRECT') {
      try {
        const redirect = text(input('redirect_tarea')?.value);
        const url = new URL(redirect);
        if (redirect.length > 2000 || url.protocol !== 'https:' || url.username || url.password) throw new Error('Invalid redirect');
        draft.settings.redirectUrl = redirect;
      } catch { counts.settingsUnconvertible++; }
    } else if (mode !== undefined && mode !== 'MESSAGE') counts.settingsUnconvertible++;
    try {
      if (!definition.elements.length) throw new Error('No mapped elements');
      forms.push({ key: text(source.form_id) || String(index), draft: parseFormDraft(draft, columns) });
      counts.formsConverted++;
      if (before < counts.fieldsUnconvertible + counts.rulesUnconvertible + counts.settingsUnconvertible) counts.formsWithGaps++;
    } catch { counts.formsUnconvertible++; }
  }
  counts.formsUnconvertible += listings.filter((_, i) => !seen.has(i)).length;
  return { forms, counts, ruleFailures, duplicateRuleCaptures };
}
