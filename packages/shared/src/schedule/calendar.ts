/**
 * Working-day calendar. Dates are ISO "YYYY-MM-DD" strings at the edges and integer day numbers
 * (days since 1970-01-01, UTC) inside the scheduler.
 */
export interface ScheduleCalendar {
  /** Working weekdays, 0 = Sunday … 6 = Saturday. */
  workDays: number[];
  /** Non-working dates (ISO), e.g. public holidays. */
  holidays: string[];
}

export const DEFAULT_CALENDAR: ScheduleCalendar = { workDays: [1, 2, 3, 4, 5], holidays: [] };
export const MAX_HOLIDAYS = 2000;
/** Longest span (days) any calendar walk will cover before giving up (guards against all-holiday calendars). */
const WALK_LIMIT = 20_000;

const DAY_MS = 86_400_000;
const ISO = /^\d{4}-\d{2}-\d{2}$/;

export class ScheduleError extends Error {
  constructor(
    public readonly code: 'cycle' | 'invalid' | 'limit' | 'calendar' | 'locked',
    message: string,
    public readonly rowIds: string[] = [],
  ) {
    super(message);
    this.name = 'ScheduleError';
  }
}

export function isoToDay(s: unknown): number | null {
  if (typeof s !== 'string' || !ISO.test(s)) return null;
  const d = Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / DAY_MS;
  return Number.isFinite(d) && dayToIso(d) === s ? d : null;
}

export function dayToIso(d: number): string {
  return new Date(d * DAY_MS).toISOString().slice(0, 10);
}

export function validateCalendar(c: unknown): string | null {
  if (c === undefined || c === null) return null;
  if (typeof c !== 'object') return 'calendar must be an object.';
  const { workDays, holidays } = c as Partial<ScheduleCalendar>;
  if (!Array.isArray(workDays) || workDays.length === 0 || !workDays.every((d) => Number.isInteger(d) && d >= 0 && d <= 6)) {
    return 'calendar.workDays must list at least one weekday (0 = Sunday … 6 = Saturday).';
  }
  if (!Array.isArray(holidays) || holidays.length > MAX_HOLIDAYS || !holidays.every((h) => isoToDay(h) !== null)) {
    return `calendar.holidays must be a list of up to ${MAX_HOLIDAYS} YYYY-MM-DD dates.`;
  }
  return null;
}

export interface Calendar {
  readonly spec: ScheduleCalendar;
  isWorkDay(d: number): boolean;
  snapForward(d: number): number;
  snapBack(d: number): number;
  /** Move `n` working days (negative = back). n = 0 snaps forward to a working day. */
  addWork(d: number, n: number): number;
  /** Like addWork, but n = 0 snaps backward (used for finish dates). */
  addWorkEnd(d: number, n: number): number;
  /** Working days in [a, b] inclusive (0 when b < a). */
  workdays(a: number, b: number): number;
  /** Signed number of working-day steps from working day a to working day b. */
  steps(a: number, b: number): number;
  /** Finish date of a task starting on `start` (a working day) lasting `days` working days; 0 = milestone. */
  finish(start: number, days: number): number;
  /** Start date of a task finishing on `end` lasting `days` working days. */
  startFor(end: number, days: number): number;
}

export function makeCalendar(spec: ScheduleCalendar = DEFAULT_CALENDAR): Calendar {
  const err = validateCalendar(spec);
  if (err) throw new ScheduleError('calendar', err);
  const week = new Set(spec.workDays);
  const holidays = new Set(spec.holidays.map((h) => isoToDay(h)!));
  const weekday = (d: number) => (((d + 4) % 7) + 7) % 7;
  const isWorkDay = (d: number) => week.has(weekday(d)) && !holidays.has(d);
  const walk = (d: number, dir: 1 | -1) => {
    let x = d;
    for (let i = 0; i < WALK_LIMIT; i++, x += dir) if (isWorkDay(x)) return x;
    throw new ScheduleError('calendar', 'The working calendar has no working days near this date.');
  };
  const snapForward = (d: number) => walk(d, 1);
  const snapBack = (d: number) => walk(d, -1);
  const move = (d: number, n: number) => {
    const dir = n > 0 ? 1 : -1;
    let left = Math.abs(n);
    let x = d;
    let guard = 0;
    while (left > 0) {
      x += dir;
      if (isWorkDay(x)) left--;
      if (++guard > WALK_LIMIT * 4) throw new ScheduleError('calendar', 'Schedule span is too long.');
    }
    return x;
  };
  const addWork = (d: number, n: number) => (n === 0 ? snapForward(d) : move(d, n));
  const addWorkEnd = (d: number, n: number) => (n === 0 ? snapBack(d) : move(d, n));
  const workdays = (a: number, b: number) => {
    if (b < a) return 0;
    if (b - a > WALK_LIMIT * 4) throw new ScheduleError('calendar', 'Schedule span is too long.');
    let n = 0;
    for (let x = a; x <= b; x++) if (isWorkDay(x)) n++;
    return n;
  };
  const steps = (a: number, b: number) => (b >= a ? Math.max(workdays(a, b) - 1, 0) : -Math.max(workdays(b, a) - 1, 0));
  return {
    spec,
    isWorkDay,
    snapForward,
    snapBack,
    addWork,
    addWorkEnd,
    workdays,
    steps,
    finish: (start, days) => (days <= 0 ? start : move(start, days - 1)),
    startFor: (end, days) => (days <= 0 ? end : move(end, -(days - 1))),
  };
}
