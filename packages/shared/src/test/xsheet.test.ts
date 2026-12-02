import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  computeSheet,
  createEvalShared,
  createEvaluator,
  parseFormula,
  referencedColumns,
  referencedXRefs,
  renameColumnInFormula,
  renameXRefInFormula,
  validateFormula,
  type CellValue,
  type EngineColumn,
  type EngineRow,
  type XRefResult,
} from '../index.js';

const TODAY = { today: '2026-01-15' };

/** One-column-per-name sheet; the first column is `a`, the next `b`... `types` are all text. */
function sheet(names: string[], data: (CellValue | undefined)[][], formulas: Record<string, string> = {}) {
  const columns: EngineColumn[] = names.map((n, i) =>
    formulas[n] ? { id: `c${i}`, name: n, type: 'formula', formula: formulas[n] } : { id: `c${i}`, name: n, type: 'text' },
  );
  const rows: EngineRow[] = data.map((r, i) => ({
    id: `r${i}`,
    parentId: null,
    cells: Object.fromEntries(r.map((v, j) => [`c${j}`, v ?? undefined])),
  }));
  return { columns, rows };
}

/** Evaluate `formula` in a column of a sheet with `sources` exposed as {Name} references. */
function withRefs(
  names: string[],
  data: (CellValue | undefined)[][],
  formula: string,
  refs: Record<string, { names: string[]; data: (CellValue | undefined)[][]; cols: number[] }>,
): CellValue[] {
  const s = sheet([...names, 'F'], data, { F: formula });
  const out = computeSheet(s.columns, s.rows, {
    ...TODAY,
    xref: (name): XRefResult | undefined => {
      const r = refs[name];
      if (!r) return undefined;
      const src = sheet(r.names, r.data);
      const ev = createEvaluator(src.columns, src.rows);
      const values: CellValue[] = [];
      for (const row of src.rows) for (const c of r.cols) values.push(ev.value(row.id, `c${c}`));
      return { cols: r.cols.length, values };
    },
  });
  return s.rows.map((r) => out.get(r.id)![`c${names.length}`]);
}

const people = {
  names: ['Name', 'Email', 'Hours', 'Dept'],
  data: [
    ['Ann', 'ann@x.com', 10, 'Eng'],
    ['Bob', 'bob@x.com', 20, 'Ops'],
    ['Cy', 'cy@x.com', 30, 'Eng'],
    ['Di', null, 5, 'Ops'],
  ] as (CellValue | undefined)[][],
};
const refs = {
  Name: { ...people, cols: [0] },
  Email: { ...people, cols: [1] },
  Hours: { ...people, cols: [2] },
  Dept: { ...people, cols: [3] },
  Table: { ...people, cols: [0, 1, 2] },
};

describe('cross-sheet syntax', () => {
  it('parses {refs}, @cell, column and row ranges', () => {
    assert.deepEqual(parseFormula('{My Range}'), { k: 'xref', name: 'My Range' });
    assert.deepEqual(parseFormula('@cell'), { k: 'cell' });
    assert.deepEqual(parseFormula('[A]:[B]'), { k: 'colrange', from: 'A', to: 'B' });
    assert.deepEqual(parseFormula('[A]@row:[B]@row'), { k: 'rowrange', from: 'A', to: 'B' });
    assert.deepEqual(parseFormula('[A]@row'), { k: 'ref', name: 'A' });
  });
  it('rejects unterminated and empty references', () => {
    assert.throws(() => parseFormula('{abc'));
    assert.throws(() => parseFormula('{ }'));
  });
  it('collects referenced columns and refs, including those inside ranges', () => {
    const f = '=INDEX(COLLECT({R 1}, {R 2}, [Key]@row), 1) & JOIN([A]@row:[C]@row)';
    assert.deepEqual(referencedXRefs(f), ['R 1', 'R 2']);
    assert.deepEqual(referencedColumns(f).sort(), ['A', 'C', 'Key']);
  });
  it('renames refs without touching columns or strings, and columns without touching refs', () => {
    const f = '=SUM({Old}) + [Old] + LEN("{Old}")';
    assert.equal(renameXRefInFormula(f, 'old', 'New'), '=SUM({New}) + [Old] + LEN("{Old}")');
    assert.equal(renameColumnInFormula(f, 'Old', 'New'), '=SUM({Old}) + [New] + LEN("{Old}")');
  });
  it('validates {refs} only when the reference names are supplied', () => {
    assert.equal(validateFormula('=SUM({A})', []), null);
    assert.equal(validateFormula('=SUM({A})', [], ['a']), null);
    assert.match(validateFormula('=SUM({B})', [], ['a'])!, /Unknown cross-sheet reference \{B\}/);
    assert.match(validateFormula('=COUNTIF([X]:[Y], 1)', ['X']) ?? '', /Unknown column in range/);
  });
});

