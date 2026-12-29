import { normName, parseReportDefinition, suggestReportColumns, type AggFn, type Column, type ColumnOptions, type FilterCondition, type FilterItem, type FilterOperator, type ReportDefinition } from '@gridworks/shared';
import { toJson, type Db, type Queryable } from '../db/index.js';
import { uuid5 } from './cfImport.js';
import { convertApiDefinition, type ApiColumnResolver } from './reportDefinitionApi.js';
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
  code: 'criteria-not-captured' | 'criteria-captured' | 'hidden-columns' | 'inferred-source-sheets' | 'inferred-column-aliases'
    | 'columns-not-on-sources' | 'added-criteria-columns';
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

type ReportColumns = ReportDefinition['columns'];

/** Criteria can name columns the report does not display; those are appended to `columns`. */
function columnResolver(columns: ReportColumns, sourceSheets: readonly ImportedReportSheet[]) {
  const available = suggestReportColumns(sourceSheets);
  return (value: unknown) => {
    const name = normName(text(value));
    const shown = columns.find((c) => normName(c.name) === name)
      ?? columns.find((c) => c.aliases.some((alias) => normName(alias) === name));
    if (shown) return shown.id;
    const found = available.find((c) => normName(c.name) === name);
    if (!found) return undefined;
    const id = `column-${columns.length}`;
    columns.push({ id, name: found.name, type: found.type, options: found.options, source: 'column', aliases: [] });
    return id;
  };
}

/** Resolves the API's column references (by title, primary flag or system type) to report columns. */
function apiColumnResolver(columns: ReportColumns, sourceSheets: readonly ImportedReportSheet[]): ApiColumnResolver {
  const resolveName = columnResolver(columns, sourceSheets);
  const sheetColumns = sourceSheets.flatMap((sheet) => sheet.columns);
  const systemTypes: Record<string, Column['type']> = {
    CREATED_BY: 'createdBy', CREATED_DATE: 'createdAt', MODIFIED_BY: 'modifiedBy', MODIFIED_DATE: 'modifiedAt', AUTO_NUMBER: 'autoNumber',
  };
  return (ref) => {
    if (ref.sheetNameColumn) {
      let shown = columns.find((c) => c.source === 'sheet');
      if (!shown) columns.push(shown = { id: `column-${columns.length}`, name: 'Sheet Name', type: 'text', options: {}, source: 'sheet', aliases: [] });
      return shown;
    }
    let names: string[] = ref.title ? [ref.title] : [];
    if (ref.primary) names = sheetColumns.filter((c) => c.isPrimary).map((c) => c.name);
    else if (!names.length && ref.systemColumnType) names = sheetColumns.filter((c) => c.type === systemTypes[ref.systemColumnType!]).map((c) => c.name);
    const normalized = new Set(names.map(normName));
    const shown = columns.find((c) => [c.name, ...c.aliases].some((n) => normalized.has(normName(n))));
    const id = shown?.id ?? (names.length ? resolveName(names[0]) : undefined);
    return columns.find((c) => c.id === id);
  };
}

