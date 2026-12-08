import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import { parseCellText } from '../clipboard.js';
import { columnKind } from '../filter.js';
import { cleanAutoNumber, formatAutoNumber, isMultiColumn, joinMulti, splitMulti } from '../multi.js';
import { symbolDefaultChoices, symbolFor } from '../symbols.js';
import { coerceImportValue } from '../tabular.js';
import { linkInText, normalizeLink } from '../links.js';
import { isCalculatedType, isSystemType } from '../types.js';

const col = (type: string, options: Record<string, unknown> = {}) => ({ type, options }) as never;

describe('multi-value cells', () => {
  it('splits on commas, semicolons and line breaks, trims, and drops blanks and repeats', () => {
    assert.deepEqual(splitMulti('A, B;C\nD,, a ,'), ['A', 'B', 'C', 'D']);
    assert.deepEqual(splitMulti(null), []);
    assert.deepEqual(splitMulti(''), []);
    assert.equal(joinMulti(['A', 'B']), 'A, B');
  });

  it('only dropdown and contact columns can be multi', () => {
    assert.equal(isMultiColumn(col('dropdown', { multi: true })), true);
    assert.equal(isMultiColumn(col('contact', { multi: true })), true);
    assert.equal(isMultiColumn(col('text', { multi: true })), false);
    assert.equal(isMultiColumn(col('dropdown')), false);
  });

  it('pasting into a multi dropdown maps each item to its choice and rejects unknown ones', () => {
    const c = col('dropdown', { multi: true, choices: ['Red', 'Green', 'Blue'] });
    assert.deepEqual(parseCellText(c, 'red; BLUE'), { ok: true, value: 'Red, Blue' });
    assert.deepEqual(parseCellText(c, 'Red, Pink'), { ok: false });
    const loose = col('dropdown', { multi: true, choices: ['Red'], restrict: false });
    assert.deepEqual(parseCellText(loose, 'Red, Pink'), { ok: true, value: 'Red, Pink' });
  });

  it('pasting into a multi contact column pulls every email out of the text', () => {
    const c = col('contact', { multi: true });
    assert.deepEqual(parseCellText(c, 'Doe, Jane <Jane@X.com>; bob@y.org'), { ok: true, value: 'jane@x.com, bob@y.org' });
    assert.deepEqual(parseCellText(c, 'nobody'), { ok: false });
  });

  it('spreadsheet import understands multi values and unrestricted dropdowns', () => {
    assert.deepEqual(coerceImportValue('dropdown', 'a, b', { choices: ['A', 'B'], multi: true }), { ok: true, value: 'A, B' });
    assert.equal(coerceImportValue('dropdown', 'a, z', { choices: ['A', 'B'], multi: true }).ok, false);
    assert.deepEqual(coerceImportValue('dropdown', 'zzz', { choices: ['A'], restrict: false }), { ok: true, value: 'zzz' });
    assert.deepEqual(coerceImportValue('contact', 'a@b.co; c@d.co', { multi: true }), { ok: true, value: 'a@b.co, c@d.co' });
    assert.equal(coerceImportValue('autoNumber', 'x').ok, false);
  });
});

