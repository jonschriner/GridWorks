import type { AutomationAction, AutomationDefinition, Column, Condition, ConditionGroup, Recipient } from '@gridworks/shared';
import { checkDefinition } from '@gridworks/shared';

/** One workflow as captured from the Smartsheet UI (text only; action parameters are not captured). */
export interface CapturedWorkflow {
  name: string;
  status: string;
  trigger: string;
  actions: string;
  recipients: string;
  /** Alert / update-request parameters from the Smartsheet API, with column ids already mapped to GridWorks ids. */
  api?: ApiDetail;
}

export interface ApiDetail {
  kind: 'notify' | 'update_request';
  emails: string[];
  recipientColumnIds: string[];
  subject: string;
  message: string;
  includeAll: boolean;
  includedColumnIds: string[];
}

export type ImportOutcome = 'converted' | 'partial' | 'unconvertible';

export interface ConvertedWorkflow {
  name: string;
  sourceStatus: string;
  outcome: ImportOutcome;
  /** Null only when unconvertible. */
  definition: AutomationDefinition | null;
  /** Why the rule cannot be enabled yet (missing parameters, unresolved columns). */
  gaps: string[];
  /** Parts of the original that GridWorks cannot represent. */
  dropped: string[];
  /** Things a human should double-check. */
  notes: string[];
  /** Shape with values blanked; rules sharing it are candidates for a routing table. */
  signature: string | null;
  /** The values that differ between rules of the same shape. */
  slots: string[];
}

type ColumnRef = Pick<Column, 'id' | 'name' | 'type'>;

const text = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

/** Accepts the stored payload (a list, or an object wrapping one); non-object entries are kept so they can be reported. */
export function capturedWorkflows(payload: unknown): CapturedWorkflow[] {
  const list = Array.isArray(payload) ? payload : payload && typeof payload === 'object' && Array.isArray((payload as { workflows?: unknown }).workflows) ? (payload as { workflows: unknown[] }).workflows : [];
  return list.map((w) => {
    const o = (w && typeof w === 'object' ? w : {}) as Record<string, unknown>;
    return { name: text(o.name), status: text(o.status), trigger: text(o.trigger), actions: text(o.actions), recipients: text(o.recipients), api: apiDetail(o.api) };
  });
}

function apiDetail(v: unknown): ApiDetail | undefined {
  if (!v || typeof v !== 'object') return undefined;
  const o = v as Record<string, unknown>;
  if (o.kind !== 'notify' && o.kind !== 'update_request') return undefined;
  const strings = (x: unknown) => (Array.isArray(x) ? x.filter((s): s is string => typeof s === 'string') : []);
  return { kind: o.kind, emails: strings(o.emails), recipientColumnIds: strings(o.recipientColumnIds), subject: text(o.subject), message: typeof o.message === 'string' ? o.message : '', includeAll: o.includeAll === true, includedColumnIds: strings(o.includedColumnIds) };
}

/* --------------------------------- triggers -------------------------------- */

interface Clause {
  column: string;
  op: 'changes' | 'changes_to' | 'changes_to_one_of' | 'is_not_blank' | 'equals';
  values: string[];
}
type ParsedTrigger =
  | { kind: 'row'; type: 'row_added' | 'row_changed' | 'row_added_or_changed'; clauses: Clause[]; unsupported: string[] }
  | { kind: 'date'; column: string; offsetDays: number; time: string };

const ROW_HEAD: [RegExp, 'row_added' | 'row_changed' | 'row_added_or_changed'][] = [
  [/^When rows are added or changed\b/i, 'row_added_or_changed'],
  [/^When rows are added\b/i, 'row_added'],
  [/^When rows are changed\b/i, 'row_changed'],
];
const DATE_RE = /^(?:(\d+) (day|week)s? (before|after)|Based on) a date on '(.+)' at (\d{1,2}):(\d{2}) (AM|PM)$/i;
const CLAUSE_RE = /^'(.+?)' (changes to one of|changes to|is) (Any Value|'.*')$/i;
const quoted = (v: string) => v.slice(1, -1).split("', '");

