import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { SheetPayload } from '@gridworks/shared';
import { toJson } from '../db/index.js';
import { importFormatting, uuid5 } from '../services/cfImport.js';
import { JON, col, rowNamed, setup, type TestEnv } from './helpers.js';

describe('Smartsheet formatting import', () => {
  let env: TestEnv;
  let sheet: SheetPayload;
  before(async () => {
    env = await setup();
    sheet = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json();
  });
  after(() => env.close());

  it('derives the same ids as scripts/gridworks_import.py', () => {
    assert.equal(uuid5('row:900:11'), 'b83204d3-0506-55b8-806c-2d120c16dd16');
  });

  it('converts staged artifacts, reports failures, and is idempotent', async () => {
    const { db } = env.ctx;
    const status = col(sheet, 'Status');
    const srcColumn = uuid5('column:900:21');
    const srcRow = uuid5('row:900:11');
    const target = rowNamed(sheet, 'MEP narratives');
    await db.query('UPDATE sheet_columns SET id = $2 WHERE id = $1', [status, srcColumn]);
    await db.query('UPDATE sheet_rows SET id = $2 WHERE id = $1', [target.id, srcRow]);

    const rules = {
      rules: [
        "If Status is 'Complete' then apply this format to the entire row",
        "If Status is 'x' then apply this format to the columns:",
        { rule: "If Status is 'y' then apply this format to the columns:", format_columns: [], was_truncated: true },
        "If Nothing is 'x' then apply this format to the entire row",
      ],
      styles: Array(4).fill({ background: '#E7F5E9', color: '#000000', bold: true }),
    };
    const cells = { palette: ['0,0,1,0,0,0,0,0,0,4', '0,0,0,0,0,0,0,0,0,2'], cells: { '11': { '21': 0, '22': 1 } } };
    for (const [kind, payload] of [['conditional_formatting', rules], ['cell_formats', cells]] as const) {
      await db.query(
        'INSERT INTO import_artifacts (id, kind, source_id, workspace_id, sheet_id, name, payload) VALUES ($1, $2, $3, $4, $5, $6, $7::jsonb)',
        [`${kind}-test`, kind, '900', env.workspaceId, env.scheduleId, kind, toJson(payload)],
      );
    }

    const run = async () => (await importFormatting(db, { sheetId: env.scheduleId }))[0];
    const report = await run();
    assert.equal(report.rulesTotal, 4);
    assert.equal(report.rulesConverted, 1);
    assert.deepEqual(report.failures.map((f) => [f.index, f.code]), [[1, 'unparsed'], [2, 'truncated'], [3, 'unknown-column']]);
    assert.equal(report.formatsStored, 1);
    assert.equal(report.formatsSkipped, 1);
    await run();

    const p = (await env.as(JON).get(`/api/sheets/${env.scheduleId}`)).json<SheetPayload>();
    assert.equal(p.cfRules.length, 1);
    assert.equal(p.cfRules[0].style.background, '#E7F5E9');
    assert.deepEqual(p.cellFormats[srcRow][srcColumn], { background: '#FFEBEE', bold: true });
  });
});
