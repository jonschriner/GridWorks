import ExcelJS from 'exceljs';
import {
  MAX_EXCEL_INDENT,
  MAX_EXCEL_OUTLINE,
  applyFilter,
  effectiveTextColor,
  excelColumnLetter,
  excelNumberFormat,
  isErrorValue,
  localDayKey,
  prepareRules,
  resolveRowStyles,
  toCsv,
  toExcelFormula,
  type CellStyle,
  type CellValue,
  type Column,
  type FilterDefinition,
  type Row,
  type SheetPayload,
} from '@gridworks/shared';

export interface ExportData {
  sheetName: string;
  /** Columns to export, in order. */
  columns: Column[];
  rows: Row[];
  totalRows: number;
  filterLabel: string | null;
  styles: Map<string, Record<string, CellStyle>>;
  frozenColumns: number;
  today: string;
}

export interface ExportSelection {
  columnIds?: string[];
  filter?: FilterDefinition | null;
  filterLabel?: string | null;
  me: string;
  today?: string;
}

/** Apply the caller's column selection and filter to a loaded sheet, and resolve per-cell styles. */
export function prepareExport(p: SheetPayload, sel: ExportSelection): ExportData {
  const today = sel.today ?? localDayKey(new Date());
  const wanted = sel.columnIds ? new Set(sel.columnIds) : null;
  const columns = p.columns.filter((c) => !wanted || wanted.has(c.id));
  const result = applyFilter(p.rows, p.columns, sel.filter ?? null, { today, me: sel.me });
  const rules = prepareRules(p.cfRules);
  const cfCols = p.columns.map((c) => ({ id: c.id, type: c.type }));
  const styles = new Map<string, Record<string, CellStyle>>();
  if (rules.length || Object.keys(p.cellFormats).length) {
    for (const r of result.rows) {
      const s = resolveRowStyles({ rules, columns: cfCols, values: r.values, ctx: { today }, staticFormats: p.cellFormats[r.id] });
      if (Object.keys(s).length) styles.set(r.id, s);
    }
  }
  const frozen = Math.max(0, Math.min(p.sheet.settings.frozenColumns ?? 0, p.columns.length));
  return {
    sheetName: p.sheet.name,
    columns,
    rows: result.rows,
    totalRows: p.rows.length,
    filterLabel: result.active ? sel.filterLabel ?? 'Custom filter' : null,
    styles,
    frozenColumns: p.columns.slice(0, frozen).filter((c) => columns.includes(c)).length,
    today,
  };
}

const displayType = (c: Pick<Column, 'type' | 'options'>): string => {
  if (c.type === 'formula') return c.options.format ?? 'text';
  if (c.type === 'createdBy' || c.type === 'modifiedBy') return 'contact';
  if (c.type === 'createdAt' || c.type === 'modifiedAt') return 'date';
  if (c.type === 'autoNumber') return typeof c.options.autoNumber === 'object' && (c.options.autoNumber.prefix || c.options.autoNumber.suffix || c.options.autoNumber.digits) ? 'text' : 'number';
  return c.type;
};

const DATE = /^(\d{4})-(\d{2})-(\d{2})/;

function excelValue(col: Column, v: CellValue | undefined): string | number | boolean | Date | null {
  if (v === null || v === undefined || v === '') return null;
  if (isErrorValue(v)) return v;
  const t = displayType(col);
  if (t === 'date' && typeof v === 'string') {
    const m = DATE.exec(v);
    if (m) return new Date(Date.UTC(+m[1]!, +m[2]! - 1, +m[3]!));
  }
  return v;
}

const argb = (hex: string) => `FF${hex.replace('#', '').toUpperCase()}`;

export function safeFileName(name: string, ext: string): string {
  const base = name.replace(/[^\p{L}\p{N} _.()-]+/gu, '_').replace(/^[ .]+|[ .]+$/g, '').slice(0, 80) || 'sheet';
  return `${base}.${ext}`;
}

const sheetTitle = (name: string) => name.replace(/[\\/?*[\]:]/g, ' ').trim().slice(0, 31) || 'Sheet1';

export interface XlsxOptions {
  includeFormulas?: boolean;
  paper?: PrintOptions['paper'];
  orientation?: 'portrait' | 'landscape';
}

const EXCEL_PAPER: Record<string, number> = { letter: 1, legal: 5, a4: 9, a3: 8, tabloid: 3 };

