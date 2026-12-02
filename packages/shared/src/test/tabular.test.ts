import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { defaultNoSeparators, detectHeaderRow, inferColumnType, levelsToParents, parseCsv, parseNumberText, parseImportDate, toCsv, toExcelFormula } from '../index.js';

describe('defaultNoSeparators', () => {
  it('flags identifier-like column names only', () => {
    for (const n of ['HDR Project Number', 'Doc ID', 'Job No.', 'ProjectID', 'Item #', 'Invoice number']) assert.equal(defaultNoSeparators(n), true, n);
    for (const n of ['Paid', 'Width', 'Qty', 'Cost', 'Numbers of units', 'Total']) assert.equal(defaultNoSeparators(n), false, n);
  });
});

describe('csv', () => {
  it('parses quotes, embedded newlines, BOM and semicolon delimiter', () => {
    assert.deepEqual(parseCsv('\ufeffa,b\r\n"x, y","l1\nl2"\r\n'), [['a', 'b'], ['x, y', 'l1\nl2']]);
    assert.deepEqual(parseCsv('a;b\n1;2'), [['a', 'b'], ['1', '2']]);
  });
  it('round-trips awkward values', () => {
    const rows = [['a"b', 'c,d', 'e\nf', '']];
    assert.deepEqual(parseCsv(toCsv(rows)), rows);
  });
});

describe('type inference', () => {
  it('detects numbers, currency, percent, dates, checkbox, contacts', () => {
    assert.equal(inferColumnType(['1', '2.5', '3']).type, 'number');
    assert.equal(inferColumnType(['$1.00', '$2.00']).type, 'number');
    assert.equal(inferColumnType(['5%', '10%']).type, 'percent');
    assert.equal(inferColumnType(['2025-01-02', '2025-02-03']).type, 'date');
    assert.equal(inferColumnType(['yes', 'no', 'yes']).type, 'checkbox');
    assert.equal(inferColumnType(['a@b.com', 'c@d.org']).type, 'contact');
    assert.equal(inferColumnType(['abc', '12']).type, 'text');
  });
  it('treats ZIP-like leading-zero strings as text', () => {
    assert.equal(inferColumnType(['01234', '00123']).type, 'text');
  });
});

describe('parsing helpers', () => {
  it('parses numbers and dates', () => {
    assert.equal(parseNumberText('(1,234.5)'), -1234.5);
    assert.equal(parseNumberText('abc'), null);
    assert.equal(parseImportDate('3/4/2025', 'mdy'), '2025-03-04');
  });
  it('detects a header row below a title block', () => {
    assert.equal(detectHeaderRow([['Report'], [], ['Name', 'Qty'], ['a', 1], ['b', 2]]), 3);
    assert.equal(detectHeaderRow([['a', 1], ['b', 2]]), 0);
  });
  it('turns levels into parents', () => {
    assert.deepEqual(levelsToParents([0, 1, 2, 1, 0]).parents, [-1, 0, 1, 0, -1]);
  });
});

describe('toExcelFormula', () => {
  const letters = new Map([['qty', 'B'], ['price', 'C']]);
  it('translates same-row references and whitelisted functions', () => {
    assert.equal(toExcelFormula('=[Qty]*[Price]', letters, 5), '(B5*C5)');
    assert.match(toExcelFormula('=IF([Qty]>1, "a", "b")', letters, 2)!, /^IF\(\(?B2>1\)?,\s*"a",\s*"b"\)$/);
  });
  it('returns null when it cannot translate', () => {
    assert.equal(toExcelFormula('=[Missing]+1', letters, 2), null);
  });
});
