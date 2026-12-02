import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Column } from '@gridworks/shared';
import { convertCapturedForms, importerColumnId } from '../services/formImport.js';

const column = (id: string, name: string, type: Column['type'], choices?: string[]): Column =>
  ({ id, name, type, options: { choices }, sheetId: 'sheet', position: 0, width: 100, formula: null, isPrimary: false });

test('converts an inactive draft and reports unmatched fields and rule clauses', () => {
  const captured = {
    forms: [{ name: 'Suggestions', status: 'Active' }, { name: 'No definition' }],
    definitions: [{ index: 0, fields: [
      { label: 'Name', kind: ['modern-text-input'], required: true, has_logic: true,
        logic_rules: [{ parts: ['Logic', 'When', 'Name', 'is not blank', 'then', 'show', 'Topic, Guide', 'Edit', 'When', 'Name', 'is', 'Unknown', 'then', 'show', 'Not mapped', 'Add'] }] },
      { label: 'Topic', kind: ['single-select'], options: ['General'] },
      { heading: 'Guide', description: 'Instructions', kind: ['heading_title'] },
      { label: 'Not mapped', kind: ['modern-text-input'] },
      { is_divider: true },
    ], settings: { inputs: [{ name: 'accessLevelAnyLoggedInUser', checked: true }, { name: 'message_tarea', value: 'Done' }] } }],
  };
  const { forms, counts } = convertCapturedForms(captured, [column('name', 'Name', 'text'), column('topic', 'Topic', 'dropdown', ['General'])]);
  assert.deepEqual(counts, { formsConverted: 1, formsWithGaps: 1, formsUnconvertible: 1, fieldsConverted: 4, fieldsUnconvertible: 1, rulesConverted: 1, rulesUnconvertible: 1, settingsUnconvertible: 0 });
  const [{ draft }] = forms;
  assert.equal(draft.active, false);
  assert.equal(draft.settings.access, 'internal');
  assert.equal(draft.settings.confirmation, 'Done');
  assert.deepEqual(draft.definition.rules[0].targets, ['field-1', 'field-2']);
});

test('skips ambiguous column mappings and handles missing artifacts', () => {
  const result = convertCapturedForms({ forms: [{ name: 'Review' }], definitions: [{ fields: [{ label: 'Code', kind: ['test1'] }] }] }, [column('a', 'Code', 'text'), column('b', '  code', 'text')]);
  assert.equal(result.counts.formsUnconvertible, 1);
  assert.equal(result.counts.fieldsUnconvertible, 1);
  assert.deepEqual(convertCapturedForms(null, []).forms, []);
});

const capture = (fields: object[], inputs: object[] = []) => ({ definitions: [{ name: 'Example form', fields, settings: { inputs } }] });

test('reads noisy parts, not concatenated text, and keeps literal words in value and target slots', () => {
  const parts = ['No Logic Icon', 'Empty Logic Icon', 'Add Logic', 'Learn more',
    'When', 'Name', 'is', 'Add', 'then', 'show', 'Divider, File Upload, City, Region',
    'Expand Kebab Menu', 'Expand Kebab Menu', 'Edit Rule', 'Delete Rule',
    'When', 'Name', 'is', 'When', 'then', 'hide', 'Add', 'Add'];
  const result = convertCapturedForms(capture([
    { label: 'Name', logic_rules: [{ parts, text: parts.join('') }] },
    { is_divider: true, has_logic: true, logic_rules: [] },
    { kind: ['browse-button'] }, { label: 'City,Region' }, { label: 'Add' },
    { label: 'Copy', logic_rules: [{ parts: [...parts] }] },
  ]), [column('n', 'Name', 'text'), column('c', 'City,Region', 'text'), column('a', 'Add', 'text'), column('copy', 'Copy', 'text')]);
  assert.deepEqual(result.ruleFailures, {});
  assert.equal(result.duplicateRuleCaptures, 2);
  const [show, hide] = result.forms[0].draft.definition.rules;
  assert.deepEqual(show.targets, ['field-1', 'field-2', 'field-3']);
  assert.equal(show.conditions[0].value, 'Add');
  assert.equal(hide.action, 'hide');
  assert.equal(hide.conditions[0].value, 'When');
  assert.deepEqual(hide.targets, ['field-4']);
});

