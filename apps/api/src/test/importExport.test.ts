import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import ExcelJS from 'exceljs';
import type { SheetPayload } from '@gridworks/shared';
import { ALEX, CASEY, JON, SAM, setup, type TestEnv } from './helpers.js';

const OCTET = { 'content-type': 'application/octet-stream' };
let env: TestEnv;
before(async () => {
  env = await setup();
});
after(async () => {
  await env.close();
});

const upload = (email: string, buf: Buffer | string, name: string) => env.as(email).post(`/api/imports?filename=${encodeURIComponent(name)}`, Buffer.from(buf), OCTET);
const getSheet = async (id: string) => (await env.as(JON).get(`/api/sheets/${id}`)).json<SheetPayload>();

async function importCsv(csv: string, name = 'x.csv', cols?: (a: any) => any[]) {
  const up = await upload(JON, csv, name);
  assert.equal(up.statusCode, 200, up.body);
  const a = up.json();
  const res = await env.as(JON).post(`/api/imports/${a.token}/commit-new`, {
    workspaceId: env.workspaceId,
    name: `Imp ${Math.random()}`,
    headerRow: a.headerRow,
    hierarchy: true,
    columns: cols ? cols(a) : a.columns.map((c: any) => ({ index: c.index, type: c.type })),
  });
  assert.equal(res.statusCode, 200, res.body);
  return { a, res: res.json(), sheet: await getSheet(res.json().sheetId) };
}

describe('import: new sheet from CSV', () => {
  it('infers types, detects header, maps hierarchy from indent', async () => {
    const rows = ['Phase 1,2025-01-05,"$1,200.50",TRUE,jon.developer@hdrinc.com,10%,Open', '  Child,2025-01-06,300,FALSE,sam.scheduler@hdrinc.com,50%,Closed', 'Phase 2,2025-02-01,5,TRUE,,100%,Open'];
    for (let i = 0; i < 6; i++) rows.push(`Extra ${i},2025-03-0${i + 1},1,TRUE,,0%,${i % 2 ? 'Open' : 'Closed'}`);
    const csv = `Task,Start,Cost,Done,Owner,Pct,Status\r\n${rows.join('\r\n')}\r\n`;
    const { a, sheet } = await importCsv(csv);
    assert.equal(a.headerRow, 1);
    assert.deepEqual(a.columns.map((c: any) => c.type), ['text', 'date', 'number', 'checkbox', 'contact', 'percent', 'dropdown']);
    assert.deepEqual(sheet.columns.map((c) => c.type), ['text', 'date', 'number', 'checkbox', 'contact', 'percent', 'dropdown']);
    assert.deepEqual(sheet.rows.slice(0, 3).map((r) => r.depth), [0, 1, 0]);
    const c = (n: string) => sheet.columns.find((x) => x.name === n)!.id;
    assert.equal(sheet.rows[0]!.values[c('Cost')], 1200.5);
    assert.equal(sheet.rows[0]!.values[c('Pct')], 0.1);
    assert.equal(sheet.rows[1]!.values[c('Start')], '2025-01-06');
    assert.equal(sheet.rows[1]!.values[c('Done')], false);
  });

  it('honours a column type override and reports bad values as warnings', async () => {
    const { res, sheet } = await importCsv('Name,Qty\nA,1\nB,x\n', 'o.csv', () => [
      { index: 0, type: 'text' },
      { index: 1, type: 'number' },
    ]);
    assert.equal(res.warningCount, 1);
    const q = sheet.columns[1]!.id;
    assert.equal(sheet.rows[0]!.values[q], 1);
    assert.equal(sheet.rows[1]!.values[q] ?? null, null);
  });

  it('neutralises CSV injection prefix on re-import', async () => {
    const { sheet } = await importCsv("Name\n'=SUM(1)\nplain\n");
    assert.equal(sheet.rows[0]!.cells[sheet.columns[0]!.id], '=SUM(1)');
  });

  it('turns off thousands separators for ID-like number columns and honours an explicit choice', async () => {
    const csv = 'Task,HDR Project Number,Qty,Doc ID\nA,10171911,1200,5001\nB,10171912,3400,5002\n';
    const { a, sheet } = await importCsv(csv);
    assert.equal(a.columns[1].options.noSeparators, true);
    const opt = (n: string) => sheet.columns.find((x) => x.name === n)!.options;
    assert.equal(opt('HDR Project Number').noSeparators, true);
    assert.equal(opt('Doc ID').noSeparators, true);
    assert.equal(opt('Qty').noSeparators, undefined);
    const forced = await importCsv(csv, 'f.csv', (x) => x.columns.map((c: any) => ({ index: c.index, type: c.type, ...(c.index === 1 ? { noSeparators: false } : {}) })));
    assert.equal(forced.sheet.columns.find((x) => x.name === 'HDR Project Number')!.options.noSeparators, undefined);
  });

  it('keeps noSeparators when a number column is created through the columns API', async () => {
    const id = (await importCsv('Name\nA\n')).sheet.sheet.id;
    const r = await env.as(JON).post(`/api/sheets/${id}/columns`, { name: 'Job Number', type: 'number', options: { noSeparators: true } });
    assert.equal(r.statusCode, 201, r.body);
    assert.equal(r.json().column.options.noSeparators, true);
  });

  it('rejects empty, legacy .xls and oversized-zip uploads', async () => {
    assert.equal((await env.as(JON).post('/api/imports?filename=a.csv', Buffer.alloc(0), OCTET)).statusCode, 400);
    const xls = Buffer.concat([Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0xa1, 0xb1, 0x1a, 0xe1]), Buffer.alloc(100)]);
    assert.equal((await upload(JON, xls, 'old.xls')).statusCode, 400);
    assert.equal((await upload(JON, Buffer.from('PK\x03\x04garbage'), 'bad.xlsx')).statusCode, 400);
  });
});

