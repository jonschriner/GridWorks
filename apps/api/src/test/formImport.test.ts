import assert from 'node:assert/strict';
import { test } from 'node:test';
import type { Column } from '@gridworks/shared';
import { convertCapturedForms } from '../services/formImport.js';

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
