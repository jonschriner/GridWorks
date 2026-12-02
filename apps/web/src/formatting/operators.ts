import type { CfCondition, CfOperator, CfRuleDefinition, ColumnType } from '@gridworks/shared';

export const OPERATOR_LABELS: Record<CfOperator, string> = {
  eq: 'is',
  neq: 'is not',
  contains: 'contains',
  notContains: 'does not contain',
  startsWith: 'starts with',
  endsWith: 'ends with',
  gt: 'is greater than',
  gte: 'is greater than or equal to',
  lt: 'is less than',
  lte: 'is less than or equal to',
  blank: 'is blank',
  notBlank: 'is not blank',
  checked: 'is checked',
  unchecked: 'is not checked',
  today: 'is today',
  yesterday: 'is yesterday',
  tomorrow: 'is tomorrow',
  past: 'is in the past',
  future: 'is in the future',
  inLast: 'is in the last',
  inNext: 'is in the next',
};

const TEXT_OPS: CfOperator[] = ['eq', 'neq', 'contains', 'notContains', 'startsWith', 'endsWith', 'blank', 'notBlank'];
const NUMBER_OPS: CfOperator[] = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'blank', 'notBlank'];
const DATE_OPS: CfOperator[] = ['eq', 'neq', 'gt', 'gte', 'lt', 'lte', 'blank', 'notBlank', 'today', 'yesterday', 'tomorrow', 'past', 'future', 'inLast', 'inNext'];

export function operatorsFor(type: ColumnType): CfOperator[] {
  switch (type) {
    case 'checkbox':
      return ['checked', 'unchecked'];
    case 'number':
    case 'percent':
      return NUMBER_OPS;
    case 'date':
      return DATE_OPS;
    case 'formula':
      return [...new Set([...TEXT_OPS, ...NUMBER_OPS, ...DATE_OPS])];
    default:
      return TEXT_OPS;
  }
}

export type OperandKind = 'none' | 'values' | 'one' | 'range';

export function operandKind(op: CfOperator): OperandKind {
  switch (op) {
    case 'eq':
    case 'neq':
    case 'contains':
    case 'notContains':
    case 'startsWith':
    case 'endsWith':
      return 'values';
    case 'gt':
    case 'gte':
    case 'lt':
    case 'lte':
      return 'one';
    case 'inLast':
    case 'inNext':
      return 'range';
    default:
      return 'none';
  }
}

export function describeCondition(c: CfCondition, columnName: (id: string) => string): string {
  const base = `${columnName(c.columnId)} ${OPERATOR_LABELS[c.op]}`;
  switch (operandKind(c.op)) {
    case 'values':
    case 'one':
      return `${base} ${(c.values ?? []).map((v) => `“${v}”`).join(' or ')}`;
    case 'range':
      return `${base} ${c.amount ?? 0} ${c.unit ?? 'day'}${c.amount === 1 ? '' : 's'}`;
    default:
      return base;
  }
}

export function describeRule(def: CfRuleDefinition, columnName: (id: string) => string): string {
  const join = def.condition.op === 'and' ? ' and ' : ' or ';
  const parts = def.condition.items.map((n) => (n.type === 'condition' ? describeCondition(n, columnName) : '(…)'));
  return parts.join(join) || 'No conditions';
}