describe('import: large file', () => {
  it('imports 6,000 rows quickly with multi-row inserts', async () => {
    const lines = ['ID,Name,Amount,Due'];
    for (let i = 0; i < 6000; i++) lines.push(`${i},Item ${i},${i * 1.5},2025-03-${String((i % 28) + 1).padStart(2, '0')}`);
    const t = Date.now();
    const { sheet, res } = await importCsv(lines.join('\n'), 'big.csv');
    const ms = Date.now() - t;
    assert.equal(res.created, 6000);
    assert.equal(sheet.rows.length, 6000);
    console.log(`      6000-row import took ${ms} ms`);
    assert.ok(ms < 60_000, `too slow: ${ms}`);
  });
});

describe('import into existing sheet', () => {
  it('maps columns, appends, then upserts by key', async () => {
    const base = await importCsv('Key,Val\na,1\nb,2\n', 'e.csv');
    const sheetId = base.res.sheetId as string;
    const run = async (csv: string, mode: string) => {
      const a = (await upload(JON, csv, 'u.csv')).json();
      const r = await env.as(JON).post(`/api/imports/${a.token}/analyze`, { targetSheetId: sheetId });
      assert.equal(r.statusCode, 200, r.body);
      const mapping = r.json().mapping;
      assert.ok(mapping.every((m: any) => m.columnId));
      const out = await env.as(JON).post(`/api/imports/${a.token}/commit-existing`, { sheetId, mode, mapping, keyColumnId: mapping[0].columnId, headerRow: a.headerRow });
      assert.equal(out.statusCode, 200, out.body);
      return out.json();
    };
    const ap = await run('Key,Val\nc,3\n', 'append');
    assert.equal(ap.created, 1);
    const up = await run('Key,Val\nA,10\nd,4\n', 'upsert');
    assert.equal(up.updated, 1);
    assert.equal(up.created, 1);
    const p = await getSheet(sheetId);
    const [k, v] = p.columns.map((c) => c.id);
    const m = Object.fromEntries(p.rows.map((r) => [r.values[k!], r.values[v!]]));
    assert.deepEqual(m, { a: 10, b: 2, c: 3, d: 4 });
  });

  it('enforces permissions', async () => {
    const a = (await upload(CASEY, 'Key\n1\n', 'p.csv')).json();
    const r = await env.as(CASEY).post(`/api/imports/${a.token}/commit-existing`, { sheetId: env.scheduleId, mode: 'append', mapping: [{ index: 0, columnId: null }] });
    assert.equal(r.statusCode, 403);
    const n = await env.as(ALEX).post(`/api/imports/${a.token}/commit-new`, { workspaceId: env.workspaceId, name: 'n', columns: [] });
    assert.ok([403, 404].includes(n.statusCode));
    // tokens are bound to their owner
    const other = await env.as(JON).post(`/api/imports/${a.token}/analyze`, {});
    assert.equal(other.statusCode, 404);
  });
});