function parseClause(raw: string): Clause | null {
  const m = CLAUSE_RE.exec(raw.trim());
  if (!m) return null;
  const [, column, verb, rest] = m;
  const any = rest.toLowerCase() === 'any value';
  const changing = verb.toLowerCase().startsWith('changes');
  if (verb.toLowerCase() === 'changes to one of') return any ? null : { column, op: 'changes_to_one_of', values: quoted(rest) };
  if (any) return { column, op: changing ? 'changes' : 'is_not_blank', values: [] };
  return { column, op: changing ? 'changes_to' : 'equals', values: [rest.slice(1, -1)] };
}

function parseTrigger(raw: string): ParsedTrigger | string {
  const d = DATE_RE.exec(raw);
  if (d) {
    let hour = Number(d[5]) % 12;
    if (d[7].toUpperCase() === 'PM') hour += 12;
    const days = d[1] ? Number(d[1]) * (d[2].toLowerCase() === 'week' ? 7 : 1) * (d[3].toLowerCase() === 'before' ? -1 : 1) : 0;
    return { kind: 'date', column: d[4], offsetDays: days, time: `${String(hour).padStart(2, '0')}:${d[6]}` };
  }
  const head = ROW_HEAD.find(([re]) => re.test(raw));
  if (!head) return `Trigger not recognised: "${raw.slice(0, 80)}"`;
  const rest = raw.replace(head[0], '').trim();
  if (!rest) return { kind: 'row', type: head[1], clauses: [], unsupported: [] };
  if (!/^AND when /i.test(rest)) return `Trigger not recognised: "${raw.slice(0, 80)}"`;
  const clauses: Clause[] = [];
  const unsupported: string[] = [];
  for (const part of rest.replace(/^AND when /i, '').split(/, or when /i)) {
    const attachment = /^an? (attachment|comment) is added or changed$/i.exec(part.trim());
    if (attachment) {
      unsupported.push(`"${attachment[1].toLowerCase()} added or changed" trigger`);
      continue;
    }
    const c = parseClause(part);
    if (!c) return `Trigger condition not recognised: "${part.slice(0, 80)}"`;
    clauses.push(c);
  }
  return { kind: 'row', type: head[1], clauses, unsupported };
}

/* ---------------------------------- actions --------------------------------- */

type ActionKind = Exclude<AutomationAction['type'], 'request_approval'>;
const SUPPORTED: Record<string, ActionKind> = {
  'alert someone': 'notify',
  'request an update': 'request_update',
  'change a cell': 'set_cell',
  'assign people': 'set_cell',
  'clear a cell': 'clear_cell',
  'record a date': 'record',
  'copy a row': 'copy_row',
  'move a row': 'move_row',
  'lock a row': 'lock_row',
  'unlock a row': 'unlock_row',
};

/** Recipients, subject, message and columns the API exposes for alerts and update requests; null when absent or the action kinds differ. */
function fromApi(kind: ActionKind, api: ApiDetail | undefined, columns: ColumnRef[], notes: string[]): AutomationAction | null {
  if (!api || (kind === 'notify') !== (api.kind === 'notify') || (kind !== 'notify' && kind !== 'request_update')) return null;
  const known = new Set(columns.map((c) => c.id));
  const recipients: Recipient[] = [...api.emails.map((email) => ({ type: 'email' as const, email })), ...api.recipientColumnIds.filter((id) => known.has(id)).map((columnId) => ({ type: 'column' as const, columnId }))];
  // Templates reference columns by id; ids that do not exist here would render blank.
  const message = api.message.replace(/\{\{c:([^}]+)\}\}/g, (m, id: string) => (known.has(id) ? m : ''));
  const subject = api.subject.replace(/\{\{c:([^}]+)\}\}/g, (m, id: string) => (known.has(id) ? m : ''));
  const included = api.includedColumnIds.filter((id) => known.has(id));
  if (api.includedColumnIds.length > included.length) notes.push('Some included columns are not on the sheet and were left out.');
  if (kind === 'notify') return { type: 'notify', recipients, subject, message, includeColumnIds: api.includeAll ? 'all' : included };
  return { type: 'request_update', recipients, columnIds: included, message, expiresInDays: 14 };
}

