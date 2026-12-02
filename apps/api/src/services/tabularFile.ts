import ExcelJS from 'exceljs';
import { MAX_IMPORT_CELLS, MAX_IMPORT_COLUMNS, MAX_IMPORT_ROWS, isBlankCell, leadingIndentLevel, parseCsv, type ImportCell } from '@gridworks/shared';
import { badRequest } from '../errors.js';

export interface ParsedSheet {
  name: string;
  /** Rows exactly as in the file (blank rows kept so row numbers match what the user sees). */
  rows: ImportCell[][];
  /** Outline level per row (Excel outline/indent, or leading spaces in CSV). */
  levels: number[];
  /** Column whose indent produced `levels[i]` (CSV only; its leading whitespace is stripped when hierarchy is used). */
  levelCols: number[];
  /** Dominant Excel number format per column (xlsx only). */
  formats: (string | null)[];
}

export interface ParsedFile {
  kind: 'xlsx' | 'csv';
  sheets: ParsedSheet[];
}

const MAX_UNCOMPRESSED_BYTES = 200 * 1024 * 1024;
const MAX_ZIP_ENTRIES = 5000;

/** Reject zip bombs before handing the archive to the XML parser: sum the declared sizes in the central directory. */
export function assertSafeZip(buf: Buffer): void {
  const tail = Math.max(0, buf.length - 65_557);
  let eocd = -1;
  for (let i = buf.length - 22; i >= tail; i--) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      eocd = i;
      break;
    }
  }
  if (eocd < 0) throw badRequest('This file is not a valid .xlsx workbook.');
  const entries = buf.readUInt16LE(eocd + 10);
  let offset = buf.readUInt32LE(eocd + 16);
  if (entries > MAX_ZIP_ENTRIES) throw badRequest('This workbook has too many internal parts.');
  let total = 0;
  for (let n = 0; n < entries; n++) {
    if (offset + 46 > buf.length || buf.readUInt32LE(offset) !== 0x02014b50) throw badRequest('This file is not a valid .xlsx workbook.');
    total += buf.readUInt32LE(offset + 24);
    if (total > MAX_UNCOMPRESSED_BYTES) throw badRequest('This workbook expands to more data than the importer accepts.');
    offset += 46 + buf.readUInt16LE(offset + 28) + buf.readUInt16LE(offset + 30) + buf.readUInt16LE(offset + 32);
  }
}

const dateKey = (d: Date) => d.toISOString().slice(0, 10);

function cellValue(v: ExcelJS.CellValue): ImportCell {
  if (v === null || v === undefined) return null;
  if (v instanceof Date) return Number.isNaN(v.getTime()) ? null : dateKey(v);
  if (typeof v !== 'object') return v as ImportCell;
  const o = v as unknown as Record<string, unknown>;
  if ('richText' in o && Array.isArray(o.richText)) return (o.richText as { text: string }[]).map((t) => t.text).join('');
  if ('formula' in o || 'sharedFormula' in o) return cellValue(o.result as ExcelJS.CellValue);
  if ('hyperlink' in o) return typeof o.text === 'string' ? o.text : cellValue(o.text as ExcelJS.CellValue);
  if ('error' in o) return null;
  return null;
}

function trimRows(rows: ImportCell[][]): void {
  while (rows.length && rows[rows.length - 1]!.every(isBlankCell)) rows.pop();
}

