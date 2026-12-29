import { parseReportDefinition, type AggFn, type Column, type ColumnOptions, type FilterCondition, type FilterItem, type FilterOperator, type ReportDefinition } from '@gridworks/shared';
import { toJson, type Db, type Queryable } from '../db/index.js';
import { uuid5 } from './cfImport.js';
import { loadColumns } from './sheetData.js';

const text = (value: unknown) => typeof value === 'string' ? value.trim() : '';
const idText = (value: unknown) => typeof value === 'string' || typeof value === 'number' ? String(value) : '';
const list = (value: unknown): unknown[] => Array.isArray(value) ? value : [];
const object = (value: unknown): Record<string, unknown> | null =>
  value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;

export type ReportImportFailure =
  | 'missing-name'
  | 'missing-workspace'
  | 'missing-columns'
  | 'missing-source-sheets'
  | 'source-sheet-not-imported'
  | 'column-not-mapped'
  | 'column-type-ambiguous'
  | 'invalid-definition'
  | 'criteria-invalid';

export interface ReportImportGap {
  code: 'criteria-not-captured' | 'criteria-captured' | 'hidden-columns' | 'inferred-source-sheets' | 'inferred-column-aliases';
  message: string;
  count?: number;
}

const FILTER_OPERATOR_MAP = new Map<string, FilterOperator>([
  ['is', 'is'], ['is not', 'isNot'], ['contains', 'contains'], ['does not contain', 'notContains'],
  ['starts with', 'startsWith'], ['is blank', 'isBlank'], ['is not blank', 'isNotBlank'],
  ['greater than', 'greaterThan'], ['less than', 'lessThan'], ['between', 'between'],
  ['before', 'before'], ['after', 'after'], ['today', 'today'], ['in the past', 'past'],
  ['in the future', 'future'], ['last n days', 'lastNDays'], ['next n days', 'nextNDays'],
  ['this week', 'thisWeek'], ['this month', 'thisMonth'], ['is checked', 'isChecked'],
  ['is unchecked', 'isUnchecked'], ['is me', 'isMe'], ['is not me', 'isNotMe'],
]);

const AGGREGATE_MAP = new Map<string, AggFn>([
  ['count', 'count'], ['count of rows', 'count'], ['count filled', 'countFilled'], ['count blank', 'countBlank'],
  ['count distinct', 'countDistinct'], ['sum', 'sum'], ['average', 'avg'], ['avg', 'avg'],
  ['minimum', 'min'], ['min', 'min'], ['maximum', 'max'], ['max', 'max'],
  ['checked', 'checked'], ['unchecked', 'unchecked'],
]);