/** Build a .xlsx: typed cells and number formats, hierarchy as indent + outline, fills from formatting, frozen header. */
export async function buildXlsx(d: ExportData, opts: XlsxOptions = {}): Promise<Buffer> {
  const wb = new ExcelJS.Workbook();
  wb.creator = 'GridWorks';
  wb.created = new Date();
  const ws = wb.addWorksheet(sheetTitle(d.sheetName), {
    views: [{ state: 'frozen', xSplit: d.frozenColumns, ySplit: 1 }],
    properties: { outlineProperties: { summaryBelow: false, summaryRight: false } },
  });
  ws.pageSetup = {
    orientation: opts.orientation ?? 'landscape',
    paperSize: EXCEL_PAPER[opts.paper ?? 'letter'],
    fitToPage: true,
    fitToWidth: 1,
    fitToHeight: 0,
    printTitlesRow: '1:1',
  };
  ws.columns = d.columns.map((c) => ({ width: Math.max(8, Math.min(80, Math.round(c.width / 7))) }));

  const header = ws.addRow(d.columns.map((c) => c.name));
  header.font = { bold: true };
  header.eachCell((cell) => {
    cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FFE8EEF7' } };
    cell.border = { bottom: { style: 'thin', color: { argb: 'FF9AA7BD' } } };
  });
  if (d.columns.length) ws.autoFilter = { from: { row: 1, column: 1 }, to: { row: 1, column: d.columns.length } };

  const primary = d.columns.findIndex((c) => c.isPrimary);
  const letters = new Map(d.columns.map((c, i) => [c.name.toLowerCase(), excelColumnLetter(i)]));
  const formats = d.columns.map((c) => excelNumberFormat(c));
  const choiceLists = d.columns.map((c) => (c.type === 'dropdown' && c.options.choices?.length ? c.options.choices.join(',') : null));

  d.rows.forEach((r, ri) => {
    const excelRow = ri + 2;
    const row = ws.getRow(excelRow);
    const styleFor = d.styles.get(r.id);
    d.columns.forEach((c, ci) => {
      const cell = row.getCell(ci + 1);
      const value = excelValue(c, r.values[c.id]);
      const formulaText = opts.includeFormulas ? (c.type === 'formula' ? c.formula : typeof r.cells[c.id] === 'string' && (r.cells[c.id] as string).startsWith('=') ? (r.cells[c.id] as string) : null) : null;
      const excelFormula = formulaText ? toExcelFormula(formulaText, letters, excelRow) : null;
      if (excelFormula) cell.value = { formula: excelFormula, result: value as never };
      else if (value !== null) cell.value = value;
      else if (c.type === 'checkbox' && r.cells[c.id] === false) cell.value = false;
      if (formats[ci]) cell.numFmt = formats[ci]!;
      if (ci === primary && r.depth > 0) cell.alignment = { indent: Math.min(r.depth, MAX_EXCEL_INDENT), vertical: 'top' };
      const s = styleFor?.[c.id];
      if (s) {
        if (s.background) cell.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: argb(s.background) } };
        const color = effectiveTextColor(s);
        cell.font = {
          ...(color ? { color: { argb: argb(color) } } : {}),
          ...(s.bold ? { bold: true } : {}),
          ...(s.italic ? { italic: true } : {}),
          ...(s.underline ? { underline: true } : {}),
          ...(s.strikethrough ? { strike: true } : {}),
        };
      }
    });
    if (r.depth > 0) row.outlineLevel = Math.min(r.depth, MAX_EXCEL_OUTLINE);
    row.commit?.();
  });

  const last = d.rows.length + 1;
  choiceLists.forEach((list, ci) => {
    if (!list || list.length > 250 || last < 2) return;
    const letter = excelColumnLetter(ci);
    for (let r = 2; r <= last; r++) {
      ws.getCell(`${letter}${r}`).dataValidation = { type: 'list', allowBlank: true, formulae: [`"${list.replace(/"/g, '""')}"`], showErrorMessage: false };
    }
  });
  return Buffer.from(await wb.xlsx.writeBuffer());
}

/* -------------------------------- CSV -------------------------------- */

function csvValue(col: Column, v: CellValue | undefined): string {
  if (v === null || v === undefined || v === '') return '';
  if (isErrorValue(v)) return v;
  const t = displayType(col);
  const money = t === 'currency' || (col.type === 'number' && col.options.currency);
  if (typeof v === 'number') {
    if (t === 'percent') return `${Math.round(v * 1e8) / 1e6}%`;
    if (money) return `${v < 0 ? '-' : ''}$${Math.abs(v).toFixed(2)}`;
    return String(v);
  }
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  // Stop spreadsheet apps from evaluating exported text as a formula (CSV injection); import removes the apostrophe.
  return /^[=+\-@\t\r]/.test(v) ? `'${v}` : v;
}

export interface CsvOptions {
  /** Indent the primary column two spaces per hierarchy level. */
  indent?: boolean;
  bom?: boolean;
}

export function buildCsv(d: ExportData, opts: CsvOptions = {}): string {
  const rows: string[][] = [d.columns.map((c) => c.name)];
  for (const r of d.rows) {
    rows.push(
      d.columns.map((c) => {
        const text = csvValue(c, r.values[c.id]);
        return opts.indent && c.isPrimary && r.depth > 0 ? `${'  '.repeat(r.depth)}${text}` : text;
      }),
    );
  }
  return (opts.bom === false ? '' : '\ufeff') + toCsv(rows);
}

/* ----------------------------- print view ----------------------------- */

