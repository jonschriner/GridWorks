import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  applyFilter,
  csvCell,
  dashboardRefs,
  isSafeImageSrc,
  isSafeUrl,
  layoutWidgets,
  mapReportColumns,
  matchSheetColumn,
  parseDashboardDefinition,
  parseReportDefinition,
  parseRichText,
  placeWidget,
  suggestReportColumns,
  reportToCsv,
  type Column,
  type ReportColumn,
} from '../index.js';

const sc = (name: string, type: Column['type'] = 'text', options: Column['options'] = {}): Column => ({ id: `id-${name}`, sheetId: 's', name, type, options, formula: null, position: 0, width: 100, isPrimary: false });
const rc = (id: string, name: string, aliases: string[] = []): ReportColumn => ({ id, name, type: 'text', options: {}, source: 'column', aliases });

describe('column mapping by name', () => {
  const sheetCols = [sc('Task Name'), sc('due  date', 'date'), sc('Status', 'dropdown')];
  it('matches case-insensitively and ignoring extra whitespace', () => {
    assert.equal(matchSheetColumn(rc('a', 'Due Date'), sheetCols)?.id, 'id-due  date');
    assert.equal(matchSheetColumn(rc('a', ' STATUS '), sheetCols)?.id, 'id-Status');
  });
  it('falls back to aliases in order and returns null when nothing matches', () => {
    assert.equal(matchSheetColumn(rc('a', 'Finish', ['Nope', 'Status']), sheetCols)?.id, 'id-Status');
    assert.equal(matchSheetColumn(rc('a', 'Finish'), sheetCols), null);
  });
  it('never maps computed columns', () => {
    assert.equal(matchSheetColumn({ name: 'Task Name', aliases: [], source: 'sheet' }, sheetCols), null);
    assert.deepEqual(Object.keys(mapReportColumns([rc('a', 'Status'), rc('b', 'zzz')], sheetCols)), ['a', 'b']);
  });
  it('suggests the union of columns, most common first, merging dropdown choices', () => {
    const out = suggestReportColumns([
      { columns: [sc('Status', 'dropdown', { choices: ['Open'] }), sc('A')] },
      { columns: [sc('status', 'dropdown', { choices: ['Open', 'Closed'] }), sc('B')] },
    ]);
    assert.deepEqual(out.map((c) => `${c.name}:${c.sheets}`), ['Status:2', 'A:1', 'B:1']);
    assert.deepEqual(out[0].options.choices, ['Open', 'Closed']);
  });
});

const baseDef = () => ({
  sources: [{ type: 'sheet', id: 's1' }, { type: 'sheet', id: 's1' }, { type: 'workspace', id: 'w1' }],
  columns: [rc('c1', 'Status'), { ...rc('c2', 'Cost'), type: 'number' }],
});

describe('parseReportDefinition', () => {
  it('normalises and de-duplicates sources, forces showParents off', () => {
    const r = parseReportDefinition({ ...baseDef(), filter: { match: 'all', conditions: [{ columnId: 'c1', operator: 'is', value: 'Open' }], showParents: true }, summaries: { c2: 'sum' }, sort: [{ columnId: 'c2' }] });
    assert.ok(r.ok);
    if (!r.ok) return;
    assert.equal(r.value.sources.length, 2);
    assert.equal(r.value.filter?.showParents, false);
    assert.deepEqual(r.value.sort, [{ columnId: 'c2', direction: 'asc' }]);
  });
  it('rejects bad input', () => {
    const bad = (patch: object, re: RegExp) => {
      const r = parseReportDefinition({ ...baseDef(), ...patch });
      assert.ok(!r.ok);
      if (!r.ok) assert.match(r.error, re);
    };
    bad({ sources: [] }, /source/);
    bad({ columns: [] }, /column/);
    bad({ columns: [rc('c1', 'A'), rc('c1', 'B')] }, /unique/);
    bad({ columns: [rc('c1', 'A'), rc('c2', ' a ')] }, /Duplicate/);
    bad({ filter: { match: 'all', conditions: [{ columnId: 'zz', operator: 'is', value: 1 }] } }, /unknown column/);
    bad({ summaries: { c1: 'sum' } }, /cannot summarize/);
    bad({ group: [{ columnId: 'c1' }, { columnId: 'c2' }, { columnId: 'c1' }] }, /at most/);
    bad({ sort: [{ columnId: 'nope' }] }, /unknown column/);
    bad({ cfRules: [{ nonsense: true }] }, /./);
    bad({ limit: 0 }, /limit/);
  });
  it('accepts formatting rules over report column ids', () => {
    const rule = { name: 'Late', enabled: true, scope: { type: 'row' }, style: { background: '#FFCCCC' }, condition: { type: 'group', op: 'and', items: [{ type: 'condition', columnId: 'c1', op: 'eq', values: ['Open'] }] } };
    assert.ok(parseReportDefinition({ ...baseDef(), cfRules: [rule] }).ok);
    const wrong = { ...rule, condition: { ...rule.condition, items: [{ type: 'condition', columnId: 'other', op: 'eq', values: ['x'] }] } };
    assert.ok(!parseReportDefinition({ ...baseDef(), cfRules: [wrong] }).ok);
  });
});