test('handles observed membership operators, named layout aliases, and a unique punctuation-only column variant', () => {
  const result = convertCapturedForms(capture([
    { label: 'Pick One', kind: ['single-select'], logic_rules: [{ parts: ['When', 'Pick One', 'is any of', 'New York, NY, Chicago', 'then', 'show', 'Divider-Exact'] }] },
    { label: 'Pick Many', kind: ['multi-select'], logic_rules: [{ parts: ['When', 'Pick Many', 'has any of', 'Coffee, Tea', 'then', 'show', 'Section A'] }] },
    { is_divider: true, logic_label: 'Divider-Exact' }, { is_divider: true, logic_label: 'Divider-Other' },
    { heading: 'Section A' },
  ]), [column('one', 'Pick-One', 'dropdown', ['New York, NY', 'Chicago']), column('many', 'Pick Many', 'dropdown', ['Coffee', 'Tea'])]);
  const rules = result.forms[0].draft.definition.rules;
  assert.deepEqual(rules.map((r) => [r.conditions[0].operator, r.conditions[0].value, r.targets]), [
    ['is-any-of', ['New York, NY', 'Chicago'], ['field-2']], ['has-any-of', ['Coffee', 'Tea'], ['field-4']],
  ]);
  assert.equal(result.counts.fieldsUnconvertible, 0);
});

test('counts ambiguous layout, missing identities and comma collisions without inventing targets', () => {
  const result = convertCapturedForms(capture([
    { label: 'Name', has_logic: true, logic_rules: [{ parts: ['When', 'Name', 'is not blank', 'then', 'show', 'Heading',
      'When', 'Name', 'is not blank', 'then', 'show', 'Divider-42',
      'When', 'Name', 'is not blank', 'then', 'show', 'A, B'] }] },
    { heading: 'Start' }, { heading: 'End' }, { is_divider: true },
    { label: 'A, B' }, { label: 'A' }, { label: 'B' },
    { label: 'Reviewer', logic_rules: [{ parts: ['When', 'Reviewer', 'is', 'Example Person', 'then', 'show', 'A'] }] },
    { label: 'Empty', has_logic: true, logic_rules: [] },
  ]), [column('n', 'Name', 'text'), column('a', 'A', 'text'), column('b', 'B', 'text'), column('ab', 'A, B', 'text'), column('r', 'Reviewer', 'contact')]);
  assert.deepEqual(result.ruleFailures, { target_layout_ambiguous: 1, target_layout_identity_missing: 1, target_list_ambiguous: 1, contact_identity_not_captured: 1 });
  assert.equal(result.counts.rulesUnconvertible, 4);
});

test('imports reload confirmation and the response-copy message without exposing or sending it', () => {
  const fields = [{ label: 'Name' }];
  const result = convertCapturedForms(capture(fields, [
    { name: 'select-confirmation', value: 'RELOAD' }, { name: 'message_tarea', value: 'Not selected' }, { name: 'reload_tarea', value: 'Enter another response.' },
    { name: 'emailConfirmation', checked: true }, { name: 'emailConfirmationMessage', value: 'Your copy is below.' },
  ]), [column('n', 'Name', 'text')]);
  const { settings } = result.forms[0].draft;
  assert.equal(settings.confirmation, 'Enter another response.');
  assert.equal(settings.reloadAfterSubmit, true);
  assert.equal(settings.submitterCopyMessage, 'Your copy is below.');
  assert.equal(result.counts.settingsUnconvertible, 0);
});

const ident = (uid: string, layoutId: string, extra: object = {}) => ({ uid, layout_id: layoutId, ...extra });
const structuredRule = (parts: string[], clause: object) => ({ parts, structured: [clause] });

