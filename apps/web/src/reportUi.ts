import type { AggFn, AggResult, CfRule, CfRuleDefinition, Column, ReportColumn } from '@gridworks/shared';
import { formatValue } from './format';

/** Report columns and sheet columns share a shape closely enough for the filter/format dialogs and cell widgets. */
export function toColumn(rc: Pick<ReportColumn, 'id' | 'name' | 'type' | 'options' | 'width'>, position = 0): Column {
  return { id: rc.id, sheetId: '', name: rc.name, type: rc.type, options: rc.options, formula: null, position, width: rc.width ?? 140, isPrimary: false };
}

export const withPositions = (rules: CfRuleDefinition[]): CfRule[] => rules.map((r, i) => ({ ...r, id: `rule-${i}`, sheetId: '', position: i }));

export function fmtAgg(fn: AggFn, column: Pick<Column, 'type' | 'options'> | undefined, v: AggResult): string {
  if (v === null || v === undefined || v === '') return '';
  if (typeof v === 'string') return v;
  if (!column || fn === 'count' || fn.startsWith('count') || fn === 'checked' || fn === 'unchecked') return v.toLocaleString();
  if (fn === 'avg' && column.type !== 'percent') return String(Math.round(v * 100) / 100);
  return formatValue(column, v);
}