describe('cross-sheet functions', () => {
  it('aggregates a referenced range', () => {
    assert.deepEqual(withRefs(['K'], [['x']], 'SUM({Hours})', refs), [65]);
    assert.deepEqual(withRefs(['K'], [['x']], 'AVG({Hours})', refs), [16.25]);
    assert.deepEqual(withRefs(['K'], [['x']], 'MAX({Hours}) - MIN({Hours})', refs), [25]);
    assert.deepEqual(withRefs(['K'], [['x']], 'COUNT({Email})', refs), [3]);
  });
  it('INDEX/COLLECT looks up by key and reports #NO MATCH when nothing collects', () => {
    const f = 'INDEX(COLLECT({Email}, {Name}, [K]@row), 1)';
    assert.deepEqual(withRefs(['K'], [['Bob'], ['bob'], ['Zed']], f, refs), ['bob@x.com', 'bob@x.com', '#NO MATCH']);
    assert.deepEqual(withRefs(['K'], [['Zed']], `IFERROR(${f}, "none")`, refs), ['none']);
  });
  it('INDEX validates its position', () => {
    assert.deepEqual(withRefs(['K'], [['x']], 'INDEX({Name}, 2)', refs), ['Bob']);
    assert.deepEqual(withRefs(['K'], [['x']], 'INDEX({Name}, 9)', refs), ['#INVALID REF']);
    assert.deepEqual(withRefs(['K'], [['x']], 'INDEX({Name}, 0)', refs), ['#INVALID REF']);
    assert.deepEqual(withRefs(['K'], [['x']], 'INDEX({Table}, 3, 3)', refs), [30]);
  });
  it('MATCH supports exact, ascending and descending lookups', () => {
    assert.deepEqual(withRefs(['K'], [['x']], 'MATCH("cy", {Name})', refs), [3]);
    assert.deepEqual(withRefs(['K'], [['x']], 'MATCH("zz", {Name})', refs), ['#NO MATCH']);
    assert.deepEqual(withRefs(['K'], [['x']], 'MATCH(25, {Hours}, 1)', refs), [2]);
    assert.deepEqual(withRefs(['K'], [['x']], 'MATCH(25, {Hours}, -1)', refs), [3]);
  });
  it('VLOOKUP reads a column of a referenced table', () => {
    assert.deepEqual(withRefs(['K'], [['Cy'], ['nobody']], 'VLOOKUP([K]@row, {Table}, 3)', refs), [30, '#NO MATCH']);
    assert.deepEqual(withRefs(['K'], [['Cy']], 'VLOOKUP([K]@row, {Table}, 4)', refs), ['#INVALID REF']);
  });
  it('SUMIF/COUNTIF/AVERAGEIF take criteria values and operators', () => {
    assert.deepEqual(withRefs(['K'], [['Eng']], 'SUMIF({Dept}, [K]@row, {Hours})', refs), [40]);
    assert.deepEqual(withRefs(['K'], [['x']], 'COUNTIF({Hours}, ">=10")', refs), [3]);
    assert.deepEqual(withRefs(['K'], [['x']], 'COUNTIF({Dept}, "<>Eng")', refs), [2]);
    assert.deepEqual(withRefs(['K'], [['x']], 'COUNTIF({Name}, "?i")', refs), [1]);
    assert.deepEqual(withRefs(['K'], [['x']], 'COUNTIF({Email}, "")', refs), [1]);
    assert.deepEqual(withRefs(['K'], [['x']], 'AVERAGEIF({Dept}, "Ops", {Hours})', refs), [12.5]);
    assert.deepEqual(withRefs(['K'], [['x']], 'AVERAGEIF({Dept}, "None", {Hours})', refs), ['#DIV/0']);
  });
  it('SUMIFS/COUNTIFS/AVERAGEIFS combine criteria', () => {
    assert.deepEqual(withRefs(['K'], [['x']], 'SUMIFS({Hours}, {Dept}, "Eng", {Hours}, ">10")', refs), [30]);
    assert.deepEqual(withRefs(['K'], [['x']], 'COUNTIFS({Dept}, "Ops", {Name}, "D*")', refs), [1]);
    assert.deepEqual(withRefs(['K'], [['x']], 'AVERAGEIFS({Hours}, {Dept}, "Eng", {Name}, "<>Ann")', refs), [30]);
  });
  it('@cell criteria are expressions evaluated per element', () => {
    assert.deepEqual(withRefs(['K'], [['x']], 'COUNTIF({Hours}, AND(@cell > 5, @cell < 30))', refs), [2]);
    assert.deepEqual(withRefs(['K'], [['x']], 'JOIN(COLLECT({Name}, {Email}, ISBLANK(@cell)), "/")', refs), ['Di']);
  });
  it('JOIN joins non-blank values with a delimiter', () => {
    assert.deepEqual(withRefs(['K'], [['x']], 'JOIN({Email}, "; ")', refs), ['ann@x.com; bob@x.com; cy@x.com']);
    assert.deepEqual(withRefs(['K'], [['x']], 'JOIN(COLLECT({Name}, {Dept}, "Eng"))', refs), ['Ann, Cy']);
  });
  it('a range in a scalar position is an error, an unknown reference is #INVALID REF', () => {
    assert.deepEqual(withRefs(['K'], [['x']], '{Hours} + 1', refs), ['#ERROR']);
    assert.deepEqual(withRefs(['K'], [['x']], 'SUM({Nope})', refs), ['#INVALID REF']);
  });
  it('errors in the source range propagate through aggregates but are skipped by criteria', () => {
    const src = sheet(['V', 'W'], [[1], [2]], { W: '1/0' });
    const srcEv = createEvaluator(src.columns, src.rows);
    const xref = () => ({ cols: 1, values: src.rows.map((row) => srcEv.value(row.id, 'c1')) });
    const dest = sheet(['K', 'F', 'G'], [['x']], { F: 'SUM({W})', G: 'COUNTIF({W}, ">0")' });
    const out = computeSheet(dest.columns, dest.rows, { xref });
    assert.equal(out.get('r0')!.c1, '#DIV/0');
    assert.equal(out.get('r0')!.c2, 0);
  });
});