function capturedDefinition(payload: unknown, columns: ReportColumns, sourceSheets: readonly ImportedReportSheet[], allSheets: readonly ImportedReportSheet[]) {
  const capture = object(object(payload)?.ui_capture);
  const raw = object(capture?.definition);
  if (!raw) return { errors: [] as string[], applied: false, definition: {} as Partial<ReportDefinition> };
  const errors: string[] = [];
  const resolveColumn = columnResolver(columns, sourceSheets);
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
      const operator = FILTER_OPERATOR_MAP.get(text(condition.operator).toLowerCase());
      const rawValue = text(condition.value);
      const columnId = resolveColumn(condition.column);
      if (/selected$/i.test(rawValue)) {
        errors.push(`Captured value for "${text(condition.column)}" was not expanded (${rawValue}).`);
        return [];
      }
      if (!columnId || !operator) {
        errors.push(`Invalid captured filter condition for "${text(condition.column)}" / "${text(condition.operator)}".`);
        return [];
      }
      const item: FilterCondition = { columnId, operator };
      // "Blank" in Smartsheet's value picker means empty, unless the column really has that choice.
      const choices = columns.find((c) => c.id === columnId)?.options.choices ?? [];
      if ((operator === 'is' || operator === 'isNot') && /^blank$/i.test(rawValue) && !choices.some((c) => /^blank$/i.test(c))) {
        item.operator = operator === 'is' ? 'isBlank' : 'isNotBlank';
        return [item];
      }
      if (typeof condition.value === 'string' || typeof condition.value === 'number') item.value = condition.value;
      if (typeof condition.value2 === 'string' || typeof condition.value2 === 'number') item.value2 = condition.value2;
      return [item];
    });
    const items: FilterItem[] = [];
    const byMembership = new Map<string, FilterCondition[]>();
    for (const condition of conditions) {
      if (condition.operator === 'is' || condition.operator === 'isBlank') {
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
  const rowSheetIds = [...new Set(rows.map((r) => idText(r.sheetId)).filter(Boolean))];
  const api = object(source.api_definition);
  const scope = list(api?.scope).map(object).filter((s): s is Record<string, unknown> => !!s);
  const scopeSheetIds = scope.filter((s) => s.assetType === 'sheet').map((s) => idText(s.assetId));
  const scopeWorkspaceIds = scope.filter((s) => s.assetType === 'workspace').map((s) => uuid5(`workspace:${idText(s.assetId)}`));
  if (!scope.length && !rowSheetIds.length) return { failures: [{ code: 'missing-source-sheets', message: 'No source sheet ids could be inferred from report rows.' }] };

  const bySourceId = new Map(sheets.map((s) => [s.sourceId, s]));
  const missing = [
    ...[...new Set([...scopeSheetIds, ...rowSheetIds])].filter((id) => !bySourceId.has(id)).map((id) => `sheet ${id}`),
    ...scopeWorkspaceIds.filter((id) => !sheets.some((s) => s.workspaceId === id)).map((id) => `workspace ${id}`),
  ];
  if (missing.length) return {
    failures: missing.map((id) => ({ code: 'source-sheet-not-imported', message: `Source ${id} is unavailable in GridWorks.` })),
  };
  // The API scope is authoritative; without it, sources are the sheets that contributed rows.
  const sourceSheets = scope.length
    ? [...new Set([...scopeSheetIds.map((id) => bySourceId.get(id)!), ...sheets.filter((s) => scopeWorkspaceIds.includes(s.workspaceId))])]
    : rowSheetIds.map((id) => bySourceId.get(id)!);

  const reportColumns: ReportDefinition['columns'] = [];
  let absentColumns = 0;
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
          // Smartsheet omits columnId when this sheet has no such column.
          if (rawCell.columnId === undefined) continue;
          failures.push({ code: 'column-not-mapped', message: `Report column "${title}" does not map to a source column on sheet ${sourceId}.` });
          continue;
        }
        const existing = mappedNames.get(column.name);
        mappedNames.set(column.name, { sourceColumn: column, sheets: (existing?.sheets ?? 0) + 1 });
      }
    }
    const mapped = [...mappedNames.values()];
    // A report with no result rows has no cells to map from, so match its columns by name.
    if (!mapped.length && scope.length && !rows.length) {
      for (const sheet of sourceSheets) {
        const column = sheet.columns.find((c) => (rawColumn.primary === true ? c.isPrimary : normName(c.name) === normName(title)));
        if (column) mapped.push({ sourceColumn: column, sheets: 1 });
      }
    }
    if (!mapped.length) {
      const cells = rows.flatMap((row) => list(row.cells).map(object)).filter((c) => idText(c?.virtualColumnId) === virtualId);
      if (cells.length ? cells.every((c) => c?.columnId === undefined) : scope.length && !rows.length) {
        absentColumns++;
        reportColumns.push({
          id: `column-${index}`,
          name: title,
          type: smartsheetType(rawColumn.type) ?? 'text',
          options: {},
          source: 'column',
          aliases: [],
          ...(typeof rawColumn.width === 'number' ? { width: rawColumn.width } : {}),
        });
        continue;
      }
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
    sources: scope.length
      ? [...scopeSheetIds.map((id) => ({ type: 'sheet' as const, id: bySourceId.get(id)!.id })), ...scopeWorkspaceIds.map((id) => ({ type: 'workspace' as const, id }))]
      : sourceSheets.map((s) => ({ type: 'sheet' as const, id: s.id })),
    columns: reportColumns,
    filter: null,
    sort: [],
    group: [],
    summaries: {},
    cfRules: [],
  };
  // The API definition is exact; the UI capture is only a fallback.
  const fromApi = object(api?.definition);
  const captured = fromApi
    ? { ...convertApiDefinition(fromApi, apiColumnResolver(reportColumns, sourceSheets)), applied: true }
    : capturedDefinition(payload, reportColumns, sourceSheets, sheets);
  if (captured.errors.length) {
    return { failures: captured.errors.map((message) => ({ code: 'criteria-invalid' as const, message })) };
  }
  if (captured.applied) Object.assign(definition, captured.definition);
  const parsed = parseReportDefinition(definition);
  if (!parsed.ok) return { failures: [{ code: 'invalid-definition', message: parsed.error }] };
  const gaps: ReportImportGap[] = [
    ...(captured.applied ? [{
      code: 'criteria-captured' as const,
      message: `Filter, sort, group, or summary criteria were supplied by the ${fromApi ? 'Smartsheet report definition' : 'authenticated UI capture'}.`,
    }] : [{
      code: 'criteria-not-captured' as const,
      message: 'The API export contains report results but not the filter/query criteria. Review and add the source filters before relying on this report.',
    }]),
    ...(scope.length ? [] : [{
      code: 'inferred-source-sheets' as const,
      message: 'Source sheets were inferred from rows present in the exported result.',
      count: sourceSheets.length,
    }]),
  ];
  if (absentColumns) gaps.push({ code: 'columns-not-on-sources', message: 'No source sheet has these report columns, so they are empty.', count: absentColumns });
  const added = reportColumns.length - rawColumns.length;
  if (added) gaps.push({ code: 'added-criteria-columns', message: 'Columns used only by the captured criteria were added as visible report columns.', count: added });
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

