import { isCalculatedType, type CellRaw, type CellValue, type Column, type ColumnType } from './types.js';

/*
 * Automation rule model, designed against HDR's Smartsheet workflows: a trigger (row added / changed /
 * date reached), optional conditions, then one or more actions. Ids in the model are GridWorks column ids.
 */

export type TransitionOp = 'changes' | 'changes_to' | 'changes_from' | 'changes_to_one_of';
export type StateOp = 'is_blank' | 'is_not_blank' | 'equals' | 'not_equals' | 'contains' | 'not_contains' | 'one_of' | 'greater_than' | 'less_than';
export type ConditionOp = TransitionOp | StateOp;

export const TRANSITION_OPS: TransitionOp[] = ['changes', 'changes_to', 'changes_from', 'changes_to_one_of'];
export const STATE_OPS: StateOp[] = ['is_not_blank', 'is_blank', 'equals', 'not_equals', 'contains', 'not_contains', 'one_of', 'greater_than', 'less_than'];
export const CONDITION_OPS: ConditionOp[] = [...TRANSITION_OPS, ...STATE_OPS];

export const OP_LABELS: Record<ConditionOp, string> = {
  changes: 'changes',
  changes_to: 'changes to',
  changes_from: 'changes from',
  changes_to_one_of: 'changes to one of',
  is_not_blank: 'has any value',
  is_blank: 'is blank',
  equals: 'is',
  not_equals: 'is not',
  contains: 'contains',
  not_contains: 'does not contain',
  one_of: 'is one of',
  greater_than: 'is greater than',
  less_than: 'is less than',
};

export const isTransitionOp = (op: ConditionOp): op is TransitionOp => (TRANSITION_OPS as string[]).includes(op);
export const opTakesValue = (op: ConditionOp) => ['changes_to', 'changes_from', 'equals', 'not_equals', 'contains', 'not_contains', 'greater_than', 'less_than'].includes(op);
export const opTakesValues = (op: ConditionOp) => op === 'changes_to_one_of' || op === 'one_of';

export interface Condition {
  columnId: string;
  op: ConditionOp;
  value?: CellRaw;
  values?: CellRaw[];
}

export interface ConditionGroup {
  match: 'all' | 'any';
  conditions: Condition[];
}

export type RowTriggerType = 'row_added' | 'row_changed' | 'row_added_or_changed';
export const ROW_TRIGGER_TYPES: RowTriggerType[] = ['row_added', 'row_changed', 'row_added_or_changed'];

export type AutomationTrigger =
  | { type: RowTriggerType; when: ConditionGroup }
  /** Fires once per row when `offsetDays` (negative = before) from the date in the column is reached at `time` (HH:MM, 24h). */
  | { type: 'date_reached'; columnId: string; offsetDays: number; time: string }
  /** Fires at `time` on the matching days; rows that meet the rule's conditions are acted on together (alerts become one digest). */
  | ScheduledTrigger
  /** Fires when an approval request on a row is settled: approved by everyone, or declined by anyone. */
  | { type: 'approval_decided'; outcome: ApprovalTriggerOutcome };

export type ScheduleFrequency = 'daily' | 'weekly' | 'monthly';
export const SCHEDULE_FREQUENCIES: ScheduleFrequency[] = ['daily', 'weekly', 'monthly'];
export const WEEKDAY_NAMES = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

export interface ScheduledTrigger {
  type: 'scheduled';
  frequency: ScheduleFrequency;
  /** 0 = Sunday .. 6 = Saturday; used when weekly. */
  weekdays: number[];
  /** 1-31; 31 means the last day of the month. Used when monthly. */
  dayOfMonth: number;
  time: string;
}

export type ApprovalTriggerOutcome = 'approved' | 'declined' | 'any';
export const APPROVAL_TRIGGER_OUTCOMES: ApprovalTriggerOutcome[] = ['approved', 'declined', 'any'];

