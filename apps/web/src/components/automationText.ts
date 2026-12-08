import { ACTION_LABELS, OP_LABELS, WEEKDAY_NAMES, opTakesValue, opTakesValues, type AutomationAction, type AutomationDefinition, type Column, type Condition, type ConditionGroup } from '@gridworks/shared';

const colName = (columns: Column[], id: string) => (columns.find((c) => c.id === id)?.name ?? (id ? 'a deleted column' : 'a column (not chosen)'));
const val = (v: unknown) => `"${v === null || v === undefined ? '' : String(v)}"`;

export function describeCondition(c: Condition, columns: Column[]): string {
  const base = `"${colName(columns, c.columnId)}" ${OP_LABELS[c.op]}`;
  if (opTakesValues(c.op)) return `${base} ${(c.values ?? []).map(val).join(', ')}`;
  return opTakesValue(c.op) ? `${base} ${val(c.value)}` : base;
}

const describeGroup = (g: ConditionGroup, columns: Column[]) => g.conditions.map((c) => describeCondition(c, columns)).join(g.match === 'any' ? ' or ' : ' and ');

export function describeTrigger(def: AutomationDefinition, columns: Column[]): string {
  const t = def.trigger;
  if (t.type === 'date_reached') {
    const n = Math.abs(t.offsetDays);
    const when = n === 0 ? 'On' : `${n} day${n === 1 ? '' : 's'} ${t.offsetDays < 0 ? 'before' : 'after'}`;
    return `${when} the date in "${colName(columns, t.columnId)}" at ${t.time}`;
  }
  if (t.type === 'scheduled') {
    const days = t.frequency === 'weekly' ? ` on ${t.weekdays.map((d) => WEEKDAY_NAMES[d]?.slice(0, 3)).join(', ')}` : t.frequency === 'monthly' ? ` on ${t.dayOfMonth === 31 ? 'the last day' : `day ${t.dayOfMonth}`} of the month` : '';
    return `${t.frequency === 'daily' ? 'Every day' : t.frequency === 'weekly' ? 'Every week' : 'Every month'}${days} at ${t.time}, for rows${def.conditions.conditions.length ? ` where ${describeGroup(def.conditions, columns)}` : ''}`;
  }
  if (t.type === 'approval_decided') return `When an approval is ${t.outcome === 'any' ? 'approved or declined' : t.outcome === 'approved' ? 'approved by everyone' : 'declined'}`;
  const what = t.type === 'row_added' ? 'a row is added' : t.type === 'row_changed' ? 'a row is changed' : 'a row is added or changed';
  return t.when.conditions.length ? `When ${what} and ${describeGroup(t.when, columns)}` : `When ${what}`;
}

export function describeAction(a: AutomationAction, columns: Column[]): string {
  switch (a.type) {
    case 'set_cell':
      return `Change "${colName(columns, a.columnId)}" to ${val(a.value)}`;
    case 'clear_cell':
      return `Clear ${a.columnIds.map((id) => `"${colName(columns, id)}"`).join(', ') || 'cells'}`;
    case 'record':
      return `Record the ${a.what} in "${colName(columns, a.columnId)}"`;
    default:
      return ACTION_LABELS[a.type];
  }
}

export const RUN_STATUS_LABEL = { running: 'Running', success: 'Succeeded', failed: 'Failed', skipped: 'Skipped' } as const;

/** Message templates store `{{c:<columnId>}}`; people edit `{{Column name}}`. Other variables such as `{{sheet}}` pass through. */
export const templateToText = (t: string, columns: Column[]) => t.replace(/\{\{c:([^}]+)\}\}/g, (m, id: string) => { const c = columns.find((x) => x.id === id); return c ? `{{${c.name}}}` : m; });
export const textToTemplate = (t: string, columns: Column[]) => t.replace(/\{\{([^}:]+)\}\}/g, (m, name: string) => { const c = columns.find((x) => x.name.toLowerCase() === name.trim().toLowerCase()); return c ? `{{c:${c.id}}}` : m; });