function capturedDefinition(payload: unknown, columns: ReportDefinition['columns'], allSheets: readonly ImportedReportSheet[]) {
  const capture = object(object(payload)?.ui_capture);
  const raw = object(capture?.definition);
  if (!raw) return { errors: [] as string[], applied: false, definition: {} as Partial<ReportDefinition> };
  const errors: string[] = [];
  const columnByName = new Map(columns.map((column) => [column.name.trim().toLowerCase(), column.id]));
  const resolveColumn = (value: unknown) => columnByName.get(text(value).toLowerCase());
  const definition: Partial<ReportDefinition> = {};
  const sourceIds = list(raw.sourceSheetIds).map(idText).filter(Boolean);
  if (sourceIds.length) {
    const sources = sourceIds.map((id) => allSheets.find((sheet) => sheet.sourceId === id)?.id).filter((id): id is string => !!id);
    if (sources.length !== sourceIds.length) errors.push('One or more captured source sheet IDs were not imported.');
    else definition.sources = sources.map((id) => ({ type: 'sheet' as const, id }));
  }
  const filter = object(raw.filter);
  if (filter) {
    const conditions = list(filter.conditions).map(object).filter((c): c is Record<string, unknown> => !!c).flatMap((condition) => {
      const columnId = resolveColumn(condition.column);
      const operator = FILTER_OPERATOR_MAP.get(text(condition.operator).toLowerCase());
      const rawValue = text(condition.value);
      if (/selected$/i.test(rawValue)) {
        errors.push(`Captured value for "${text(condition.column)}" was not expanded (${rawValue}).`);
        return [];
      }
      if (!columnId || !operator) {
        errors.push(`Invalid captured filter condition for "${text(condition.column)}" / "${text(condition.operator)}".`);
        return [];
      }
      const item: FilterCondition = { columnId, operator };
      if (typeof condition.value === 'string' || typeof condition.value === 'number') item.value = condition.value;
      if (typeof condition.value2 === 'string' || typeof condition.value2 === 'number') item.value2 = condition.value2;
      return [item];
    });
    const items: FilterItem[] = [];
    const byMembership = new Map<string, FilterCondition[]>();
    for (const condition of conditions) {
      if (condition.operator === 'is') {
        const group = byMembership.get(condition.columnId) ?? [];
        group.push(condition);
        byMembership.set(condition.columnId, group);
      } else items.push(condition);
    }
    for (const group of byMembership.values()) items.push(group.length > 1 ? { match: 'any', conditions: group } : group[0]);
    definition.filter = { match: text(filter.match).toLowerCase() === 'any' ? 'any' : 'all', conditions: items, showParents: false };
  }
  for (const key of ['sort', 'group'] as const) {
    const values = list(raw[key]).map(object).filter((item): item is Record<string, unknown> => !!item);
    if (values.length) {
      definition[key] = values.flatMap((item) => {
        const columnId = resolveColumn(item.column);
        if (!columnId) {
          errors.push(`Captured ${key} column "${text(item.column)}" was not found.`);
          return [];
        }
        return [{ columnId, direction: text(item.direction).toLowerCase() === 'desc' ? 'desc' as const : 'asc' as const }];
      });
    }
  }
  const summaries = object(raw.summaries);
  if (summaries) {
    definition.summaries = {};
    for (const [column, aggregate] of Object.entries(summaries)) {
      const columnId = resolveColumn(column);
      const fn = AGGREGATE_MAP.get(text(aggregate).toLowerCase());
      if (!columnId || !fn) {
        errors.push(`Invalid captured summary "${column}" / "${text(aggregate)}".`);
        continue;
      }
      definition.summaries[columnId] = fn;
    }
  }
  return { errors, applied: true, definition };
}

export interface ImportedReportSheet {
  sourceId: string;
  id: string;
  workspaceId: string;
  name: string;
  columns: Column[];
}

export interface ConvertedReport {
  name: string;
  sourceName: string;
  definition: ReportDefinition;
  sourceSheetIds: string[];
  expectedRowCount: number | null;
  gaps: ReportImportGap[];
}

export interface ReportConversionResult {
  report?: ConvertedReport;
  failures: { code: ReportImportFailure; message: string }[];
}

function smartsheetType(raw: unknown): Column['type'] | null {
  switch (text(raw).toUpperCase()) {
    case 'DATE':
    case 'DATETIME':
    case 'ABSTRACT_DATETIME': return 'date';
    case 'CHECKBOX': return 'checkbox';
    case 'CONTACT_LIST':
    case 'MULTI_CONTACT_LIST': return 'contact';
    case 'PICKLIST':
    case 'MULTI_PICKLIST': return 'dropdown';
    case 'TEXT_NUMBER': return 'text';
    case 'DURATION':
    case 'PREDECESSOR':
    default: return raw === undefined || raw === null ? 'text' : 'text';
  }
}

function choicesFor(type: Column['type'], cells: Record<string, unknown>[]): ColumnOptions {
  if (type !== 'dropdown') return {};
  const values = [...new Set(cells.map((c) => c.value).filter((v): v is string => typeof v === 'string' && !!v.trim()))].sort();
  return values.length ? { choices: values } : {};
}

