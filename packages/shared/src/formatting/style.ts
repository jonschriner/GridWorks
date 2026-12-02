import { STYLE_FLAGS, type CellStyle } from './types.js';

const HEX_RE = /^#[0-9a-fA-F]{6}$/;

export const isHexColor = (v: unknown): v is string => typeof v === 'string' && HEX_RE.test(v);

function luminance(hex: string): number {
  const ch = [1, 3, 5].map((i) => {
    const c = parseInt(hex.slice(i, i + 2), 16) / 255;
    return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * ch[0]! + 0.7152 * ch[1]! + 0.0722 * ch[2]!;
}

/** WCAG contrast ratio between two #RRGGBB colours (1 to 21). */
export function contrastRatio(a: string, b: string): number {
  const [hi, lo] = [luminance(a), luminance(b)].sort((x, y) => y - x);
  return (hi! + 0.05) / (lo! + 0.05);
}

/** Black or white, whichever reads better on `background`. */
export function readableTextColor(background: string): '#000000' | '#FFFFFF' {
  return contrastRatio(background, '#000000') >= contrastRatio(background, '#FFFFFF') ? '#000000' : '#FFFFFF';
}

/** Text colour to paint with: an explicit choice always wins (faded "cancelled" looks are deliberate); otherwise derive one from the fill. */
export function effectiveTextColor(style: CellStyle): string | undefined {
  return style.color ?? (style.background ? readableTextColor(style.background) : undefined);
}

export const isEmptyStyle = (s: CellStyle | undefined): boolean => !s || Object.keys(s).length === 0;

/** Property-wise merge: `over` wins where it defines a property, `base` fills the rest. */
export function mergeStyles(base: CellStyle | undefined, over: CellStyle | undefined): CellStyle {
  const out: CellStyle = { ...base };
  if (!over) return out;
  if (over.background !== undefined) out.background = over.background;
  if (over.color !== undefined) out.color = over.color;
  for (const f of STYLE_FLAGS) if (over[f] !== undefined) out[f] = over[f];
  return out;
}

/** Validate untrusted JSON into a CellStyle, dropping unknown keys and false flags. Returns null if invalid. */
export function sanitizeStyle(input: unknown): CellStyle | null {
  if (typeof input !== 'object' || input === null || Array.isArray(input)) return null;
  const o = input as Record<string, unknown>;
  const out: CellStyle = {};
  for (const k of ['background', 'color'] as const) {
    if (o[k] === undefined || o[k] === null) continue;
    if (!isHexColor(o[k])) return null;
    out[k] = (o[k] as string).toUpperCase();
  }
  for (const f of STYLE_FLAGS) {
    if (o[f] === undefined || o[f] === null) continue;
    if (typeof o[f] !== 'boolean') return null;
    if (o[f]) out[f] = true;
  }
  return out;
}
