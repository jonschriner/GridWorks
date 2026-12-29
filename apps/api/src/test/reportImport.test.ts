import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Column } from '@gridworks/shared';
import { toJson } from '../db/index.js';
import { uuid5 } from '../services/cfImport.js';
import { convertSmartsheetReport, importReports } from '../services/reportImport.js';
import { setup, type TestEnv } from './helpers.js';

const column = (id: string, name: string, type: Column['type'], choices?: string[]): Column => ({
  id, name, type, options: choices ? { choices } : {}, sheetId: 'sheet', position: 0, width: 150, formula: null, isPrimary: false,
});

const sourceReport = (sourceId = '900') => ({
  id: 1234,
  name: 'Open items',
  totalRowCount: 1,
  columns: [
    { virtualId: 10, title: 'Name', type: 'TEXT_NUMBER', width: 200, hidden: true },
    { virtualId: 11, title: 'State', type: 'PICKLIST', width: 120 },
  ],
  rows: [{
    id: 456,
    sheetId: Number(sourceId),
    cells: [
      { columnId: 20, virtualColumnId: 10, value: 'Alpha' },
      { columnId: 21, virtualColumnId: 11, value: 'Open' },
    ],
  }],
});

describe('Smartsheet report import', () => {
  it('creates a review draft from exported rows and reports uncaptured criteria', () => {
    const sourceId = '900';
    const result = convertSmartsheetReport(sourceReport(sourceId), [{
      sourceId,
      id: uuid5(`sheet:${sourceId}`),
      workspaceId: 'workspace',
      name: 'Tracker',
      columns: [
        column(uuid5(`column:${sourceId}:20`), 'Primary item', 'text'),
        column(uuid5(`column:${sourceId}:21`), 'Status', 'dropdown', ['Open', 'Closed']),
      ],
    }]);
    assert.deepEqual(result.failures, []);
    assert.equal(result.report?.name, '[IMPORT REVIEW] Open items');
    assert.equal(result.report?.definition.sources[0].id, uuid5(`sheet:${sourceId}`));
    assert.equal(result.report?.definition.columns[0].name, 'Name');
    assert.deepEqual(result.report?.definition.columns[0].aliases, ['Primary item']);
    assert.equal(result.report?.definition.filter, null);
    assert.deepEqual(result.report?.gaps.map((g) => g.code), [
      'criteria-not-captured', 'inferred-source-sheets', 'hidden-columns', 'inferred-column-aliases',
    ]);
  });

  it('does not invent a report when the source sheet was not imported', () => {
    const result = convertSmartsheetReport(sourceReport(), []);
    assert.equal(result.report, undefined);
    assert.deepEqual(result.failures.map((f) => f.code), ['source-sheet-not-imported']);
  });

  it('applies normalized UI-captured criteria and removes the uncaptured warning', () => {
    const sourceId = '900';
    const payload = {
      ...sourceReport(sourceId),
      ui_capture: {
        definition: {
          sourceSheetIds: [sourceId],
          filter: { match: 'all', conditions: [{ column: 'State', operator: 'is', value: 'Open' }] },
          sort: [{ column: 'Name', direction: 'asc' }],
          group: [{ column: 'State', direction: 'asc' }],
          summaries: { State: 'Count' },
        },
      },
    };
    const result = convertSmartsheetReport(payload, [{
      sourceId, id: uuid5(`sheet:${sourceId}`), workspaceId: 'workspace', name: 'Tracker',
      columns: [
        column(uuid5(`column:${sourceId}:20`), 'Name', 'text'),
        column(uuid5(`column:${sourceId}:21`), 'State', 'dropdown', ['Open', 'Closed']),
      ],
    }]);
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.report?.definition.filter, {
      match: 'all', conditions: [{ columnId: 'column-1', operator: 'is', value: 'Open' }], showParents: false,
    });
    assert.deepEqual(result.report?.definition.sort, [{ columnId: 'column-0', direction: 'asc' }]);
    assert.deepEqual(result.report?.definition.group, [{ columnId: 'column-1', direction: 'asc' }]);
    assert.deepEqual(result.report?.definition.summaries, { 'column-1': 'count' });
    assert(result.report?.gaps.some((gap) => gap.code === 'criteria-captured'));
    assert(!result.report?.gaps.some((gap) => gap.code === 'criteria-not-captured'));
  });

  it('prefers the API definition, keeping nested logic and using the reported scope', () => {
    const sourceId = '900';
    const result = convertSmartsheetReport({
      ...sourceReport(sourceId),
      ui_capture: { definition: { sort: [{ column: 'State', direction: 'asc' }] } },
      api_definition: {
        scope: [{ assetType: 'sheet', assetId: Number(sourceId) }],
        definition: {
          filters: {
            operator: 'OR',
            criteria: [{ column: { primary: true, type: 'TEXT_NUMBER' }, operator: 'CONTAINS', values: ['Al'] }],
            nestedCriteria: [{
              operator: 'AND',
              criteria: [
                { column: { title: 'State', type: 'PICKLIST' }, operator: 'IS_ONE_OF', values: ['Open', null] },
                { column: { title: 'Due', type: 'DATE' }, operator: 'LESS_THAN_OR_EQUAL', values: [{ objectType: 'DATE', value: '2025-01-31' }] },
              ],
            }],
          },
          sortingCriteria: [{ column: { title: 'Name', type: 'TEXT_NUMBER' }, sortingDirection: 'DESCENDING' }],
          summarizingCriteria: [{ column: { title: 'State', type: 'PICKLIST' }, aggregationType: 'COUNT' }],
        },
      },
    }, [{
      sourceId, id: uuid5(`sheet:${sourceId}`), workspaceId: 'workspace', name: 'Tracker',
      columns: [
        { ...column(uuid5(`column:${sourceId}:20`), 'Name', 'text'), isPrimary: true },
        column(uuid5(`column:${sourceId}:21`), 'State', 'dropdown', ['Open', 'Closed']),
        column(uuid5(`column:${sourceId}:22`), 'Due', 'date'),
      ],
    }]);
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.report?.definition.filter, {
      match: 'any',
      showParents: false,
      conditions: [
        { columnId: 'column-0', operator: 'contains', value: 'Al' },
        { match: 'all', conditions: [
          { match: 'any', conditions: [{ columnId: 'column-1', operator: 'is', value: 'Open' }, { columnId: 'column-1', operator: 'isBlank' }] },
          { match: 'any', conditions: [{ columnId: 'column-2', operator: 'before', value: '2025-01-31' }, { columnId: 'column-2', operator: 'is', value: '2025-01-31' }] },
        ] },
      ],
    });
    assert.deepEqual(result.report?.definition.sort, [{ columnId: 'column-0', direction: 'desc' }]);
    assert.deepEqual(result.report?.definition.summaries, { 'column-1': 'count' });
    assert.ok(!result.report?.gaps.some((g) => g.code === 'inferred-source-sheets'));
  });

  it('filters a formula-driven contact column by current user, and reads "is a date" as not blank', () => {
    const sourceId = '900';
    const result = convertSmartsheetReport({
      ...sourceReport(sourceId),
      api_definition: { definition: { filters: { operator: 'AND', criteria: [
        { column: { title: 'PM', type: 'CONTACT_LIST' }, operator: 'HAS_ANY_OF', values: [{ objectType: 'CURRENT_USER' }] },
        { column: { title: 'Signed', type: 'DATE' }, operator: 'IS_DATE', values: [] },
        { column: { title: 'Signed', type: 'DATE' }, operator: 'NOT_PAST', values: [] },
      ] } } },
    }, [{
      sourceId, id: uuid5(`sheet:${sourceId}`), workspaceId: 'workspace', name: 'Tracker',
      columns: [
        column(uuid5(`column:${sourceId}:20`), 'Name', 'text'), column(uuid5(`column:${sourceId}:21`), 'State', 'dropdown', ['Open']),
        column(uuid5(`column:${sourceId}:22`), 'PM', 'formula'), column(uuid5(`column:${sourceId}:23`), 'Signed', 'date'),
      ],
    }]);
    assert.deepEqual(result.failures, []);
    assert.equal(result.report?.definition.columns[2].type, 'contact');
    assert.deepEqual(result.report?.definition.filter?.conditions, [
      { columnId: 'column-2', operator: 'isMe' }, { columnId: 'column-3', operator: 'isNotBlank' },
      { match: 'any', conditions: ['isBlank', 'today', 'future'].map((operator) => ({ columnId: 'column-3', operator })) },
    ]);
  });

  it('fails an API definition that GridWorks cannot express', () => {
    const sourceId = '900';
    const result = convertSmartsheetReport({
      ...sourceReport(sourceId),
      api_definition: { definition: { filters: { operator: 'AND', criteria: [{ column: { title: 'Name' }, operator: 'IS_NUMBER' }] } } },
    }, [{
      sourceId, id: uuid5(`sheet:${sourceId}`), workspaceId: 'workspace', name: 'Tracker',
      columns: [column(uuid5(`column:${sourceId}:20`), 'Name', 'text'), column(uuid5(`column:${sourceId}:21`), 'State', 'dropdown', ['Open'])],
    }]);
    assert.deepEqual(result.failures.map((f) => f.code), ['criteria-invalid']);
  });

  it('keeps a column no source sheet has, and adds columns used only by criteria', () => {
    const sourceId = '900';
    const base = sourceReport(sourceId);
    const payload = {
      ...base,
      columns: [...base.columns, { virtualId: 12, title: 'Sign-off', type: 'DATE', width: 100 }],
      rows: [{ ...base.rows[0], cells: [...base.rows[0].cells, { virtualColumnId: 12 }] }],
      ui_capture: { definition: { filter: { conditions: [{ column: 'Phase', operator: 'is', value: 'Design' }] } } },
    };
    const result = convertSmartsheetReport(payload, [{
      sourceId, id: uuid5(`sheet:${sourceId}`), workspaceId: 'workspace', name: 'Tracker',
      columns: [
        column(uuid5(`column:${sourceId}:20`), 'Name', 'text'),
        column(uuid5(`column:${sourceId}:21`), 'State', 'dropdown', ['Open']),
        column(uuid5(`column:${sourceId}:22`), 'Phase', 'dropdown', ['Design']),
      ],
    }]);
    assert.deepEqual(result.failures, []);
    assert.deepEqual(result.report?.definition.columns.map((c) => c.name), ['Name', 'State', 'Sign-off', 'Phase']);
    assert.deepEqual(result.report?.definition.filter?.conditions, [{ columnId: 'column-3', operator: 'is', value: 'Design' }]);
    assert.deepEqual(result.report?.gaps.filter((g) => g.count === 1).map((g) => g.code),
      ['inferred-source-sheets', 'columns-not-on-sources', 'added-criteria-columns', 'hidden-columns']);
  });

  it('still fails when a source column that should exist is missing', () => {
    const sourceId = '900';
    const result = convertSmartsheetReport(sourceReport(sourceId), [{
      sourceId, id: uuid5(`sheet:${sourceId}`), workspaceId: 'workspace', name: 'Tracker',
      columns: [column(uuid5(`column:${sourceId}:20`), 'Name', 'text')],
    }]);
    assert.equal(result.report, undefined);
    assert(result.failures.every((f) => f.code === 'column-not-mapped'));
  });

  it('reads a picked "Blank" value as is-blank within the same any-of group', () => {
    const sourceId = '900';
    const payload = {
      ...sourceReport(sourceId),
      ui_capture: { definition: { filter: { conditions: [
        { column: 'State', operator: 'is', value: 'Blank' },
        { column: 'State', operator: 'is', value: 'Open' },
      ] } } },
    };
    const result = convertSmartsheetReport(payload, [{
      sourceId, id: uuid5(`sheet:${sourceId}`), workspaceId: 'workspace', name: 'Tracker',
      columns: [
        column(uuid5(`column:${sourceId}:20`), 'Name', 'text'),
        column(uuid5(`column:${sourceId}:21`), 'State', 'dropdown', ['Open']),
      ],
    }]);
    assert.deepEqual(result.report?.definition.filter?.conditions, [{
      match: 'any', conditions: [
        { columnId: 'column-1', operator: 'isBlank' },
        { columnId: 'column-1', operator: 'is', value: 'Open' },
      ],
    }]);
  });

  it('converts simple and compound multi-value filters to nested groups', () => {
    const sourceId = '900';
    const sheets = [{
      sourceId, id: uuid5(`sheet:${sourceId}`), workspaceId: 'workspace', name: 'Tracker',
      columns: [
        column(uuid5(`column:${sourceId}:20`), 'Name', 'text'),
        column(uuid5(`column:${sourceId}:21`), 'State', 'dropdown', ['Open', 'Closed', 'Hold']),
      ],
    }];
    const simple = {
      ...sourceReport(sourceId),
      ui_capture: { definition: { filter: { conditions: [
        { column: 'State', operator: 'is', value: 'Open' },
        { column: 'State', operator: 'is', value: 'Hold' },
      ] } } },
    };
    const converted = convertSmartsheetReport(simple, sheets);
    assert.deepEqual(converted.report?.definition.filter?.conditions, [{
      match: 'any', conditions: [
        { columnId: 'column-1', operator: 'is', value: 'Open' },
        { columnId: 'column-1', operator: 'is', value: 'Hold' },
      ],
    }]);
    const compound = {
      ...sourceReport(sourceId),
      ui_capture: { definition: { filter: { conditions: [
        { column: 'State', operator: 'is', value: 'Open' },
        { column: 'State', operator: 'is', value: 'Hold' },
        { column: 'Name', operator: 'is not blank' },
      ] } } },
    };
    const grouped = convertSmartsheetReport(compound, sheets);
    assert.equal(grouped.report?.definition.filter?.match, 'all');
    assert.deepEqual(grouped.report?.definition.filter?.conditions, [
      { columnId: 'column-0', operator: 'isNotBlank' },
      { match: 'any', conditions: [
        { columnId: 'column-1', operator: 'is', value: 'Open' },
        { columnId: 'column-1', operator: 'is', value: 'Hold' },
      ] },
    ]);
  });
});