export function convertSmartsheetReport(payload: unknown, sheets: readonly ImportedReportSheet[]): ReportConversionResult {
  const source = object(payload);
  if (!source) return { failures: [{ code: 'invalid-definition', message: 'Report payload must be an object.' }] };
  const name = text(source.name);
  if (!name) return { failures: [{ code: 'missing-name', message: 'The source report has no name.' }] };
  const rawColumns = list(source.columns).map(object).filter((c): c is Record<string, unknown> => !!c);
  if (!rawColumns.length) return { failures: [{ code: 'missing-columns', message: 'The source report has no columns.' }] };
  const rows = list(source.rows).map(object).filter((r): r is Record<string, unknown> => !!r);
  const sourceIds = [...new Set(rows.map((r) => idText(r.sheetId)).filter(Boolean))];
  if (!sourceIds.length) return { failures: [{ code: 'missing-source-sheets', message: 'No source sheet ids could be inferred from report rows.' }] };

  const bySourceId = new Map(sheets.map((s) => [s.sourceId, s]));
  const missing = sourceIds.filter((id) => !bySourceId.has(id));
  if (missing.length) return {
    failures: missing.map((id) => ({ code: 'source-sheet-not-imported', message: `Source sheet ${id} is unavailable in GridWorks.` })),
  };
  const sourceSheets = sourceIds.map((id) => bySourceId.get(id)!);
  if (new Set(sourceSheets.map((s) => s.workspaceId)).size > 1) {
    // The report can still read sheets across workspaces; it only needs a destination workspace from the artifact.
  }

  const reportColumns = [];
  const failures: ReportConversionResult['failures'] = [];
  for (const [index, rawColumn] of rawColumns.entries()) {
    const virtualId = idText(rawColumn.virtualId);
    const title = text(rawColumn.title) || `Column ${index + 1}`;
    const mappedNames = new Map<string, { sourceColumn: Column; sheets: number }>();
    for (const row of rows) {
      const sourceId = idText(row.sheetId);
      const sheet = bySourceId.get(sourceId);
      if (!sheet) continue;
      for (const rawCell of list(row.cells).map(object).filter((c): c is Record<string, unknown> => !!c)) {
        if (idText(rawCell.virtualColumnId) !== virtualId) continue;
        const sourceColumnId = uuid5(`column:${sourceId}:${idText(rawCell.columnId)}`);
        const column = sheet.columns.find((c) => c.id === sourceColumnId) ?? sheet.columns.find((c) => c.name === title);
        if (!column) {
          failures.push({ code: 'column-not-mapped', message: `Report column "${title}" does not map to a source column on sheet ${sourceId}.` });
          continue;
        }
        const existing = mappedNames.get(column.name);
        mappedNames.set(column.name, { sourceColumn: column, sheets: (existing?.sheets ?? 0) + 1 });
      }
    }
    const mapped = [...mappedNames.values()];
    if (!mapped.length) {
      failures.push({ code: 'column-not-mapped', message: `Report column "${title}" could not be mapped to any source column.` });
      continue;
    }
    const types = new Set(mapped.map((m) => m.sourceColumn.type));
    if (types.size > 1) {
      failures.push({ code: 'column-type-ambiguous', message: `Report column "${title}" maps to multiple GridWorks column types.` });
      continue;
    }
    const [primary, ...aliases] = mapped.sort((a, b) => b.sheets - a.sheets || a.sourceColumn.name.localeCompare(b.sourceColumn.name));
    const columnType = smartsheetType(rawColumn.type) ?? primary.sourceColumn.type;
    const mappedType = primary.sourceColumn.type;
    const sourceChoices = mapped.flatMap((item) => item.sourceColumn.options.choices ?? []);
    const observedCells = rows.flatMap((row) => list(row.cells).map(object).filter((c): c is Record<string, unknown> =>
      !!c && idText(c.virtualColumnId) === virtualId));
    reportColumns.push({
      id: `column-${index}`,
      name: title,
      type: mappedType === columnType ? mappedType : primary.sourceColumn.type,
      options: mappedType === 'dropdown'
        ? { choices: [...new Set([...sourceChoices, ...(choicesFor('dropdown', observedCells).choices ?? [])])] }
        : primary.sourceColumn.options,
      source: 'column' as const,
      aliases: [...new Set([primary.sourceColumn.name, ...aliases.map((a) => a.sourceColumn.name)])].filter((n) => n !== title),
      ...(typeof rawColumn.width === 'number' ? { width: rawColumn.width } : {}),
    });
  }
  if (failures.length || reportColumns.length !== rawColumns.length) return { failures };

  const definition: ReportDefinition = {
    sources: sourceSheets.map((s) => ({ type: 'sheet', id: s.id })),
    columns: reportColumns,
    filter: null,
    sort: [],
    group: [],
    summaries: {},
    cfRules: [],
  };
  const captured = capturedDefinition(payload, reportColumns, sheets);
  if (captured.errors.length) {
    return { failures: captured.errors.map((message) => ({ code: 'criteria-invalid' as const, message })) };
  }
  if (captured.applied) Object.assign(definition, captured.definition);
  const parsed = parseReportDefinition(definition);
  if (!parsed.ok) return { failures: [{ code: 'invalid-definition', message: parsed.error }] };
  const gaps: ReportImportGap[] = [
    ...(captured.applied ? [{
      code: 'criteria-captured' as const,
      message: 'Filter, sort, group, or summary criteria were supplied by the authenticated UI capture.',
    }] : [{
      code: 'criteria-not-captured' as const,
      message: 'The API export contains report results but not the filter/query criteria. Review and add the source filters before relying on this report.',
    }]),
    {
      code: 'inferred-source-sheets',
      message: 'Source sheets were inferred from rows present in the exported result.',
      count: sourceSheets.length,
    },
  ];
  const hidden = rawColumns.filter((c) => c.hidden === true).length;
  if (hidden) gaps.push({ code: 'hidden-columns', message: 'Hidden report columns are included because GridWorks reports do not yet store hidden report-column state.', count: hidden });
  if (reportColumns.some((c) => c.aliases.length)) {
    gaps.push({ code: 'inferred-column-aliases', message: 'One or more columns were matched to differently named source-sheet columns.', count: reportColumns.filter((c) => c.aliases.length).length });
  }
  return {
    report: {
      name: `[IMPORT REVIEW] ${name}`,
      sourceName: name,
      definition: parsed.value,
      sourceSheetIds: sourceSheets.map((s) => s.id),
      expectedRowCount: typeof source.totalRowCount === 'number' ? source.totalRowCount : null,
      gaps,
    },
    failures: [],
  };
}

