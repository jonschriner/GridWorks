import {
  AGG_LABELS,
  MAX_ROWS_PER_WIDGET,
  applyFilter,
  buildChartData,
  chartSpecError,
  metricValue,
  type CellValue,
  type CfRuleDefinition,
  type Column,
  type DashboardDefinition,
  type DataSource,
  type FilterDefinition,
  type ReportDefinition,
  type Widget,
  type WidgetData,
} from '@gridworks/shared';
import type { AuthUser } from '../auth/index.js';
import type { Queryable } from '../db/index.js';
import { getAsset } from './assets.js';
import { loadCfRules } from './formatting.js';
import { loadSheetValues, runReport, visibleSheets } from './reports.js';

type Col = Pick<Column, 'id' | 'name' | 'type' | 'options'>;

interface Dataset {
  name: string;
  link: string;
  columns: Col[];
  rows: { id: string; values: Record<string, CellValue> }[];
  cfRules: CfRuleDefinition[];
  contactNames: Map<string, string | null>;
}

const NO_ACCESS = 'No access to this data source.';

class DatasetError extends Error {}

/** Evaluates dashboard widgets for one viewer. Datasets are loaded once per source and shared by widgets. */
export class DashboardEvaluator {
  private cache = new Map<string, Promise<Dataset>>();

  constructor(
    private readonly q: Queryable,
    private readonly user: AuthUser,
    private readonly today: string,
  ) {}

  private dataset(source: DataSource): Promise<Dataset> {
    const key = source.type === 'sheet' ? `s:${source.sheetId}` : `r:${source.reportId}`;
    let p = this.cache.get(key);
    if (!p) {
      p = source.type === 'sheet' ? this.sheetDataset(source.sheetId) : this.reportDataset(source.reportId);
      this.cache.set(key, p);
    }
    return p;
  }

  private async sheetDataset(sheetId: string): Promise<Dataset> {
    const [sheet] = await visibleSheets(this.q, this.user, [{ type: 'sheet', id: sheetId }]);
    if (!sheet) throw new DatasetError(NO_ACCESS);
    const data = await loadSheetValues(this.q, sheetId);
    const cfRules: CfRuleDefinition[] = await loadCfRules(this.q, sheetId);
    const names = new Map<string, string | null>();
    if (data.columns.some((c) => c.type === 'contact')) {
      for (const u of await this.q.query<{ email: string; display_name: string }>('SELECT email, display_name FROM users')) names.set(u.email, u.display_name);
    }
    return {
      name: sheet.name,
      link: `/sheets/${sheetId}`,
      columns: data.columns.map(({ id, name, type, options }) => ({ id, name, type, options })),
      rows: data.rows.map((r) => ({ id: r.id, values: r.values })),
      cfRules,
      contactNames: names,
    };
  }

  private async reportDataset(reportId: string): Promise<Dataset> {
    const report = await getAsset<ReportDefinition>(this.q, 'report', reportId);
    if (!report) throw new DatasetError(NO_ACCESS);
    const result = await runReport(this.q, this.user, report.definition, { today: this.today });
    return {
      name: report.name,
      link: `/reports/${reportId}`,
      columns: report.definition.columns.map(({ id, name, type, options }) => ({ id, name, type, options })),
      rows: result.rows.map((r) => ({ id: r.id, values: r.values })),
      cfRules: report.definition.cfRules,
      contactNames: new Map(Object.entries(result.contactNames)),
    };
  }

  private filtered(ds: Dataset, filter: FilterDefinition | null): Dataset['rows'] {
    if (!filter || !filter.conditions.length) return ds.rows;
    const rows = ds.rows.map((r) => ({ ...r, parentId: null as string | null }));
    return applyFilter(rows, ds.columns, { ...filter, showParents: false }, { today: this.today, me: this.user.email, contactNames: ds.contactNames }).rows;
  }

  async widget(w: Widget): Promise<WidgetData> {
    try {
      switch (w.type) {
        case 'chart': {
          const ds = await this.dataset(w.source);
          const err = chartSpecError(w.spec, ds.columns);
          if (err) return { kind: 'error', error: err };
          return { kind: 'chart', chart: buildChartData(this.filtered(ds, w.filter), ds.columns, w.spec, ds.contactNames) };
        }
        case 'metric': {
          const ds = await this.dataset(w.source);
          const col = ds.columns.find((c) => c.id === w.columnId);
          if (w.agg !== 'count' && !col) return { kind: 'error', error: 'Choose a column for this metric.' };
          const value = metricValue(this.filtered(ds, w.filter), ds.columns, w.agg, w.columnId);
          return { kind: 'metric', value, label: col && w.agg !== 'count' ? `${AGG_LABELS[w.agg]} of ${col.name}` : AGG_LABELS[w.agg] };
        }
        case 'report':
        case 'sheet': {
          const ds = await this.dataset(w.type === 'report' ? { type: 'report', reportId: w.reportId } : { type: 'sheet', sheetId: w.sheetId });
          const max = Math.min(w.maxRows, MAX_ROWS_PER_WIDGET);
          return { kind: 'table', name: ds.name, link: ds.link, columns: ds.columns, rows: ds.rows.slice(0, max), totalRows: ds.rows.length, cfRules: ds.cfRules };
        }
        default:
          return { kind: 'none' };
      }
    } catch (e) {
      if (e instanceof DatasetError) return { kind: 'error', error: e.message };
      throw e;
    }
  }

  async all(def: DashboardDefinition): Promise<Record<string, WidgetData>> {
    const out: Record<string, WidgetData> = {};
    for (const w of def.widgets) out[w.id] = await this.widget(w);
    return out;
  }
}