describe('system columns', () => {
  it('are calculated, never typed into', () => {
    for (const t of ['autoNumber', 'createdBy', 'createdAt', 'modifiedBy', 'modifiedAt'] as const) {
      assert.equal(isSystemType(t), true);
      assert.equal(isCalculatedType(t), true);
      assert.deepEqual(parseCellText(col(t), 'x'), { ok: false }, `${t} cannot be pasted into`);
    }
    assert.equal(isCalculatedType('formula'), true);
    assert.equal(isCalculatedType('text'), false);
  });

  it('filter and sort like the thing they hold', () => {
    assert.equal(columnKind(col('createdBy')), 'contact');
    assert.equal(columnKind(col('modifiedAt')), 'date');
    assert.equal(columnKind(col('autoNumber', {})), 'number');
    assert.equal(columnKind(col('autoNumber', { autoNumber: { prefix: 'REQ-' } })), 'text');
  });

  it('auto-number formatting: plain numbers stay numeric; prefix, suffix and padding make text', () => {
    assert.equal(formatAutoNumber(undefined, 1), 1);
    assert.equal(formatAutoNumber({ start: 100 }, 3), 102);
    assert.equal(formatAutoNumber({ prefix: 'REQ-', digits: 4 }, 7), 'REQ-0007');
    assert.equal(formatAutoNumber({ prefix: 'A', suffix: '/26', digits: 3, start: 40 }, 2), 'A041/26');
    assert.equal(formatAutoNumber({ digits: 3 }, 5), '005');
  });

  it('cleans client-supplied auto-number options', () => {
    assert.deepEqual(cleanAutoNumber({ prefix: 'x'.repeat(50), digits: 99, start: -5 }), { prefix: 'x'.repeat(20), digits: 12, start: 0 });
    assert.deepEqual(cleanAutoNumber({ digits: 0, start: 1 }), {});
    assert.deepEqual(cleanAutoNumber(undefined), {});
  });
});

describe('symbols', () => {
  it('a checkbox symbol shows only when checked', () => {
    const c = col('checkbox', { symbol: 'star' });
    assert.equal(symbolFor(c, true)?.glyph, '★');
    assert.equal(symbolFor(c, false), null);
    assert.equal(symbolFor(col('checkbox'), true), null);
  });

  it('a dropdown symbol follows the position of the choice, whatever the label says', () => {
    const c = col('dropdown', { symbol: 'rygb', choices: ['Approved', 'Pending Action', 'Rejected', 'Info'] });
    assert.equal(symbolFor(c, 'Approved')?.color, '#d32f2f');
    assert.equal(symbolFor(c, 'pending action')?.label, 'Yellow');
    assert.equal(symbolFor(c, 'Info')?.label, 'Blue');
    assert.equal(symbolFor(c, 'Unknown'), null);
    assert.equal(symbolFor(c, null), null);
  });

  it('a symbol set only fits its own kind of column', () => {
    assert.equal(symbolFor(col('dropdown', { symbol: 'star', choices: ['A'] }), 'A'), null);
    assert.deepEqual(symbolDefaultChoices('ryg'), ['Red', 'Yellow', 'Green']);
    assert.deepEqual(symbolDefaultChoices('nope'), []);
  });
});

describe('hyperlinks', () => {
  it('accepts web, mail and in-app addresses and tidies what people type', () => {
    assert.deepEqual(normalizeLink('https://example.com/a?b=1'), { ok: true, url: 'https://example.com/a?b=1' });
    assert.deepEqual(normalizeLink('  www.hdrinc.com/about '), { ok: true, url: 'https://www.hdrinc.com/about' });
    assert.deepEqual(normalizeLink('jane@hdrinc.com'), { ok: true, url: 'mailto:jane@hdrinc.com' });
    assert.deepEqual(normalizeLink('/sheets/abc-123?row=r1'), { ok: true, url: '/sheets/abc-123?row=r1' });
    assert.deepEqual(normalizeLink('HTTP://Example.com'), { ok: true, url: 'HTTP://Example.com' });
  });

  it('refuses anything that could run script or leave the web', () => {
    for (const bad of ['javascript:alert(1)', 'JaVaScRiPt:alert(1)', 'data:text/html,<script>alert(1)</script>', 'vbscript:x', 'file:///etc/passwd', 'ftp://x.example/a', '//evil.example/x', '/admin/users', 'not a link', '', '   ', 'http://', 'a'.repeat(2100)]) {
      assert.equal(normalizeLink(bad).ok, false, bad.slice(0, 40));
    }
    assert.equal(normalizeLink(null).ok, false);
  });

  it('text that is itself an address shows as a link; other text does not', () => {
    assert.equal(linkInText('https://example.com'), 'https://example.com');
    assert.equal(linkInText('see https://example.com'), null);
    assert.equal(linkInText('javascript:alert(1)'), null);
    assert.equal(linkInText(42), null);
  });
});
