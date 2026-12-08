import { isMultiColumn, linkInText, splitMulti, symbolFor, symbolSet, type CellValue, type Column } from '@gridworks/shared';
import { formatValue, initials, isError, pillColor } from '../format';

interface Props {
  column: Column;
  value: CellValue;
  contactName?: string | null;
  /** Display name for a contact's email (multi-contact cells show several people). */
  nameOf?: (email: string) => string | null | undefined;
  onToggleCheckbox?: () => void;
  readOnly?: boolean;
  /** Hyperlink set on this cell. */
  href?: string;
}

function Person({ email, name }: { email: string; name?: string | null }) {
  return (
    <span className="contact" title={email}>
      <span className="avatar">{initials(name ?? email)}</span>
      {name ?? email}
    </span>
  );
}

function Symbol({ glyph, color, label }: { glyph: string; color: string; label: string }) {
  return (
    <span className="sym" style={{ color }} title={label}>
      <span aria-hidden="true">{glyph}</span>
      <span className="sr-only">{label}</span>
    </span>
  );
}

export function CellView({ column, value, contactName, nameOf, onToggleCheckbox, readOnly, href }: Props) {
  if (isError(value)) return <span className="cell-error" title="Formula error">{String(value)}</span>;
  if (column.type === 'checkbox') {
    const set = symbolSet(column.options.symbol);
    if (set?.type === 'checkbox') {
      const on = value === true;
      const level = set.levels[0];
      return (
        <button
          type="button"
          className={`sym-check${on ? ' on' : ''}`}
          style={on ? { color: level.color } : undefined}
          disabled={readOnly}
          aria-pressed={on}
          aria-label={`${column.name}: ${level.label}`}
          title={level.label}
          onClick={(e) => {
            e.stopPropagation();
            onToggleCheckbox?.();
          }}
        >
          {on ? level.glyph : set.id === 'star' ? '☆' : '⚐'}
        </button>
      );
    }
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

  if (column.type === 'createdBy' || column.type === 'modifiedBy') {
    return typeof value === 'string' ? <Person email={value} name={nameOf?.(value) ?? contactName} /> : null;
  }

  if (column.type === 'dropdown') {
    const items = isMultiColumn(column) ? splitMulti(value) : [String(value)];
    return (
      <span className="chips">
        {items.map((item) => {
          const sym = symbolFor(column, item);
          return sym ? <Symbol key={item} glyph={sym.glyph} color={sym.color} label={item} /> : <span key={item} className={`pill pill-${pillColor(item)}`}>{item}</span>;
        })}
      </span>
    );
  }
  if (column.type === 'formula' && column.options.format === 'text' && typeof value === 'string') {
    return <span className={`pill pill-${pillColor(value)}`}>{String(value)}</span>;
  }
  if (column.type === 'contact' && typeof value === 'string') {
    if (isMultiColumn(column)) {
      return (
        <span className="chips">
          {splitMulti(value).map((email) => (
            <Person key={email} email={email} name={nameOf?.(email)} />
          ))}
        </span>
      );
    }
    return <Person email={value} name={contactName} />;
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
  const text = formatValue(column, value);
  const link = column.type === 'text' || column.type === 'number' ? (href ?? linkInText(value)) : (href ?? null);
  if (link) {
    const internal = link.startsWith('/');
    return (
      <a className="cell-link" href={link} title={link} {...(internal ? {} : { target: '_blank', rel: 'noopener noreferrer' })} onClick={(e) => e.stopPropagation()} onMouseDown={(e) => e.stopPropagation()}>
        {text}
      </a>
    );
  }
  return <span className="cell-text">{text}</span>;
}
