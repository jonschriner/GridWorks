import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeSheet,
  createEvalShared,
  createEvaluator,
  evaluateFormula,
  type CellValue,
  type EngineColumn,
  type EngineRow,
  type XRefResult,
} from '../index.js';

const ev = (f: string, v: Record<string, string | number | boolean | null> = {}) => evaluateFormula(f, v, { today: '2026-01-15' });

describe('formula functions: predicates and conversion', () => {
  it('ISEVEN / ISODD', () => {
    assert.equal(ev('ISEVEN(4)'), true);
    assert.equal(ev('ISEVEN(7)'), false);
    assert.equal(ev('ISODD(7)'), true);
    assert.equal(ev('ISODD(-3)'), true);
    assert.equal(ev('ISEVEN("abc")'), '#VALUE');
  });
  it('type predicates tolerate errors', () => {
    assert.equal(ev('ISNUMBER(5)'), true);
    assert.equal(ev('ISNUMBER("x")'), false);
    assert.equal(ev('ISTEXT("x")'), true);
    assert.equal(ev('ISTEXT(5)'), false);
    assert.equal(ev('ISDATE(DATE(2026, 1, 2))'), true);
    assert.equal(ev('ISBOOLEAN(TRUE)'), true);
    assert.equal(ev('ISNUMBER(1/0)'), false);
  });
  it('VALUE parses numbers, currency, percent and dates', () => {
    assert.equal(ev('VALUE("42")'), 42);
    assert.equal(ev('VALUE("$1,234.50")'), 1234.5);
    assert.equal(ev('VALUE("50%")'), 0.5);
    assert.equal(ev('VALUE("(5)")'), -5);
    assert.equal(ev('VALUE("3/4/2026")'), '2026-03-04');
    assert.equal(ev('VALUE("abc")'), '#VALUE');
  });
  it('CONTAINS / HAS / COUNTM', () => {
    assert.equal(ev('CONTAINS("ell", "Hello")'), true);
    assert.equal(ev('CONTAINS("ELL", "Hello")'), true);
    assert.equal(ev('CONTAINS("z", "Hello")'), false);
    assert.equal(ev('HAS("a, b, c", "B")'), true);
    assert.equal(ev('HAS("ab, c", "a")'), false);
    assert.equal(ev('COUNTM("a, b, c")'), 3);
  });
});

describe('formula functions: dates', () => {
  it('DAY / MONTH / YEAR / YEARDAY / DATEONLY', () => {
    assert.equal(ev('MONTH(DATE(2026, 3, 9))'), 3);
    assert.equal(ev('YEAR(DATE(2026, 3, 9))'), 2026);
    assert.equal(ev('DAY(DATE(2026, 3, 9))'), 9);
    assert.equal(ev('YEARDAY(DATE(2026, 3, 1))'), 60);
    assert.equal(ev('DATEONLY("2026-03-09T10:00:00Z")'), '2026-03-09');
    assert.equal(ev('MONTH("nope")'), '#VALUE');
  });
  it('WEEKDAY / WEEKNUMBER', () => {
    // 2026-01-15 is a Thursday.
    assert.equal(ev('WEEKDAY(TODAY())'), 5);
    assert.equal(ev('WEEKDAY(TODAY(), 2)'), 4);
    assert.equal(ev('WEEKDAY(TODAY(), 3)'), 3);
    // Jan 1 2026 is a Thursday: week 1 ends Saturday Jan 3.
    assert.equal(ev('WEEKNUMBER(DATE(2026, 1, 3))'), 1);
    assert.equal(ev('WEEKNUMBER(DATE(2026, 1, 4))'), 2);
    assert.equal(ev('WEEKNUMBER(TODAY())'), 3);
  });
  it('NETWORKDAYS / WORKDAY skip weekends and holidays', () => {
    // Mon 2026-01-12 .. Mon 2026-01-19 inclusive: 6 weekdays.
    assert.equal(ev('NETWORKDAYS(DATE(2026, 1, 12), DATE(2026, 1, 19))'), 6);
    assert.equal(ev('NETWORKDAYS(DATE(2026, 1, 12), DATE(2026, 1, 19), DATE(2026, 1, 14))'), 5);
    assert.equal(ev('NETWORKDAYS(DATE(2026, 1, 19), DATE(2026, 1, 12))'), -6);
    assert.equal(ev('WORKDAY(DATE(2026, 1, 16), 1)'), '2026-01-19');
    assert.equal(ev('WORKDAY(DATE(2026, 1, 19), -1)'), '2026-01-16');
    assert.equal(ev('WORKDAY(DATE(2026, 1, 12), 0)'), '2026-01-12');
  });
});

