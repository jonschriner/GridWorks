/**
 * Dashboard model: a 12-column grid of widgets, plus pure layout (drag/resize collision handling),
 * validation and a safe rich-text subset (no HTML is ever stored or rendered).
 */
import { CHART_SORTS, DATE_BUCKETS, isAggFn, isRowCount, type AggFn, type ChartData, type ChartSpec, type AggResult } from './aggregate.js';
import { parseFilterDefinition, type FilterDefinition, type ParseResult } from './filter.js';
import { isHexColor } from './formatting/style.js';
import type { CfRuleDefinition } from './formatting/types.js';
import type { CellValue, Column, Role } from './types.js';

export const GRID_COLS = 12;
export const MAX_WIDGETS = 50;
export const MAX_ROWS_PER_WIDGET = 200;
export const MAX_ROW_HEIGHT = 40;

export type DataSource = { type: 'sheet'; sheetId: string } | { type: 'report'; reportId: string };
export type ChartType = 'bar' | 'column' | 'line' | 'pie' | 'donut';
export const CHART_TYPES: readonly ChartType[] = ['column', 'bar', 'line', 'pie', 'donut'];

export type ShortcutTarget = { type: 'sheet' | 'report' | 'dashboard'; id: string } | { type: 'url'; url: string };
export interface ShortcutLink {
  label: string;
  target: ShortcutTarget;
}

interface WidgetBase {
  id: string;
  title: string;
  x: number;
  y: number;
  w: number;
  h: number;
}
export interface ChartWidget extends WidgetBase {
  type: 'chart';
  chartType: ChartType;
  source: DataSource;
  spec: ChartSpec;
  filter: FilterDefinition | null;
}
export interface MetricWidget extends WidgetBase {
  type: 'metric';
  source: DataSource;
  agg: AggFn;
  columnId?: string;
  filter: FilterDefinition | null;
  format: 'number' | 'percent' | 'currency';
  decimals?: number;
}
export interface ReportWidget extends WidgetBase {
  type: 'report';
  reportId: string;
  maxRows: number;
}
export interface SheetWidget extends WidgetBase {
  type: 'sheet';
  sheetId: string;
  maxRows: number;
}
export interface TextWidget extends WidgetBase {
  type: 'text';
  text: string;
}
export interface ImageWidget extends WidgetBase {
  type: 'image';
  src: string;
  alt: string;
  href?: string;
}
export interface ShortcutWidget extends WidgetBase {
  type: 'shortcut';
  links: ShortcutLink[];
}
export interface TitleWidget extends WidgetBase {
  type: 'title';
  align: 'left' | 'center' | 'right';
  background?: string;
}

export type Widget = ChartWidget | MetricWidget | ReportWidget | SheetWidget | TextWidget | ImageWidget | ShortcutWidget | TitleWidget;
export type WidgetType = Widget['type'];
export const WIDGET_TYPES: readonly WidgetType[] = ['chart', 'metric', 'report', 'sheet', 'text', 'image', 'shortcut', 'title'];

export interface DashboardDefinition {
  widgets: Widget[];
}

export interface DashboardRecord {
  id: string;
  workspaceId: string;
  name: string;
  ownerEmail: string;
  role: Role;
  definition: DashboardDefinition;
  createdAt: string;
  updatedAt: string;
}

/** What the API returns for one widget, computed with the viewer's own access. */
export type WidgetData =
  | { kind: 'chart'; chart: ChartData }
  | { kind: 'metric'; value: AggResult; label: string }
  | { kind: 'table'; name: string; link: string; columns: Pick<Column, 'id' | 'name' | 'type' | 'options'>[]; rows: { id: string; values: Record<string, CellValue> }[]; totalRows: number; cfRules: CfRuleDefinition[] }
  | { kind: 'none' }
  | { kind: 'error'; error: string };

