import { splitMulti, joinMulti } from './multi.js';
import { isCalculatedType, type CellRaw, type CellValue, type Column } from './types.js';

/**
 * Clipboard text is tab-separated values with RFC-4180 style quoting, the format Excel and Smartsheet
 * both produce and accept: fields containing tabs, newlines or quotes are wrapped in double quotes.
 */
export function serializeTsv(grid: string[][]): string {
  const field = (s: string) => (/[\t\r\n"]/.test(s) ? `"${s.replace(/"/g, '""')}"` : s);
  return grid.map((row) => row.map(field).join('\t')).join('\n');
}

export function parseTsv(text: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let i = 0;
  const n = text.length;
  const endRow = () => {
    row.push(field);
    rows.push(row);
    row = [];
    field = '';
  };
  while (i < n) {
    const ch = text[i];
    if (ch === '"' && field === '') {
      i++;
      for (;;) {
        if (i >= n) break;
        if (text[i] === '"') {
          if (text[i + 1] === '"') {
            field += '"';
            i += 2;
            continue;
          }
          i++;
          break;
        }
        field += text[i++];
      }
      continue;
    }
    if (ch === '\t') {
      row.push(field);
      field = '';
      i++;
    } else if (ch === '\r' || ch === '\n') {
      endRow();
      i += ch === '\r' && text[i + 1] === '\n' ? 2 : 1;
    } else {
      field += ch;
      i++;
    }
  }
  if (field !== '' || row.length > 0) endRow();
  return rows;
}

const pct = (n: number) => `${Math.round(n * 100000) / 1000}%`;

/** Text placed on the clipboard for a cell. Dates are ISO (lossless and understood by Excel). */
export function cellToText(col: Pick<Column, 'type' | 'options'>, value: CellValue | CellRaw | undefined): string {
  if (value === null || value === undefined) return '';
  const type = col.type === 'formula' ? col.options.format : col.type;
  if (typeof value === 'boolean') return value ? 'TRUE' : col.type === 'checkbox' ? '' : 'FALSE';
  if (typeof value === 'number') return type === 'percent' ? pct(value) : String(value);
  return value;
}

export type ParsedCell = { ok: true; value: CellRaw } | { ok: false };
const FAIL: ParsedCell = { ok: false };
const ok = (value: CellRaw): ParsedCell => ({ ok: true, value });
const EMAIL = /^[^\s@<>]+@[^\s@<>]+\.[^\s@<>]+$/;
const EMAIL_ANYWHERE = /[^\s@<>,;]+@[^\s@<>,;]+\.[^\s@<>,;]+/g;

function isoDate(y: number, m: number, d: number): string | null {
  const dt = new Date(Date.UTC(y, m - 1, d));
  if (dt.getUTCFullYear() !== y || dt.getUTCMonth() !== m - 1 || dt.getUTCDate() !== d) return null;
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

/** Accepts ISO (YYYY-MM-DD[...]), US M/D/YY[YY], YYYY/M/D and "Dec 2, 2026" style text. */
export function parseDateText(text: string): string | null {
  const t = text.trim();
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})(?:$|[T\s])/.exec(t) ?? /^(\d{4})\/(\d{1,2})\/(\d{1,2})$/.exec(t);
  if (m) return isoDate(+m[1], +m[2], +m[3]);
  m = /^(\d{1,2})[/.-](\d{1,2})[/.-](\d{2}|\d{4})$/.exec(t);
  if (m) {
    const y = m[3].length === 2 ? (+m[3] < 70 ? 2000 : 1900) + +m[3] : +m[3];
    return isoDate(y, +m[1], +m[2]);
  }
  if (/[a-z]{3}/i.test(t)) {
    const dt = new Date(/\d{4}/.test(t) ? t : `${t} ${new Date().getFullYear()}`);
    if (!Number.isNaN(dt.getTime())) return isoDate(dt.getFullYear(), dt.getMonth() + 1, dt.getDate());
  }
  return null;
}

function parseNumberText(text: string): { n: number; percent: boolean } | null {
  let t = text.trim();
  const percent = t.endsWith('%');
  if (percent) t = t.slice(0, -1);
  const negative = /^\(.*\)$/.test(t);
  if (negative) t = t.slice(1, -1);
  t = t.replace(/[,$\s]/g, '');
  if (t === '' || !/^[-+]?(\d+\.?\d*|\.\d+)(e[-+]?\d+)?$/i.test(t)) return null;
  const n = Number(t);
  return Number.isFinite(n) ? { n: negative ? -n : n, percent } : null;
}

/**
 * Interpret pasted text for a column. `ok: false` means the text does not fit the column type
 * (or the column cannot be pasted into) and the cell should be skipped.
 */
export function parseCellText(col: Pick<Column, 'type' | 'options'>, text: string): ParsedCell {
  if (isCalculatedType(col.type)) return FAIL;
  const t = text.trim();
  if (t === '') return ok(col.type === 'checkbox' ? false : null);
  if (t.startsWith('=') && t.length > 1 && col.type !== 'checkbox') return ok(t);
  switch (col.type) {
    case 'text':
      return ok(text);
    case 'number': {
      const p = parseNumberText(t);
      return p ? ok(p.percent ? p.n / 100 : p.n) : FAIL;
    }
    case 'percent': {
      const p = parseNumberText(t);
      return p ? ok(p.n / 100) : FAIL;
    }
    case 'date': {
      const d = parseDateText(t);
      return d ? ok(d) : FAIL;
    }
    case 'checkbox': {
      const v = t.toLowerCase();
      if (['true', 'yes', 'y', '1', 'x', '✓', '✔', 'checked'].includes(v)) return ok(true);
      if (['false', 'no', 'n', '0', 'unchecked'].includes(v)) return ok(false);
      return FAIL;
    }
    case 'dropdown': {
      const choices = col.options.choices ?? [];
      const free = choices.length === 0 || col.options.restrict === false;
      if (col.options.multi) {
        const items = splitMulti(t);
        if (!items.length) return ok(null);
        if (free) return ok(joinMulti(items));
        const matched = items.map((i) => choices.find((c) => c.toLowerCase() === i.toLowerCase()));
        return matched.every((m): m is string => m !== undefined) ? ok(joinMulti(matched)) : FAIL;
      }
      if (free) return ok(t);
      const match = choices.find((c) => c.toLowerCase() === t.toLowerCase());
      return match ? ok(match) : FAIL;
    }
    case 'contact': {
      if (col.options.multi) {
        const emails = [...new Set((t.match(EMAIL_ANYWHERE) ?? []).map((e) => e.toLowerCase()))];
        return emails.length ? ok(joinMulti(emails)) : FAIL;
      }
      const email = (/<([^>]+)>/.exec(t)?.[1] ?? t).trim().toLowerCase();
      return EMAIL.test(email) ? ok(email) : FAIL;
    }
  }
  return FAIL;
}