async function parseXlsx(buf: Buffer): Promise<ParsedFile> {
  assertSafeZip(buf);
  const wb = new ExcelJS.Workbook();
  try {
    await wb.xlsx.load(buf as unknown as ExcelJS.Buffer);
  } catch {
    throw badRequest('This file could not be read as an .xlsx workbook.');
  }
  const sheets: ParsedSheet[] = [];
  for (const ws of wb.worksheets) {
    if (ws.state === 'veryHidden') continue;
    if (ws.rowCount > MAX_IMPORT_ROWS + 50 || ws.columnCount > MAX_IMPORT_COLUMNS) {
      throw badRequest(`Sheet "${ws.name}" is too large (limit ${MAX_IMPORT_ROWS.toLocaleString('en-US')} rows, ${MAX_IMPORT_COLUMNS} columns).`);
    }
    if (ws.rowCount * Math.max(ws.columnCount, 1) > MAX_IMPORT_CELLS) throw badRequest(`Sheet "${ws.name}" has too many cells.`);
    const width = ws.columnCount;
    const rows: ImportCell[][] = [];
    const levels: number[] = [];
    const formatVotes: Map<string, number>[] = Array.from({ length: width }, () => new Map());
    ws.eachRow({ includeEmpty: false }, (row, rowNumber) => {
      while (rows.length < rowNumber - 1) {
        rows.push([]);
        levels.push(0);
      }
      const cells: ImportCell[] = [];
      let indent = 0;
      let seenValue = false;
      for (let c = 1; c <= width; c++) {
        const cell = row.getCell(c);
        const v = cellValue(cell.value);
        cells.push(v);
        if (v === null) continue;
        if (!seenValue) {
          indent = cell.alignment?.indent ?? 0;
          seenValue = true;
        }
        if (rowNumber <= 200 && cell.numFmt && cell.numFmt !== 'General') formatVotes[c - 1]!.set(cell.numFmt, (formatVotes[c - 1]!.get(cell.numFmt) ?? 0) + 1);
      }
      rows.push(cells);
      levels.push(Math.max(row.outlineLevel ?? 0, indent));
    });
    trimRows(rows);
    levels.length = rows.length;
    if (rows.every((r) => r.every(isBlankCell))) continue;
    const formats = formatVotes.map((m) => [...m.entries()].sort((a, b) => b[1] - a[1])[0]?.[0] ?? null);
    sheets.push({ name: ws.name, rows, levels, levelCols: levels.map(() => -1), formats });
  }
  if (!sheets.length) throw badRequest('The workbook has no data.');
  return { kind: 'xlsx', sheets };
}

function decodeText(buf: Buffer): string {
  try {
    return new TextDecoder('utf-8', { fatal: true }).decode(buf);
  } catch {
    return new TextDecoder('windows-1252').decode(buf);
  }
}

function parseCsvFile(buf: Buffer, fileName: string): ParsedFile {
  const text = decodeText(buf);
  const raw = parseCsv(text);
  if (raw.length > MAX_IMPORT_ROWS + 50) throw badRequest(`This file has too many rows (limit ${MAX_IMPORT_ROWS.toLocaleString('en-US')}).`);
  const rows: ImportCell[][] = raw.map((r) => r.map((v) => (v === '' ? null : v)));
  const width = rows.reduce((m, r) => Math.max(m, r.length), 0);
  if (width > MAX_IMPORT_COLUMNS) throw badRequest(`This file has too many columns (limit ${MAX_IMPORT_COLUMNS}).`);
  if (rows.length * width > MAX_IMPORT_CELLS) throw badRequest('This file has too many cells.');
  trimRows(rows);
  if (!rows.length) throw badRequest('The file has no data.');
  const levelCols: number[] = [];
  const levels = rows.map((r) => {
    const c = r.findIndex((v) => !isBlankCell(v));
    levelCols.push(c);
    return c < 0 ? 0 : leadingIndentLevel(r[c]);
  });
  return { kind: 'csv', sheets: [{ name: fileName.replace(/\.[^.]+$/, '') || 'Sheet1', rows, levels, levelCols, formats: [] }] };
}

/** Parse an uploaded .xlsx or delimited-text file. Legacy .xls is refused with a helpful message. */
export async function parseUpload(buf: Buffer, fileName: string): Promise<ParsedFile> {
  if (buf.length === 0) throw badRequest('The file is empty.');
  if (buf.readUInt32BE(0) === 0xd0cf11e0) throw badRequest('Legacy .xls files are not supported. Save the workbook as .xlsx or .csv and try again.');
  if (buf[0] === 0x50 && buf[1] === 0x4b) return parseXlsx(buf);
  if (/\.xlsx?$/i.test(fileName)) throw badRequest('This file is not a valid .xlsx workbook.');
  return parseCsvFile(buf, fileName);
}
