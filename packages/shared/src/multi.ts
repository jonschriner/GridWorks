import type { AutoNumberFormat, Column, ColumnOptions } from './types.js';

/** Several values in one cell are written "A, B" (the way Smartsheet shows and exports them). */
export const MULTI_SEPARATOR = ', ';

export const isMultiColumn = (c: Pick<Column, 'type' | 'options'>): boolean => (c.type === 'dropdown' || c.type === 'contact') && c.options.multi === true;

/** Split a multi-value cell. Commas, semicolons and line breaks all separate items; blanks and repeats are dropped. */
export function splitMulti(value: unknown): string[] {
  if (value === null || value === undefined) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const part of String(value).split(/[,;\n\r]+/)) {
    const t = part.trim();
    const key = t.toLowerCase();
    if (!t || seen.has(key)) continue;
    seen.add(key);
    out.push(t);
  }
  return out;
}

export const joinMulti = (items: readonly string[]): string => items.join(MULTI_SEPARATOR);

export const MAX_MULTI_ITEMS = 200;

/** Choices of a multi-select dropdown cannot contain the characters that separate values. */
export const MULTI_CHOICE_FORBIDDEN = /[,;\n\r]/;

const clampDigits = (n: unknown) => Math.max(0, Math.min(12, Math.trunc(Number(n) || 0)));

/** Clean an auto-number format coming from the client. */
export function cleanAutoNumber(o: ColumnOptions['autoNumber']): AutoNumberFormat {
  const out: AutoNumberFormat = {};
  if (o?.prefix) out.prefix = String(o.prefix).slice(0, 20);
  if (o?.suffix) out.suffix = String(o.suffix).slice(0, 20);
  const digits = clampDigits(o?.digits);
  if (digits) out.digits = digits;
  const start = Math.trunc(Number(o?.start));
  if (Number.isFinite(start) && start !== 1) out.start = Math.max(0, Math.min(1_000_000_000, start));
  return out;
}

/** Plain numbers sort as numbers; anything decorated (prefix, suffix, zero padding) is text. */
export function formatAutoNumber(format: AutoNumberFormat | undefined, sequence: number): string | number {
  const n = (format?.start ?? 1) + sequence - 1;
  const digits = format?.digits ?? 0;
  if (!format?.prefix && !format?.suffix && !digits) return n;
  return `${format?.prefix ?? ''}${String(n).padStart(digits, '0')}${format?.suffix ?? ''}`;
}
