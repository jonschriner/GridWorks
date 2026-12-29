import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { toJson } from '../db/index.js';
import { uuid5 } from '../services/cfImport.js';
import { convertSmartsheetDashboard, importDashboards } from '../services/dashboardImport.js';
import { setup, type TestEnv } from './helpers.js';

const dashboard = () => ({
  id: 1234,
  name: 'Project overview',
  columnCount: 6,
  widgets: [
    { id: 1, type: 'TITLE', contents: { type: 'RICHTEXT', htmlContent: '<p>Project <b>status</b></p>' }, xPosition: 0, yPosition: 0, width: 3, height: 2 },
    { id: 2, type: 'GRIDGANTT', contents: { type: 'GRIDGANTT', reportId: 900 }, xPosition: 3, yPosition: 0, width: 3, height: 4, title: 'Open items' },
    { id: 3, type: 'IMAGE', contents: { type: 'IMAGE', fileName: 'logo.png' }, xPosition: 0, yPosition: 2, width: 1, height: 1 },
    { id: 4, type: 'CHART', contents: { type: 'CHART', reportId: 900 }, xPosition: 1, yPosition: 2, width: 2, height: 3, title: 'By status' },
  ],
});

describe('Smartsheet dashboard conversion', () => {
  it('converts title and linked report widgets and reports lossy/unsupported widgets', () => {
    const reportId = uuid5('report:900');
    const result = convertSmartsheetDashboard(dashboard(), { sheets: new Set(), reports: new Set([reportId]) });
    assert.deepEqual(result.failures, []);
    assert.equal(result.dashboard?.name, '[IMPORT REVIEW] Project overview');
    assert.deepEqual(result.dashboard?.definition.widgets.map((w) => w.type), ['text', 'report', 'report']);
    assert.equal(result.dashboard?.definition.widgets[0].type === 'text' ? result.dashboard.definition.widgets[0].text : '', 'Project status');
    assert.deepEqual(result.dashboard?.gaps.map((g) => g.code), ['image-not-exported', 'chart-rendered-as-report']);
  });

  it('does not create dashboards with no convertible widgets', () => {
    const result = convertSmartsheetDashboard({ name: 'Broken', columnCount: 6, widgets: [
      { id: 1, type: 'CELLLINK', xPosition: 0, yPosition: 0, width: 2, height: 2 },
    ] }, { sheets: new Set(), reports: new Set() });
    assert.equal(result.dashboard, undefined);
    assert.deepEqual(result.failures.map((f) => f.code), ['invalid-definition']);
  });
});

describe('Smartsheet dashboard importer', () => {
  let env: TestEnv;
  before(async () => { env = await setup(); });
  after(() => env.close());

  it('inserts a deterministic draft dashboard and remains idempotent', async () => {
    const reportId = uuid5('report:900');
    await env.ctx.db.query(
      'INSERT INTO reports (id,workspace_id,name,owner_email,definition) VALUES ($1,$2,$3,$4,$5::jsonb)',
      [reportId, env.workspaceId, 'Open items', 'jon.developer@hdrinc.com', '{"sources":[],"columns":[],"filter":null,"sort":[],"group":[],"summaries":{},"cfRules":[]}'],
    );
    await env.ctx.db.query(
      'INSERT INTO import_artifacts (id,kind,source_id,workspace_id,sheet_id,name,payload) VALUES ($1,$2,$3,$4,$5,$6,$7::jsonb)',
      ['dashboard-1234', 'dashboard', '1234', env.workspaceId, null, 'Project overview', toJson(dashboard())],
    );
    const first = await importDashboards(env.ctx.db);
    const second = await importDashboards(env.ctx.db);
    assert.equal(first.converted, 1);
    assert.equal(first.inserted, 1);
    assert.equal(first.widgetsConverted, 3);
    assert.equal(first.widgetsSkipped, 1);
    assert.equal(second.converted, 1);
    assert.equal(second.inserted, 1);
    const rows = await env.ctx.db.query<{ id: string; name: string }>('SELECT id,name FROM dashboards WHERE id=$1', [uuid5('dashboard:1234')]);
    assert.deepEqual(rows, [{ id: uuid5('dashboard:1234'), name: '[IMPORT REVIEW] Project overview' }]);
  });
});
