import { useState } from 'react';
import type { CellStyle } from '@gridworks/shared';
import type { FormatPatch } from '../api';
import { ColorPicker } from './ColorPicker';

export type FormatScope = 'cell' | 'row' | 'column';

interface Props {
  /** Static format of the active cell, used to show toggle state and current colours. */
  current: CellStyle;
  disabled: boolean;
  onApply: (patch: FormatPatch, scope: FormatScope) => void;
}

const FLAGS = [
  { key: 'bold', glyph: 'B', label: 'Bold', className: 'fmt-b' },
  { key: 'italic', glyph: 'I', label: 'Italic', className: 'fmt-i' },
  { key: 'underline', glyph: 'U', label: 'Underline', className: 'fmt-u' },
  { key: 'strikethrough', glyph: 'S', label: 'Strikethrough', className: 'fmt-s' },
] as const;

export function FormatToolbar({ current, disabled, onApply }: Props) {
  const [scope, setScope] = useState<FormatScope>('cell');
  return (
    <span className="format-toolbar" role="group" aria-label="Cell format">
      {FLAGS.map((f) => (
        <button
          key={f.key}
          type="button"
          className={`fmt-btn ${f.className}${current[f.key] ? ' on' : ''}`}
          aria-pressed={!!current[f.key]}
          aria-label={f.label}
          title={f.label}
          disabled={disabled}
          onClick={() => onApply({ [f.key]: current[f.key] ? null : true }, scope)}
        >
          {f.glyph}
        </button>
      ))}
      <ColorPicker label="Text colour" glyph="A" value={current.color} disabled={disabled} onChange={(color) => onApply({ color }, scope)} />
      <ColorPicker label="Fill colour" glyph="▨" value={current.background} disabled={disabled} onChange={(background) => onApply({ background }, scope)} />
      <button
        type="button"
        disabled={disabled}
        title="Clear formatting"
        onClick={() => onApply({ background: null, color: null, bold: null, italic: null, underline: null, strikethrough: null }, scope)}
      >
        Clear
      </button>
      <select aria-label="Apply format to" value={scope} disabled={disabled} onChange={(e) => setScope(e.target.value as FormatScope)}>
        <option value="cell">Cell</option>
        <option value="row">Row</option>
        <option value="column">Column</option>
      </select>
    </span>
  );
}