export type Recipient = { type: 'email'; email: string } | { type: 'column'; columnId: string };

/** `sheetId: null` is the rule's own sheet; '' means "not chosen yet" (an imported draft). */
export interface RowDestination {
  sheetId: string | null;
  position: 'top' | 'bottom' | 'child';
  /** Required for position "child". */
  parentRowId?: string | null;
}

export type AutomationAction =
  | { type: 'notify'; recipients: Recipient[]; subject: string; message: string; includeColumnIds: string[] | 'all' }
  | { type: 'request_update'; recipients: Recipient[]; columnIds: string[]; message: string; expiresInDays: number }
  | { type: 'set_cell'; columnId: string; value: CellRaw }
  | { type: 'clear_cell'; columnIds: string[] }
  | { type: 'record'; columnId: string; what: 'date' | 'user' }
  | { type: 'move_row'; destination: RowDestination }
  | { type: 'copy_row'; destination: RowDestination }
  | { type: 'lock_row' }
  | { type: 'unlock_row' }
  /** Ask people to approve or decline the row. `statusColumnId` ('' = none) is kept at Pending, Approved or Declined. */
  | { type: 'request_approval'; recipients: Recipient[]; message: string; statusColumnId: string; expiresInDays: number };

export type ActionType = AutomationAction['type'];
export const ACTION_TYPES: ActionType[] = ['notify', 'request_update', 'set_cell', 'clear_cell', 'record', 'move_row', 'copy_row', 'lock_row', 'unlock_row', 'request_approval'];
export const ACTION_LABELS: Record<ActionType, string> = {
  notify: 'Alert someone',
  request_update: 'Request an update',
  set_cell: 'Change a cell',
  clear_cell: 'Clear cells',
  record: 'Record a date or user',
  move_row: 'Move the row',
  copy_row: 'Copy the row',
  lock_row: 'Lock the row',
  unlock_row: 'Unlock the row',
  request_approval: 'Request an approval',
};

export interface AutomationDefinition {
  trigger: AutomationTrigger;
  /** Evaluated against the row's current values; transition operators are not allowed here. */
  conditions: ConditionGroup;
  actions: AutomationAction[];
}

export const MAX_ACTIONS = 10;
export const MAX_CONDITIONS = 20;
export const MAX_RECIPIENTS = 50;
export const DEFAULT_REQUEST_EXPIRY_DAYS = 14;
/** Most rows listed in one scheduled digest email. */
export const MAX_DIGEST_ROWS = 200;

export type RunStatus = 'running' | 'success' | 'failed' | 'skipped';
export type RunTrigger = 'row_added' | 'row_changed' | 'date_reached' | 'scheduled' | 'approval_decided';

export interface ActionResult {
  type: ActionType;
  ok: boolean;
  message: string;
}

export interface AutomationRun {
  id: string;
  ruleId: string;
  sheetId: string;
  rowId: string | null;
  trigger: RunTrigger;
  status: RunStatus;
  error: string | null;
  actions: ActionResult[];
  depth: number;
  ts: string;
}

export interface AutomationRule {
  id: string;
  sheetId: string;
  name: string;
  enabled: boolean;
  definition: AutomationDefinition;
  owner: string;
  createdAt: string;
  updatedAt: string;
  lastRun: AutomationRun | null;
  /** What still has to be filled in before the rule can be enabled. */
  gaps: string[];
}

/* ------------------------------- parsing -------------------------------- */

export class DefinitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DefinitionError';
  }
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v);

