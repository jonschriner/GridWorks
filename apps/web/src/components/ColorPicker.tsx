import { useEffect, useRef, useState } from 'react';
import { SMARTSHEET_COLORS } from '@gridworks/shared';

const SWATCHES = [...new Set(SMARTSHEET_COLORS.filter((c): c is string => !!c))];

interface Props {
  label: string;
  value: string | undefined;
  onChange: (value: string | null) => void;
  disabled?: boolean;
  /** Glyph shown on the button; the current colour is drawn underneath. */
  glyph: string;
}

export function ColorPicker({ label, value, onChange, disabled, glyph }: Props) {
  const [open, setOpen] = useState(false);
  const ref = useRef<HTMLSpanElement | null>(null);
  useEffect(() => {
    if (!open) return;
    const away = (e: MouseEvent) => !ref.current?.contains(e.target as Node) && setOpen(false);
    const esc = (e: KeyboardEvent) => e.key === 'Escape' && setOpen(false);
    document.addEventListener('mousedown', away);
    document.addEventListener('keydown', esc);
    return () => {
      document.removeEventListener('mousedown', away);
      document.removeEventListener('keydown', esc);
    };
  }, [open]);

  const pick = (c: string | null) => {
    onChange(c);
    setOpen(false);
  };
  return (
    <span className="color-picker" ref={ref}>
      <button type="button" className="color-btn" disabled={disabled} aria-haspopup="true" aria-expanded={open} aria-label={label} title={label} onClick={() => setOpen((o) => !o)}>
        <span className="color-glyph">{glyph}</span>
        <span className="color-bar" style={{ background: value ?? 'transparent' }} />
      </button>
      {open && (
        <div className="color-pop" role="group" aria-label={label}>
          <button type="button" className="color-none" onClick={() => pick(null)}>
            No colour
          </button>
          <div className="swatches">
            {SWATCHES.map((c) => (
              <button key={c} type="button" className={`swatch${value?.toUpperCase() === c ? ' on' : ''}`} style={{ background: c }} aria-label={c} title={c} onClick={() => pick(c)} />
            ))}
          </div>
          <label className="color-custom">
            Custom
            <input type="color" value={value ?? '#000000'} onChange={(e) => pick(e.target.value.toUpperCase())} />
          </label>
        </div>
      )}
    </span>
  );
}
