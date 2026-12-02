import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import {
  convertCapturedStyle,
  convertSmartsheetArtifact,
  convertSmartsheetRule,
  decodeCellFormat,
  parseUiDate,
  type ConvertColumn,
  type CfCondition,
} from '../index.js';

// Synthetic sheet; the rule texts below are sanitised copies of real captured shapes.
const columns: ConvertColumn[] = [
  { id: 'status', name: 'Status', type: 'dropdown' },
  { id: 'status2', name: 'Status:', type: 'dropdown' },
  { id: 'pm', name: 'PM - Approval', type: 'dropdown' },
  { id: 'pmdate', name: 'PM - Signature Date', type: 'date' },
  { id: 'star', name: 'Green Light', type: 'checkbox' },
  { id: 'due', name: 'Due Date', type: 'date' },
  { id: 'pn', name: 'Project Name', type: 'text' },
  { id: 'pnn', name: 'Project Name and Number', type: 'text' },
  { id: 'amend', name: 'Amend', type: 'text' },
  { id: 'comma', name: 'Notes, Misc', type: 'text' },
  { id: 'prog', name: 'Progress', type: 'percent' },
];
const style = { background: '#991310', color: '#FEFF00', bold: false, italic: false, underline: false, strikethrough: false };
const convert = (text: string, formatColumns?: string[]) => convertSmartsheetRule({ text, formatColumns }, style, columns);
const ok = (text: string, formatColumns?: string[]) => {
  const r = convert(text, formatColumns);
  assert.ok(r.ok, r.ok ? '' : `${text}: ${r.code} ${r.message}`);
  return r.rule;
};
const items = (text: string) => ok(text).condition.items as CfCondition[];

describe('Smartsheet rule text conversion', () => {
  it('entire-row single-value condition', () => {
    const r = ok("If Status is 'Cancel' then apply this format to the entire row");
    assert.deepEqual(r.scope, { type: 'row' });
    assert.deepEqual(r.condition, { type: 'group', op: 'and', items: [{ type: 'condition', columnId: 'status', op: 'eq', values: ['Cancel'] }] });
    assert.deepEqual(r.style, { background: '#991310', color: '#FEFF00' });
  });

  it('OR of values, contains, is not', () => {
    assert.deepEqual(items("If Status is 'Complete' or 'For Approval' then apply this format to the entire row")[0]!.values, ['Complete', 'For Approval']);
    assert.equal(items("If Status contains 'Declined' or 'Cancelled' then apply this format to the entire row")[0]!.op, 'contains');
    const c = items("If PM - Approval is not 'Approved' or 'Rejected' then apply this format to the entire row")[0]!;
    assert.equal(c.op, 'neq');
    assert.deepEqual(c.values, ['Approved', 'Rejected']);
  });

  it('AND of several conditions, including blank checks', () => {
    const c = items("If Status is 'Complete' or 'For Approval' and PM - Signature Date is blank then apply this format to the PM - Signature Date column");
    assert.deepEqual(c.map((x) => [x.columnId, x.op]), [['status', 'eq'], ['pmdate', 'blank']]);
    const d = items("If Status is 'A' and PM - Approval is 'B' and Amend is not blank then apply this format to the entire row");
    assert.equal(d.length, 3);
    assert.equal(d[2]!.op, 'notBlank');
  });

  it('checkbox symbols Starred / Unstarred / Flagged / Checked', () => {
    assert.equal(items('If Green Light is Starred then apply this format to the entire row')[0]!.op, 'checked');
    assert.equal(items('If Green Light is Unstarred then apply this format to the entire row')[0]!.op, 'unchecked');
    assert.equal(items('If Green Light is Flagged then apply this format to the entire row')[0]!.op, 'checked');
    assert.equal(items('If Green Light is not Checked then apply this format to the entire row')[0]!.op, 'unchecked');
  });

  it('relative date operators', () => {
    const ops = (t: string) => {
      const c = items(`If Due Date ${t} then apply this format to the Due Date column`)[0]!;
      return [c.op, c.amount, c.unit];
    };
    assert.deepEqual(ops('is in the past'), ['past', undefined, undefined]);
    assert.deepEqual(ops('is today'), ['today', undefined, undefined]);
    assert.deepEqual(ops('is in the future'), ['future', undefined, undefined]);
    assert.deepEqual(ops('is in the last 3 days'), ['inLast', 3, 'day']);
    assert.deepEqual(ops('is in the next 1 days'), ['inNext', 1, 'day']);
  });

  it('relative dates combined with status lists', () => {
    const c = items("If Due Date is in the past and Status: is not 'COMPLETE' or 'CANCELED' and PM - Signature Date is blank then apply this format to the columns: Due Date, Status:");
    assert.deepEqual(c.map((x) => [x.columnId, x.op]), [['due', 'past'], ['status2', 'neq'], ['pmdate', 'blank']]);
  });

  it('bare numbers become numbers; quoted ones stay text', () => {
    assert.deepEqual(items('If Amend is 1 or 2 or 3 then apply this format to the entire row')[0]!.values, [1, 2, 3]);
    assert.deepEqual(items("If Amend is '0' then apply this format to the entire row")[0]!.values, ['0']);
  });

  it('percent and date operands are normalised', () => {
    assert.deepEqual(items('If Progress is 50% then apply this format to the entire row')[0]!.values, [0.5]);
    assert.deepEqual(items('If Due Date is 03/05/26 then apply this format to the entire row')[0]!.values, ['2026-03-05']);
  });

  it('resolves column names that contain " and ", colons, and commas', () => {
    const r = ok("If Project Name and Number is 'x' and Notes, Misc is not blank then apply this format to the columns: Project Name and Number, Notes, Misc, Project Name");
    assert.deepEqual((r.condition.items as CfCondition[]).map((c) => c.columnId), ['pnn', 'comma']);
    assert.deepEqual(r.scope, { type: 'columns', columnIds: ['pnn', 'comma', 'pn'] });
  });

  it('quoted values may contain "or" / "and" / quotes', () => {
    assert.deepEqual(items("If Status is 'Nuts and bolts' or 'Owner's call' then apply this format to the entire row")[0]!.values, ['Nuts and bolts', "Owner's call"]);
  });

  it('prefers the captured target column list', () => {
    const r = ok('If Amend is blank then apply this format to the columns: Project Name, Amend', ['Project Name', 'Amend']);
    assert.deepEqual(r.scope, { type: 'columns', columnIds: ['pn', 'amend'] });
  });

  it('single named target column', () => {
    assert.deepEqual(ok("If Status is 'A' then apply this format to the PM - Approval column").scope, { type: 'columns', columnIds: ['pm'] });
  });
});

