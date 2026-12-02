import { columnKind, type Column, type FilterCondition, type FilterDefinition, type FilterOperator } from '@gridworks/shared';

const LABELS: Record<FilterOperator, string> = {
  is: 'is',
  isNot: 'is not',
  contains: 'contains',
  notContains: 'does not contain',
  startsWith: 'starts with',
  isBlank: 'is blank',
  isNotBlank: 'is not blank',
  greaterThan: 'is greater than',
  lessThan: 'is less than',
  between: 'is between',
  before: 'is before',
  after: 'is after',
  today: 'is today',
  past: 'is in the past',
  future: 'is in the future',
  lastNDays: 'is in the last … days',
  nextNDays: 'is in the next … days',
  thisWeek: 'is this week',
  thisMonth: 'is this month',
  isChecked: 'is checked',
  isUnchecked: 'is unchecked',
  isMe: 'is me',
  isNotMe: 'is not me',
};

export const operatorLabel = (op: FilterOperator): string => LABELS[op];

/** Percent columns are entered as 0–100 in the dialog but stored as fractions. */
export const isPercent = (c: Pick<Column, 'type' | 'options'>): boolean => c.type === 'percent' || (c.type === 'formula' && c.options.format === 'percent');

const scaleValue = (v: FilterCondition['value'], factor: number): FilterCondition['value'] => {
  const n = typeof v === 'number' ? v : typeof v === 'string' && v.trim() !== '' ? Number(v) : NaN;
  return Number.isFinite(n) ? Math.round(n * factor * 1e6) / 1e6 : v;
};

/** Convert a stored definition to what the dialog edits. */
export function toDraft(def: FilterDefinition, columns: readonly Column[]): FilterDefinition {
  const byId = new Map(columns.map((c) => [c.id, c]));
  return {
    ...def,
    conditions: def.conditions.map((c) => {
      const col = byId.get(c.columnId);
      if (!col || !isPercent(col)) return { ...c };
      return { ...c, value: scaleValue(c.value, 100), value2: scaleValue(c.value2, 100) };
    }),
  };
}

/** Convert dialog state back to a storable definition: numbers become numbers, percents become fractions. */
export function fromDraft(draft: FilterDefinition, columns: readonly Column[]): FilterDefinition {
  const byId = new Map(columns.map((c) => [c.id, c]));
  return {
    ...draft,
    conditions: draft.conditions.map((c) => {
      const col = byId.get(c.columnId);
      const kind = col ? columnKind(col) : 'text';
      const numeric = kind === 'number' || c.operator === 'lastNDays' || c.operator === 'nextNDays';
      const factor = col && isPercent(col) ? 0.01 : 1;
      const out: FilterCondition = { columnId: c.columnId, operator: c.operator };
      const v = numeric ? scaleValue(c.value, factor) : c.value;
      const v2 = numeric ? scaleValue(c.value2, factor) : c.value2;
      if (v !== undefined && v !== '') out.value = v;
      if (v2 !== undefined && v2 !== '') out.value2 = v2;
      return out;
    }),
  };
}

export const defaultOperand = (op: FilterOperator): FilterCondition['value'] => (op === 'lastNDays' || op === 'nextNDays' ? 7 : undefined);
