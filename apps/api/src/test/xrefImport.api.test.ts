import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { SheetPayload } from '@gridworks/shared';
import { uuid5 } from '../services/cfImport.js';
import { bracketBareColumns, importXRefs, translateFormula } from '../services/xrefImport.js';
import { JON, setup, type TestEnv } from './helpers.js';

const sheetId = (id: number) => uuid5(`sheet:${id}`);
const colId = (s: number, c: number) => uuid5(`column:${s}:${c}`);
const rowId = (s: number, r: number) => uuid5(`row:${s}:${r}`);

const PROJ = 111;
const QUEUE = 222;
const KEY_FORMULA = 'INDEX(COLLECT({Proj PM}, {Proj ID}, ID@row), 1)';

describe('cross-sheet formula importer', () => {
  let env: TestEnv;
  let dir: string;
  before(async () => {
    env = await setup();
    dir = fileURLToPath(new URL(`../../.test-data/xref-${randomUUID()}/`, import.meta.url));
    mkdirSync(join(dir, 'sheets'), { recursive: true });
    const q = env.ctx.db;
    const mk = async (id: number, name: string, cols: [number, string, string][], rows: [number, Record<number, unknown>][]) => {
      await q.query('INSERT INTO sheets (id, workspace_id, name, settings, created_by) VALUES ($1, $2, $3, $4::jsonb, $5)', [sheetId(id), env.workspaceId, name, '{}', JON]);
      for (const [i, [cid, title, type]] of cols.entries()) {
        await q.query("INSERT INTO sheet_columns (id, sheet_id, name, type, options, formula, position, width, is_primary) VALUES ($1, $2, $3, $4, '{}'::jsonb, NULL, $5, 150, $6)", [colId(id, cid), sheetId(id), title, type, i + 1, i === 0]);
      }
      for (const [i, [rid, cells]] of rows.entries()) {
        const mapped = Object.fromEntries(Object.entries(cells).map(([c, v]) => [colId(id, Number(c)), v]));
        await q.query('INSERT INTO sheet_rows (id, sheet_id, sort_order, cells, created_by) VALUES ($1, $2, $3, $4::jsonb, $5)', [rowId(id, rid), sheetId(id), i + 1, JSON.stringify(mapped), JON]);
      }
    };
    await mk(PROJ, 'Projects', [[1, 'ID', 'text'], [2, 'PM', 'text']], [[1, { 1: 'P-1', 2: 'Ann' }], [2, { 1: 'P-2', 2: 'Bob' }]]);
    // The stored PM/Note values are what Smartsheet had calculated; the formulas were lost on import.
    await mk(
      QUEUE,
      'Queue',
      [[10, 'ID', 'text'], [11, 'Dup', 'text'], [12, 'PM', 'text'], [13, 'Note', 'text'], [14, 'Bad', 'text']],
      [[1, { 10: 'P-2', 11: '', 12: 'Bob', 13: 'Bob', 14: 'x' }], [2, { 10: 'P-2', 11: '', 12: 'Bob' }], [3, { 10: 'P-9', 12: '' }]],
    );
    const cell = (c: number, formula?: string) => ({ columnId: c, formula });
    const projRaw = { id: PROJ, name: 'Projects', columns: [{ id: 1, title: 'ID', type: 'TEXT_NUMBER', primary: true }, { id: 2, title: 'PM', type: 'TEXT_NUMBER' }], rows: [] };
    const queueRaw = {
      id: QUEUE,
      name: 'Queue',
      columns: [
        { id: 10, title: 'ID', type: 'TEXT_NUMBER', primary: true },
        { id: 11, title: 'Dup', type: 'TEXT_NUMBER', formula: '=IF(COUNTIF([ID]:[ID], ID@row) > 1, "dup", "")' },
        { id: 12, title: 'PM', type: 'TEXT_NUMBER', formula: '=' + KEY_FORMULA },
        { id: 13, title: 'Note', type: 'TEXT_NUMBER' },
        { id: 14, title: 'Bad', type: 'TEXT_NUMBER', formula: '=FANCY({Proj PM})' },
      ],
      rows: [
        { id: 1, cells: [cell(11, '=IF(COUNTIF([ID]:[ID], ID@row) > 1, "dup", "")'), cell(12, '=' + KEY_FORMULA), cell(13, '=IFERROR(' + KEY_FORMULA + ', "")')] },
        { id: 2, cells: [cell(11, '=IF(COUNTIF([ID]:[ID], ID@row) > 1, "dup", "")'), cell(12, '=' + KEY_FORMULA)] },
        { id: 3, cells: [cell(12, '=' + KEY_FORMULA)] },
      ],
      crossSheetReferences: [
        { id: 1, name: 'Proj PM', status: 'OK', sourceSheetId: PROJ, startColumnId: 2, endColumnId: 2 },
        { id: 2, name: 'Proj ID', status: 'OK', sourceSheetId: PROJ, startColumnId: 1, endColumnId: 1 },
        { id: 3, name: 'Ghost', status: 'OK', sourceSheetId: 999, startColumnId: 5, endColumnId: 5 },
      ],
    };
    writeFileSync(join(dir, 'sheets', `${PROJ}.json`), JSON.stringify(projRaw));
    // A copy of the queue that lost its reference definitions.
    await mk(333, 'Queue Copy', [[30, 'ID', 'text'], [31, 'PM', 'text']], [[1, { 30: 'P-1', 31: 'Ann' }]]);
    const copyRaw = {
      id: 333,
      name: 'Queue Copy',
      columns: [{ id: 30, title: 'ID', type: 'TEXT_NUMBER', primary: true }, { id: 31, title: 'PM', type: 'TEXT_NUMBER', formula: '=' + KEY_FORMULA.replace('ID@row', '[ID]@row') }],
      rows: [{ id: 1, cells: [cell(31, '=' + KEY_FORMULA.replace('ID@row', '[ID]@row'))] }],
    };
    writeFileSync(join(dir, 'sheets', '333.json'), JSON.stringify(copyRaw));
    writeFileSync(join(dir, 'sheets', `${QUEUE}.json`), JSON.stringify(queueRaw));
  });
  after(async () => {
    rmSync(dir, { recursive: true, force: true });
    await env.close();
  });

  const queue = async () => (await env.as(JON).get(`/api/sheets/${sheetId(QUEUE)}`)).json<SheetPayload>();

  it('translates bare columns, @row, ranges and references', () => {
    assert.equal(bracketBareColumns('IF(Phase = "Phase", ID@row, SUM(Phase))', ['Phase', 'ID']), 'IF([Phase] = "Phase", [ID]@row, SUM([Phase]))');
    assert.deepEqual(translateFormula('=SUM({A})', [], ['A']), { formula: 'SUM({A})' });
    assert.match((translateFormula('=SUM({A})', [], []) as { reason: string }).reason, /unresolved reference/);
    assert.match((translateFormula('=FANCY(1)', [], []) as { reason: string }).reason, /FANCY/);
  });

  it('dry run reports what would convert and leaves the database untouched', async () => {
    const r = await importXRefs(env.ctx.db, { exportDir: dir, dryRun: true, sheetIds: ['111', '222'] });
    assert.equal(r.sheetsInDatabase, 2);
    assert.equal(r.totals.referencesCreated, 2);
    assert.equal(r.totals.referencesUnresolved, 1);
    assert.equal(r.references.find((x) => x.name === 'Ghost')!.reason, 'source sheet not in GridWorks');
    assert.equal(r.totals.columnsConverted, 2);
    assert.equal(r.totals.columnsUnconvertible, 1);
    assert.equal(r.totals.cellsConverted, 1);
    assert.deepEqual(r.evaluation.byCode, { '#NO MATCH': 1 });
    const p = await queue();
    assert.ok(p.columns.every((c) => c.type !== 'formula'));
    assert.equal((await env.as(JON).get(`/api/sheets/${sheetId(QUEUE)}/xrefs`)).json().xrefs.length, 0);
  });

  it('converts for real, evaluates the formulas and is idempotent', async () => {
    const r = await importXRefs(env.ctx.db, { exportDir: dir, sheetIds: ['111', '222'] });
    assert.ok(Object.keys(r.reasons).length >= 1);
    const p = await queue();
    const byName = (n: string) => p.columns.find((c) => c.name === n)!;
    assert.equal(byName('PM').type, 'formula');
    assert.equal(byName('Dup').type, 'formula');
    assert.equal(byName('Bad').type, 'text');
    assert.equal(p.rows[0].values[byName('PM').id], 'Bob');
    assert.equal(p.rows[2].values[byName('PM').id], '#NO MATCH');
    assert.equal(p.rows[0].values[byName('Dup').id], 'dup');
    assert.equal(p.rows[0].values[byName('Note').id], 'Bob');
    // A second run finds nothing left to convert.
    const again = await importXRefs(env.ctx.db, { exportDir: dir, sheetIds: ['111', '222'] });
    assert.equal(again.totals.columnsConverted, 0);
    assert.equal(again.totals.cellsConverted, 0);
    assert.equal((await env.as(JON).get(`/api/sheets/${sheetId(QUEUE)}/xrefs`)).json().xrefs.length, 2);
  });

  it('borrows same-named reference definitions for sheet copies only when asked', async () => {
    const plain = await importXRefs(env.ctx.db, { exportDir: dir, dryRun: true, sheetIds: ['333'] });
    assert.equal(plain.totals.columnsConverted, 0);
    const borrowed = await importXRefs(env.ctx.db, { exportDir: dir, borrowReferences: true, sheetIds: ['333'] });
    assert.equal(borrowed.totals.columnsConverted, 1);
    assert.match(borrowed.references[0].note ?? '', /borrowed from "Queue"/);
    const p = (await env.as(JON).get(`/api/sheets/${sheetId(333)}`)).json<SheetPayload>();
    assert.equal(p.rows[0].values[p.columns.find((c) => c.name === 'PM')!.id], 'Ann');
  });
});