describe('export', () => {
  const exp = (email: string, id: string, b: object) => env.as(email).post(`/api/sheets/${id}/export`, b);

  it('xlsx keeps types, number formats, header freeze and hierarchy', async () => {
    const r = await exp(JON, env.scheduleId, { format: 'xlsx' });
    assert.equal(r.statusCode, 200);
    assert.match(String(r.headers['content-disposition']), /\.xlsx/);
    const wb = new ExcelJS.Workbook();
    await wb.xlsx.load(r.rawPayload as never);
    const ws = wb.worksheets[0]!;
    const p = await getSheet(env.scheduleId);
    assert.equal(ws.rowCount, p.rows.length + 1);
    assert.equal((ws.views[0] as { ySplit?: number }).ySplit, 1);
    assert.equal(ws.getRow(1).getCell(1).value, p.columns[0]!.name);
    assert.ok(p.rows.some((x) => x.depth > 0));
    p.rows.forEach((row, i) => assert.equal(ws.getRow(i + 2).outlineLevel ?? 0, Math.min(row.depth, 7)));
    const dateCol = p.columns.findIndex((c) => c.type === 'date');
    if (dateCol >= 0) {
      const withDate = p.rows.findIndex((x) => typeof x.values[p.columns[dateCol]!.id] === 'string');
      const cell = ws.getRow(withDate + 2).getCell(dateCol + 1);
      assert.ok(cell.value instanceof Date);
      assert.ok(String(cell.numFmt).toLowerCase().includes('y'));
    }
  });

  it('round-trips export -> import -> export with equal values', async () => {
    const x = await exp(JON, env.trackerId, { format: 'xlsx' });
    const up = await upload(JON, x.rawPayload, 'rt.xlsx');
    assert.equal(up.statusCode, 200, up.body);
    const a = up.json();
    const res = await env.as(JON).post(`/api/imports/${a.token}/commit-new`, {
      workspaceId: env.workspaceId,
      name: 'Round trip',
      headerRow: a.headerRow,
      hierarchy: true,
      columns: a.columns.map((c: any) => ({ index: c.index, type: c.type, choices: c.options.choices })),
    });
    assert.equal(res.statusCode, 200, res.body);
    const orig = await getSheet(env.trackerId);
    const copy = await getSheet(res.json().sheetId);
    assert.equal(copy.rows.length, orig.rows.length);
    assert.deepEqual(copy.rows.map((r) => r.depth), orig.rows.map((r) => r.depth));
    orig.columns.forEach((oc, i) => {
      if (oc.type === 'formula') return;
      const cc = copy.columns[i]!;
      assert.equal(cc.name, oc.name);
      if (oc.type !== 'dropdown' && oc.type !== 'contact') assert.equal(cc.type, oc.type, oc.name);
      orig.rows.forEach((r, ri) => {
        const o = r.values[oc.id] ?? null;
        const c = copy.rows[ri]!.values[cc.id] ?? null;
        if (typeof o === 'boolean' || o === null) assert.equal(c === false ? null : c, o === false ? null : o, `${oc.name} r${ri}`);
        else assert.equal(c, o, `${oc.name} r${ri}`);
      });
    });
  });

  it('csv honours filters and column selection', async () => {
    const p = await getSheet(env.trackerId);
    const first = p.columns.find((c) => c.isPrimary)!;
    const target = String(p.rows[0]!.values[first.id]);
    const r = await exp(JON, env.trackerId, {
      format: 'csv',
      columnIds: [first.id],
      filter: { match: 'all', showParents: false, conditions: [{ columnId: first.id, operator: 'is', value: target }] },
    });
    assert.equal(r.statusCode, 200);
    const lines = r.body.replace(/^\ufeff/, '').trim().split(/\r?\n/);
    assert.equal(lines[0], first.name);
    assert.ok(lines.length >= 2 && lines.length < p.rows.length + 1);
    assert.ok(lines.slice(1).every((l) => l.includes(target)));
  });

  it('html print view escapes content and sets page CSS', async () => {
    const created = await importCsv('Name\n<script>alert(1)</script>\n');
    const r = await exp(JON, created.res.sheetId, { format: 'html', orientation: 'portrait', paper: 'a4' });
    assert.equal(r.statusCode, 200);
    assert.ok(!r.body.includes('<script>'));
    assert.match(r.body, /size: A4 portrait/);
    assert.match(String(r.headers['content-security-policy']), /default-src 'none'/);
  });

  it('follows the view permission: viewers export, strangers get 404', async () => {
    assert.equal((await exp(CASEY, env.scheduleId, { format: 'csv' })).statusCode, 200);
    assert.equal((await exp(SAM, env.scheduleId, { format: 'xlsx' })).statusCode, 200);
    assert.equal((await exp('nobody@hdrinc.com', env.scheduleId, { format: 'csv' })).statusCode, 404);
    assert.equal((await exp(JON, env.scheduleId, { format: 'pdf' })).statusCode, 400);
  });
});
