/** Smartsheet predecessor syntax: "3", "3FS+2d", "5SS", "7FF-1w", "4SF", "2,6FS+1d" (row numbers, comma separated). */
export type LinkType = 'FS' | 'SS' | 'FF' | 'SF';
export type LagUnit = 'd' | 'w' | 'h' | 'm';
export const LINK_TYPES: LinkType[] = ['FS', 'SS', 'FF', 'SF'];

/** Signed lag (negative = lead) in the unit the user typed. */
export interface Lag {
  value: number;
  unit: LagUnit;
}
export interface PredecessorRef {
  /** 1-based row number in the sheet's current order. */
  row: number;
  type: LinkType;
  lag: Lag | null;
}
/** A resolved dependency (predecessor identified by row id). */
export interface SchedLink {
  predId: string;
  type: LinkType;
  lag: Lag | null;
}

export const MAX_PREDECESSORS = 50;
export const MAX_PREDECESSOR_TEXT = 500;

/** Working days per unit (a week is five working days, a day is eight working hours). */
const UNIT_DAYS: Record<LagUnit, number> = { d: 1, w: 5, h: 1 / 8, m: 1 / 480 };

const round2 = (n: number) => Math.round(n * 100) / 100;

/** Lag/lead in whole working days (half away from zero). */
export function lagWorkDays(lag: Lag | null): number {
  if (!lag) return 0;
  const v = lag.value * UNIT_DAYS[lag.unit];
  return v < 0 ? -Math.round(-v) : Math.round(v);
}

const ITEM = /^(\d+)\s*(FS|SS|FF|SF)?\s*(?:([+-])\s*(\d+(?:\.\d+)?)\s*([dwhm])?)?$/i;

export function parsePredecessorText(text: string): { refs: PredecessorRef[]; errors: string[] } {
  const refs: PredecessorRef[] = [];
  const errors: string[] = [];
  const src = text.replace(/[−–—]/g, '-').trim();
  if (!src) return { refs, errors };
  if (src.length > MAX_PREDECESSOR_TEXT) return { refs, errors: [`Predecessors are too long (max ${MAX_PREDECESSOR_TEXT} characters).`] };
  const seen = new Set<number>();
  for (const raw of src.split(/[,;]/)) {
    const item = raw.trim();
    if (!item) continue;
    const m = ITEM.exec(item);
    if (!m) {
      errors.push(`"${item}" is not a valid predecessor. Use a row number with an optional type and lag, e.g. 3FS+2d.`);
      continue;
    }
    const row = Number(m[1]);
    if (row < 1) {
      errors.push(`Row ${row} does not exist.`);
      continue;
    }
    if (seen.has(row)) {
      errors.push(`Row ${row} is listed more than once.`);
      continue;
    }
    seen.add(row);
    const value = m[4] ? Number(m[4]) * (m[3] === '-' ? -1 : 1) : 0;
    refs.push({ row, type: (m[2]?.toUpperCase() as LinkType | undefined) ?? 'FS', lag: value ? { value, unit: (m[5]?.toLowerCase() as LagUnit | undefined) ?? 'd' } : null });
  }
  if (refs.length > MAX_PREDECESSORS) errors.push(`A row can have at most ${MAX_PREDECESSORS} predecessors.`);
  return { refs, errors };
}

export function formatLag(lag: Lag | null): string {
  if (!lag || !lag.value) return '';
  return `${lag.value < 0 ? '-' : '+'}${round2(Math.abs(lag.value))}${lag.unit}`;
}

export function formatPredecessorRefs(refs: PredecessorRef[]): string {
  return refs.map((r) => (r.type === 'FS' && !r.lag ? String(r.row) : `${r.row}${r.type}${formatLag(r.lag)}`)).join(', ');
}

export interface ResolveContext {
  selfId: string;
  idForRow: (rowNumber: number) => string | undefined;
  /** Parent rows can only carry start-type (FS/SS) links; their children inherit them. */
  isParent?: boolean;
}

export function resolvePredecessors(text: string, ctx: ResolveContext): { links: SchedLink[]; errors: string[] } {
  const { refs, errors } = parsePredecessorText(text);
  const links: SchedLink[] = [];
  for (const r of refs) {
    const predId = ctx.idForRow(r.row);
    if (!predId) errors.push(`Row ${r.row} does not exist.`);
    else if (predId === ctx.selfId) errors.push('A row cannot be its own predecessor.');
    else if (ctx.isParent && (r.type === 'FF' || r.type === 'SF')) errors.push(`Row ${r.row}: parent rows only support FS and SS predecessors.`);
    else links.push({ predId, type: r.type, lag: r.lag });
  }
  return { links, errors };
}

export function formatLinks(links: SchedLink[], rowNumberOf: (id: string) => number | undefined): string {
  const refs: PredecessorRef[] = [];
  for (const l of links) {
    const row = rowNumberOf(l.predId);
    if (row !== undefined) refs.push({ row, type: l.type, lag: l.lag });
  }
  refs.sort((a, b) => a.row - b.row);
  return formatPredecessorRefs(refs);
}

/* ------------------------------- durations ------------------------------- */

export const MAX_DURATION_DAYS = 36_500;

/** Parse "5", "5d", "2w", "1w 2d", "4h", "30m", "1.5d" into working days. Returns null for blank input. */
export function parseDuration(input: unknown): { days: number } | { error: string } | null {
  if (input === null || input === undefined) return null;
  if (typeof input === 'number') {
    return Number.isFinite(input) && input >= 0 && input <= MAX_DURATION_DAYS ? { days: round2(input) } : { error: 'Duration must be between 0 and 36500 days.' };
  }
  const s = String(input).trim().toLowerCase();
  if (!s) return null;
  const re = /(\d+(?:\.\d+)?)\s*([dwhm])?/y;
  let days = 0;
  let pos = 0;
  while (pos < s.length) {
    re.lastIndex = pos;
    const m = re.exec(s);
    if (!m) return { error: `"${String(input)}" is not a valid duration. Use e.g. 5d, 2w, 4h or 0 for a milestone.` };
    days += Number(m[1]) * UNIT_DAYS[(m[2] as LagUnit | undefined) ?? 'd'];
    pos = re.lastIndex;
    while (s[pos] === ' ') pos++;
  }
  return days <= MAX_DURATION_DAYS ? { days: round2(days) } : { error: 'Duration must be between 0 and 36500 days.' };
}

export function formatDuration(days: number): string {
  return `${round2(days)}d`;
}

/** Whole working days a duration occupies on the calendar (0 = milestone). */
export function durationSpan(days: number): number {
  return days <= 0 ? 0 : Math.max(1, Math.ceil(days - 1e-9));
}