interface ArtifactRow {
  id: string;
  workspace_id: string | null;
  source_id: string;
  name: string;
  payload: unknown;
}

export interface ReportImportSummary {
  artifacts: number;
  converted: number;
  inserted: number;
  skipped: number;
  failures: Partial<Record<ReportImportFailure, number>>;
  reports: {
    sourceId: string;
    name: string;
    status: 'converted' | 'failed' | 'skipped';
    expectedRowCount: number | null;
    gaps: ReportImportGap[];
    failures: { code: ReportImportFailure; message: string }[];
  }[];
}

async function importedSheets(db: Queryable, sourceIds: string[]): Promise<ImportedReportSheet[]> {
  const out: ImportedReportSheet[] = [];
  for (const sourceId of sourceIds) {
    const id = uuid5(`sheet:${sourceId}`);
    const [sheet] = await db.query<{ id: string; workspace_id: string; name: string }>(
      'SELECT id, workspace_id, name FROM sheets WHERE id = $1 AND deleted_at IS NULL',
      [id],
    );
    if (!sheet) continue;
    const columns = await loadColumns(db, sheet.id);
    out.push({ sourceId, id: sheet.id, workspaceId: sheet.workspace_id, name: sheet.name, columns });
  }
  return out;
}

export async function importReports(db: Db, options: { dryRun?: boolean; artifactId?: string } = {}): Promise<ReportImportSummary> {
  const [table] = await db.query<{ exists: boolean }>("SELECT to_regclass('import_artifacts') IS NOT NULL AS exists");
  const summary: ReportImportSummary = { artifacts: 0, converted: 0, inserted: 0, skipped: 0, failures: {}, reports: [] };
  if (!table.exists) return summary;
  const artifacts = await db.query<ArtifactRow>(
    `SELECT id, workspace_id, source_id, name, payload FROM import_artifacts
      WHERE kind = 'report' ${options.artifactId ? 'AND id = $1' : ''} ORDER BY id`,
    options.artifactId ? [options.artifactId] : [],
  );
  summary.artifacts = artifacts.length;
  const sourceIds = [...new Set(artifacts.flatMap((artifact) => list(object(artifact.payload)?.rows).map(object)
    .map((row) => idText(row?.sheetId)).filter(Boolean)))];
  const sheets = await importedSheets(db, sourceIds);
  for (const artifact of artifacts) {
    const result = convertSmartsheetReport(artifact.payload, sheets);
    for (const failure of result.failures) summary.failures[failure.code] = (summary.failures[failure.code] ?? 0) + 1;
    if (!result.report || !artifact.workspace_id) {
      if (!artifact.workspace_id) {
        const failure = { code: 'missing-workspace' as const, message: 'The report artifact is not associated with a GridWorks workspace.' };
        result.failures.push(failure);
        summary.failures[failure.code] = (summary.failures[failure.code] ?? 0) + 1;
      }
      summary.skipped++;
      summary.reports.push({
        sourceId: artifact.source_id,
        name: artifact.name,
        status: 'failed',
        expectedRowCount: null,
        gaps: [],
        failures: result.failures,
      });
      continue;
    }
    summary.converted++;
    if (!options.dryRun) {
      const reportId = uuid5(`report:${artifact.source_id}`);
      const [workspace] = await db.query<{ created_by: string }>('SELECT created_by FROM workspaces WHERE id = $1', [artifact.workspace_id]);
      const owner = workspace?.created_by;
      if (!owner) {
        const failure = { code: 'missing-workspace' as const, message: 'The report destination workspace no longer exists.' };
        summary.failures[failure.code] = (summary.failures[failure.code] ?? 0) + 1;
        summary.skipped++;
        summary.reports.push({ sourceId: artifact.source_id, name: artifact.name, status: 'failed', expectedRowCount: result.report.expectedRowCount, gaps: result.report.gaps, failures: [failure] });
        continue;
      }
      const inserted = await db.query<{ id: string }>(
        `INSERT INTO reports (id, workspace_id, name, owner_email, definition, created_at, updated_at)
         VALUES ($1,$2,$3,$4,$5::jsonb,CURRENT_TIMESTAMP,CURRENT_TIMESTAMP)
         ON CONFLICT (id) DO UPDATE SET workspace_id = EXCLUDED.workspace_id, name = EXCLUDED.name,
           owner_email = EXCLUDED.owner_email, definition = EXCLUDED.definition, updated_at = CURRENT_TIMESTAMP
         RETURNING id`,
        [reportId, artifact.workspace_id, result.report.name, owner, toJson(result.report.definition)],
      );
      if (inserted.length) {
        await db.query(
          `INSERT INTO asset_shares (id, asset_type, asset_id, email, role, user_type, invited_by, created_at)
           VALUES ($1,'report',$2,$3,'owner','internal',$3,CURRENT_TIMESTAMP)
           ON CONFLICT (id) DO NOTHING`,
          [uuid5(`report-share:${artifact.source_id}:${owner}`), reportId, owner],
        );
        summary.inserted++;
      }
    }
    summary.reports.push({
      sourceId: artifact.source_id,
      name: result.report.sourceName,
      status: 'converted',
      expectedRowCount: result.report.expectedRowCount,
      gaps: result.report.gaps,
      failures: [],
    });
  }
  return summary;
}
