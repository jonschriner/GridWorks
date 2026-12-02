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
