import type { ScheduleCalendar } from './calendar.js';
import { isoToDay } from './calendar.js';
import {
  formatDuration,
  formatPredecessorRefs,
  parseDuration,
  parsePredecessorText,
  type Lag,
  type LinkType,
  type PredecessorRef,
} from './predecessors.js';

/**
 * Converters for values exported from Smartsheet (GET /sheets/{id} JSON, Excel/CSV text) into GridWorks
 * predecessor / duration text. Smartsheet predecessors reference row numbers, and an imported sheet keeps
 * the source row order, so the converted text can be used as-is.
 */
export interface SmartsheetCell {
  columnId?: number | string;
  value?: unknown;
  displayValue?: unknown;
  objectValue?: unknown;
}

const obj = (v: unknown): Record<string, unknown> | null => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : null);
const numOf = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : 0);
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Smartsheet DURATION object ({weeks, days, hours, minutes}) → working days. */
function durationObjectDays(o: Record<string, unknown>): number {
  return numOf(o.weeks) * 5 + numOf(o.days) + numOf(o.hours) / 8 + numOf(o.minutes) / 480 + numOf(o.seconds) / 28_800;
}

function lagFromObject(o: Record<string, unknown>, warnings: string[], where: string): Lag | null {
  if (o.elapsed === true) warnings.push(`${where}: elapsed-time lag was converted to working days.`);
  const sign = o.negative === true ? -1 : 1;
  const onlyWeeks = numOf(o.weeks) > 0 && !numOf(o.days) && !numOf(o.hours) && !numOf(o.minutes) && !numOf(o.seconds);
  const value = onlyWeeks ? numOf(o.weeks) : round2(durationObjectDays(o));
  return value ? { value: sign * value, unit: onlyWeeks ? 'w' : 'd' } : null;
}

export interface PredecessorConversion {
  text: string;
  warnings: string[];
}

/** Convert one Smartsheet PREDECESSOR cell (structured objectValue, or the text Smartsheet displays) to GridWorks text. */
export function convertSmartsheetPredecessors(cell: SmartsheetCell | string | null | undefined, opts: { rowNumberById?: ReadonlyMap<string | number, number>; where?: string } = {}): PredecessorConversion {
  const warnings: string[] = [];
  const where = opts.where ?? 'Predecessors';
  const c: SmartsheetCell = typeof cell === 'string' ? { value: cell } : cell ?? {};
  const ov = obj(c.objectValue);
  const list = ov && Array.isArray(ov.predecessors) ? (ov.predecessors as unknown[]) : null;
  if (list) {
    const refs: PredecessorRef[] = [];
    const seen = new Set<number>();
    for (const raw of list) {
      const p = obj(raw);
      if (!p) continue;
      const rowNumber = typeof p.rowNumber === 'number' ? p.rowNumber : opts.rowNumberById?.get(p.rowId as string | number);
      if (!rowNumber) {
        warnings.push(`${where}: a predecessor row could not be located and was dropped.`);
        continue;
      }
      if (p.invalid === true) warnings.push(`${where}: the link to row ${rowNumber} was flagged invalid in Smartsheet.`);
      const type = typeof p.type === 'string' && ['FS', 'SS', 'FF', 'SF'].includes(p.type.toUpperCase()) ? (p.type.toUpperCase() as LinkType) : 'FS';
      if (seen.has(rowNumber)) continue;
      seen.add(rowNumber);
      const lagObj = obj(p.lag);
      refs.push({ row: rowNumber, type, lag: lagObj ? lagFromObject(lagObj, warnings, where) : null });
    }
    return { text: formatPredecessorRefs(refs), warnings };
  }
  const src = [c.value, c.displayValue].find((v) => typeof v === 'string' && v.trim()) ?? (typeof c.value === 'number' ? String(c.value) : '');
  if (!src) return { text: '', warnings };
  let text = String(src).replace(/(\d)\s*ed\b/gi, (_m, d: string) => {
    warnings.push(`${where}: elapsed-day lag was converted to working days.`);
    return `${d}d`;
  });
  text = text.replace(/\s+/g, '');
  const { refs, errors } = parsePredecessorText(text.replace(/(?<=[A-Za-z0-9]),(?=\d)/g, ','));
  for (const e of errors) warnings.push(`${where}: ${e}`);
  return { text: formatPredecessorRefs(refs), warnings };
}

