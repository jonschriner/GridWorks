import { useMemo, type CSSProperties } from 'react';
import { effectiveTextColor, prepareRules, resolveRowStyles, type CellFormatChange, type CellFormats, type CellStyle, type CfRule, type Column, type Row } from '@gridworks/shared';

export function styleToCss(style: CellStyle): CSSProperties {
  return {
    backgroundColor: style.background,
    color: effectiveTextColor(style),
    fontWeight: style.bold ? 700 : undefined,
    fontStyle: style.italic ? 'italic' : undefined,
    textDecoration: [style.underline && 'underline', style.strikethrough && 'line-through'].filter(Boolean).join(' ') || undefined,
  };
}

export const localToday = (now = new Date()) =>
  `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}-${String(now.getDate()).padStart(2, '0')}`;

export function applyFormatChanges(formats: CellFormats, changes: CellFormatChange[]): CellFormats {
  const next: CellFormats = { ...formats };
  for (const { rowId, columnId, style } of changes) {
    const cells = { ...next[rowId] };
    if (style) cells[columnId] = style;
    else delete cells[columnId];
    if (Object.keys(cells).length) next[rowId] = cells;
    else delete next[rowId];
  }
  return next;
}

/** Returns a function that resolves CSS for every formatted cell of a row (conditional rules over static formats). */
export function useCellStyles(columns: Column[], rules: CfRule[] | undefined, formats: CellFormats | undefined) {
  const ordered = useMemo(() => prepareRules(rules ?? []), [rules]);
  const today = localToday();
  return useMemo(() => {
    const hasFormats = !!formats && Object.keys(formats).length > 0;
    if (ordered.length === 0 && !hasFormats) return undefined;
    return (row: Row): Record<string, CSSProperties> | undefined => {
      const styles = resolveRowStyles({ rules: ordered, columns, values: row.values, ctx: { today }, staticFormats: formats?.[row.id] });
      const out: Record<string, CSSProperties> = {};
      for (const [colId, style] of Object.entries(styles)) out[colId] = styleToCss(style);
      return out;
    };
  }, [ordered, columns, formats, today]);
}