describe('formula functions: text and math', () => {
  it('LEFT / RIGHT / MID / FIND / SEARCH', () => {
    assert.equal(ev('LEFT("Hello", 2)'), 'He');
    assert.equal(ev('LEFT("Hello")'), 'H');
    assert.equal(ev('RIGHT("Hello", 3)'), 'llo');
    assert.equal(ev('MID("Hello", 2, 3)'), 'ell');
    assert.equal(ev('FIND("l", "Hello")'), 3);
    assert.equal(ev('FIND("L", "Hello")'), 0);
    assert.equal(ev('SEARCH("L", "Hello")'), 3);
    assert.equal(ev('SEARCH("h*o", "Say Hello")'), 5);
  });
  it('PROPER / TRIM / CLEAN / CHAR / CODE / CONCATENATE / REPLACE / EXACT', () => {
    assert.equal(ev('PROPER("jOHN o\'brien")'), "John O'Brien");
    assert.equal(ev('TRIM("  a   b ")'), 'a b');
    assert.equal(ev('CHAR(65)'), 'A');
    assert.equal(ev('CODE("A")'), 65);
    assert.equal(ev('CONCATENATE("a", 1, "b")'), 'a1b');
    assert.equal(ev('REPLACE("abcdef", 2, 3, "X")'), 'aXef');
    assert.equal(ev('EXACT("a", "A")'), false);
  });
  it('rounding and arithmetic', () => {
    assert.equal(ev('ROUNDUP(2.341, 2)'), 2.35);
    assert.equal(ev('ROUNDDOWN(-2.349, 2)'), -2.34);
    assert.equal(ev('MOD(-7, 3)'), 2);
    assert.equal(ev('MOD(5, 0)'), '#DIV/0');
    assert.equal(ev('SQRT(16)'), 4);
    assert.equal(ev('SQRT(-1)'), '#VALUE');
    assert.equal(ev('POWER(2, 10)'), 1024);
    assert.equal(ev('LOG(1000)'), 3);
    assert.equal(ev('LOG(8, 2)'), 3);
    assert.equal(ev('LN(1)'), 0);
    assert.equal(ev('CEILING(4.2)'), 5);
    assert.equal(ev('CEILING(4.2, 0.5)'), 4.5);
    assert.equal(ev('FLOOR(4.7, 2)'), 4);
  });
  it('statistics', () => {
    assert.equal(ev('MEDIAN(1, 9, 3, 4)'), 3.5);
    assert.equal(ev('STDEVP(2, 4, 4, 4, 5, 5, 7, 9)'), 2);
    assert.equal(ev('STDEV(1)'), '#DIV/0');
    assert.equal(ev('PRODUCT(2, 3, 4)'), 24);
    assert.equal(ev('LARGE(JOIN("x"), 1)'), '#VALUE');
    assert.equal(ev('COUNTA(1, "", "a")'), 2);
  });
});

describe('hierarchy functions', () => {
  const columns: EngineColumn[] = [
    { id: 'v', name: 'V', type: 'number' },
    { id: 'f', name: 'F', type: 'formula', formula: '' },
  ];
  const rows: EngineRow[] = [
    { id: 'p', parentId: null, cells: { v: 1 } },
    { id: 'c1', parentId: 'p', cells: { v: 2 } },
    { id: 'c2', parentId: 'p', cells: { v: 4 } },
    { id: 'g', parentId: 'c1', cells: { v: 8 } },
    { id: 'q', parentId: null, cells: { v: 16 } },
  ];
  const run = (formula: string, id: string) => {
    const cols = [columns[0], { ...columns[1], formula }];
    return computeSheet(cols, rows).get(id)!.f;
  };
  it('DESCENDANTS / ANCESTORS / SIBLINGS', () => {
    assert.equal(run('SUM(DESCENDANTS([V]@row))', 'p'), 14);
    assert.equal(run('SUM(ANCESTORS([V]@row))', 'g'), 3);
    assert.equal(run('SUM(SIBLINGS([V]@row))', 'c1'), 4);
    assert.equal(run('SUM(SIBLINGS([V]@row))', 'p'), 16);
  });
});

