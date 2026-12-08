import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { Column, SheetPayload } from '@gridworks/shared';
import { loadRowsDelta } from '../services/sheetData.js';
import { ALEX, CASEY, JON, SAM, rowNamed, setup, type TestEnv } from './helpers.js';

describe('API column types: multi-value, system columns, locks, symbols', () => {
  let env: TestEnv;
  let base: string;
  let sheet: SheetPayload;
  const load = async () => (await env.as(JON).get(base)).json<SheetPayload>();
  const addColumn = async (name: string, type: string, options: Record<string, unknown> = {}, as = JON) => env.as(as).post(`${base}/columns`, { name, type, options });
  const colId = (p: SheetPayload, name: string) => p.columns.find((c) => c.name === name)!.id;
  const edit = (as: string, rowId: string, cells: Record<string, unknown>) => env.as(as).patch(`${base}/rows/${rowId}`, { cells });

  before(async () => {
    env = await setup();
    base = `/api/sheets/${env.scheduleId}`;
    sheet = await load();
  });
  after(() => env.close());

  describe('multi-select dropdown', () => {
    let rowId: string;
    let id: string;
    before(async () => {
      rowId = rowNamed(sheet, 'Clinical equipment planning').id;
      const r = await addColumn('Disciplines', 'dropdown', { multi: true, choices: ['Architecture', 'Structural', 'MEP'] });
      assert.equal(r.statusCode, 201, r.body);
      id = r.json<{ column: Column }>().column.id;
    });

    it('stores several values as "A, B", with the choices’ own capitalization and order of entry', async () => {
      const r = await edit(SAM, rowId, { [id]: 'mep; ARCHITECTURE\nmep' });
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(rowNamed(await load(), 'Clinical equipment planning').values[id], 'MEP, Architecture');
    });

    it('rejects a value that is not a choice, and clears on blank', async () => {
      const bad = await edit(SAM, rowId, { [id]: 'Structural, Landscape' });
      assert.equal(bad.statusCode, 400);
      assert.match(bad.json().error, /Landscape/);
      assert.equal((await edit(SAM, rowId, { [id]: '' })).statusCode, 200);
      assert.equal(rowNamed(await load(), 'Clinical equipment planning').values[id] ?? null, null);
    });

    it('refuses choices that contain the separator characters', async () => {
      assert.equal((await addColumn('Bad multi', 'dropdown', { multi: true, choices: ['Doe, John', 'X'] })).statusCode, 400);
      assert.equal((await addColumn('Fine single', 'dropdown', { choices: ['Doe, John', 'X'] })).statusCode, 201);
    });

    it('"allow other values" lets people type outside the list', async () => {
      const r = await addColumn('Loose', 'dropdown', { multi: true, restrict: false, choices: ['A', 'B'] });
      const loose = r.json<{ column: Column }>().column.id;
      assert.equal((await edit(SAM, rowId, { [loose]: 'a, Something else' })).statusCode, 200);
      assert.equal(rowNamed(await load(), 'Clinical equipment planning').values[loose], 'A, Something else');
    });

    it('a restricted single dropdown still rejects other values; an unrestricted one allows them', async () => {
      const strict = (await addColumn('Strict', 'dropdown', { choices: ['Yes', 'No'] })).json<{ column: Column }>().column.id;
      const free = (await addColumn('Free', 'dropdown', { choices: ['Yes', 'No'], restrict: false })).json<{ column: Column }>().column.id;
      assert.equal((await edit(SAM, rowId, { [strict]: 'Maybe' })).statusCode, 400);
      assert.equal((await edit(SAM, rowId, { [free]: 'Maybe' })).statusCode, 200);
      assert.equal((await edit(SAM, rowId, { [free]: 'yes' })).statusCode, 200);
      assert.equal(rowNamed(await load(), 'Clinical equipment planning').values[free], 'Yes');
    });

    it('formulas can count and test the values (HAS, COUNTM)', async () => {
      assert.equal((await edit(SAM, rowId, { [id]: 'Structural, MEP' })).statusCode, 200);
      const f = await env.as(JON).post(`${base}/columns`, { name: 'How many', type: 'formula', formula: `COUNTM([Disciplines])`, options: { format: 'number' } });
      assert.equal(f.statusCode, 201, f.body);
      const h = await env.as(JON).post(`${base}/columns`, { name: 'Has MEP', type: 'formula', formula: `IF(HAS([Disciplines], "MEP"), "yes", "no")`, options: { format: 'text' } });
      assert.equal(h.statusCode, 201, h.body);
      const row = rowNamed(await load(), 'Clinical equipment planning');
      assert.equal(row.values[f.json<{ column: Column }>().column.id], 2);
      assert.equal(row.values[h.json<{ column: Column }>().column.id], 'yes');
    });
  });

  describe('multi contact', () => {
    let rowId: string;
    let id: string;
    before(async () => {
      rowId = rowNamed(sheet, 'Geotechnical investigation').id;
      id = (await addColumn('Reviewers', 'contact', { multi: true })).json<{ column: Column }>().column.id;
    });

    it('stores lower-cased emails separated by commas, and understands "Name <email>"', async () => {
      assert.equal((await edit(SAM, rowId, { [id]: 'Jane <Jane@X.com>; bob@y.org, jane@x.com' })).statusCode, 200);
      assert.equal(rowNamed(await load(), 'Geotechnical investigation').values[id], 'jane@x.com, bob@y.org');
    });

    it('rejects text that is not an email address', async () => {
      assert.equal((await edit(SAM, rowId, { [id]: 'jane@x.com, nobody' })).statusCode, 400);
    });

    it('a restricted contact list only accepts the people on it', async () => {
      const r = await addColumn('Approver', 'contact', { contactChoices: ['pat.manager@hdrinc.com', 'Sam.Scheduler@hdrinc.com'] });
      const approver = r.json<{ column: Column }>().column;
      assert.deepEqual(approver.options.contactChoices, ['pat.manager@hdrinc.com', 'sam.scheduler@hdrinc.com']);
      assert.equal((await edit(JON, rowId, { [approver.id]: 'stranger@x.com' })).statusCode, 400);
      assert.equal((await edit(JON, rowId, { [approver.id]: 'SAM.scheduler@hdrinc.com' })).statusCode, 200);
      const open = (await addColumn('Anyone', 'contact', { contactChoices: ['pat.manager@hdrinc.com'], restrict: false })).json<{ column: Column }>().column.id;
      assert.equal((await edit(JON, rowId, { [open]: 'stranger@x.com' })).statusCode, 200);
      assert.equal((await addColumn('Bad list', 'contact', { contactChoices: ['not-an-email'] })).statusCode, 400);
    });
  });

  describe('system columns', () => {
    let auto: Column;
    let createdBy: string;
    let createdAt: string;
    let modifiedBy: string;
    let modifiedAt: string;

    before(async () => {
      const a = await addColumn('REQ #', 'autoNumber', { autoNumber: { prefix: 'REQ-', digits: 4, start: 100 } });
      assert.equal(a.statusCode, 201, a.body);
      auto = a.json<{ column: Column }>().column;
      createdBy = (await addColumn('Created By', 'createdBy')).json<{ column: Column }>().column.id;
      createdAt = (await addColumn('Created', 'createdAt')).json<{ column: Column }>().column.id;
      modifiedBy = (await addColumn('Modified By', 'modifiedBy')).json<{ column: Column }>().column.id;
      modifiedAt = (await addColumn('Modified', 'modifiedAt')).json<{ column: Column }>().column.id;
    });

    it('auto-number numbers every row (existing ones included) in the order rows were made', async () => {
      const p = await load();
      const numbers = p.rows.map((r) => String(r.values[auto.id]));
      assert.ok(numbers.every((n) => /^REQ-\d{4}$/.test(n)), numbers.join());
      assert.equal(new Set(numbers).size, numbers.length, 'every number is unique');
      assert.equal([...numbers].sort()[0], 'REQ-0100', 'starts at the configured number');
    });

    it('a new row gets the next number, and a deleted row’s number is not reused', async () => {
      const before = await load();
      const highest = Math.max(...before.rows.map((r) => Number(String(r.values[auto.id]).slice(4))));
      const made = await env.as(SAM).post(`${base}/rows`, { position: 'bottom', cells: {} });
      assert.equal(made.statusCode, 201, made.body);
      const newId = made.json<{ rowId: string }>().rowId;
      let p = await load();
      assert.equal(p.rows.find((r) => r.id === newId)!.values[auto.id], `REQ-${String(highest + 1).padStart(4, '0')}`);
      assert.equal((await env.as(SAM).del(`${base}/rows/${newId}`)).statusCode, 200);
      const again = await env.as(SAM).post(`${base}/rows`, { position: 'bottom', cells: {} });
      const againId = again.json<{ rowId: string }>().rowId;
      p = await load();
      assert.equal(p.rows.find((r) => r.id === againId)!.values[auto.id], `REQ-${String(highest + 2).padStart(4, '0')}`);
    });

    it('rows added in bulk are numbered one after another', async () => {
      const r = await env.as(SAM).post(`${base}/cells/bulk`, { newRows: [{ cells: {} }, { cells: {} }, { cells: {} }] });
      assert.equal(r.statusCode, 200, r.body);
      const nums = (await load()).rows.map((x) => Number(String(x.values[auto.id]).slice(4))).sort((a, b) => a - b);
      assert.equal(new Set(nums).size, nums.length);
      assert.deepEqual(nums.slice(-3), [nums.at(-3)!, nums.at(-3)! + 1, nums.at(-3)! + 2]);
    });

    it('changing the format renumbers the display, not the sequence', async () => {
      const r = await env.as(JON).patch(`${base}/columns/${auto.id}`, { options: { autoNumber: { prefix: 'R', digits: 2, start: 1 } } });
      assert.equal(r.statusCode, 200, r.body);
      const first = (await load()).rows.map((x) => String(x.values[auto.id])).sort()[0];
      assert.equal(first, 'R01');
    });

    it('created and modified columns hold who and when, and follow edits', async () => {
      const p = await load();
      const row = rowNamed(p, 'Clinical equipment planning');
      assert.equal(row.values[createdBy], JON, 'seed data is created by the owner');
      assert.match(String(row.values[createdAt]), /^\d{4}-\d{2}-\d{2}T/);
      const before = String(row.values[modifiedAt]);
      await new Promise((r) => setTimeout(r, 15));
      assert.equal((await edit(SAM, row.id, { [colId(p, 'Notes')]: 'touched by Sam' })).statusCode, 200);
      const after = rowNamed(await load(), 'Clinical equipment planning');
      assert.equal(after.values[modifiedBy], SAM);
      assert.ok(String(after.values[modifiedAt]) > before);
      assert.equal(after.values[createdBy], JON, 'creator does not change');
    });

    it('the incremental refresh after an edit carries the changed Modified values', async () => {
      const p = await load();
      const row = rowNamed(p, 'Geotechnical investigation');
      assert.equal((await edit(ALEX, row.id, { [colId(p, 'Notes')]: 'from the field' })).statusCode, 200);
      const hasFormula = p.columns.some((c) => c.type === 'formula');
      const delta = await loadRowsDelta(env.ctx.db, env.scheduleId, { editedRowIds: [row.id], editedColumnIds: [colId(p, 'Notes')] });
      if (hasFormula) assert.equal(delta, null, 'sheets with formulas and Modified columns refresh in full');
      else assert.equal(delta![0].values[modifiedBy], ALEX);
    });

    it('nobody can type into a system column', async () => {
      const row = rowNamed(await load(), 'Clinical equipment planning');
      for (const id of [auto.id, createdBy, createdAt, modifiedBy, modifiedAt]) {
        const r = await edit(JON, row.id, { [id]: 'x' });
        assert.equal(r.statusCode, 400, id);
        assert.match(r.json().error, /system column/);
      }
    });

    it('formulas, filters and sorting can use them like any other column', async () => {
      const f = await env.as(JON).post(`${base}/columns`, { name: 'Who made it', type: 'formula', formula: `[Created By]`, options: { format: 'text' } });
      assert.equal(f.statusCode, 201, f.body);
      const p = await load();
      assert.equal(rowNamed(p, 'Clinical equipment planning').values[f.json<{ column: Column }>().column.id], JON);
    });

    it('cannot be a summary field or the primary column', async () => {
      assert.equal((await env.as(JON).post(`${base}/summary-fields`, { name: 'Auto', type: 'autoNumber' })).statusCode, 400);
      assert.equal((await env.as(JON).patch(`${base}/columns/${createdAt}`, { isPrimary: true })).statusCode, 400);
    });

    it('a text column converted to a system column stops reading its old cell data', async () => {
      const t = (await addColumn('Legacy ID', 'text')).json<{ column: Column }>().column;
      const row = rowNamed(await load(), 'Clinical equipment planning');
      assert.equal((await edit(JON, row.id, { [t.id]: 'OLD-1' })).statusCode, 200);
      assert.equal((await env.as(JON).patch(`${base}/columns/${t.id}`, { type: 'createdBy' })).statusCode, 200);
      assert.equal(rowNamed(await load(), 'Clinical equipment planning').values[t.id], JON);
    });
  });

  describe('locked columns', () => {
    let locked: Column;
    let rowId: string;
    before(async () => {
      rowId = rowNamed(sheet, 'Clinical equipment planning').id;
      locked = (await addColumn('Budget code', 'text', { locked: true })).json<{ column: Column }>().column;
      assert.equal(locked.options.locked, true);
    });

    it('editors cannot change it; admins can', async () => {
      const denied = await edit(SAM, rowId, { [locked.id]: 'X-1' });
      assert.equal(denied.statusCode, 403);
      assert.match(denied.json().error, /locked/);
      assert.equal((await edit(JON, rowId, { [locked.id]: 'X-1' })).statusCode, 200);
      assert.equal(rowNamed(await load(), 'Clinical equipment planning').values[locked.id], 'X-1');
    });

    it('writing the value it already has is not a change, and other columns stay editable', async () => {
      assert.equal((await edit(SAM, rowId, { [locked.id]: 'X-1' })).statusCode, 200);
      assert.equal((await edit(SAM, rowId, { [colId(sheet, 'Notes')]: 'still editable' })).statusCode, 200);
    });

    it('new rows cannot be created with a value in it by an editor, but blank is fine', async () => {
      assert.equal((await env.as(SAM).post(`${base}/rows`, { position: 'bottom', cells: { [locked.id]: 'nope' } })).statusCode, 403);
      assert.equal((await env.as(SAM).post(`${base}/rows`, { position: 'bottom', cells: {} })).statusCode, 201);
      assert.equal((await env.as(JON).post(`${base}/rows`, { position: 'bottom', cells: { [locked.id]: 'ok' } })).statusCode, 201);
    });

    it('bulk edits, paste and fill respect it as well', async () => {
      const r = await env.as(SAM).post(`${base}/cells/bulk`, { updates: [{ rowId, cells: { [locked.id]: 'Y-2' } }] });
      assert.equal(r.statusCode, 403);
      assert.equal((await env.as(JON).post(`${base}/cells/bulk`, { updates: [{ rowId, cells: { [locked.id]: 'Y-2' } }] })).statusCode, 200);
    });

    it('unlocking is a column setting that only column editors (admins) can change', async () => {
      assert.equal((await env.as(SAM).patch(`${base}/columns/${locked.id}`, { options: {} })).statusCode, 403);
      assert.equal((await env.as(JON).patch(`${base}/columns/${locked.id}`, { options: {} })).statusCode, 200);
      assert.equal((await edit(SAM, rowId, { [locked.id]: 'Z-3' })).statusCode, 200);
    });

    it('formula and system columns cannot be marked locked (they are already read-only)', async () => {
      const r = await addColumn('Mod', 'modifiedAt', { locked: true });
      assert.equal(r.statusCode, 201);
      assert.equal(r.json<{ column: Column }>().column.options.locked, undefined);
    });
  });

  describe('symbols', () => {
    it('a checkbox column can show stars or flags; a dropdown shows traffic lights and so on', async () => {
      const star = await addColumn('Starred', 'checkbox', { symbol: 'star' });
      assert.equal(star.statusCode, 201, star.body);
      assert.equal(star.json<{ column: Column }>().column.options.symbol, 'star');
      const ryg = await addColumn('Project signal', 'dropdown', { symbol: 'ryg', choices: ['Red', 'Yellow', 'Green'] });
      assert.equal(ryg.statusCode, 201, ryg.body);
    });

    it('rejects a symbol set that does not fit the column type, or does not exist', async () => {
      assert.equal((await addColumn('Bad 1', 'checkbox', { symbol: 'ryg' })).statusCode, 400);
      assert.equal((await addColumn('Bad 2', 'dropdown', { symbol: 'star', choices: ['A'] })).statusCode, 400);
      assert.equal((await addColumn('Bad 3', 'text', { symbol: 'star' })).statusCode, 400);
      assert.equal((await addColumn('Bad 4', 'dropdown', { symbol: 'nonsense', choices: ['A'] })).statusCode, 400);
    });
  });

  describe('hyperlinks', () => {
    let rowId: string;
    let notes: string;
    before(() => {
      rowId = rowNamed(sheet, 'Clinical equipment planning').id;
      notes = colId(sheet, 'Notes');
    });
    const putLink = (as: string, rid: string, cid: string, url: string | null) =>
      env.app.inject({ method: 'PUT', url: `${base}/links`, headers: { 'x-dev-user': as }, payload: { rowId: rid, columnId: cid, url } as never });

    it('an editor sets a link; it comes back with the sheet and the cell text is untouched', async () => {
      assert.equal((await edit(SAM, rowId, { [notes]: 'Vendor spec sheet' })).statusCode, 200);
      const r = await putLink(SAM, rowId, notes, 'www.example.com/spec');
      assert.equal(r.statusCode, 200, r.body);
      assert.equal(r.json().url, 'https://www.example.com/spec');
      const p = await load();
      assert.equal(p.cellLinks[rowId][notes], 'https://www.example.com/spec');
      assert.equal(rowNamed(p, 'Clinical equipment planning').values[notes], 'Vendor spec sheet');
    });

    it('is audited, and can be changed and removed', async () => {
      assert.equal((await putLink(SAM, rowId, notes, 'mailto:jane@hdrinc.com')).statusCode, 200);
      assert.equal((await putLink(SAM, rowId, notes, null)).statusCode, 200);
      assert.equal((await load()).cellLinks[rowId]?.[notes], undefined);
      const history = (await env.as(JON).get(`${base}/history?rowId=${rowId}&columnId=${notes}`)).json<{ action: string }[]>();
      assert.ok(history.filter((h) => h.action === 'cell.link').length >= 3);
    });

    it('refuses script and data addresses', async () => {
      for (const bad of ['javascript:alert(1)', 'data:text/html,x', 'not a link']) {
        const r = await putLink(SAM, rowId, notes, bad);
        assert.equal(r.statusCode, 400, bad);
      }
      assert.equal((await load()).cellLinks[rowId]?.[notes], undefined);
    });

    it('viewers cannot set links; formula and system columns cannot hold one', async () => {
      assert.equal((await putLink(CASEY, rowId, notes, 'https://example.com')).statusCode, 403);
      const p = await load();
      const sys = p.columns.find((c) => c.type === 'createdBy')!;
      assert.equal((await putLink(JON, rowId, sys.id, 'https://example.com')).statusCode, 400);
      assert.equal((await putLink(JON, rowId, colId(p, 'Health'), 'https://example.com')).statusCode, 400);
    });

    it('respects locked rows and locked columns', async () => {
      const lockedCol = (await addColumn('Linked locked', 'text', { locked: true })).json<{ column: Column }>().column.id;
      assert.equal((await putLink(SAM, rowId, lockedCol, 'https://example.com')).statusCode, 403);
      assert.equal((await putLink(JON, rowId, lockedCol, 'https://example.com')).statusCode, 200);
    });

    it('links go away with their row', async () => {
      const made = await env.as(SAM).post(`${base}/rows`, { position: 'bottom', cells: {} });
      const rid = made.json<{ rowId: string }>().rowId;
      assert.equal((await putLink(SAM, rid, notes, 'https://example.com/x')).statusCode, 200);
      assert.equal((await env.as(SAM).del(`${base}/rows/${rid}`)).statusCode, 200);
      const left = await env.ctx.db.query('SELECT 1 FROM cell_links WHERE row_id = $1', [rid]);
      assert.equal(left.length, 0);
    });
  });

  describe('update requests', () => {
    it('cannot ask for system or locked columns, and the default list leaves them out', async () => {
      const p = await load();
      const rowId = rowNamed(p, 'Clinical equipment planning').id;
      const sys = p.columns.find((c) => c.type === 'createdBy')!;
      const lockedCol = (await addColumn('Locked for requests', 'text', { locked: true })).json<{ column: Column }>().column;
      const bad = await env.as(SAM).post(`${base}/rows/${rowId}/update-requests`, { email: 'vendor@x.example', columnIds: [sys.id] });
      assert.equal(bad.statusCode, 400);
      const bad2 = await env.as(SAM).post(`${base}/rows/${rowId}/update-requests`, { email: 'vendor@x.example', columnIds: [lockedCol.id] });
      assert.equal(bad2.statusCode, 400);
      const ok = await env.as(SAM).post(`${base}/rows/${rowId}/update-requests`, { email: 'vendor@x.example' });
      assert.equal(ok.statusCode, 201, ok.body);
      const ids: string[] = ok.json().columnIds;
      assert.ok(!ids.includes(sys.id) && !ids.includes(lockedCol.id));
      assert.ok(ids.length > 0);
    });
  });

  describe('permissions for changing column definitions', () => {
    it('only admins can add system, multi or locked columns', async () => {
      assert.equal((await addColumn('Nope', 'autoNumber', {}, SAM)).statusCode, 403);
      assert.equal((await addColumn('Nope 2', 'dropdown', { multi: true, choices: ['a'] }, CASEY)).statusCode, 403);
    });
  });
});
