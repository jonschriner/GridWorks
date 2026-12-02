import { dayToIso, isoToDay, ScheduleError, type Calendar } from './calendar.js';
import { durationSpan, lagWorkDays, type Lag, type SchedLink } from './predecessors.js';
import { linkStart } from './engine.js';

export interface EditState {
  start: string | null;
  end: string | null;
  duration: number | null;
}
export interface EditedFields {
  start?: boolean;
  end?: boolean;
  duration?: boolean;
}

/**
 * Apply Smartsheet's edit rules to one (non-parent) row's own start / end / duration:
 *  - duration edited: finish = start + duration (or start is derived from the finish when there is no start)
 *  - start edited: duration is kept and the finish moves
 *  - finish edited: duration is recalculated; a finish before the start is rejected
 *  - start and finish edited together: duration is recalculated
 * Start dates move forward and finish dates back to working days.
 */
export function normalizeEdit(cal: Calendar, state: EditState, edited: EditedFields): EditState {
  let start = isoToDay(state.start);
  let end = isoToDay(state.end);
  let dur = state.duration;
  if (start !== null) start = cal.snapForward(start);
  if (end !== null) end = cal.snapBack(end);

  if (edited.duration && dur !== null) {
    const span = durationSpan(dur);
    if (start !== null) end = cal.finish(start, span);
    else if (end !== null) start = cal.startFor(end, span);
  } else if (edited.start && edited.end && start !== null && end !== null) {
    if (end < start) throw new ScheduleError('invalid', 'The end date cannot be before the start date.');
    dur = cal.workdays(start, end);
  } else if (edited.start && start !== null) {
    if (dur !== null) end = cal.finish(start, durationSpan(dur));
    else if (end !== null) {
      if (end < start) end = start;
      dur = Math.max(1, cal.workdays(start, end));
    }
  } else if (edited.end && end !== null) {
    if (start !== null) {
      if (end < start) throw new ScheduleError('invalid', 'The end date cannot be before the start date.');
      dur = Math.max(1, cal.workdays(start, end));
    } else if (dur !== null) start = cal.startFor(end, durationSpan(dur));
  }
  return { start: start === null ? null : dayToIso(start), end: end === null ? null : dayToIso(end), duration: dur };
}

type Pred = { start: number | null; end: number | null };

/**
 * When someone moves a dependent row by hand, Smartsheet keeps the link and changes its lag.
 * Returns the links with the driving (latest-constraining) link's lag adjusted so the link
 * reproduces the row's new dates, or null when nothing needs to change.
 */
export function relagDrivingLink(
  cal: Calendar,
  links: SchedLink[],
  predOf: (id: string) => Pred | undefined,
  target: { start: string; end: string; duration: number | null },
  edited: EditedFields,
): SchedLink[] | null {
  const start = isoToDay(target.start);
  const end = isoToDay(target.end);
  if (start === null || end === null) return null;
  const span = target.duration !== null ? durationSpan(target.duration) : Math.max(1, cal.workdays(start, end));
  let drive = -1;
  let driveStart = -Infinity;
  links.forEach((l, i) => {
    const p = predOf(l.predId);
    const s = p ? linkStart(cal, l, p, span) : null;
    if (s !== null && s > driveStart) {
      drive = i;
      driveStart = s;
    }
  });
  if (drive < 0) return null;
  const link = links[drive];
  const p = predOf(link.predId)!;
  const finishBased = link.type === 'FF' || link.type === 'SF';
  if (finishBased ? !(edited.start || edited.end) : !edited.start) return null;
  let lag: number;
  switch (link.type) {
    case 'FS':
      lag = cal.steps(cal.addWork(p.end!, 1), cal.snapForward(start));
      break;
    case 'SS':
      lag = cal.steps(cal.snapForward(p.start!), cal.snapForward(start));
      break;
    case 'FF':
      lag = cal.steps(cal.snapBack(p.end!), cal.snapBack(end));
      break;
    default:
      lag = cal.steps(cal.addWork(p.start!, -1), cal.snapBack(end));
  }
  if (lagWorkDays(link.lag) === lag) return null;
  const next: Lag | null = lag === 0 ? null : { value: lag, unit: 'd' };
  const out = links.slice();
  out[drive] = { ...link, lag: next };
  return out;
}
