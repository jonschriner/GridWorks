import type { CellValue, Column } from '@gridworks/shared';
import { formatValue, initials, isError, pillColor } from '../format';

interface Props {
  column: Column;
  value: CellValue;
  contactName?: string | null;
  onToggleCheckbox?: () => void;
  readOnly?: boolean;
}

export function CellView({ column, value, contactName, onToggleCheckbox, readOnly }: Props) {
  if (isError(value)) return <span className="cell-error" title="Formula error">{String(value)}</span>;
  if (column.type === 'checkbox') {
    return (
      <input
        type="checkbox"
        className="cell-checkbox"
        checked={value === true}
        disabled={readOnly}
        onChange={() => onToggleCheckbox?.()}
        onClick={(e) => e.stopPropagation()}
        aria-label={column.name}
      />
    );
  }
  if (value === null || value === '') return null;
  if (column.type === 'dropdown' || (column.type === 'formula' && column.options.format === 'text' && typeof value === 'string')) {
    return <span className={`pill pill-${pillColor(value)}`}>{String(value)}</span>;
  }
  if (column.type === 'contact' && typeof value === 'string') {
    return (
      <span className="contact" title={value}>
        <span className="avatar">{initials(contactName ?? value)}</span>
        {contactName ?? value}
      </span>
    );
  }
  if (column.type === 'percent' && typeof value === 'number') {
    const pct = Math.max(0, Math.min(1, value));
    return (
      <span className="percent">
        <span className="percent-bar">
          <span style={{ width: `${pct * 100}%` }} />
        </span>
        {formatValue(column, value)}
      </span>
    );
  }
  return <span className="cell-text">{formatValue(column, value)}</span>;
}