export const defaultWidgetSize: Record<WidgetType, { w: number; h: number }> = {
  chart: { w: 6, h: 8 },
  metric: { w: 3, h: 4 },
  report: { w: 12, h: 10 },
  sheet: { w: 12, h: 10 },
  text: { w: 4, h: 6 },
  image: { w: 4, h: 6 },
  shortcut: { w: 4, h: 5 },
  title: { w: 12, h: 2 },
};

/* --------------------------------- layout -------------------------------- */

export interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

const overlaps = (a: Rect, b: Rect) => a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h;

export function clampRect(r: Rect): Rect {
  const w = Math.max(1, Math.min(GRID_COLS, Math.round(r.w) || 1));
  const h = Math.max(1, Math.min(MAX_ROW_HEIGHT, Math.round(r.h) || 1));
  const x = Math.max(0, Math.min(GRID_COLS - w, Math.round(r.x) || 0));
  const y = Math.max(0, Math.round(r.y) || 0);
  return { x, y, w, h };
}

/**
 * Pack widgets with vertical gravity. The `priority` widget (the one being dragged or resized) keeps
 * its requested rectangle; every other widget is pushed down out of its way and then pulled up into
 * free space. Deterministic, and never leaves two widgets overlapping.
 */
export function layoutWidgets<T extends Rect & { id: string }>(widgets: readonly T[], priorityId?: string): T[] {
  const clamped = widgets.map((w) => ({ ...w, ...clampRect(w) }));
  const placed: T[] = [];
  const first = priorityId ? clamped.find((w) => w.id === priorityId) : undefined;
  if (first) placed.push(first);
  const rest = clamped.filter((w) => w !== first).sort((a, b) => a.y - b.y || a.x - b.x);
  for (const w of rest) {
    let y = w.y;
    for (;;) {
      const hit = placed.find((p) => overlaps({ ...w, y }, p));
      if (!hit) break;
      y = hit.y + hit.h;
    }
    while (y > 0 && !placed.some((p) => overlaps({ ...w, y: y - 1 }, p))) y--;
    placed.push({ ...w, y });
  }
  const byId = new Map(placed.map((p) => [p.id, p]));
  return clamped.map((w) => byId.get(w.id)!);
}

/** Move and/or resize one widget; others make room. */
export function placeWidget<T extends Rect & { id: string }>(widgets: readonly T[], id: string, rect: Rect): T[] {
  return layoutWidgets(widgets.map((w) => (w.id === id ? { ...w, ...clampRect(rect) } : w)), id);
}

/** First position at the bottom of the grid for a new widget of the given size. */
export function nextFreeY(widgets: readonly Rect[]): number {
  return widgets.reduce((m, w) => Math.max(m, w.y + w.h), 0);
}

/* ------------------------------ safe values ------------------------------ */

/** Links may be web, mail or app-relative. Anything else (javascript:, data:, ...) is refused. */
export function isSafeUrl(v: unknown): v is string {
  return typeof v === 'string' && v.length <= 2000 && (/^https?:\/\/[^\s]+$/i.test(v) || /^mailto:[^\s]+$/i.test(v) || (/^\/(?!\/)[^\s]*$/.test(v)));
}

const DATA_IMAGE = /^data:image\/(png|jpeg|gif|webp);base64,[A-Za-z0-9+/=]+$/;
export const MAX_IMAGE_SRC = 700_000;

/** Image sources: http(s), app-relative, or a small base64 raster image (no SVG: it can carry script). */
export function isSafeImageSrc(v: unknown): v is string {
  if (typeof v !== 'string') return false;
  if (v.startsWith('data:')) return v.length <= MAX_IMAGE_SRC && DATA_IMAGE.test(v);
  return isSafeUrl(v) && !v.toLowerCase().startsWith('mailto:');
}

/* -------------------------------- rich text ------------------------------ */

export type Inline = { t: 'text'; text: string } | { t: 'bold'; children: Inline[] } | { t: 'italic'; children: Inline[] } | { t: 'code'; text: string } | { t: 'link'; href: string; children: Inline[] };
export type Block = { t: 'p'; children: Inline[] } | { t: 'h'; level: 1 | 2 | 3; children: Inline[] } | { t: 'ul' | 'ol'; items: Inline[][] };

