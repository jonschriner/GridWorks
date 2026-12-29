import {
  columnKind,
  isConditionComplete,
  type AggFn,
  type FilterCondition,
  type FilterItem,
  type FilterOperator,
  type ReportColumn,
  type ReportDefinition,
} from '@gridworks/shared';

/** Converts Smartsheet's GET /reports/{id}/definition response into GridWorks report criteria. */

export interface ApiColumnRef {
  title?: string;
  type?: string;
  primary?: boolean;
  systemColumnType?: string;
  sheetNameColumn?: boolean;
}

export type ApiColumnResolver = (ref: ApiColumnRef) => ReportColumn | undefined;

const SIMPLE: Record<string, FilterOperator> = {
  CONTAINS: 'contains', DOES_NOT_CONTAIN: 'notContains', BETWEEN: 'between', TODAY: 'today', PAST: 'past', FUTURE: 'future',
  LAST_N_DAYS: 'lastNDays', NEXT_N_DAYS: 'nextNDays', IS_BLANK: 'isBlank', IS_NOT_BLANK: 'isNotBlank',
  IS_CHECKED: 'isChecked', IS_UNCHECKED: 'isUnchecked',
};

/** Operators applied to each listed value: [how the results combine, per-value operator]. */
const PER_VALUE: Record<string, ['any' | 'all', 'is' | 'isNot']> = {
  EQUAL: ['any', 'is'], NOT_EQUAL: ['all', 'isNot'], IS_ONE_OF: ['any', 'is'], IS_NOT_ONE_OF: ['all', 'isNot'],
  HAS_ANY_OF: ['any', 'is'], HAS_NONE_OF: ['all', 'isNot'], HAS_ALL_OF: ['all', 'is'], NOT_ALL_OF: ['any', 'isNot'],
};

const AGGREGATES: Record<string, AggFn> = { SUM: 'sum', AVG: 'avg', MIN: 'min', MAX: 'max', COUNT: 'count' };

/** Negated date operators match everything else, including blank dates. */
const NEGATED_DATE: Record<string, FilterOperator[]> = {
  NOT_TODAY: ['isBlank', 'past', 'future'], NOT_PAST: ['isBlank', 'today', 'future'], NOT_FUTURE: ['isBlank', 'past', 'today'],
};

type Json = Record<string, unknown>;
const objects = (value: unknown) => (Array.isArray(value) ? value.filter((v): v is Json => !!v && typeof v === 'object') : []);
const combine = (match: 'any' | 'all', items: FilterItem[]): FilterItem => (items.length === 1 ? items[0] : { match, conditions: items });

export function convertApiDefinition(raw: unknown, resolve: ApiColumnResolver) {
  const source = (raw ?? {}) as Json;
  const errors: string[] = [];

  const column = (item: Json, use: string) => {
    const ref = (item.column ?? {}) as ApiColumnRef;
    const found = resolve(ref);
    if (!found) errors.push(`The ${use} column "${ref.title ?? ref.systemColumnType ?? (ref.primary ? 'Primary' : 'Sheet Name')}" was not found.`);
    return found;
  };

  const criterion = (item: Json): FilterItem | null => {
    const target = column(item, 'filter');
    if (!target) return null;
    // Formula-driven contact columns import as text, which cannot express "current user".
    if (String((item.column as ApiColumnRef).type).endsWith('CONTACT_LIST') && columnKind(target) === 'text') {
      Object.assign(target, { type: 'contact', options: {} });
    }
    const kind = columnKind(target);
    const name = String(item.operator);
    if (kind === 'date' && (name === 'IS_DATE' || name === 'IS_NOT_DATE')) {
      return { columnId: target.id, operator: name === 'IS_DATE' ? 'isNotBlank' : 'isBlank' };
    }
    const multi = String((item.column as ApiColumnRef).type).startsWith('MULTI_');
    const values = (Array.isArray(item.values) ? item.values : []).map((v) => {
      const typed = v as { objectType?: string; value?: unknown } | null;
      if (typed && typeof typed === 'object') return typed.objectType === 'CURRENT_USER' ? { me: true } : typed.value;
      return v;
    }) as unknown[];
    const leaf = (operator: FilterOperator, value?: unknown, value2?: unknown): FilterCondition => {
      const condition: FilterCondition = { columnId: target.id, operator };
      if (typeof value === 'string' || typeof value === 'number') condition.value = value;
      if (typeof value2 === 'string' || typeof value2 === 'number') condition.value2 = value2;
      if (!isConditionComplete(condition, kind)) errors.push(`${name} is not supported on column "${target.name}" (${kind}).`);
      return condition;
    };
    const after = kind === 'date' ? 'after' : 'greaterThan';
    const before = kind === 'date' ? 'before' : 'lessThan';

    if (name in PER_VALUE && values.length) {
      const [match, operator] = PER_VALUE[name];
      return combine(match, values.map((value) => {
        const not = operator === 'isNot';
        if (value === null || value === undefined || value === '') return leaf(not ? 'isNotBlank' : 'isBlank');
        if (typeof value === 'object') return leaf(not ? 'isNotMe' : 'isMe');
        if (kind === 'checkbox') return leaf((value === true || value === 'true') !== not ? 'isChecked' : 'isUnchecked');
        return leaf(multi ? (not ? 'notContains' : 'contains') : operator, value);
      }));
    }
    if (name === 'GREATER_THAN') return leaf(after, values[0]);
    if (name === 'LESS_THAN') return leaf(before, values[0]);
    if (name === 'GREATER_THAN_OR_EQUAL') return combine('any', [leaf(after, values[0]), leaf('is', values[0])]);
    if (name === 'LESS_THAN_OR_EQUAL') return combine('any', [leaf(before, values[0]), leaf('is', values[0])]);
    if (name === 'NOT_BETWEEN') return combine('any', [leaf(before, values[0]), leaf(after, values[1])]);
    if (name in NEGATED_DATE) return combine('any', NEGATED_DATE[name].map((operator) => leaf(operator)));
    if (name in SIMPLE) return leaf(SIMPLE[name], values[0], values[1]);
    errors.push(`Operator ${name} on column "${target.name}" is not supported.`);
    return null;
  };

  const expression = (node: Json): FilterItem | null => {
    const items = [...objects(node.criteria).map(criterion), ...objects(node.nestedCriteria).map(expression)]
      .filter((item): item is FilterItem => !!item);
    return items.length ? combine(node.operator === 'OR' ? 'any' : 'all', items) : null;
  };

  const sortKeys = (value: unknown, use: string) => objects(value).flatMap((item) => {
    const target = column(item, use);
    return target ? [{ columnId: target.id, direction: item.sortingDirection === 'DESCENDING' ? 'desc' as const : 'asc' as const }] : [];
  });

  const root = source.filters ? expression(source.filters as Json) : null;
  const definition: Pick<ReportDefinition, 'filter' | 'sort' | 'group' | 'summaries'> = {
    filter: root ? { ...('conditions' in root ? root : { match: 'all' as const, conditions: [root] }), showParents: false } : null,
    sort: sortKeys(source.sortingCriteria, 'sort'),
    group: sortKeys(source.groupingCriteria, 'group'),
    summaries: {},
  };
  for (const item of objects(source.summarizingCriteria)) {
    const target = column(item, 'summary');
    const fn = AGGREGATES[String(item.aggregationType)];
    if (!fn) errors.push(`Summary type ${String(item.aggregationType)} is not supported.`);
    else if (target) definition.summaries[target.id] = fn;
  }
  return { errors, definition };
}