export interface PrintOptions {
  paper?: 'letter' | 'legal' | 'a4' | 'a3' | 'tabloid';
  orientation?: 'portrait' | 'landscape';
  fontSize?: 'small' | 'medium' | 'large';
}

const esc = (s: string) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');

function printValue(col: Column, v: CellValue | undefined): string {
  if (v === null || v === undefined || v === '') return '';
  if (isErrorValue(v)) return v;
  const t = displayType(col);
  if (t === 'checkbox') return v ? '✓' : '';
  if (typeof v === 'number') {
    if (t === 'percent') return `${Math.round(v * 1000) / 10}%`;
    if (t === 'currency' || (col.type === 'number' && col.options.currency)) return v.toLocaleString('en-US', { style: 'currency', currency: 'USD', useGrouping: !col.options.noSeparators });
    return v.toLocaleString('en-US', { maximumFractionDigits: 4, useGrouping: !col.options.noSeparators });
  }
  if (typeof v === 'boolean') return v ? 'TRUE' : 'FALSE';
  const m = DATE.exec(v);
  if (m && (t === 'date' || /^\d{4}-\d{2}-\d{2}$/.test(v))) return `${m[2]}/${m[3]}/${m[1]!.slice(2)}`;
  return v;
}

const PAPER_CSS: Record<string, string> = { letter: 'letter', legal: 'legal', a4: 'A4', a3: 'A3', tabloid: '11in 17in' };
const FONT_PT = { small: 8, medium: 10, large: 12 };
const NUMERIC = new Set(['number', 'percent', 'currency']);

/** Self-contained HTML with print CSS (page size, repeating header row, page numbers). Safe to open and print / save as PDF. */
export function buildPrintHtml(d: ExportData, opts: PrintOptions = {}): string {
  const paper = PAPER_CSS[opts.paper ?? 'letter'] ?? 'letter';
  const orientation = opts.orientation === 'portrait' ? 'portrait' : 'landscape';
  const pt = FONT_PT[opts.fontSize ?? 'medium'] ?? 10;
  const head = d.columns.map((c) => `<th${NUMERIC.has(displayType(c)) ? ' class="num"' : ''}>${esc(c.name)}</th>`).join('');
  const body = d.rows
    .map((r) => {
      const st = d.styles.get(r.id);
      const tds = d.columns
        .map((c) => {
          const s = st?.[c.id];
          const css: string[] = [];
          if (c.isPrimary && r.depth > 0) css.push(`padding-left:${(0.4 + r.depth * 1.1).toFixed(1)}em`);
          if (s?.background) css.push(`background:${s.background}`);
          const color = s ? effectiveTextColor(s) : undefined;
          if (color) css.push(`color:${color}`);
          if (s?.bold) css.push('font-weight:700');
          if (s?.italic) css.push('font-style:italic');
          const deco = [s?.underline ? 'underline' : '', s?.strikethrough ? 'line-through' : ''].filter(Boolean).join(' ');
          if (deco) css.push(`text-decoration:${deco}`);
          const cls = NUMERIC.has(displayType(c)) ? ' class="num"' : '';
          return `<td${cls}${css.length ? ` style="${css.join(';')}"` : ''}>${esc(printValue(c, r.values[c.id]))}</td>`;
        })
        .join('');
      return `<tr>${tds}</tr>`;
    })
    .join('\n');
  const note = d.filterLabel ? ` · Filter: ${esc(d.filterLabel)} (${d.rows.length} of ${d.totalRows} rows)` : ` · ${d.rows.length} rows`;
  return `<!doctype html>
<html lang="en"><head><meta charset="utf-8"><title>${esc(d.sheetName)}</title>
<style>
@page { size: ${paper} ${orientation}; margin: 12mm; @bottom-right { content: "Page " counter(page) " of " counter(pages); font: 8pt sans-serif; color: #555; } }
* { box-sizing: border-box; }
body { font: ${pt}pt/1.35 system-ui, "Segoe UI", Arial, sans-serif; color: #111; margin: 0; padding: 12mm; }
h1 { font-size: ${pt + 5}pt; margin: 0 0 2pt; }
.meta { color: #555; font-size: ${Math.max(7, pt - 2)}pt; margin-bottom: 8pt; }
table { border-collapse: collapse; width: 100%; }
thead { display: table-header-group; }
th, td { border: 0.5pt solid #b7bfcc; padding: 2pt 4pt; vertical-align: top; text-align: left; overflow-wrap: anywhere; }
th { background: #e8eef7; font-weight: 700; }
.num { text-align: right; }
tr { break-inside: avoid; }
@media print { body { padding: 0; } -webkit-print-color-adjust: exact; print-color-adjust: exact; }
</style></head><body>
<h1>${esc(d.sheetName)}</h1>
<div class="meta">Exported ${esc(d.today)}${note}</div>
<table><thead><tr>${head}</tr></thead><tbody>
${body}
</tbody></table>
</body></html>`;
}
