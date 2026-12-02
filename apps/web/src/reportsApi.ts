import type { CellRaw, ColumnOptions, ColumnType, DashboardDefinition, ReportDefinition, ReportResult, ReportRow, Role, WidgetData } from '@gridworks/shared';
import { ApiError, authHeaders, request } from './api';
import { localToday } from './formatting/cellStyles';

export interface AssetSummary {
  id: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  ownerEmail: string;
  role: Role;
  updatedAt: string;
}

export interface Asset<D> {
  id: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  ownerEmail: string;
  role: Role;
  definition: D;
  createdAt: string;
  updatedAt: string;
}

export interface SourceSheet {
  id: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  columns: { id: string; name: string; type: ColumnType; options: ColumnOptions }[];
}

const today = () => `today=${localToday()}`;

export const reportsApi = {
  reports: () => request<AssetSummary[]>('GET', '/api/reports'),
  report: (id: string) => request<Asset<ReportDefinition>>('GET', `/api/reports/${id}`),
  createReport: (name: string, workspaceId: string, definition: ReportDefinition) => request<Asset<ReportDefinition>>('POST', '/api/reports', { name, workspaceId, definition }),
  updateReport: (id: string, patch: { name?: string; definition?: ReportDefinition }) => request<Asset<ReportDefinition>>('PATCH', `/api/reports/${id}`, patch),
  deleteReport: (id: string) => request('DELETE', `/api/reports/${id}`),
  reportData: (id: string) => request<ReportResult>('GET', `/api/reports/${id}/data?${today()}`),
  previewReport: (definition: ReportDefinition) => request<ReportResult>('POST', `/api/reports/preview?${today()}`, { definition }),
  sourceCatalog: () => request<SourceSheet[]>('GET', '/api/reports/source-catalog'),
  editReportRow: (id: string, rowId: string, cells: Record<string, CellRaw | unknown>) => request<ReportRow>('PATCH', `/api/reports/${id}/rows/${rowId}`, { cells }),

  dashboards: () => request<AssetSummary[]>('GET', '/api/dashboards'),
  dashboard: (id: string) => request<Asset<DashboardDefinition>>('GET', `/api/dashboards/${id}`),
  createDashboard: (name: string, workspaceId: string, definition: DashboardDefinition) => request<Asset<DashboardDefinition>>('POST', '/api/dashboards', { name, workspaceId, definition }),
  updateDashboard: (id: string, patch: { name?: string; definition?: DashboardDefinition }) => request<Asset<DashboardDefinition>>('PATCH', `/api/dashboards/${id}`, patch),
  deleteDashboard: (id: string) => request('DELETE', `/api/dashboards/${id}`),
  dashboardData: (id: string) => request<Record<string, WidgetData>>('GET', `/api/dashboards/${id}/data?${today()}`),
  previewDashboard: (definition: DashboardDefinition) => request<Record<string, WidgetData>>('POST', `/api/dashboards/preview?${today()}`, { definition }),
};

/** Download the report as CSV (uses the same auth headers as other API calls). */
export async function downloadReportCsv(id: string, name: string): Promise<void> {
  const res = await fetch(`/api/reports/${id}/export?format=csv&${today()}`, { headers: await authHeaders() });
  if (!res.ok) throw new ApiError(res.status, 'Export failed');
  const url = URL.createObjectURL(await res.blob());
  const a = document.createElement('a');
  a.href = url;
  a.download = `${name.replace(/[^\w.-]+/g, '_') || 'report'}.csv`;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 5000);
}