export function parseInline(src: string): Inline[] {
  const out: Inline[] = [];
  let buf = '';
  const flush = () => {
    if (buf) out.push({ t: 'text', text: buf });
    buf = '';
  };
  let i = 0;
  while (i < src.length) {
    const rest = src.slice(i);
    let m: RegExpExecArray | null;
    if ((m = /^\*\*([^*]+?)\*\*/.exec(rest))) {
      flush();
      out.push({ t: 'bold', children: parseInline(m[1]) });
    } else if ((m = /^\*([^*\s][^*]*?)\*/.exec(rest))) {
      flush();
      out.push({ t: 'italic', children: parseInline(m[1]) });
    } else if ((m = /^`([^`]+)`/.exec(rest))) {
      flush();
      out.push({ t: 'code', text: m[1] });
    } else if ((m = /^\[([^\]]+)\]\(([^)\s]+)\)/.exec(rest))) {
      flush();
      if (isSafeUrl(m[2])) out.push({ t: 'link', href: m[2], children: parseInline(m[1]) });
      else out.push({ t: 'text', text: m[1] });
    } else {
      buf += src[i];
      i++;
      continue;
    }
    i += m[0].length;
  }
  flush();
  return out;
}

/** Markdown subset: #/##/### headings, - or 1. lists, **bold**, *italic*, `code`, [links](url). */
export function parseRichText(src: string): Block[] {
  const blocks: Block[] = [];
  let para: string[] = [];
  let list: { t: 'ul' | 'ol'; items: Inline[][] } | null = null;
  const flushPara = () => {
    if (para.length) blocks.push({ t: 'p', children: parseInline(para.join(' ')) });
    para = [];
  };
  const flushList = () => {
    if (list) blocks.push(list);
    list = null;
  };
  for (const line of src.replace(/\r/g, '').split('\n')) {
    const h = /^(#{1,3})\s+(.*)$/.exec(line);
    const ul = /^\s*[-*]\s+(.*)$/.exec(line);
    const ol = /^\s*\d+[.)]\s+(.*)$/.exec(line);
    if (h) {
      flushPara();
      flushList();
      blocks.push({ t: 'h', level: h[1].length as 1 | 2 | 3, children: parseInline(h[2]) });
    } else if (ul || ol) {
      flushPara();
      const t = ul ? 'ul' : 'ol';
      if (!list || list.t !== t) {
        flushList();
        list = { t, items: [] };
      }
      list.items.push(parseInline((ul ?? ol)![1]));
    } else if (!line.trim()) {
      flushPara();
      flushList();
    } else {
      flushList();
      para.push(line.trim());
    }
  }
  flushPara();
  flushList();
  return blocks;
}

/* ------------------------------- validation ------------------------------ */

const fail = <T>(error: string): ParseResult<T> => ({ ok: false, error });
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const ID_RE = /^[\w-]{1,64}$/;
const str = (v: unknown, max: number) => (typeof v === 'string' && v.length <= max ? v : null);

function parseSource(v: unknown): DataSource | null {
  if (!isObj(v)) return null;
  if (v.type === 'sheet' && typeof v.sheetId === 'string' && v.sheetId && v.sheetId.length <= 100) return { type: 'sheet', sheetId: v.sheetId };
  if (v.type === 'report' && typeof v.reportId === 'string' && v.reportId && v.reportId.length <= 100) return { type: 'report', reportId: v.reportId };
  return null;
}

function parseOptionalFilter(v: unknown): ParseResult<FilterDefinition | null> {
  if (v === undefined || v === null) return { ok: true, value: null };
  const f = parseFilterDefinition(v);
  return f.ok ? { ok: true, value: { ...f.value, showParents: false } } : f;
}

function parseTarget(v: unknown): ShortcutTarget | null {
  if (!isObj(v)) return null;
  if (v.type === 'url') return isSafeUrl(v.url) && !v.url.startsWith('mailto:') ? { type: 'url', url: v.url } : null;
  if ((v.type === 'sheet' || v.type === 'report' || v.type === 'dashboard') && typeof v.id === 'string' && v.id && v.id.length <= 100) return { type: v.type, id: v.id };
  return null;
}

export function parseWidget(raw: unknown): ParseResult<Widget> {
  if (!isObj(raw)) return fail('Each widget must be an object.');
  if (typeof raw.id !== 'string' || !ID_RE.test(raw.id)) return fail('Each widget needs an id.');
  const type = raw.type as WidgetType;
  if (!WIDGET_TYPES.includes(type)) return fail(`Unknown widget type "${String(raw.type)}".`);
  const title = raw.title === undefined ? '' : str(raw.title, 200);
  if (title === null) return fail('Widget titles can be at most 200 characters.');
  const def = defaultWidgetSize[type];
  const rect = clampRect({ x: Number(raw.x ?? 0), y: Number(raw.y ?? 0), w: Number(raw.w ?? def.w), h: Number(raw.h ?? def.h) });
  const base = { id: raw.id, title, ...rect };

  switch (type) {
    case 'chart': {
      const source = parseSource(raw.source);
      if (!source) return fail('Chart widgets need a data source.');
      if (!CHART_TYPES.includes(raw.chartType as ChartType)) return fail('Unknown chart type.');
      const s = raw.spec;
      if (!isObj(s) || typeof s.categoryColumnId !== 'string' || !s.categoryColumnId) return fail('Choose a category column for the chart.');
      if (!isAggFn(s.agg)) return fail('Choose how to aggregate the chart.');
      const spec: ChartSpec = { categoryColumnId: s.categoryColumnId, agg: s.agg };
      if (typeof s.valueColumnId === 'string' && s.valueColumnId) spec.valueColumnId = s.valueColumnId;
      if (!isRowCount(s.agg) && !spec.valueColumnId) return fail('Choose a value column for the chart.');
      if (typeof s.seriesColumnId === 'string' && s.seriesColumnId) spec.seriesColumnId = s.seriesColumnId;
      if (s.dateBucket !== undefined) {
        if (!(DATE_BUCKETS as readonly string[]).includes(s.dateBucket as string)) return fail('Unknown date bucket.');
        spec.dateBucket = s.dateBucket as ChartSpec['dateBucket'];
      }
      if (s.sort !== undefined) {
        if (!(CHART_SORTS as readonly string[]).includes(s.sort as string)) return fail('Unknown chart sort.');
        spec.sort = s.sort as ChartSpec['sort'];
      }
      if (s.limit !== undefined && s.limit !== null) {
        if (typeof s.limit !== 'number' || !Number.isInteger(s.limit) || s.limit < 1 || s.limit > 200) return fail('Chart limit must be between 1 and 200.');
        spec.limit = s.limit;
      }
      const filter = parseOptionalFilter(raw.filter);
      if (!filter.ok) return filter;
      return { ok: true, value: { ...base, type, chartType: raw.chartType as ChartType, source, spec, filter: filter.value } };
    }
    case 'metric': {
      const source = parseSource(raw.source);
      if (!source) return fail('Metric widgets need a data source.');
      if (!isAggFn(raw.agg)) return fail('Choose how to aggregate the metric.');
      const columnId = typeof raw.columnId === 'string' && raw.columnId ? raw.columnId : undefined;
      if (!isRowCount(raw.agg) && !columnId) return fail('Choose a column for the metric.');
      const filter = parseOptionalFilter(raw.filter);
      if (!filter.ok) return filter;
      const format = raw.format === 'percent' || raw.format === 'currency' ? raw.format : 'number';
      const w: MetricWidget = { ...base, type, source, agg: raw.agg, filter: filter.value, format };
      if (columnId) w.columnId = columnId;
      if (typeof raw.decimals === 'number' && Number.isInteger(raw.decimals) && raw.decimals >= 0 && raw.decimals <= 6) w.decimals = raw.decimals;
      return { ok: true, value: w };
    }
    case 'report': {
      if (typeof raw.reportId !== 'string' || !raw.reportId) return fail('Choose a report.');
      return { ok: true, value: { ...base, type, reportId: raw.reportId, maxRows: clampRows(raw.maxRows) } };
    }
    case 'sheet': {
      if (typeof raw.sheetId !== 'string' || !raw.sheetId) return fail('Choose a sheet.');
      return { ok: true, value: { ...base, type, sheetId: raw.sheetId, maxRows: clampRows(raw.maxRows) } };
    }
    case 'text': {
      const text = raw.text === undefined ? '' : str(raw.text, 20_000);
      if (text === null) return fail('Text is limited to 20,000 characters.');
      return { ok: true, value: { ...base, type, text } };
    }
    case 'image': {
      if (!isSafeImageSrc(raw.src)) return fail('The image must be an http(s) link, an app path, or a small PNG/JPEG/GIF/WebP upload.');
      const alt = raw.alt === undefined ? '' : str(raw.alt, 300);
      if (alt === null) return fail('Alt text is limited to 300 characters.');
      const w: ImageWidget = { ...base, type, src: raw.src, alt };
      if (raw.href !== undefined && raw.href !== null && raw.href !== '') {
        if (!isSafeUrl(raw.href) || raw.href.startsWith('mailto:')) return fail('The image link must be an http(s) or app link.');
        w.href = raw.href;
      }
      return { ok: true, value: w };
    }
    case 'shortcut': {
      if (!Array.isArray(raw.links) || raw.links.length > 20) return fail('A shortcut widget can have at most 20 links.');
      const links: ShortcutLink[] = [];
      for (const l of raw.links) {
        const label = isObj(l) ? str(l.label, 200) : null;
        const target = isObj(l) ? parseTarget(l.target) : null;
        if (!label || !label.trim() || !target) return fail('Each shortcut needs a label and a valid target (urls must be http(s)).');
        links.push({ label: label.trim(), target });
      }
      return { ok: true, value: { ...base, type, links } };
    }
    case 'title': {
      const align = raw.align === 'center' || raw.align === 'right' ? raw.align : 'left';
      const w: TitleWidget = { ...base, type, align };
      if (raw.background !== undefined && raw.background !== null && raw.background !== '') {
        if (!isHexColor(raw.background)) return fail('Title background must be a #RRGGBB colour.');
        w.background = raw.background;
      }
      return { ok: true, value: w };
    }
  }
}

function clampRows(v: unknown): number {
  const n = typeof v === 'number' && Number.isFinite(v) ? Math.round(v) : 25;
  return Math.max(1, Math.min(MAX_ROWS_PER_WIDGET, n));
}

export function parseDashboardDefinition(input: unknown): ParseResult<DashboardDefinition> {
  if (!isObj(input)) return fail('Dashboard definition must be an object.');
  if (!Array.isArray(input.widgets)) return fail('widgets must be a list.');
  if (input.widgets.length > MAX_WIDGETS) return fail(`A dashboard can have at most ${MAX_WIDGETS} widgets.`);
  const widgets: Widget[] = [];
  for (const raw of input.widgets) {
    const w = parseWidget(raw);
    if (!w.ok) return w;
    if (widgets.some((x) => x.id === w.value.id)) return fail('Widget ids must be unique.');
    widgets.push(w.value);
  }
  return { ok: true, value: { widgets: layoutWidgets(widgets) } };
}

/** Ids of sheets and reports a dashboard reads from (for access checks at save time). */
export function dashboardRefs(def: DashboardDefinition): { sheetIds: string[]; reportIds: string[] } {
  const sheets = new Set<string>();
  const reports = new Set<string>();
  for (const w of def.widgets) {
    if (w.type === 'chart' || w.type === 'metric') (w.source.type === 'sheet' ? sheets.add(w.source.sheetId) : reports.add(w.source.reportId));
    else if (w.type === 'report') reports.add(w.reportId);
    else if (w.type === 'sheet') sheets.add(w.sheetId);
  }
  return { sheetIds: [...sheets], reportIds: [...reports] };
}