describe('report filters reuse the shared filter engine on report column ids', () => {
  it('filters flattened rows', () => {
    const rows = [
      { id: '1', parentId: null, values: { c1: 'Open', c2: 5 } },
      { id: '2', parentId: null, values: { c1: 'Closed', c2: 50 } },
    ];
    const def = { match: 'all' as const, showParents: false, conditions: [{ columnId: 'c2', operator: 'greaterThan' as const, value: 10 }] };
    const out = applyFilter(rows, [{ id: 'c1', type: 'text', options: {} }, { id: 'c2', type: 'number', options: {} }], def, { today: '2026-01-01', me: 'x@y.z' });
    assert.deepEqual(out.rows.map((r) => r.id), ['2']);
  });
});

describe('csv', () => {
  it('quotes, escapes and neutralises formulas', () => {
    assert.equal(csvCell('a,b'), '"a,b"');
    assert.equal(csvCell('say "hi"'), '"say ""hi"""');
    assert.equal(csvCell('=HYPERLINK("x")'), '"\'=HYPERLINK(""x"")"');
    assert.equal(csvCell('@SUM(A1)'), "'@SUM(A1)");
    assert.equal(csvCell(-5), '-5');
    assert.equal(csvCell(true), 'Yes');
    assert.equal(csvCell(null), '');
    assert.equal(reportToCsv(['A', 'B'], [[1, 'x'], [null, 'y']]), 'A,B\r\n1,x\r\n,y\r\n');
  });
});

describe('dashboard layout', () => {
  const w = (id: string, x: number, y: number, ww = 4, h = 4) => ({ id, x, y, w: ww, h });
  const noOverlap = (ws: { x: number; y: number; w: number; h: number }[]) =>
    ws.every((a, i) => ws.every((b, j) => i === j || a.x + a.w <= b.x || b.x + b.w <= a.x || a.y + a.h <= b.y || b.y + b.h <= a.y));

  it('pushes widgets down and keeps the dragged one in place', () => {
    const out = placeWidget([w('a', 0, 0), w('b', 4, 0), w('c', 0, 4)], 'b', { x: 0, y: 0, w: 4, h: 4 });
    const by = Object.fromEntries(out.map((o) => [o.id, o]));
    assert.deepEqual([by.b.x, by.b.y], [0, 0]);
    assert.ok(by.a.y >= 4 && by.c.y >= 4);
    assert.ok(noOverlap(out));
  });
  it('pulls widgets up into free space', () => {
    const out = layoutWidgets([w('a', 0, 10), w('b', 4, 3)]);
    assert.deepEqual(out.map((o) => o.y), [0, 0]);
  });
  it('clamps to the 12-column grid', () => {
    const [o] = layoutWidgets([{ id: 'a', x: 20, y: -3, w: 30, h: 0 }]);
    assert.deepEqual(o, { id: 'a', x: 0, y: 0, w: 12, h: 1 });
    const [p] = layoutWidgets([{ id: 'a', x: 11, y: 0, w: 4, h: 2 }]);
    assert.equal(p.x, 8);
  });
  it('resolves arbitrary overlaps without collisions', () => {
    const many = Array.from({ length: 12 }, (_, i) => w(`w${i}`, (i * 3) % 12, i % 3, 5, 3));
    assert.ok(noOverlap(layoutWidgets(many)));
    assert.ok(noOverlap(placeWidget(many, 'w5', { x: 2, y: 1, w: 8, h: 6 })));
  });
});