async function importedSheets(db: Queryable, sourceIds: string[], workspaceSourceIds: string[]): Promise<ImportedReportSheet[]> {
  const out: ImportedReportSheet[] = [];
  // Sheets reached only through a workspace scope have no known Smartsheet id.
  for (const workspaceSourceId of workspaceSourceIds) {
    const found = await db.query<{ id: string; workspace_id: string; name: string }>(
      'SELECT id, workspace_id, name FROM sheets WHERE workspace_id = $1 AND deleted_at IS NULL ORDER BY name, id',
      [uuid5(`workspace:${workspaceSourceId}`)],
    );
    for (const sheet of found) {
      const sourceId = sourceIds.find((s) => uuid5(`sheet:${s}`) === sheet.id) ?? '';
      if (!sourceId) out.push({ sourceId, id: sheet.id, workspaceId: sheet.workspace_id, name: sheet.name, columns: await loadColumns(db, sheet.id) });
    }
  }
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
  const scopes = artifacts.flatMap((artifact) => list(object(object(artifact.payload)?.api_definition)?.scope).map(object));
  const scopeIds = (type: string) => scopes.filter((s) => s?.assetType === type).map((s) => idText(s?.assetId));
  const sourceIds = [...new Set([...artifacts.flatMap((artifact) => list(object(artifact.payload)?.rows).map(object)
    .map((row) => idText(row?.sheetId))), ...scopeIds('sheet')].filter(Boolean))];
  const sheets = await importedSheets(db, sourceIds, [...new Set(scopeIds('workspace'))]);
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