function draftAction(kind: ActionKind, recipients: Recipient[]): { action: AutomationAction; note: string | null } {
  switch (kind) {
    case 'notify':
      return { action: { type: 'notify', recipients, subject: '', message: '', includeColumnIds: 'all' }, note: 'Alert message text was not captured; write one.' };
    case 'request_update':
      return { action: { type: 'request_update', recipients, columnIds: [], message: '', expiresInDays: 14 }, note: 'Requested columns and message were not captured; all editable columns are requested.' };
    case 'set_cell':
      return { action: { type: 'set_cell', columnId: '', value: null }, note: null };
    case 'clear_cell':
      return { action: { type: 'clear_cell', columnIds: [] }, note: null };
    case 'record':
      return { action: { type: 'record', columnId: '', what: 'date' }, note: 'Assumed "record a date"; change it if the original recorded a user.' };
    case 'copy_row':
      return { action: { type: 'copy_row', destination: { sheetId: '', position: 'bottom' } }, note: null };
    case 'move_row':
      return { action: { type: 'move_row', destination: { sheetId: '', position: 'bottom' } }, note: null };
    case 'lock_row':
    case 'unlock_row':
      return { action: { type: kind }, note: null };
  }
}

function parseRecipients(raw: string, columns: ColumnRef[], gaps: string[], notes: string[]): Recipient[] {
  if (!raw) return [];
  const out: Recipient[] = [];
  let people = 0;
  for (const part of raw.split(/,\s*/)) {
    const m = /^Contacts in '(.+)'$/i.exec(part.trim());
    if (!m) {
      people++;
      continue;
    }
    const col = findColumn(columns, m[1]);
    if (col) out.push({ type: 'column', columnId: col.id });
    else {
      out.push({ type: 'column', columnId: '' });
      gaps.push(`Recipient column "${m[1]}" is not on the sheet.`);
    }
  }
  if (people) notes.push(`${people} recipient${people === 1 ? ' is a named person' : 's are named people'} (no email captured); add addresses.`);
  return out;
}

const norm = (s: string) => s.trim().toLowerCase();
const findColumn = (columns: ColumnRef[], name: string) => columns.find((c) => norm(c.name) === norm(name));

function typedValue(col: ColumnRef | undefined, v: string): string | boolean {
  if (col?.type === 'checkbox') {
    if (/^(starred|checked|flagged|yes|true)$/i.test(v)) return true;
    if (/^(unchecked|unstarred|unflagged|no|false)$/i.test(v)) return false;
  }
  return v;
}

/* ---------------------------------- convert --------------------------------- */