describe('same-sheet ranges', () => {
  const cols: EngineColumn[] = [
    { id: 'a', name: 'ID', type: 'text' },
    { id: 'b', name: 'Dup', type: 'formula', formula: 'IF(COUNTIF([ID]:[ID], [ID]@row) > 1, "High", "")' },
    { id: 'c', name: 'Qty', type: 'number' },
    { id: 'd', name: 'Cost', type: 'number' },
    { id: 'e', name: 'Joined', type: 'formula', formula: 'JOIN([ID]@row:[Cost]@row, "|")' },
    { id: 'f', name: 'Total', type: 'formula', formula: 'SUM([Qty]:[Qty])' },
  ];
  const rows: EngineRow[] = [
    { id: '1', parentId: null, cells: { a: 'x', c: 2, d: 3 } },
    { id: '2', parentId: null, cells: { a: 'y', c: 4 } },
    { id: '3', parentId: null, cells: { a: 'x', c: 1 } },
  ];
  it('COUNTIF over a column range finds duplicates', () => {
    const out = computeSheet(cols, rows);
    assert.deepEqual(['1', '2', '3'].map((id) => out.get(id)!.b), ['High', '', 'High']);
  });
  it('a row range spans columns and a column range sums a whole column', () => {
    const out = computeSheet(cols, rows);
    assert.equal(out.get('1')!.e, 'x|High|2|3');
    assert.equal(out.get('1')!.f, 7);
  });
  it('a column range that includes its own column is circular', () => {
    const self: EngineColumn[] = [{ id: 'q', name: 'Q', type: 'formula', formula: 'SUM([Q]:[Q])' }];
    assert.equal(computeSheet(self, [{ id: 'r', parentId: null, cells: {} }]).get('r')!.q, '#CIRCULAR');
  });
});

describe('cross-sheet cycles and cost', () => {
  /** Two sheets whose evaluators share state and resolve each other's {refs}. */
  function pair(aFormula: string, bFormula: string, budget?: number) {
    const shared = createEvalShared(budget);
    const a = sheet(['V', 'F'], [[1], [2]], { F: aFormula });
    const b = sheet(['V', 'F'], [[10], [20]], { F: bFormula });
    const evs: Record<string, ReturnType<typeof createEvaluator>> = {};
    const mk = (scope: string, s: ReturnType<typeof sheet>, other: () => ReturnType<typeof sheet>, otherScope: string) =>
      createEvaluator(s.columns, s.rows, {
        ...TODAY,
        shared,
        scope,
        xref: (name) => {
          const o = other();
          const col = name === 'OtherF' ? 'c1' : 'c0';
          return { cols: 1, values: o.rows.map((r) => evs[otherScope].value(r.id, col)) };
        },
      });
    evs.A = mk('A', a, () => b, 'B');
    evs.B = mk('B', b, () => a, 'A');
    return { a, b, evs };
  }

  it('resolves legitimate two-way references between different columns', () => {
    const { a, evs } = pair('SUM({OtherV})', 'SUM({OtherV})');
    assert.equal(evs.A.value(a.rows[0].id, 'c1'), 30);
    assert.equal(evs.B.value(a.rows[0].id, 'c1'), 3);
  });
  it('flags a cell that depends on itself through another sheet', () => {
    const { a, b, evs } = pair('SUM({OtherF})', 'SUM({OtherF})');
    assert.equal(evs.A.value(a.rows[0].id, 'c1'), '#CIRCULAR REFERENCE');
    assert.equal(evs.B.value(b.rows[0].id, 'c1'), '#CIRCULAR REFERENCE');
  });
  it('stops range scans that exceed the cost budget with #LIMIT', () => {
    const { a, evs } = pair('COUNTIF({OtherV}, ">0")', '1', 1);
    assert.equal(evs.A.value(a.rows[0].id, 'c1'), '#LIMIT');
  });
});
