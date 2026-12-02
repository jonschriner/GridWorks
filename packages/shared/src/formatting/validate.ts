import { sanitizeStyle, isEmptyStyle } from './style.js';
import {
  CF_OPERATORS,
  CF_UNITS,
  type CfCondition,
  type CfGroup,
  type CfNode,
  type CfOperator,
  type CfRuleDefinition,
  type CfScope,
} from './types.js';

export type Parsed<T> = { ok: true; value: T } | { ok: false; error: string };

const MAX_DEPTH = 4;
const MAX_NODES = 60;
const MAX_VALUES = 300;
const MAX_TEXT = 500;

const MULTI_VALUE: CfOperator[] = ['eq', 'neq', 'contains', 'notContains', 'startsWith', 'endsWith'];
const SINGLE_VALUE: CfOperator[] = ['gt', 'gte', 'lt', 'lte'];
const RELATIVE_RANGE: CfOperator[] = ['inLast', 'inNext'];

const fail = (error: string): { ok: false; error: string } => ({ ok: false, error });

function parseCondition(o: Record<string, unknown>, columnIds: ReadonlySet<string>): Parsed<CfCondition> {
  if (typeof o.columnId !== 'string' || !columnIds.has(o.columnId)) return fail('Condition refers to a column that does not exist.');
  if (typeof o.op !== 'string' || !CF_OPERATORS.includes(o.op as CfOperator)) return fail('Unknown condition operator.');
  const op = o.op as CfOperator;
  const cond: CfCondition = { type: 'condition', columnId: o.columnId, op };

  if (MULTI_VALUE.includes(op) || SINGLE_VALUE.includes(op)) {
    if (!Array.isArray(o.values) || o.values.length === 0) return fail('Condition needs a value.');
    if (o.values.length > MAX_VALUES) return fail('Too many values in one condition.');
    const values: (string | number)[] = [];
    for (const v of o.values) {
      if (typeof v === 'number' && Number.isFinite(v)) values.push(v);
      else if (typeof v === 'string' && v.length <= MAX_TEXT) values.push(v);
      else return fail('Condition values must be short text or numbers.');
    }
    if (SINGLE_VALUE.includes(op) && values.length !== 1) return fail('Comparison conditions take exactly one value.');
    cond.values = values;
  } else if (RELATIVE_RANGE.includes(op)) {
    if (typeof o.amount !== 'number' || !Number.isInteger(o.amount) || o.amount < 1 || o.amount > 3650) return fail('Range needs a whole number of days, weeks or months.');
    if (typeof o.unit !== 'string' || !CF_UNITS.includes(o.unit as never)) return fail('Range needs a unit (day, week or month).');
    cond.amount = o.amount;
    cond.unit = o.unit as CfCondition['unit'];
  }
  return { ok: true, value: cond };
}

function parseNode(input: unknown, columnIds: ReadonlySet<string>, depth: number, budget: { n: number }): Parsed<CfNode> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail('Invalid condition.');
  if (++budget.n > MAX_NODES) return fail('Rule has too many conditions.');
  const o = input as Record<string, unknown>;
  if (o.type === 'condition') return parseCondition(o, columnIds);
  if (o.type !== 'group') return fail('Invalid condition.');
  if (depth >= MAX_DEPTH) return fail('Conditions are nested too deeply.');
  if (o.op !== 'and' && o.op !== 'or') return fail('Group must be "and" or "or".');
  if (!Array.isArray(o.items)) return fail('Group needs a list of conditions.');
  const items: CfNode[] = [];
  for (const it of o.items) {
    const r = parseNode(it, columnIds, depth + 1, budget);
    if (!r.ok) return r;
    items.push(r.value);
  }
  return { ok: true, value: { type: 'group', op: o.op, items } satisfies CfGroup };
}

function parseScope(input: unknown, columnIds: ReadonlySet<string>): Parsed<CfScope> {
  if (typeof input !== 'object' || input === null) return fail('Rule scope is required.');
  const o = input as Record<string, unknown>;
  if (o.type === 'row') return { ok: true, value: { type: 'row' } };
  if (o.type !== 'columns' || !Array.isArray(o.columnIds) || o.columnIds.length === 0) return fail('Choose the entire row or at least one column to format.');
  const ids = [...new Set(o.columnIds)];
  if (!ids.every((id): id is string => typeof id === 'string' && columnIds.has(id))) return fail('Rule formats a column that does not exist.');
  return { ok: true, value: { type: 'columns', columnIds: ids } };
}

/** Validate an untrusted rule definition against the sheet's columns. */
export function parseRuleDefinition(input: unknown, columnIds: ReadonlySet<string>): Parsed<CfRuleDefinition> {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return fail('Rule must be an object.');
  const o = input as Record<string, unknown>;
  let name: string | null = null;
  if (o.name !== undefined && o.name !== null && o.name !== '') {
    if (typeof o.name !== 'string' || o.name.length > 200) return fail('Rule name must be text up to 200 characters.');
    name = o.name.trim() || null;
  }
  if (o.enabled !== undefined && typeof o.enabled !== 'boolean') return fail('"enabled" must be true or false.');
  const condition = parseNode(o.condition, columnIds, 0, { n: 0 });
  if (!condition.ok) return condition;
  if (condition.value.type !== 'group' || condition.value.items.length === 0) return fail('Add at least one condition.');
  const scope = parseScope(o.scope, columnIds);
  if (!scope.ok) return scope;
  const style = sanitizeStyle(o.style);
  if (!style) return fail('Invalid format: colours must be #RRGGBB.');
  if (isEmptyStyle(style)) return fail('Choose at least one format to apply.');
  return { ok: true, value: { name, enabled: o.enabled !== false, condition: condition.value, scope: scope.value, style } };
}

/** Remove a column from a rule (conditions and scope). Returns null when nothing meaningful is left. */
export function withoutColumn(rule: CfRuleDefinition, columnId: string): CfRuleDefinition | null {
  const prune = (n: CfNode): CfNode | null => {
    if (n.type === 'condition') return n.columnId === columnId ? null : n;
    const items = n.items.map(prune).filter((x): x is CfNode => x !== null);
    // Dropping a condition from an AND widens the rule, so refuse to guess: the whole rule is removed instead.
    if (items.length !== n.items.length && n.op === 'and') return null;
    return items.length ? { ...n, items } : null;
  };
  const condition = prune(rule.condition);
  if (!condition || condition.type !== 'group') return null;
  let scope = rule.scope;
  if (scope.type === 'columns') {
    const ids = scope.columnIds.filter((id) => id !== columnId);
    if (ids.length === 0) return null;
    scope = { type: 'columns', columnIds: ids };
  }
  return { ...rule, condition, scope };
}
