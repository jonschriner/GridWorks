import { GRID_COLS, layoutWidgets, parseDashboardDefinition, type DashboardDefinition, type Widget } from '@gridworks/shared';
import { toJson, type Db } from '../db/index.js';
import { uuid5 } from './cfImport.js';

const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const idText = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];

export type DashboardImportFailure = 'missing-name' | 'missing-workspace' | 'invalid-definition';
export type DashboardWidgetGap =
  | 'source-not-imported'
  | 'chart-rendered-as-report'
  | 'image-not-exported'
  | 'unsupported-widget'
  | 'missing-widget-source'
  | 'empty-rich-text';

export interface DashboardImportGap {
  index: number;
  widgetId: string;
  sourceType: string;
  code: DashboardWidgetGap;
  message: string;
}

export interface ConvertedDashboard {
  name: string;
  sourceName: string;
  definition: DashboardDefinition;
  gaps: DashboardImportGap[];
}

export interface DashboardConversionResult {
  dashboard?: ConvertedDashboard;
  failures: { code: DashboardImportFailure; message: string }[];
}

function plainText(html: string): string {
  return html
    .replace(/<br\s*\/?>/gi, '\n')
    .replace(/<\/p\s*>/gi, '\n')
    .replace(/<[^>]+>/g, '')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&amp;/gi, '&')
    .replace(/&lt;/gi, '<')
    .replace(/&gt;/gi, '>')
    .replace(/&#39;|&apos;/gi, "'")
    .replace(/&quot;/gi, '"')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

function rectangle(raw: Record<string, unknown>, columnCount: number) {
  const scale = Math.max(1, GRID_COLS / Math.max(1, columnCount));
  const x = Math.max(0, Math.round(Number(raw.xPosition) * scale) || 0);
  const width = Math.max(1, Math.round(Number(raw.width) * scale) || 1);
  return {
    x: Math.min(GRID_COLS - 1, x),
    y: Math.max(0, Math.round(Number(raw.yPosition)) || 0),
    w: Math.max(1, Math.min(GRID_COLS - x, width)),
    h: Math.max(1, Math.round(Number(raw.height)) || 1),
  };
}

export function convertSmartsheetDashboard(
  payload: unknown,
  available: { sheets: ReadonlySet<string>; reports: ReadonlySet<string> },
): DashboardConversionResult {
  const source = object(payload);
  if (!source) return { failures: [{ code: 'invalid-definition', message: 'Dashboard payload must be an object.' }] };
  const name = text(source.name);
  if (!name) return { failures: [{ code: 'missing-name', message: 'The source dashboard has no name.' }] };
  const columnCount = Math.max(1, Number(source.columnCount) || 6);
  const widgets: Widget[] = [];
  const gaps: DashboardImportGap[] = [];
  const gap = (index: number, raw: Record<string, unknown>, code: DashboardWidgetGap, message: string) =>
    gaps.push({ index, widgetId: idText(raw.id), sourceType: text(raw.type), code, message });

  for (const [index, rawValue] of list(source.widgets).entries()) {
    const raw = object(rawValue);
    if (!raw) continue;
    const sourceType = text(raw.type);
    const contents = object(raw.contents);
    const base = { id: `widget-${index}`, title: text(raw.title), ...rectangle(raw, columnCount) };

    if (sourceType === 'TITLE') {
      const richText = text(contents?.htmlContent);
      const value = plainText(richText);
      if (!value) {
        gap(index, raw, 'empty-rich-text', 'The title widget has no readable rich text.');
        continue;
      }
      widgets.push({ ...base, type: 'text', text: value });
      continue;
    }

    if (sourceType === 'GRIDGANTT' || sourceType === 'CHART') {
      const reportId = idText(contents?.reportId ?? object(contents?.hyperlink)?.reportId);
      const sheetId = idText(object(contents?.hyperlink)?.sheetId);
      if (reportId) {
        const destination = uuid5(`report:${reportId}`);
        if (!available.reports.has(destination)) {
          gap(index, raw, 'source-not-imported', `The referenced Smartsheet report ${reportId} is not imported.`);
          continue;
        }
        widgets.push({ ...base, type: 'report', reportId: destination, maxRows: 25 });
        if (sourceType === 'CHART') gap(index, raw, 'chart-rendered-as-report', 'The chart was converted to its live source-report table because the API export does not identify chart column IDs.');
        continue;
      }
      if (sheetId) {
        const destination = uuid5(`sheet:${sheetId}`);
        if (!available.sheets.has(destination)) {
          gap(index, raw, 'source-not-imported', `The referenced Smartsheet sheet ${sheetId} is not imported.`);
          continue;
        }
        widgets.push({ ...base, type: 'sheet', sheetId: destination, maxRows: 25 });
        continue;
      }
      gap(index, raw, 'missing-widget-source', 'The source report or sheet could not be identified.');
      continue;
    }

    if (sourceType === 'SHEETSUMMARY') {
      const sheetId = idText(contents?.sheetId);
      if (!sheetId) {
        gap(index, raw, 'missing-widget-source', 'The summary widget has no source sheet.');
        continue;
      }
      const destination = uuid5(`sheet:${sheetId}`);
      if (!available.sheets.has(destination)) {
        gap(index, raw, 'source-not-imported', `The referenced Smartsheet sheet ${sheetId} is not imported.`);
        continue;
      }
      widgets.push({ ...base, type: 'sheet', sheetId: destination, maxRows: 10 });
      continue;
    }

    if (sourceType === 'IMAGE') {
      const src = text(contents?.url ?? contents?.imageUrl ?? contents?.src);
      if (!src) {
        gap(index, raw, 'image-not-exported', 'The dashboard export identifies a private image but does not include a downloadable URL.');
        continue;
      }
      widgets.push({ ...base, type: 'image', src, alt: text(contents?.fileName) || base.title });
      continue;
    }

    gap(index, raw, 'unsupported-widget', `Smartsheet widget type ${sourceType || '(missing)'} is not supported by the importer.`);
  }

  if (!widgets.length) return {
    failures: [{ code: 'invalid-definition', message: 'No dashboard widgets could be converted.' }],
  };
  const definition = { widgets: layoutWidgets(widgets) };
  const parsed = parseDashboardDefinition(definition);
  if (!parsed.ok) return { failures: [{ code: 'invalid-definition', message: parsed.error }] };
  return { dashboard: { name: `[IMPORT REVIEW] ${name}`, sourceName: name, definition: parsed.value, gaps }, failures: [] };
}

interface ArtifactRow { id: string; workspace_id: string | null; source_id: string; name: string; payload: unknown }

export interface DashboardImportSummary {
  artifacts: number;
  converted: number;
  inserted: number;
  skipped: number;
  widgetsConverted: number;
  widgetsSkipped: number;
  failures: Partial<Record<DashboardImportFailure, number>>;
  dashboards: {
    sourceId: string;
    name: string;
    status: 'converted' | 'failed';
    widgets: number;
    gaps: DashboardImportGap[];
    failures: { code: DashboardImportFailure; message: string }[];
  }[];
}

export async function importDashboards(db: Db, options: { dryRun?: boolean; artifactId?: string } = {}): Promise<DashboardImportSummary> {
  const [table] = await db.query<{ exists: boolean }>("SELECT to_regclass('import_artifacts') IS NOT NULL AS exists");
  const summary: DashboardImportSummary = { artifacts: 0, converted: 0, inserted: 0, skipped: 0, widgetsConverted: 0, widgetsSkipped: 0, failures: {}, dashboards: [] };
  if (!table.exists) return summary;
  const artifacts = await db.query<ArtifactRow>(
    `SELECT id, workspace_id, source_id, name, payload FROM import_artifacts
      WHERE kind = 'dashboard' ${options.artifactId ? 'AND id = $1' : ''} ORDER BY id`,
    options.artifactId ? [options.artifactId] : [],
  );
  const sheets = new Set((await db.query<{ id: string }>('SELECT id FROM sheets WHERE deleted_at IS NULL')).map((s) => s.id));
  const reports = new Set((await db.query<{ id: string }>('SELECT id FROM reports WHERE deleted_at IS NULL')).map((r) => r.id));
  summary.artifacts = artifacts.length;
  for (const artifact of artifacts) {
    const sourceWidgetCount = list(object(artifact.payload)?.widgets).length;
    const result = convertSmartsheetDashboard(artifact.payload, { sheets, reports });
    for (const failure of result.failures) summary.failures[failure.code] = (summary.failures[failure.code] ?? 0) + 1;
    if (!result.dashboard || !artifact.workspace_id) {
      const failures = [...result.failures];
      if (!artifact.workspace_id) failures.push({ code: 'missing-workspace', message: 'The dashboard artifact is not associated with a GridWorks workspace.' });
      for (const failure of failures) summary.failures[failure.code] = (summary.failures[failure.code] ?? 0) + 1;
      summary.skipped++;
      summary.dashboards.push({ sourceId: artifact.source_id, name: artifact.name, status: 'failed', widgets: 0, gaps: result.dashboard?.gaps ?? [], failures });
      continue;
    }
    summary.converted++;
    summary.widgetsConverted += result.dashboard.definition.widgets.length;
    summary.widgetsSkipped += Math.max(0, sourceWidgetCount - result.dashboard.definition.widgets.length);
    if (!options.dryRun) {
      const dashboardId = uuid5(`dashboard:${artifact.source_id}`);
      const [workspace] = await db.query<{ created_by: string }>('SELECT created_by FROM workspaces WHERE id = $1', [artifact.workspace_id]);
      const owner = workspace?.created_by;
      if (!owner) {
        const failure = { code: 'missing-workspace' as const, message: 'The dashboard destination workspace no longer exists.' };
        summary.failures[failure.code] = (summary.failures[failure.code] ?? 0) + 1;
        summary.skipped++;
        summary.dashboards.push({ sourceId: artifact.source_id, name: artifact.name, status: 'failed', widgets: result.dashboard.definition.widgets.length, gaps: result.dashboard.gaps, failures: [failure] });
        continue;
      }
      const inserted = await db.query(
        `INSERT INTO dashboards (id, workspace_id, name, owner_email, definition, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
         ON CONFLICT (id) DO UPDATE SET workspace_id=EXCLUDED.workspace_id, name=EXCLUDED.name,
           owner_email=EXCLUDED.owner_email, definition=EXCLUDED.definition, updated_at=CURRENT_TIMESTAMP
         RETURNING id`,
        [dashboardId, artifact.workspace_id, result.dashboard.name, owner, toJson(result.dashboard.definition)],
      );
      if (inserted.length) {
        await db.query(
          `INSERT INTO asset_shares (id, asset_type, asset_id, email, role, user_type, invited_by, created_at)
           VALUES ($1,'dashboard',$2,$3,'owner','internal',$3,CURRENT_TIMESTAMP)
           ON CONFLICT (id) DO NOTHING`,
          [uuid5(`dashboard-share:${artifact.source_id}:${owner}`), dashboardId, owner],
        );
        summary.inserted++;
      }
    }
    summary.dashboards.push({ sourceId: artifact.source_id, name: result.dashboard.sourceName, status: 'converted', widgets: result.dashboard.definition.widgets.length, gaps: result.dashboard.gaps, failures: [] });
  }
  return summary;
}