describe('conversion failures are reported, not dropped', () => {
  const code = (text: string, st: unknown = style) => {
    const r = convertSmartsheetRule({ text }, st, columns);
    assert.equal(r.ok, false);
    return r.ok ? '' : r.code;
  };
  it('classifies failures', () => {
    assert.equal(code('Highlight everything'), 'unparsed');
    assert.equal(code("If Mystery is 'x' then apply this format to the entire row"), 'unknown-column');
    assert.equal(code("If Status is 'x' then apply this format to the Mystery column"), 'unknown-column');
    assert.equal(code("If Status is 'x' then apply this format to the columns: Status, Mystery"), 'unknown-column');
    assert.equal(code('If Status wobbles then apply this format to the entire row'), 'unsupported');
    assert.equal(code('If Due Date is Someday then apply this format to the entire row'), 'bad-value');
    assert.equal(code("If Green Light is 'maybe' then apply this format to the entire row"), 'unsupported');
    assert.equal(code("If Status is 'x' then apply this format to the entire row", { bold: false }), 'empty-style');
    assert.equal(code("If Status is 'x' then apply this format to the entire row", null), 'bad-style');
  });
  it('reports captures whose column list was cut off', () => {
    const r = convertSmartsheetRule({ text: "If Status is 'x' then apply this format to the columns:", truncated: true }, style, columns);
    assert.deepEqual(r.ok ? null : r.code, 'truncated');
  });
  it('maps "is a date" on date columns only', () => {
    const ok = convertSmartsheetRule({ text: 'If Due Date is a date then apply this format to the entire row' }, style, columns);
    assert.ok(ok.ok);
    assert.equal(ok.ok && ok.rule.condition.items[0].type === 'condition' ? ok.rule.condition.items[0].op : null, 'notBlank');
    assert.equal(code('If Status is a date then apply this format to the entire row'), 'unsupported');
  });
});

describe('captured styles', () => {
  it('treats computed defaults as unset but keeps explicit looks', () => {
    assert.deepEqual(convertCapturedStyle({ background: '#FFFFFF', color: '#E5E5E5', bold: false, italic: true, strikethrough: true }), { color: '#E5E5E5', italic: true, strikethrough: true });
    assert.deepEqual(convertCapturedStyle({ background: '#E7F5E9', color: '#000000', bold: true }), { background: '#E7F5E9', bold: true });
  });
  it('keeps a lone explicit white fill rather than losing the rule', () => {
    assert.deepEqual(convertCapturedStyle({ background: '#ffffff', color: '#000000', bold: false }), { background: '#FFFFFF', color: '#000000' });
  });
  it('rejects non-objects', () => {
    assert.equal(convertCapturedStyle('x'), null);
  });
});

describe('artifact conversion', () => {
  it('converts string and object rule forms and reports failures by index', () => {
    const report = convertSmartsheetArtifact(
      {
        rules: [
          "If Status is 'A' then apply this format to the entire row",
          { rule: 'If Amend is blank then apply this format to the columns: Project Name, Amend', format_columns: ['Project Name', 'Amend'], was_truncated: true },
          "If Ghost is 'A' then apply this format to the entire row",
          42,
        ],
        styles: [style, style, style, style],
      },
      columns,
    );
    assert.equal(report.total, 4);
    assert.deepEqual(report.converted.map((c) => c.index), [0, 1]);
    assert.deepEqual(report.failures.map((f) => [f.index, f.code]), [[2, 'unknown-column'], [3, 'unparsed']]);
  });
  it('handles garbage payloads', () => {
    assert.equal(convertSmartsheetArtifact(null, columns).total, 0);
    assert.equal(convertSmartsheetArtifact({ rules: 'x' }, columns).total, 0);
  });
});

describe('static cell formats', () => {
  it('decodes flags and palette colours; defaults and unmodelled properties yield null', () => {
    assert.deepEqual(decodeCellFormat(',,1,1,,,,,,8,,,,,,,'), { bold: true, italic: true, background: '#E2F2FE' });
    assert.deepEqual(decodeCellFormat(',,,,1,1,,,35,18,,,,,,,'), { underline: true, strikethrough: true, color: '#991310', background: '#E5E5E5' });
    assert.equal(decodeCellFormat(',0,,,,,2,2,1,2,,,,,,1,'), null);
    assert.equal(decodeCellFormat(''), null);
  });
});

describe('parseUiDate', () => {
  it('reads common UI formats and rejects invalid dates', () => {
    assert.equal(parseUiDate('1/5/26'), '2026-01-05');
    assert.equal(parseUiDate('12/31/2025'), '2025-12-31');
    assert.equal(parseUiDate('Jan 5, 2026'), '2026-01-05');
    assert.equal(parseUiDate('2026-02-30'), null);
    assert.equal(parseUiDate('soon'), null);
  });
});
