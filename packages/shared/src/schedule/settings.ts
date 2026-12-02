import type { Column } from '../types.js';
import { validateCalendar, type ScheduleCalendar } from './calendar.js';

/** Sheet setting that turns a sheet into a dependency-driven project plan. */
export interface ScheduleSettings {
  enabled: boolean;
  startColumnId: string;
  endColumnId: string;
  durationColumnId: string;
  predecessorColumnId: string;
  /** Optional: parent rows roll their % complete up from their children. */
  percentColumnId?: string;
  /** Working days and holidays; defaults to Monday–Friday with no holidays. */
  calendar?: ScheduleCalendar;
}

/** Column ids the scheduler reads and writes. */
export function scheduleColumnIds(s: ScheduleSettings): string[] {
  return [s.startColumnId, s.endColumnId, s.durationColumnId, s.predecessorColumnId, ...(s.percentColumnId ? [s.percentColumnId] : [])];
}

export function validateScheduleSettings(raw: unknown, columns: Pick<Column, 'id' | 'type' | 'name'>[]): string | null {
  if (!raw || typeof raw !== 'object') return 'schedule must be an object.';
  const s = raw as Partial<ScheduleSettings>;
  if (typeof s.enabled !== 'boolean') return 'schedule.enabled must be true or false.';
  const byId = new Map(columns.map((c) => [c.id, c]));
  const need = (id: unknown, label: string, types: string[]): string | null => {
    const c = typeof id === 'string' ? byId.get(id) : undefined;
    if (!c) return `Choose a ${label} column.`;
    return types.includes(c.type) ? null : `The ${label} column "${c.name}" must be a ${types.join(' or ')} column.`;
  };
  const err =
    need(s.startColumnId, 'start date', ['date']) ??
    need(s.endColumnId, 'end date', ['date']) ??
    need(s.durationColumnId, 'duration', ['text', 'number']) ??
    need(s.predecessorColumnId, 'predecessors', ['text']) ??
    (s.percentColumnId ? need(s.percentColumnId, '% complete', ['percent']) : null);
  if (err) return err;
  if (new Set(scheduleColumnIds(s as ScheduleSettings)).size !== scheduleColumnIds(s as ScheduleSettings).length) return 'Each schedule column must be a different column.';
  return validateCalendar(s.calendar);
}