/** Convert a Smartsheet DURATION cell ({objectValue:{days}} or text like "4d", "2w") to canonical text such as "4d". */
export function convertSmartsheetDuration(cell: SmartsheetCell | string | number | null | undefined, where = 'Duration'): { text: string | null; warnings: string[] } {
  const warnings: string[] = [];
  const c: SmartsheetCell = typeof cell === 'string' || typeof cell === 'number' ? { value: cell } : cell ?? {};
  const ov = obj(c.objectValue);
  if (ov && (ov.objectType === 'DURATION' || 'days' in ov || 'weeks' in ov || 'hours' in ov)) {
    if (ov.elapsed === true) warnings.push(`${where}: elapsed duration was converted to working days.`);
    return { text: formatDuration(durationObjectDays(ov)), warnings };
  }
  const v = c.value ?? c.displayValue;
  if (v === null || v === undefined || v === '') return { text: null, warnings };
  const parsed = parseDuration(typeof v === 'number' ? v : String(v));
  if (!parsed) return { text: null, warnings };
  if ('error' in parsed) {
    warnings.push(`${where}: ${parsed.error}`);
    return { text: null, warnings };
  }
  return { text: formatDuration(parsed.days), warnings };
}

const WEEKDAYS: Record<string, number> = { SUNDAY: 0, MONDAY: 1, TUESDAY: 2, WEDNESDAY: 3, THURSDAY: 4, FRIDAY: 5, SATURDAY: 6 };

/** Smartsheet sheet.projectSettings → GridWorks working calendar (null when absent or unusable). */
export function convertSmartsheetProjectSettings(ps: unknown): ScheduleCalendar | null {
  const o = obj(ps);
  if (!o) return null;
  const days = Array.isArray(o.workingDays) ? [...new Set((o.workingDays as unknown[]).map((d) => WEEKDAYS[String(d).toUpperCase()]).filter((d) => d !== undefined))] : [];
  if (!days.length) return null;
  const holidays = Array.isArray(o.nonWorkingDays) ? (o.nonWorkingDays as unknown[]).map((d) => String(d).slice(0, 10)).filter((d) => isoToDay(d) !== null) : [];
  return { workDays: days.sort((a, b) => a - b), holidays: [...new Set(holidays)].sort() };
}

export interface SmartsheetScheduleRow {
  rowId: string;
  rowNumber: number;
  predecessors: string;
  duration: string | null;
}

export interface SmartsheetScheduleConversion {
  dependenciesEnabled: boolean;
  /** Source column titles used (for mapping onto GridWorks columns). */
  columns: { predecessor?: string; duration?: string; start?: string; end?: string; percent?: string };
  calendar: ScheduleCalendar | null;
  rows: SmartsheetScheduleRow[];
  warnings: string[];
}

interface SsColumn {
  id: number | string;
  title?: string;
  type?: string;
}

/** Convert the schedule-related parts of a Smartsheet sheet JSON (columns, rows, projectSettings). */
export function convertSmartsheetSchedule(sheet: unknown): SmartsheetScheduleConversion {
  const s = obj(sheet) ?? {};
  const columns = (Array.isArray(s.columns) ? s.columns : []) as SsColumn[];
  const rows = (Array.isArray(s.rows) ? s.rows : []) as { id: number | string; rowNumber?: number; cells?: SmartsheetCell[] }[];
  const find = (pred: (c: SsColumn) => boolean) => columns.find(pred);
  const predCol = find((c) => c.type === 'PREDECESSOR');
  const durCol = find((c) => c.type === 'DURATION');
  const dateCols = columns.filter((c) => c.type === 'DATE' || c.type === 'ABSTRACT_DATETIME' || c.type === 'DATETIME');
  const startCol = dateCols.find((c) => /start/i.test(c.title ?? '')) ?? dateCols[0];
  const endCol = dateCols.find((c) => /(end|finish)/i.test(c.title ?? '') && !/baseline/i.test(c.title ?? '')) ?? dateCols.find((c) => c !== startCol);
  const pctCol = find((c) => /%\s*complete|percent\s*complete/i.test(c.title ?? ''));
  const warnings: string[] = [];
  const rowNumberById = new Map<string | number, number>();
  rows.forEach((r, i) => rowNumberById.set(r.id, r.rowNumber ?? i + 1));
  const out: SmartsheetScheduleRow[] = [];
  rows.forEach((r, i) => {
    const rowNumber = r.rowNumber ?? i + 1;
    const cell = (col?: SsColumn) => (col ? r.cells?.find((c) => String(c.columnId) === String(col.id)) : undefined);
    const p = convertSmartsheetPredecessors(cell(predCol), { rowNumberById, where: `Row ${rowNumber} predecessors` });
    const d = convertSmartsheetDuration(cell(durCol), `Row ${rowNumber} duration`);
    warnings.push(...p.warnings, ...d.warnings);
    out.push({ rowId: String(r.id), rowNumber, predecessors: p.text, duration: d.text });
  });
  return {
    dependenciesEnabled: s.dependenciesEnabled === true,
    columns: { predecessor: predCol?.title, duration: durCol?.title, start: startCol?.title, end: endCol?.title, percent: pctCol?.title },
    calendar: convertSmartsheetProjectSettings(s.projectSettings),
    rows: out,
    warnings,
  };
}
