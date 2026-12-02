/** Visual style applied to a cell. Every property is optional; unset means "inherit". */
export interface CellStyle {
  /** Fill colour as #RRGGBB. */
  background?: string;
  /** Text colour as #RRGGBB. When absent but a background is set, renderers pick a readable colour. */
  color?: string;
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strikethrough?: boolean;
}

export const STYLE_FLAGS = ['bold', 'italic', 'underline', 'strikethrough'] as const;
export type StyleFlag = (typeof STYLE_FLAGS)[number];

/**
 * Condition operators. Text/number/date columns share them; the evaluator compares by the runtime
 * type of the computed value, so formula columns work like any other column.
 */
export type CfOperator =
  | 'eq' // equals any of `values`
  | 'neq' // equals none of `values`
  | 'contains' // contains any of `values`
  | 'notContains' // contains none of `values`
  | 'startsWith'
  | 'endsWith'
  | 'gt' // number greater than / date after `values[0]`
  | 'gte'
  | 'lt' // number less than / date before `values[0]`
  | 'lte'
  | 'blank'
  | 'notBlank'
  | 'checked'
  | 'unchecked'
  | 'today'
  | 'yesterday'
  | 'tomorrow'
  | 'past' // date before today
  | 'future' // date after today
  | 'inLast' // within `amount` `unit`s up to and including today
  | 'inNext'; // from today through `amount` `unit`s ahead

export const CF_OPERATORS: CfOperator[] = [
  'eq', 'neq', 'contains', 'notContains', 'startsWith', 'endsWith', 'gt', 'gte', 'lt', 'lte',
  'blank', 'notBlank', 'checked', 'unchecked', 'today', 'yesterday', 'tomorrow', 'past', 'future', 'inLast', 'inNext',
];

export type CfUnit = 'day' | 'week' | 'month';
export const CF_UNITS: CfUnit[] = ['day', 'week', 'month'];

export interface CfCondition {
  type: 'condition';
  columnId: string;
  op: CfOperator;
  values?: (string | number)[];
  amount?: number;
  unit?: CfUnit;
}

export interface CfGroup {
  type: 'group';
  op: 'and' | 'or';
  items: CfNode[];
}

export type CfNode = CfCondition | CfGroup;

/** Where a matching rule paints: the whole row, or only the listed columns. */
export type CfScope = { type: 'row' } | { type: 'columns'; columnIds: string[] };

/** The part of a rule that is stored as JSON (everything except identity and order). */
export interface CfRuleDefinition {
  name: string | null;
  enabled: boolean;
  condition: CfGroup;
  scope: CfScope;
  style: CellStyle;
}

export interface CfRule extends CfRuleDefinition {
  id: string;
  sheetId: string;
  /** Priority: lower position wins when rules conflict (Smartsheet semantics). */
  position: number;
}

/** Static formats keyed by row id, then column id. */
export type CellFormats = Record<string, Record<string, CellStyle>>;

/** One changed cell in a format update; `style: null` means the cell's static format was cleared. */
export interface CellFormatChange {
  rowId: string;
  columnId: string;
  style: CellStyle | null;
}