test('prefers captured identities over labels and keeps ambiguity explicit', () => {
  const parts = (label: string, target: string) => ['When', label, 'is', 'Yes', 'then', 'show', target];
  const fields = [
    { label: 'Same', uid: 'f0', layout_id: 's0:field:1', column_id: 11, logic_rules: [structuredRule(parts('Same', 'HEADING'), {
      match: 'all', action: 'show', conditions: [{ label: 'Same', operator: 'is', operand: 'Yes', source: { identity: ident('f0', 's0:field:1') } }],
      targets: [{ label: 'HEADING', identity: ident('h1', 's0:heading:1') }] })] },
    { label: 'Same', uid: 'f1', layout_id: 's0:field:2', column_id: 12, logic_rules: [structuredRule(parts('Same', 'HEADING'), {
      match: 'all', action: 'show', conditions: [{ label: 'Same', operator: 'is', operand: 'Yes', source: { identity: ident('f1', 's0:field:2') } }],
      targets: [{ label: 'HEADING', candidates: [ident('h1', 's0:heading:1'), ident('h2', 's0:heading:2')] }] })] },
    { heading: 'HEADING', uid: 'h1', layout_id: 's0:heading:1' }, { heading: 'HEADING', uid: 'h2', layout_id: 's0:heading:2' },
  ];
  const options = { columnId: (id: string) => `col-${id}` };
  const result = convertCapturedForms(capture(fields), [column('col-11', 'First column', 'text'), column('col-12', 'Second column', 'text')], options);
  assert.deepEqual(result.ruleFailures, { target_layout_ambiguous: 1 });
  assert.equal(result.counts.rulesConverted, 1);
  const [rule] = result.forms[0].draft.definition.rules;
  assert.deepEqual([rule.conditions[0].fieldId, rule.targets], ['field-0', ['field-2']]);

  const legacy = convertCapturedForms(capture(fields.map(({ uid, layout_id, column_id, logic_rules, ...rest }) => ({ ...rest, logic_rules: (logic_rules ?? []).map((r) => ({ parts: r.parts })) }))),
    [column('a', 'Same', 'text')]);
  assert.equal(legacy.counts.rulesConverted, 0);
  assert.deepEqual([legacy.ruleFailures.source_ambiguous, legacy.duplicateRuleCaptures], [1, 1]);
});

test('treats candidates that resolve to one field as that field and falls back to labels without a usable structure', () => {
  const rule = (target: object, parts: string[]) => structuredRule(parts, { match: 'all', action: 'show',
    conditions: [{ label: 'Name', operator: 'is not blank', source: { identity: ident('n', 's0:field:1') } }], targets: [target] });
  const result = convertCapturedForms(capture([
    { label: 'Name', uid: 'n', layout_id: 's0:field:1', logic_rules: [
      rule({ label: 'Note', candidates: [ident('t', 's0:field:2'), ident('t', 's0:field:2')] }, ['When', 'Name', 'is not blank', 'then', 'show', 'Note']),
      { parts: ['When', 'Name', 'is not blank', 'then', 'hide', 'Note'], structured: [{ error: 'malformed_clause' }] },
      { parts: ['When', 'Name', 'is not blank', 'then', 'show', 'Divider-9'], structured: [{ match: 'all', action: 'show', conditions: [{ label: 'Name', operator: 'is not blank', source: { identity: ident('n', 's0:field:1') } }], targets: [], target_error: 'target_not_captured' }] },
    ] },
    { label: 'Note', uid: 't', layout_id: 's0:field:2' }, { is_divider: true, uid: 'd', layout_id: 's1:divider:1' },
  ]), [column('n', 'Name', 'text'), column('t', 'Note', 'text')]);
  assert.deepEqual(result.ruleFailures, { target_layout_identity_missing: 1 });
  assert.deepEqual(result.forms[0].draft.definition.rules.map((r) => [r.action, r.targets]), [['show', ['field-1']], ['hide', ['field-1']]]);
});

test('resolves contact names only when they identify exactly one person', () => {
  const rule = (name: string) => ({ parts: ['When', 'Reviewer', 'is', name, 'then', 'show', 'Notes'] });
  const emails: Record<string, string> = { 'Ada Example': 'ada@example.com' };
  const fields = [{ label: 'Reviewer', kind: ['single-contact-picker'], logic_rules: [rule('Ada Example'), rule('Ambiguous Person')] }, { label: 'Notes' }];
  const columns = [column('r', 'Reviewer', 'contact'), column('n', 'Notes', 'text')];
  const withNames = convertCapturedForms(capture(fields), columns, { contactEmail: (name) => emails[name] });
  assert.deepEqual(withNames.ruleFailures, { contact_identity_not_captured: 1 });
  assert.equal(withNames.forms[0].draft.definition.rules[0].conditions[0].value, 'ada@example.com');
  assert.deepEqual(convertCapturedForms(capture(fields), columns).ruleFailures, { contact_identity_not_captured: 2 });
});

test('derives the importer column id like gridworks_import.py', () => {
  assert.equal(importerColumnId('100', '200'), '5abe02ae-cb55-532d-b40b-6cae1ccaf86e');
});
