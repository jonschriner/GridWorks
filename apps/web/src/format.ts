import { isErrorValue, parseDateText, type CellValue, type Column, type ColumnType } from '@gridworks/shared';

export const isError = (v: unknown) => isErrorValue(v);

/** A moment in the viewer's own time zone, for Created/Modified columns. */
export function formatDateTime(v: unknown): string {
  if (typeof v !== 'string') return v == null ? '' : String(v);
  const t = Date.parse(v);
  return Number.isNaN(t) ? v : new Date(t).toLocaleString(undefined, { dateStyle: 'short', timeStyle: 'short' });
}

export function formatDate(v: unknown): string {
  if (typeof v !== 'string' || !/^\d{4}-\d{2}-\d{2}/.test(v)) return v == null ? '' : String(v);
  const [y, m, d] = v.slice(0, 10).split('-');
  return `${m}/${d}/${y.slice(2)}`;
}

const money = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 2 });
const numFmt = new Intl.NumberFormat(undefined, { maximumFractionDigits: 4 });
const numFmtPlain = new Intl.NumberFormat(undefined, { maximumFractionDigits: 4, useGrouping: false });
const moneyPlain = new Intl.NumberFormat(undefined, { style: 'currency', currency: 'USD', maximumFractionDigits: 2, useGrouping: false });

/** Display string for a computed value given its column. */
export function formatValue(col: Pick<Column, 'type' | 'options'>, v: CellValue): string {
  if (v === null || v === undefined || v === '') return '';
  if (isErrorValue(v)) return v;
  let type: ColumnType | 'currency' = col.type;
  if (col.type === 'formula') type = (col.options.format as ColumnType | 'currency' | undefined) ?? 'text';
  if (col.type === 'number' && col.options.currency) type = 'currency';
  const plain = !!col.options.noSeparators;
  switch (type) {
    case 'currency':
      return typeof v === 'number' ? (plain ? moneyPlain : money).format(v) : String(v);
    case 'number':
      return typeof v === 'number' ? (plain ? numFmtPlain : numFmt).format(v) : String(v);
    case 'percent':
      return typeof v === 'number' ? `${Math.round(v * 1000) / 10}%` : String(v);
    case 'date':
      return formatDate(v);
    case 'createdAt':
    case 'modifiedAt':
      return formatDateTime(v);
    case 'checkbox':
      return v ? '✓' : '';
    default:
      if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
      if (typeof v === 'number') return (plain ? numFmtPlain : numFmt).format(v);
      if (typeof v === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(v)) return formatDate(v);
      return String(v);
  }
}

/** Value placed into an editor input for a raw cell value. */
export function editorText(col: Pick<Column, 'type'>, raw: unknown): string {
  if (raw === null || raw === undefined) return '';
  if (typeof raw === 'string' && raw.startsWith('=')) return raw;
  if (col.type === 'percent' && typeof raw === 'number') return String(Math.round(raw * 100000) / 1000);
  if (col.type === 'date' && typeof raw === 'string' && /^\d{4}-\d{2}-\d{2}/.test(raw)) return `${raw.slice(5, 7)}/${raw.slice(8, 10)}/${raw.slice(0, 4)}`;
  return String(raw);
}

/** Convert editor text back into an API value. Percent columns accept "50" or "50%" as 0.5. */
export function parseEditorText(col: Pick<Column, 'type'>, text: string): unknown {
  const t = text.trim();
  if (t === '') return null;
  if (t.startsWith('=')) return t;
  if (col.type === 'percent') {
    const n = Number(t.replace('%', ''));
    return Number.isFinite(n) ? n / 100 : t;
  }
  if (col.type === 'number') {
    const n = Number(t.replace(/[,$\s]/g, ''));
    return Number.isFinite(n) ? n : t;
  }
  if (col.type === 'date') return parseDateText(t) ?? t;
  return t;
}

const STATUS_COLORS: Record<string, string> = {
  complete: 'green',
  resolved: 'green',
  done: 'green',
  'in progress': 'blue',
  'on track': 'blue',
  'not started': 'gray',
  open: 'gray',
  blocked: 'red',
  late: 'red',
  'at risk': 'amber',
  high: 'red',
  medium: 'amber',
  low: 'gray',
};
export const pillColor = (v: unknown) => STATUS_COLORS[String(v ?? '').toLowerCase()] ?? 'slate';

export const initials = (nameOrEmail: string) =>
  nameOrEmail
    .replace(/@.*/, '')
    .split(/[\s._-]+/)
    .filter(Boolean)
    .slice(0, 2)
    .map((p) => p[0]!.toUpperCase())
    .join('');

export const relTime = (iso: string) => {
  const d = new Date(iso);
  const diff = (Date.now() - d.getTime()) / 1000;
  if (diff < 60) return 'just now';
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`;
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`;
  return d.toLocaleDateString();
};
