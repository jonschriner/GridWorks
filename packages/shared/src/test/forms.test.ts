import assert from 'node:assert/strict';
import { test } from 'node:test';
import { formLogicOrder, validFormValue, visibleFormElements, type PublicFormDefinition } from '../forms.js';

const def: PublicFormDefinition = {
  elements: [{ id: 'name', kind: 'text', label: 'Name' }, { id: 'topic', kind: 'select', label: 'Topic', options: ['A', 'B'], defaultValue: 'A' },
    { id: 'description', kind: 'description', label: 'Description' }, { id: 'check', kind: 'checkbox', label: 'Checked' }],
  rules: [
    { match: 'all', conditions: [{ fieldId: 'name', operator: 'is-not-blank' }], action: 'show', targets: ['topic'] },
    { match: 'any', conditions: [{ fieldId: 'topic', operator: 'is-any-of', value: ['A'] }, { fieldId: 'check', operator: 'is', value: true }], action: 'show', targets: ['description'] },
    { match: 'all', conditions: [{ fieldId: 'name', operator: 'contains', value: 'stop' }, { fieldId: 'check', operator: 'is', value: true }], action: 'hide', targets: ['description'] },
  ],
};

test('visibility follows cascading defaults, AND/OR and hide precedence', () => {
  const visible = (values: Parameters<typeof visibleFormElements>[1]) => [...visibleFormElements(def, values)].sort();
  assert.deepEqual(visible({ name: ' ', topic: 'A' }), ['check', 'name']);
  assert.deepEqual(visible({ name: 'Go' }), ['check', 'description', 'name', 'topic']);
  assert.deepEqual(visible({ name: 'Go', topic: '' }), ['check', 'name', 'topic']);
  assert.deepEqual(visible({ check: true }), ['check', 'description', 'name']);
  assert.deepEqual(visible({ name: 'stop', check: true }), ['check', 'name', 'topic']);
});

test('a hidden source cannot trigger blank checks and cycles fail closed', () => {
  const hidden: PublicFormDefinition = { ...def, rules: [def.rules[0], { match: 'all', conditions: [{ fieldId: 'topic', operator: 'is-blank' }], action: 'show', targets: ['description'] }] };
  assert.equal(visibleFormElements(hidden, { topic: '' }).has('description'), false);
  assert.equal(visibleFormElements(hidden, { topic: '', name: 'Go' }).has('description'), true);
  const cyclic = { ...hidden, rules: [...hidden.rules, { match: 'all', conditions: [{ fieldId: 'description', operator: 'is-not-blank' }], action: 'show', targets: ['name'] }] } satisfies PublicFormDefinition;
  assert.equal(formLogicOrder(cyclic), null);
  assert.equal(visibleFormElements(cyclic, {}).size, 0);
});

test('multiselect membership and dates are typed and strict', () => {
  const field = { id: 'choices', kind: 'multi-select', label: 'Choices', options: ['A', 'B'] } as const;
  const input = { ...field, options: [...field.options] };
  for (const [value, valid] of [[['A', 'B'], true], [['A', 'A'], false], [['C'], false], ['A', false]] as const) assert.equal(validFormValue(input, value), valid);
  assert.equal(validFormValue({ id: 'd', label: 'Date', kind: 'date' }, '2024-02-29'), true);
  assert.equal(validFormValue({ id: 'd', label: 'Date', kind: 'date' }, '2025-02-29'), false);
  const multi: PublicFormDefinition = { elements: [input, def.elements[0]], rules: [{ match: 'all', conditions: [{ fieldId: 'choices', operator: 'has-all-of', value: ['A', 'B'] }], action: 'show', targets: ['name'] }] };
  assert.equal(visibleFormElements(multi, { choices: ['B', 'A'] }).has('name'), true);
  assert.equal(visibleFormElements(multi, { choices: ['A'] }).has('name'), false);
});