describe('Smartsheet report importer', () => {
  let env: TestEnv;
  before(async () => { env = await setup(); });
  after(() => env.close());

  it('inserts a deterministic draft report and remains idempotent', async () => {
    const sourceId = '9001';
    const sheetId = uuid5(`sheet:${sourceId}`);
    await env.ctx.db.query(
      'INSERT INTO sheets (id, workspace_id, name, settings, created_by) VALUES ($1,$2,$3,$4::jsonb,$5)',
      [sheetId, env.workspaceId, 'Imported tracker', '{}', 'jon.developer@hdrinc.com'],
    );
    await env.ctx.db.query(
      'INSERT INTO sheet_columns (id,sheet_id,name,type,options,formula,position,width,is_primary) VALUES ($1,$2,$3,$4,$5::jsonb,$6,$7,$8,$9),($10,$11,$12,$13,$14::jsonb,$15,$16,$17,$18)',
      [
        uuid5(`column:${sourceId}:20`), sheetId, 'Primary item', 'text', '{}', null, 1024, 200, true,
        uuid5(`column:${sourceId}:21`), sheetId, 'Status', 'dropdown', '{"choices":["Open","Closed"]}', null, 2048, 120, false,
      ],
    );
    await env.ctx.db.query(
      'INSERT INTO import_artifacts (id,kind,source_id,workspace_id,sheet_id,name,payload) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)',
      ['report-9001', 'report', '1234', env.workspaceId, null, 'Open items', toJson(sourceReport(sourceId))],
    );

    const first = await importReports(env.ctx.db);
    const second = await importReports(env.ctx.db);
    assert.equal(first.converted, 1);
    assert.equal(first.inserted, 1);
    assert.equal(second.converted, 1);
    assert.equal(second.inserted, 1);
    const reports = await env.ctx.db.query<{ id: string; name: string }>(
      'SELECT id, name FROM reports WHERE id = $1',
      [uuid5('report:1234')],
    );
    assert.deepEqual(reports, [{ id: uuid5('report:1234'), name: '[IMPORT REVIEW] Open items' }]);
  });
});