export function convertWorkflow(w: CapturedWorkflow, columns: ColumnRef[]): ConvertedWorkflow {
  const base = { name: w.name || '(unnamed)', sourceStatus: w.status, definition: null, gaps: [] as string[], dropped: [] as string[], notes: [] as string[], signature: null, slots: [] as string[] };
  const fail = (reason: string): ConvertedWorkflow => ({ ...base, outcome: 'unconvertible', dropped: [...base.dropped, reason] });
  if (!w.trigger) return fail('The workflow has no trigger text.');

  const parsed = parseTrigger(w.trigger);
  if (typeof parsed === 'string') return fail(parsed);
  const gaps: string[] = [];
  const dropped: string[] = [];
  const notes: string[] = [];
  const slots: string[] = [];

  let trigger: AutomationDefinition['trigger'];
  let signature: string;
  if (parsed.kind === 'date') {
    const col = findColumn(columns, parsed.column);
    if (!col) gaps.push(`Date column "${parsed.column}" is not on the sheet.`);
    trigger = { type: 'date_reached', columnId: col?.id ?? '', offsetDays: parsed.offsetDays, time: parsed.time };
    signature = 'date';
    slots.push(`${parsed.offsetDays}d@${parsed.time}`);
  } else {
    dropped.push(...parsed.unsupported);
    if (!parsed.clauses.length && parsed.unsupported.length) return fail(`Only trigger is ${parsed.unsupported[0]}, which GridWorks does not support.`);
    const conditions: Condition[] = parsed.clauses.map((c) => {
      const col = findColumn(columns, c.column);
      if (!col) gaps.push(`Trigger column "${c.column}" is not on the sheet.`);
      const cond: Condition = { columnId: col?.id ?? '', op: c.op };
      if (c.op === 'changes_to' || c.op === 'equals') cond.value = typedValue(col, c.values[0]);
      if (c.op === 'changes_to_one_of') cond.values = c.values.map((v) => typedValue(col, v));
      return cond;
    });
    const when: ConditionGroup = { match: 'any', conditions };
    trigger = { type: parsed.type, when };
    signature = `${parsed.type}:${parsed.clauses.map((c) => `${c.column}/${c.op}`).join('|')}`;
    for (const c of parsed.clauses) slots.push(...c.values);
  }

  const actions: AutomationAction[] = [];
  const kinds: string[] = [];
  const names = w.actions.split(/,\s*/).map((a) => a.trim()).filter(Boolean);
  const recipientGaps: string[] = [];
  const recipients = parseRecipients(w.recipients, columns, w.api ? [] : recipientGaps, w.api ? [] : notes);
  gaps.push(...recipientGaps);
  const recipientColumns = w.recipients.split(/,\s*/).filter((r) => /^Contacts in /i.test(r)).map((r) => r.replace(/^Contacts in /i, ''));
  if (recipientColumns.length) slots.push(`to:${recipientColumns.join('+')}`);
  for (const name of names) {
    const kind = SUPPORTED[name.toLowerCase()];
    if (!kind) {
      dropped.push(`Action "${name}" is not supported by GridWorks automations.`);
      continue;
    }
    kinds.push(kind);
    const detailed = fromApi(kind, w.api, columns, notes);
    if (detailed) {
      actions.push(detailed);
      continue;
    }
    const { action, note } = draftAction(kind, kind === 'notify' || kind === 'request_update' ? recipients : []);
    actions.push(action);
    if (note) notes.push(note);
  }
  if (!actions.length) return { ...base, outcome: 'unconvertible', dropped: [...dropped, w.actions ? 'No supported action remains.' : 'The workflow lists no actions.'] };
  signature = `${signature}=>${kinds.join(',')}`;

  const definition: AutomationDefinition = { trigger, conditions: { match: 'all', conditions: [] }, actions };
  // Draft actions are incomplete by nature; checkDefinition reports exactly what a human must still fill in.
  const open = checkDefinition(definition, columns as Column[]);
  const allGaps = [...new Set([...gaps, ...open.gaps])];
  const outcome: ImportOutcome = allGaps.length || dropped.length || notes.length ? 'partial' : 'converted';
  return { name: base.name, sourceStatus: w.status, outcome, definition, gaps: allGaps, dropped, notes: [...new Set(notes)], signature, slots };
}

/* ----------------------------- routing-table groups ---------------------------- */

export interface RoutingGroup {
  signature: string;
  rules: string[];
  /** Distinct values that vary between the rules (trigger values, times, recipient columns). */
  variants: string[];
}

/** Rules with identical shape that differ only in values: candidates to collapse into one rule + routing table. */
export function findRoutingGroups(rules: ConvertedWorkflow[], minSize = 3): RoutingGroup[] {
  const bySig = new Map<string, ConvertedWorkflow[]>();
  for (const r of rules) if (r.signature) bySig.set(r.signature, [...(bySig.get(r.signature) ?? []), r]);
  return [...bySig.entries()]
    .filter(([, g]) => g.length >= minSize)
    .map(([signature, g]) => ({ signature, rules: g.map((r) => r.name), variants: [...new Set(g.flatMap((r) => r.slots))] }))
    .sort((a, b) => b.rules.length - a.rules.length);
}

export interface ImportSummary {
  total: number;
  converted: number;
  partial: number;
  unconvertible: number;
}

export const summarize = (rules: ConvertedWorkflow[]): ImportSummary => ({
  total: rules.length,
  converted: rules.filter((r) => r.outcome === 'converted').length,
  partial: rules.filter((r) => r.outcome === 'partial').length,
  unconvertible: rules.filter((r) => r.outcome === 'unconvertible').length,
});