describe('parseDashboardDefinition', () => {
  const chart = { id: 'c', type: 'chart', chartType: 'bar', source: { type: 'report', reportId: 'r1' }, spec: { categoryColumnId: 'a', agg: 'count' } };
  it('accepts every widget type and lists data references', () => {
    const r = parseDashboardDefinition({
      widgets: [
        chart,
        { id: 'm', type: 'metric', source: { type: 'sheet', sheetId: 's1' }, agg: 'sum', columnId: 'x', format: 'currency' },
        { id: 'r', type: 'report', reportId: 'r2' },
        { id: 's', type: 'sheet', sheetId: 's2', maxRows: 9999 },
        { id: 't', type: 'text', text: '# Hi' },
        { id: 'i', type: 'image', src: 'https://example.com/a.png', alt: 'a' },
        { id: 'sc', type: 'shortcut', links: [{ label: 'Home', target: { type: 'url', url: 'https://example.com' } }, { label: 'S', target: { type: 'sheet', id: 's3' } }] },
        { id: 'ti', type: 'title', title: 'Hello', background: '#112233' },
      ],
    });
    assert.ok(r.ok, JSON.stringify(r));
    if (!r.ok) return;
    assert.equal(r.value.widgets.length, 8);
    assert.equal((r.value.widgets[3] as { maxRows: number }).maxRows, 200);
    const refs = dashboardRefs(r.value);
    assert.deepEqual(refs.sheetIds.sort(), ['s1', 's2']);
    assert.deepEqual(refs.reportIds.sort(), ['r1', 'r2']);
  });
  it('rejects malformed and unsafe widgets', () => {
    const bad = (w: object, re: RegExp) => {
      const r = parseDashboardDefinition({ widgets: [w] });
      assert.ok(!r.ok);
      if (!r.ok) assert.match(r.error, re);
    };
    bad({ id: 'x', type: 'nope' }, /Unknown widget/);
    bad({ ...chart, spec: { categoryColumnId: 'a', agg: 'sum' } }, /value column/);
    bad({ ...chart, chartType: 'radar' }, /chart type/);
    bad({ ...chart, source: { type: 'url' } }, /data source/);
    bad({ id: 'i', type: 'image', src: 'javascript:alert(1)' }, /image/);
    bad({ id: 'i', type: 'image', src: 'data:image/svg+xml;base64,AAAA' }, /image/);
    bad({ id: 'sc', type: 'shortcut', links: [{ label: 'x', target: { type: 'url', url: 'javascript:alert(1)' } }] }, /shortcut/);
    bad({ id: 'ti', type: 'title', title: 't', background: 'red' }, /colour/);
    bad({ id: 'bad id!', type: 'text' }, /id/);
    assert.ok(!parseDashboardDefinition({ widgets: [{ id: 'a', type: 'text' }, { id: 'a', type: 'text' }] }).ok);
    assert.ok(!parseDashboardDefinition({ widgets: Array.from({ length: 51 }, (_, i) => ({ id: `w${i}`, type: 'text' })) }).ok);
  });
});

describe('safe urls and rich text', () => {
  it('only allows safe schemes', () => {
    assert.ok(isSafeUrl('https://a.b/c'));
    assert.ok(isSafeUrl('/sheets/1'));
    assert.ok(isSafeUrl('mailto:a@b.c'));
    for (const bad of ['javascript:alert(1)', 'data:text/html,x', '//evil.com', 'ftp://x', ' https://x', 'JaVaScRiPt:1']) assert.ok(!isSafeUrl(bad), bad);
    assert.ok(isSafeImageSrc('data:image/png;base64,iVBORw0KGgo='));
    assert.ok(!isSafeImageSrc('mailto:a@b.c'));
  });
  it('parses headings, lists, and inline marks', () => {
    const b = parseRichText('# Title\n\nSome **bold** and *it* and `code` [site](https://x.io)\n- one\n- two\n\n1. first');
    assert.deepEqual(b.map((x) => x.t), ['h', 'p', 'ul', 'ol']);
    const p = b[1] as { children: { t: string }[] };
    assert.deepEqual(p.children.map((c) => c.t), ['text', 'bold', 'text', 'italic', 'text', 'code', 'text', 'link']);
    assert.equal((b[2] as { items: unknown[] }).items.length, 2);
  });
  it('drops unsafe links and never emits html', () => {
    const b = parseRichText('[x](javascript:alert(1)) <script>alert(1)</script>');
    const flat = JSON.stringify(b);
    assert.ok(!flat.includes('"link"'));
    assert.ok(flat.includes('<script>')); // kept as inert text; React escapes it
  });
});