function str(v: unknown, what: string, max = 2000): string {
  if (typeof v !== 'string') throw new DefinitionError(`${what} must be text.`);
  if (v.length > max) throw new DefinitionError(`${what} is too long (max ${max}).`);
  return v;
}
function oneOf<T extends string>(v: unknown, allowed: readonly T[], what: string): T {
  if (typeof v !== 'string' || !(allowed as readonly string[]).includes(v)) throw new DefinitionError(`${what} must be one of: ${allowed.join(', ')}.`);
  return v as T;
}
function list(v: unknown, what: string, max: number): unknown[] {
  if (v === undefined || v === null) return [];
  if (!Array.isArray(v)) throw new DefinitionError(`${what} must be a list.`);
  if (v.length > max) throw new DefinitionError(`${what} has too many entries (max ${max}).`);
  return v;
}
function cell(v: unknown, what: string): CellRaw {
  if (v === undefined || v === null) return null;
  if (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean') return typeof v === 'string' ? str(v, what, 5000) : v;
  throw new DefinitionError(`${what} must be text, a number, true/false or empty.`);
}
function ids(v: unknown, what: string): string[] {
  return list(v, what, 200).map((x) => str(x, what, 100));
}

function parseCondition(raw: unknown): Condition {
  if (!isObj(raw)) throw new DefinitionError('Each condition must be an object.');
  const op = oneOf(raw.op, CONDITION_OPS, 'Condition operator');
  const c: Condition = { columnId: str(raw.columnId ?? '', 'Condition column', 100), op };
  if (opTakesValue(op)) c.value = cell(raw.value, 'Condition value');
  if (opTakesValues(op)) c.values = list(raw.values, 'Condition values', 100).map((x) => cell(x, 'Condition value'));
  return c;
}

function parseGroup(raw: unknown): ConditionGroup {
  if (raw === undefined || raw === null) return { match: 'all', conditions: [] };
  if (!isObj(raw)) throw new DefinitionError('Conditions must be an object.');
  return {
    match: oneOf(raw.match ?? 'all', ['all', 'any'] as const, 'Condition match'),
    conditions: list(raw.conditions, 'Conditions', MAX_CONDITIONS).map(parseCondition),
  };
}

function parseRecipients(raw: unknown): Recipient[] {
  return list(raw, 'Recipients', MAX_RECIPIENTS).map((r) => {
    if (!isObj(r)) throw new DefinitionError('Each recipient must be an object.');
    if (r.type === 'email') return { type: 'email', email: str(r.email, 'Recipient email', 320).trim().toLowerCase() };
    if (r.type === 'column') return { type: 'column', columnId: str(r.columnId ?? '', 'Recipient column', 100) };
    throw new DefinitionError('Recipient type must be "email" or "column".');
  });
}

function parseDestination(raw: unknown): RowDestination {
  if (!isObj(raw)) throw new DefinitionError('A destination is required.');
  const position = oneOf(raw.position ?? 'bottom', ['top', 'bottom', 'child'] as const, 'Destination position');
  const sheetId = raw.sheetId === null || raw.sheetId === undefined ? null : str(raw.sheetId, 'Destination sheet', 100);
  const d: RowDestination = { sheetId, position };
  if (position === 'child') d.parentRowId = raw.parentRowId ? str(raw.parentRowId, 'Parent row', 100) : null;
  return d;
}

function parseAction(raw: unknown): AutomationAction {
  if (!isObj(raw)) throw new DefinitionError('Each action must be an object.');
  const type = oneOf(raw.type, ACTION_TYPES, 'Action type');
  switch (type) {
    case 'notify': {
      const inc = raw.includeColumnIds;
      return {
        type,
        recipients: parseRecipients(raw.recipients),
        subject: str(raw.subject ?? '', 'Subject', 300),
        message: str(raw.message ?? '', 'Message', 5000),
        includeColumnIds: inc === 'all' ? 'all' : ids(inc, 'Included columns'),
      };
    }
    case 'request_update':
      return {
        type,
        recipients: parseRecipients(raw.recipients),
        columnIds: ids(raw.columnIds, 'Requested columns'),
        message: str(raw.message ?? '', 'Message', 2000),
        expiresInDays: Math.min(Math.max(Math.round(Number(raw.expiresInDays ?? DEFAULT_REQUEST_EXPIRY_DAYS)) || DEFAULT_REQUEST_EXPIRY_DAYS, 1), 60),
      };
    case 'set_cell':
      return { type, columnId: str(raw.columnId ?? '', 'Column', 100), value: cell(raw.value, 'Value') };
    case 'clear_cell':
      return { type, columnIds: ids(raw.columnIds, 'Columns') };
    case 'record':
      return { type, columnId: str(raw.columnId ?? '', 'Column', 100), what: oneOf(raw.what ?? 'date', ['date', 'user'] as const, 'Record') };
    case 'move_row':
    case 'copy_row':
      return { type, destination: parseDestination(raw.destination) };
    case 'lock_row':
    case 'unlock_row':
      return { type };
    case 'request_approval':
      return {
        type,
        recipients: parseRecipients(raw.recipients),
        message: str(raw.message ?? '', 'Message', 2000),
        statusColumnId: raw.statusColumnId ? str(raw.statusColumnId, 'Status column', 100) : '',
        expiresInDays: Math.min(Math.max(Math.round(Number(raw.expiresInDays ?? DEFAULT_REQUEST_EXPIRY_DAYS)) || DEFAULT_REQUEST_EXPIRY_DAYS, 1), 60),
      };
  }
}

const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;

function parseTrigger(raw: unknown): AutomationTrigger {
  if (!isObj(raw)) throw new DefinitionError('A trigger is required.');
  const type = oneOf(raw.type, [...ROW_TRIGGER_TYPES, 'date_reached', 'scheduled', 'approval_decided'] as const, 'Trigger type');
  if (type === 'approval_decided') return { type, outcome: oneOf(raw.outcome ?? 'any', APPROVAL_TRIGGER_OUTCOMES, 'Approval outcome') };
  if (type === 'scheduled') {
    const frequency = oneOf(raw.frequency ?? 'daily', SCHEDULE_FREQUENCIES, 'Frequency');
    const time = str(raw.time ?? '08:00', 'Time', 5);
    if (!TIME_RE.test(time)) throw new DefinitionError('Time must be HH:MM (24-hour).');
    const weekdays = [...new Set(list(raw.weekdays, 'Weekdays', 7).map((d) => Number(d)))].sort();
    if (weekdays.some((d) => !Number.isInteger(d) || d < 0 || d > 6)) throw new DefinitionError('Weekdays must be numbers from 0 (Sunday) to 6 (Saturday).');
    if (frequency === 'weekly' && weekdays.length === 0) throw new DefinitionError('Choose at least one day of the week.');
    const dayOfMonth = Number(raw.dayOfMonth ?? 1);
    if (!Number.isInteger(dayOfMonth) || dayOfMonth < 1 || dayOfMonth > 31) throw new DefinitionError('Day of the month must be between 1 and 31.');
    return { type, frequency, weekdays: frequency === 'weekly' ? weekdays : [], dayOfMonth, time };
  }
  if (type === 'date_reached') {
    const offsetDays = Number(raw.offsetDays ?? 0);
    if (!Number.isInteger(offsetDays) || Math.abs(offsetDays) > 3650) throw new DefinitionError('Date offset must be a whole number of days (within ±10 years).');
    const time = str(raw.time ?? '09:00', 'Time', 5);
    if (!TIME_RE.test(time)) throw new DefinitionError('Time must be HH:MM (24-hour).');
    return { type, columnId: str(raw.columnId ?? '', 'Date column', 100), offsetDays, time };
  }
  return { type, when: parseGroup(raw.when) };
}

/** Validate untrusted JSON into a definition, dropping unknown properties. Throws DefinitionError. */
export function parseDefinition(raw: unknown): AutomationDefinition {
  if (!isObj(raw)) throw new DefinitionError('definition must be an object.');
  const actions = list(raw.actions, 'Actions', MAX_ACTIONS).map(parseAction);
  if (actions.length === 0) throw new DefinitionError('A rule needs at least one action.');
  return { trigger: parseTrigger(raw.trigger), conditions: parseGroup(raw.conditions), actions };
}

/* ------------------------- checking against a sheet ------------------------- */

export interface DefinitionCheck {
  /** Reject the definition. */
  errors: string[];
  /** Incomplete (e.g. an imported draft): saved disabled, but it cannot be enabled. */
  gaps: string[];
}

const textLike = (t: ColumnType) => t !== 'formula';

/** `columns` are the rule's sheet columns; empty ids are reported as gaps, unknown ids as errors. */
export function checkDefinition(def: AutomationDefinition, columns: Column[]): DefinitionCheck {
  const errors: string[] = [];
  const gaps: string[] = [];
  const byId = new Map(columns.map((c) => [c.id, c]));
  const colRef = (id: string, what: string): Column | null => {
    if (!id) {
      gaps.push(`${what}: choose a column.`);
      return null;
    }
    const c = byId.get(id);
    if (!c) errors.push(`${what}: column no longer exists.`);
    return c ?? null;
  };
  const checkConditions = (g: ConditionGroup, where: string, allowTransitions: boolean) => {
    for (const c of g.conditions) {
      const col = colRef(c.columnId, where);
      if (!allowTransitions && isTransitionOp(c.op)) errors.push(`${where}: "${OP_LABELS[c.op]}" is only available in the trigger.`);
      if (opTakesValues(c.op) && !(c.values?.length ?? 0)) gaps.push(`${where}: list at least one value${col ? ` for "${col.name}"` : ''}.`);
    }
  };
  const t = def.trigger;
  if (t.type === 'date_reached') {
    const col = colRef(t.columnId, 'Trigger');
    if (col && col.type !== 'date' && col.type !== 'formula') errors.push(`Trigger: "${col.name}" is not a date column.`);
  } else if (t.type === 'row_added' || t.type === 'row_changed' || t.type === 'row_added_or_changed') {
    checkConditions(t.when, 'Trigger', true);
  }
  checkConditions(def.conditions, 'Condition', false);
  const checkRecipients = (rs: Recipient[], what: string) => {
    if (rs.length === 0) gaps.push(`${what}: add at least one recipient.`);
    for (const r of rs) {
      if (r.type === 'email' && !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(r.email)) errors.push(`${what}: "${r.email}" is not a valid email address.`);
      if (r.type === 'column') {
        const col = colRef(r.columnId, `${what} recipients`);
        if (col && col.type !== 'contact' && col.type !== 'text') errors.push(`${what}: "${col.name}" cannot hold email addresses.`);
      }
    }
  };
  const checkDestination = (d: RowDestination, what: string) => {
    if (d.sheetId === '') gaps.push(`${what}: choose a destination sheet.`);
    if (d.position === 'child' && !d.parentRowId) gaps.push(`${what}: choose the parent row.`);
  };
  def.actions.forEach((a, i) => {
    const what = `Action ${i + 1} (${ACTION_LABELS[a.type]})`;
    switch (a.type) {
      case 'notify':
        checkRecipients(a.recipients, what);
        if (a.includeColumnIds !== 'all') a.includeColumnIds.forEach((id) => colRef(id, what));
        break;
      case 'request_update':
        checkRecipients(a.recipients, what);
        for (const id of a.columnIds) {
          const col = colRef(id, what);
          if (col && !textLike(col.type)) errors.push(`${what}: "${col.name}" is a formula column and cannot be requested.`);
        }
        break;
      case 'set_cell':
      case 'clear_cell':
      case 'record': {
        const targets = a.type === 'clear_cell' ? a.columnIds : [a.columnId];
        if (targets.length === 0) gaps.push(`${what}: choose a column.`);
        for (const id of targets) {
          const col = colRef(id, what);
          if (col && isCalculatedType(col.type)) errors.push(`${what}: "${col.name}" is a formula or system column and cannot be edited.`);
          if (col && a.type === 'record' && col.type !== (a.what === 'date' ? 'date' : 'contact') && col.type !== 'text') {
            errors.push(`${what}: "${col.name}" cannot record a ${a.what}.`);
          }
        }
        break;
      }
      case 'move_row':
      case 'copy_row':
        checkDestination(a.destination, what);
        break;
      case 'request_approval': {
        checkRecipients(a.recipients, what);
        const col = a.statusColumnId ? colRef(a.statusColumnId, what) : null;
        if (col && (isCalculatedType(col.type) || !['text', 'dropdown'].includes(col.type))) errors.push(`${what}: the status column must be a text or dropdown column that people can edit.`);
        break;
      }
      default:
        break;
    }
  });
  return { errors, gaps };
}

/* ------------------------------- evaluation ------------------------------- */

export interface CellChange {
  columnId: string;
  from: CellRaw;
  to: CellRaw;
}

export interface ConditionContext {
  /** Current (computed) values keyed by column id. */
  values: Record<string, CellValue>;
  /** Raw cell changes of the event being evaluated, keyed by column id. */
  changes: Record<string, CellChange>;
}

const blank = (v: unknown) => v === null || v === undefined || v === '';
const norm = (v: unknown): string | number | boolean | null => (blank(v) ? null : typeof v === 'string' ? v.trim().toLowerCase() : (v as number | boolean));

export function sameValue(a: unknown, b: unknown): boolean {
  const x = norm(a);
  const y = norm(b);
  if (x === y) return true;
  if (x === null || y === null) return false;
  return String(x) === String(y);
}

function compare(a: unknown, b: unknown): number | null {
  if (blank(a) || blank(b)) return null;
  const x = Number(a);
  const y = Number(b);
  if (typeof a !== 'boolean' && typeof b !== 'boolean' && Number.isFinite(x) && Number.isFinite(y) && String(a).trim() !== '' && String(b).trim() !== '') return x - y;
  const s = String(a);
  const t = String(b);
  return s < t ? -1 : s > t ? 1 : 0;
}

export function evaluateCondition(c: Condition, ctx: ConditionContext): boolean {
  const current = ctx.values[c.columnId];
  const change = ctx.changes[c.columnId];
  const changed = change !== undefined && !sameValue(change.from, change.to);
  switch (c.op) {
    case 'changes':
      return changed;
    case 'changes_to':
      return changed && sameValue(change.to, c.value);
    case 'changes_from':
      return changed && sameValue(change.from, c.value);
    case 'changes_to_one_of':
      return changed && (c.values ?? []).some((v) => sameValue(change.to, v));
    case 'is_blank':
      return blank(current);
    case 'is_not_blank':
      return !blank(current);
    case 'equals':
      return sameValue(current, c.value);
    case 'not_equals':
      return !sameValue(current, c.value);
    case 'contains':
      return !blank(current) && String(current).toLowerCase().includes(String(c.value ?? '').toLowerCase());
    case 'not_contains':
      return blank(current) || !String(current).toLowerCase().includes(String(c.value ?? '').toLowerCase());
    case 'one_of':
      return (c.values ?? []).some((v) => sameValue(current, v));
    case 'greater_than': {
      const d = compare(current, c.value);
      return d !== null && d > 0;
    }
    case 'less_than': {
      const d = compare(current, c.value);
      return d !== null && d < 0;
    }
  }
}

/** An empty group matches everything. */
export function evaluateGroup(g: ConditionGroup, ctx: ConditionContext): boolean {
  if (g.conditions.length === 0) return true;
  return g.match === 'any' ? g.conditions.some((c) => evaluateCondition(c, ctx)) : g.conditions.every((c) => evaluateCondition(c, ctx));
}

/* -------------------------------- templates -------------------------------- */

export const displayValue = (v: CellValue | undefined): string => (v === null || v === undefined ? '' : typeof v === 'boolean' ? (v ? 'Yes' : 'No') : String(v));

/**
 * Replace `{{c:<columnId>}}` with the row's value and `{{name}}` with a variable (e.g. `sheet`, `link`).
 * Unknown references render empty so a deleted column never breaks a rule.
 */
export function renderTemplate(template: string, values: Record<string, CellValue>, vars: Record<string, string> = {}): string {
  return template.replace(/\{\{\s*(c:[^}\s]+|[a-zA-Z.]+)\s*\}\}/g, (_m, key: string) => (key.startsWith('c:') ? displayValue(values[key.slice(2)]) : (vars[key] ?? '')));
}

