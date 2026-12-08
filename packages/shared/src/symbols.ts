import type { Column, ColumnType } from './types.js';

/** Smartsheet-style symbol columns: values shown as icons. A dropdown's symbols follow the order of its choices. */
export interface SymbolLevel {
  label: string;
  glyph: string;
  color: string;
}

export interface SymbolSet {
  id: string;
  label: string;
  type: Extract<ColumnType, 'checkbox' | 'dropdown'>;
  /** Checkbox sets have one level (the checked symbol); dropdown sets one per choice, in order. */
  levels: SymbolLevel[];
}

const dot = (label: string, color: string): SymbolLevel => ({ label, glyph: '●', color });

export const SYMBOL_SETS: SymbolSet[] = [
  { id: 'star', label: 'Star', type: 'checkbox', levels: [{ label: 'Starred', glyph: '★', color: '#e09a00' }] },
  { id: 'flag', label: 'Flag', type: 'checkbox', levels: [{ label: 'Flagged', glyph: '⚑', color: '#c62828' }] },
  {
    id: 'priority',
    label: 'Priority',
    type: 'dropdown',
    levels: [
      { label: 'High', glyph: '▲', color: '#c62828' },
      { label: 'Medium', glyph: '◆', color: '#b26a00' },
      { label: 'Low', glyph: '▼', color: '#1565c0' },
    ],
  },
  { id: 'ryg', label: 'Red, yellow, green', type: 'dropdown', levels: [dot('Red', '#d32f2f'), dot('Yellow', '#e0a800'), dot('Green', '#2e7d32')] },
  { id: 'rygg', label: 'Red, yellow, green, gray', type: 'dropdown', levels: [dot('Red', '#d32f2f'), dot('Yellow', '#e0a800'), dot('Green', '#2e7d32'), dot('Gray', '#8a949e')] },
  { id: 'rygb', label: 'Red, yellow, green, blue', type: 'dropdown', levels: [dot('Red', '#d32f2f'), dot('Yellow', '#e0a800'), dot('Green', '#2e7d32'), dot('Blue', '#1565c0')] },
  {
    id: 'harvey',
    label: 'Harvey balls',
    type: 'dropdown',
    levels: [
      { label: 'Empty', glyph: '○', color: '#455a64' },
      { label: 'Quarter', glyph: '◔', color: '#455a64' },
      { label: 'Half', glyph: '◑', color: '#455a64' },
      { label: 'Three quarters', glyph: '◕', color: '#455a64' },
      { label: 'Full', glyph: '●', color: '#455a64' },
    ],
  },
  {
    id: 'arrows',
    label: 'Arrows',
    type: 'dropdown',
    levels: [
      { label: 'Up', glyph: '▲', color: '#2e7d32' },
      { label: 'Right', glyph: '▶', color: '#b26a00' },
      { label: 'Down', glyph: '▼', color: '#c62828' },
    ],
  },
];

export const symbolSet = (id: string | undefined): SymbolSet | null => SYMBOL_SETS.find((s) => s.id === id) ?? null;

/** Suggested choices for a new symbol dropdown: the set's own labels. */
export const symbolDefaultChoices = (id: string): string[] => symbolSet(id)?.levels.map((l) => l.label) ?? [];

/** The symbol to show for a value, or null when the column has no symbols or the value has none. */
export function symbolFor(col: Pick<Column, 'type' | 'options'>, value: unknown): SymbolLevel | null {
  const set = symbolSet(col.options.symbol);
  if (!set || set.type !== col.type) return null;
  if (set.type === 'checkbox') return value === true ? set.levels[0] : null;
  if (typeof value !== 'string') return null;
  const i = (col.options.choices ?? []).findIndex((c) => c.toLowerCase() === value.toLowerCase());
  return i >= 0 ? set.levels[Math.min(i, set.levels.length - 1)] : null;
}
