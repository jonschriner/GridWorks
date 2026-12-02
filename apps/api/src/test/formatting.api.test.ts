import { after, before, describe, it } from 'node:test';
import assert from 'node:assert/strict';
import type { AuditEntry, CfRule, SheetPayload } from '@gridworks/shared';
import { ALEX, CASEY, JON, SAM, col, rowNamed, setup, type TestEnv } from './helpers.js';

describe('API conditional formatting', () => {
  let env: TestEnv;
  let sheet: SheetPayload;
  let status: string;
  const url = (p = '') => `/api/sheets/${env.scheduleId}${p}`;
  const rule = (name: string, value: string) => ({
    name,
    enabled: true,
    condition: { type: 'group', op: 'and', items: [{ type: 'condition', columnId: status, op: 'eq', values: [value] }] },
    scope: { type: 'row' },
    style: { background: '#ffc7ce', bold: true },
  });

  before(async () => {
    env = await setup();
    sheet = (await env.as(JON).get(url())).json();
    status = col(sheet, 'Status');
  });
  after(() => env.close());

  it('starts empty and includes rules and formats in the payload', () => {
    assert.deepEqual(sheet.cfRules, []);
    assert.deepEqual(sheet.cellFormats, {});
  });

  it('creates, updates, reorders and deletes rules (audited)', async () => {
    const a = (await env.as(SAM).post(url('/cf-rules'), rule('A', 'Complete'))).json<{ rule: CfRule; rules: CfRule[] }>();
    const b = (await env.as(SAM).post(url('/cf-rules'), rule('B', 'In Progress'))).json<{ rule: CfRule; rules: CfRule[] }>();
    assert.equal(b.rules.length, 2);
    assert.equal(a.rule.style.background, '#FFC7CE');

    const upd = await env.as(SAM).patch(url(`/cf-rules/${a.rule.id}`), { enabled: false });
    assert.equal(upd.statusCode, 200);
    assert.equal(upd.json<{ rule: CfRule }>().rule.enabled, false);

    const re = await env.as(SAM).post(url('/cf-rules/reorder'), { ruleIds: [b.rule.id, a.rule.id] });
    assert.deepEqual(re.json<{ rules: CfRule[] }>().rules.map((r) => r.name), ['B', 'A']);
    assert.equal((await env.as(SAM).post(url('/cf-rules/reorder'), { ruleIds: [b.rule.id] })).statusCode, 400);

    assert.equal((await env.as(SAM).del(url(`/cf-rules/${a.rule.id}`))).statusCode, 200);
    assert.deepEqual((await env.as(JON).get(url())).json<SheetPayload>().cfRules.map((r) => r.name), ['B']);

    const audit = (await env.as(JON).get(url('/history'))).json<AuditEntry[]>();
    const actions = new Set(audit.map((e) => e.action));
    for (const x of ['cf.create', 'cf.update', 'cf.reorder', 'cf.delete']) assert.ok(actions.has(x), x);
  });

  it('validates rule definitions', async () => {
    const bad = { ...rule('X', 'a'), style: { background: 'red' } };
    assert.equal((await env.as(SAM).post(url('/cf-rules'), bad)).statusCode, 400);
    const unknownCol = { ...rule('X', 'a'), condition: { type: 'group', op: 'and', items: [{ type: 'condition', columnId: 'nope', op: 'eq', values: ['a'] }] } };
    assert.equal((await env.as(SAM).post(url('/cf-rules'), unknownCol)).statusCode, 400);
    assert.equal((await env.as(SAM).patch(url('/cf-rules/missing'), { enabled: true })).statusCode, 404);
  });

  it('is editor+ only', async () => {
    assert.equal((await env.as(CASEY).post(url('/cf-rules'), rule('V', 'a'))).statusCode, 403);
    assert.equal((await env.as(CASEY).post(url('/formats'), { cells: [], style: { bold: true } })).statusCode, 403);
    assert.equal((await env.as(ALEX).post(url('/cf-rules'), rule('E', 'a'))).statusCode, 201);
  });

  it('prunes rules when a column is deleted', async () => {
    const extra = (await env.as(JON).post(url('/columns'), { name: 'Temp', type: 'text' })).json<{ columns: { id: string; name: string }[] }>();
    const tempId = extra.columns.find((c) => c.name === 'Temp')!.id;
    const r = rule('T', 'x');
    r.condition.items[0] = { type: 'condition', columnId: tempId, op: 'eq', values: ['x'] };
    const created = (await env.as(JON).post(url('/cf-rules'), r)).json<{ rule: CfRule }>();
    assert.equal((await env.as(JON).del(url(`/columns/${tempId}`))).statusCode, 200);
    const rules = (await env.as(JON).get(url())).json<SheetPayload>().cfRules;
    assert.ok(!rules.some((x) => x.id === created.rule.id));
  });

  it('sets, merges and clears static cell formats', async () => {
    const row = rowNamed(sheet, 'MEP narratives');
    const first = (await env.as(SAM).post(url('/formats'), { cells: [{ rowId: row.id, columnId: status }], style: { bold: true, background: '#abcdef' } })).json<{ changes: unknown[] }>();
    assert.equal(first.changes.length, 1);
    const again = (await env.as(SAM).post(url('/formats'), { cells: [{ rowId: row.id, columnId: status }], style: { bold: true } })).json<{ changes: unknown[] }>();
    assert.equal(again.changes.length, 0);
    await env.as(SAM).post(url('/formats'), { rowIds: [row.id], style: { color: '#112233' } });
    const p = (await env.as(JON).get(url())).json<SheetPayload>();
    assert.deepEqual(p.cellFormats[row.id][status], { background: '#ABCDEF', bold: true, color: '#112233' });
    assert.equal(Object.keys(p.cellFormats[row.id]).length, p.columns.length);

    await env.as(SAM).post(url('/formats'), { rowIds: [row.id], style: { background: null, color: null, bold: null } });
    assert.deepEqual((await env.as(JON).get(url())).json<SheetPayload>().cellFormats, {});
  });

  it('rejects bad format requests and cleans up with the row', async () => {
    const row = rowNamed(sheet, 'MEP narratives');
    assert.equal((await env.as(SAM).post(url('/formats'), { rowIds: [row.id], style: { bold: 'yes' } })).statusCode, 400);
    assert.equal((await env.as(SAM).post(url('/formats'), { rowIds: [row.id], style: {} })).statusCode, 400);
    assert.equal((await env.as(SAM).post(url('/formats'), { style: { bold: true } })).statusCode, 400);
    assert.equal((await env.as(SAM).post(url('/formats'), { rowIds: ['nope'], style: { bold: true } })).statusCode, 404);
    await env.as(SAM).post(url('/formats'), { rowIds: [row.id], columnIds: [status], style: { italic: true } });
    assert.equal((await env.as(SAM).del(url(`/rows/${row.id}`))).statusCode, 200);
    assert.deepEqual((await env.as(JON).get(url())).json<SheetPayload>().cellFormats, {});
  });
});