describe('cross-sheet evaluation cost', () => {
  const N = 10_000;
  const src: EngineRow[] = Array.from({ length: N }, (_, i) => ({ id: `s${i}`, parentId: null, cells: { k: `K${i % 5000}`, v: i } }));
  const srcCols: EngineColumn[] = [
    { id: 'k', name: 'Key', type: 'text' },
    { id: 'v', name: 'Val', type: 'number' },
  ];
  const xref = (name: string): XRefResult | undefined => {
    if (name !== 'Src' && name !== 'Keys') return undefined;
    const e = createEvaluator(srcCols, src);
    const colIds = name === 'Src' ? ['k', 'v'] : ['k'];
    const values: CellValue[] = [];
    for (const r of src) for (const c of colIds) values.push(e.value(r.id, c));
    return { cols: colIds.length, values };
  };
  const destCols = (formula: string): EngineColumn[] => [
    { id: 'k', name: 'Key', type: 'text' },
    { id: 'f', name: 'F', type: 'formula', formula },
  ];
  const destRows: EngineRow[] = Array.from({ length: N }, (_, i) => ({ id: `d${i}`, parentId: null, cells: { k: i % 2 ? `k${i % 5000}` : `NOPE${i}` } }));
  const evalDest = (formula: string) => {
    const t0 = Date.now();
    const out = computeSheet(destCols(formula), destRows, { xref, shared: createEvalShared(), today: '2026-01-15' });
    return { out, ms: Date.now() - t0 };
  };

  it('indexed VLOOKUP/MATCH across 10k x 10k rows stays within budget; matching is case-insensitive', () => {
    const { out, ms } = evalDest('VLOOKUP([Key]@row, {Src}, 2, false)');
    const vals = destRows.map((r) => out.get(r.id)!.f);
    assert.equal(vals[1], 1); // "k1" matches "K1" case-insensitively
    assert.equal(vals[0], '#NO MATCH');
    assert.equal(vals.filter((v) => v === '#LIMIT').length, 0);
    assert.ok(ms < 5000, `took ${ms}ms`);
  });

  it('indexed COUNTIF/COLLECT over 10k rows does not hit #LIMIT', () => {
    const { out } = evalDest('COUNTIF({Keys}, [Key]@row) + COUNT(COLLECT({Keys}, {Keys}, [Key]@row))');
    const vals = destRows.map((r) => out.get(r.id)!.f);
    assert.equal(vals.filter((v) => v === '#LIMIT').length, 0);
    assert.equal(vals[1], 4); // "k1" matches both "K1" rows (case-insensitive), counted by COUNTIF and COLLECT
  });

  it('a runaway wildcard scan is still guarded by the budget', () => {
    const wild: EngineColumn[] = [
      { id: 'k', name: 'Key', type: 'text' },
      { id: 'f', name: 'F', type: 'formula', formula: 'COUNTIF([Key]:[Key], "K*")' },
    ];
    const out = computeSheet(wild, src.slice(0, 2000).map((r) => ({ ...r, cells: { k: r.cells.k } })), { shared: createEvalShared(1_000_000) });
    const limited = [...out.values()].filter((v) => v.f === '#LIMIT').length;
    assert.ok(limited > 0);
  });

  it('single-column COUNTIF with equality is indexed and correct', () => {
    const cols: EngineColumn[] = [
      { id: 'k', name: 'Key', type: 'text' },
      { id: 'f', name: 'F', type: 'formula', formula: 'COUNTIF([Key]:[Key], [Key]@row)' },
    ];
    const rows: EngineRow[] = Array.from({ length: 5000 }, (_, i) => ({ id: `r${i}`, parentId: null, cells: { k: `x${i % 100}` } }));
    const out = computeSheet(cols, rows, { shared: createEvalShared(2_000_000) });
    assert.equal(out.get('r0')!.f, 50);
    assert.equal([...out.values()].filter((v) => v.f === '#LIMIT').length, 0);
  });

  it('COUNTIF treats checked boxes as 1 and unchecked as 0', () => {
    const cols: EngineColumn[] = [
      { id: 'd', name: 'Done', type: 'checkbox' },
      { id: 'a', name: 'On', type: 'formula', formula: 'COUNTIF([Done]:[Done], 1)' },
      { id: 'b', name: 'True', type: 'formula', formula: 'COUNTIF([Done]:[Done], true)' },
      { id: 'c', name: 'Off', type: 'formula', formula: 'COUNTIF([Done]:[Done], 0)' },
    ];
    const rows: EngineRow[] = [true, true, false].map((d, i) => ({ id: `r${i}`, parentId: null, cells: { d } }));
    const out = computeSheet(cols, rows, { shared: createEvalShared(100_000) });
    assert.deepEqual([out.get('r0')!.a, out.get('r0')!.b, out.get('r0')!.c], [2, 2, 1]);
  });
});