/* ---------------------------------- dates ---------------------------------- */

const DATE_ONLY = /^(\d{4})-(\d{2})-(\d{2})/;

function zoneOffsetMs(utcMs: number, timeZone: string): number {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone,
    hourCycle: 'h23',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
  }).formatToParts(new Date(utcMs));
  const p = Object.fromEntries(parts.map((x) => [x.type, Number(x.value)]));
  return Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, p.second) - Math.floor(utcMs / 1000) * 1000;
}

/** The instant (UTC ms) of the wall-clock time `HH:MM` on `date` (YYYY-MM-DD) + `offsetDays` in `timeZone`; null for an unusable date. */
export function dateTriggerDue(date: unknown, offsetDays: number, time: string, timeZone: string): number | null {
  if (typeof date !== 'string') return null;
  const m = DATE_ONLY.exec(date);
  if (!m) return null;
  const [hh, mm] = time.split(':').map(Number);
  const wall = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) + offsetDays, hh, mm);
  if (Number.isNaN(wall)) return null;
  // Two passes so the offset is taken at the target instant (handles DST changes).
  const first = wall - zoneOffsetMs(wall, timeZone);
  return wall - zoneOffsetMs(first, timeZone);
}

/** Calendar date (YYYY-MM-DD) of an instant in `timeZone`. */
export function dateInZone(ms: number, timeZone: string): string {
  const p = Object.fromEntries(new Intl.DateTimeFormat('en-CA', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(new Date(ms)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

/** Does the calendar date (YYYY-MM-DD) fall on one of the trigger's days? */
function scheduledOnDate(t: ScheduledTrigger, date: string): boolean {
  const m = DATE_ONLY.exec(date);
  if (!m) return false;
  const [y, mo, d] = [Number(m[1]), Number(m[2]), Number(m[3])];
  if (t.frequency === 'daily') return true;
  if (t.frequency === 'weekly') return t.weekdays.includes(new Date(Date.UTC(y, mo - 1, d)).getUTCDay());
  const lastDay = new Date(Date.UTC(y, mo, 0)).getUTCDate();
  return d === Math.min(t.dayOfMonth, lastDay);
}

/**
 * The most recent time the schedule was due at or before `nowMs` and no further back than `lookbackMs`, with a key
 * that names that occurrence ("2026-03-02T08:00"). Null when none is due. Months shorter than the chosen day use their last day.
 */
export function lastScheduledOccurrence(t: ScheduledTrigger, nowMs: number, timeZone: string, lookbackMs: number): { at: number; key: string } | null {
  let best: { at: number; key: string } | null = null;
  for (let back = 0; back <= Math.ceil(lookbackMs / 86_400_000) + 1; back++) {
    const date = dateInZone(nowMs - back * 86_400_000, timeZone);
    if (!scheduledOnDate(t, date)) continue;
    const at = dateTriggerDue(date, 0, t.time, timeZone);
    if (at === null || at > nowMs || at <= nowMs - lookbackMs) continue;
    if (!best || at > best.at) best = { at, key: `${date}T${t.time}` };
  }
  return best;
}

export function isValidTimeZone(tz: string): boolean {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return true;
  } catch {
    return false;
  }
}
