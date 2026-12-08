import type {
  ApiTokenInfo,
  ApprovalDecision,
  ApprovalInfo,
  InboxApproval,  NewApiToken,
  NewApproval,
  NewWebhook,
  PublicApprovalView,
  TokenScope,
  WebhookDelivery,
  WebhookInfo,
  Attachment,
  AuditEntry,
  AutomationDefinition,
  AutomationRule,
  AutomationRun,
  CellFormatChange,
  CellRaw,
  CfRule,
  CfRuleDefinition,
  Column,
  ColumnOptions,
  RowDelta,
  ColumnType,
  Comment,
  FilterDefinition,
  FormDraft,
  FormRecord,
  FormReceipt,
  FormSubmission,
  PublicForm,
  Me,
  NotificationList,
  NotificationPreference,
  BrowseItem,
  BrowseKind,
  CopyOptions,
  CopyResult,
  FolderNode,
  HomeData,
  SearchResults,
  GroupDetail,
  GroupRole,
  GroupShare,
  GroupSummary,
  TemplateItem,
  TrashItem,
  TrashKind,
  NewProofMarkup,
  ProofDecision,
  ProofDetail,
  ProofMarkup,
  ProofSummary,
  PublicProofView,
  Role,
  Row,
  SavedFilter,
  SavedView,
  SheetViews,
  ViewState,
  Share,
  Sheet,
  SheetPayload,
  SheetSettings,
  SortKey,
  SummaryField,
  Workspace,
} from '@gridworks/shared';

export interface ImportAnalysis {
  token: string;
  fileName: string;
  kind: 'xlsx' | 'csv';
  sheets: { name: string; rows: number }[];
  sheet: string;
  headerRow: number;
  rowCount: number;
  columns: { index: number; name: string; type: string; options: { choices?: string[]; currency?: boolean; noSeparators?: boolean }; samples: string[]; blanks: number; empty: boolean }[];
  preview: string[][];
  hasHierarchy: boolean;
  targetColumns?: Column[];
  mapping?: { index: number; columnId: string | null }[];
}
export interface ImportResult {
  created: number;
  updated: number;
  unchanged: number;
  skipped: number;
  warnings: { row: number; column: string; message: string }[];
  warningCount: number;
}

export class ApiError extends Error {
  constructor(
    public status: number,
    message: string,
  ) {
    super(message);
  }
}

let headerProvider: () => Promise<Record<string, string>> = async () => ({});
export function setAuthHeaderProvider(fn: () => Promise<Record<string, string>>) {
  headerProvider = fn;
}

/** Counts this client's own writes so live refreshes never overwrite or race an in-flight save. */
export const writeActivity = { inFlight: 0, started: 0 };


export async function request<T>(method: string, path: string, body?: unknown, opts: { auth?: boolean; headers?: Record<string, string> } = {}): Promise<T> {
  const isWrite = method !== 'GET';
  if (isWrite) {
    writeActivity.inFlight++;
    writeActivity.started++;
  }
  try {
    return await requestInner<T>(method, path, body, opts);
  } finally {
    if (isWrite) writeActivity.inFlight--;
  }
}

/** Identifies this browser tab, so the server can tell it which live changes are echoes of its own writes. */
export const clientId = typeof crypto !== 'undefined' && 'randomUUID' in crypto ? crypto.randomUUID() : String(Math.random()).slice(2);

async function requestInner<T>(method: string, path: string, body?: unknown, opts: { auth?: boolean; headers?: Record<string, string> } = {}): Promise<T> {
  const headers: Record<string, string> = { ...(opts.headers ?? (opts.auth === false ? {} : await headerProvider())), 'x-gw-client': clientId };
  const init: RequestInit = { method, headers };
  if (body !== undefined) {
    headers['content-type'] = 'application/json';
    init.body = JSON.stringify(body);
  }
  const res = await fetch(path, init);
  if (res.status === 204) return undefined as T;
  const text = await res.text();
  const data = text ? JSON.parse(text) : undefined;
  if (!res.ok) throw new ApiError(res.status, data?.error ?? data?.message ?? res.statusText);
  return data as T;
}

export const authHeaders = () => headerProvider();

async function uploadBytes<T>(url: string, file: File): Promise<T> {
  const headers = { ...(await headerProvider()), 'content-type': 'application/octet-stream' };
  const res = await fetch(url, { method: 'POST', headers, body: file });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText);
  return data;
}

async function fetchBlob(url: string, headers: Promise<Record<string, string>>): Promise<Blob> {
  const res = await fetch(url, { headers: await headers });
  if (!res.ok) {
    const data = await res.json().catch(() => ({}));
    throw new ApiError(res.status, data.error ?? 'Could not load the file');
  }
  return res.blob();
}


const s = (id: string) => `/api/sheets/${encodeURIComponent(id)}`;

export interface XRefInfo {
  id: string;
  name: string;
  sourceSheetId: string;
  sourceColumnIds: string[];
  /** null when the viewer cannot open the source sheet. */
  sourceSheetName: string | null;
  sourceColumnNames: (string | null)[];
  valid: boolean;
}

export interface DevUser {
  email: string;
  displayName: string;
  userType: 'internal' | 'external';
}
export interface Contact {
  email: string;
  displayName: string | null;
}
export interface UpdateRequestInfo {
  id: string;
  rowId: string;
  recipientEmail: string;
  columnIds: string[];
  createdBy: string;
  createdAt: string;
  expiresAt: string;
  completedAt: string | null;
  revokedAt: string | null;
}
export interface PublicUpdateRequest {
  sheetName: string;
  requestedBy: string;
  recipientEmail: string;
  message: string | null;
  expiresAt: string;
  completedAt: string | null;
  primaryColumnId: string | null;
  columns: { id: string; name: string; type: ColumnType; options: ColumnOptions; editable: boolean }[];
  values: Record<string, CellRaw>;
}

/** Patch for static formats: a value sets, null clears, omitted leaves the property alone. */
export interface FormatPatch {
  background?: string | null;
  color?: string | null;
  bold?: boolean | null;
  italic?: boolean | null;
  underline?: boolean | null;
  strikethrough?: boolean | null;
}
export interface BulkCellsBody {
  updates: { rowId: string; cells: Record<string, unknown> }[];
  newRows?: { cells: Record<string, unknown>; position?: string; anchorRowId?: string; anchorIndex?: number }[];
  /** Undo/redo: restoring a value that predates the column's current choices must not be rejected. */
  restore?: boolean;
}
/** Cell edits answer with just the changed rows when the server can tell; otherwise with every row. */
export type RowsOrDelta = { rows: Row[]; delta?: undefined } | { delta: RowDelta[]; rows?: undefined };
export interface FormatTarget {
  rowIds?: string[];
  columnIds?: string[];
  cells?: { rowId: string; columnId: string }[];
}

export const api = {
  forms: (sheetId: string) => request<FormRecord[]>('GET', s(sheetId) + '/forms'),
  saveForm: (sheetId: string, id: string | null, draft: FormDraft) =>
    request<FormRecord>(id ? 'PATCH' : 'POST', s(sheetId) + '/forms' + (id ? '/' + encodeURIComponent(id) : ''), draft),
  deleteForm: (sheetId: string, id: string) => request<void>('DELETE', s(sheetId) + '/forms/' + encodeURIComponent(id)),
  publicForm: (token: string, headers: Record<string, string> = {}) =>
    request<PublicForm>('GET', '/api/public/forms/' + encodeURIComponent(token), undefined, { headers }),
  submitForm: (token: string, data: FormSubmission, headers: Record<string, string> = {}) =>
    request<FormReceipt>('POST', '/api/public/forms/' + encodeURIComponent(token), data, { headers }),
  me: () => request<Me>('GET', '/api/me'),
  devUsers: () => request<DevUser[]>('GET', '/api/dev/users', undefined, { auth: false }),

  workspaces: () => request<Workspace[]>('GET', '/api/workspaces'),
  createWorkspace: (name: string) => request<{ id: string }>('POST', '/api/workspaces', { name }),
  renameWorkspace: (id: string, name: string) => request('PATCH', `/api/workspaces/${id}`, { name }),
  deleteWorkspace: (id: string) => request('DELETE', `/api/workspaces/${id}`),
  createMySheet: (name: string) => request<{ id: string }>('POST', '/api/sheets', { name }),
  createSheet: (workspaceId: string, name: string, folderId?: string | null) => request<{ id: string }>('POST', `/api/workspaces/${workspaceId}/sheets`, { name, folderId }),

  sheet: (id: string) => request<SheetPayload>('GET', s(id)),
  rowsDelta: (id: string, rowIds: string[], columnIds: string[]) => request<{ delta: RowDelta[] | null }>('GET', `${s(id)}/rows-delta?rows=${rowIds.join(',')}&columns=${columnIds.join(',')}`),
  updateSheet: (id: string, patch: { name?: string; settings?: SheetSettings }) => request<Sheet>('PATCH', s(id), patch),
  deleteSheet: (id: string) => request('DELETE', s(id)),
  trash: () => request<{ items: TrashItem[]; retentionDays: number }>('GET', '/api/trash'),
  restoreTrash: (kind: TrashKind, id: string, workspaceId?: string) => request<{ ok: boolean }>('POST', `/api/trash/${kind}/${id}/restore`, workspaceId ? { workspaceId } : {}),
  deleteTrash: (kind: TrashKind, id: string) => request<void>('DELETE', `/api/trash/${kind}/${id}`),
  copySheet: (id: string, body: { name?: string; workspaceId?: string; folderId?: string | null; include?: CopyOptions }) => request<CopyResult>('POST', `${s(id)}/copy`, body),
  copyWorkspace: (id: string, body: { name?: string; include?: CopyOptions }) => request<CopyResult>('POST', `/api/workspaces/${id}/copy`, body),
  moveSheet: (id: string, workspaceId: string, folderId?: string | null) => request<{ id: string; workspaceId: string }>('POST', `${s(id)}/move`, folderId === undefined ? { workspaceId } : { workspaceId, folderId }),
  createFolder: (workspaceId: string, name: string, parentId: string | null) => request<FolderNode>('POST', `/api/workspaces/${workspaceId}/folders`, { name, parentId }),
  updateFolder: (id: string, body: { name?: string; parentId?: string | null }) => request<FolderNode>('PATCH', `/api/folders/${id}`, body),
  deleteFolder: (id: string) => request<void>('DELETE', `/api/folders/${id}`),
  setSheetFolder: (id: string, folderId: string | null) => request<{ id: string; folderId: string | null }>('PUT', `${s(id)}/folder`, { folderId }),
  search: (q: string) => request<SearchResults>('GET', `/api/search?q=${encodeURIComponent(q)}`),
  home: () => request<HomeData>('GET', '/api/home'),
  favorites: () => request<BrowseItem[]>('GET', '/api/favorites'),
  addFavorite: (kind: BrowseKind, id: string) => request<unknown>('PUT', `/api/favorites/${kind}/${id}`),
  removeFavorite: (kind: BrowseKind, id: string) => request<void>('DELETE', `/api/favorites/${kind}/${id}`),
  recordRecent: (kind: BrowseKind, id: string) => request<void>('POST', '/api/recents', { kind, id }),
  setSheetTemplate: (id: string, isTemplate: boolean) => request<{ id: string; isTemplate: boolean }>('PUT', `${s(id)}/template`, { isTemplate }),
  setWorkspaceTemplate: (id: string, isTemplate: boolean) => request<{ id: string; isTemplate: boolean }>('PUT', `/api/workspaces/${id}/template`, { isTemplate }),
  templates: () => request<TemplateItem[]>('GET', '/api/templates'),
  groups: (q = '') => request<GroupSummary[]>('GET', `/api/groups${q ? `?q=${encodeURIComponent(q)}` : ''}`),
  group: (id: string) => request<GroupDetail>('GET', `/api/groups/${id}`),
  createGroup: (body: { name: string; description?: string; members?: string[] }) => request<GroupDetail>('POST', '/api/groups', body),
  updateGroup: (id: string, body: { name?: string; description?: string | null }) => request<GroupDetail>('PATCH', `/api/groups/${id}`, body),
  deleteGroup: (id: string) => request<void>('DELETE', `/api/groups/${id}`),
  addGroupMembers: (id: string, emails: string[]) => request<GroupDetail>('POST', `/api/groups/${id}/members`, { emails }),
  removeGroupMember: (id: string, email: string) => request<void>('DELETE', `/api/groups/${id}/members/${encodeURIComponent(email)}`),
  setGroupMemberRole: (id: string, email: string, role: GroupRole) => request<GroupDetail>('PATCH', `/api/groups/${id}/members/${encodeURIComponent(email)}`, { role }),
  groupShares: (scope: 'sheet' | 'workspace', id: string) => request<GroupShare[]>('GET', `/api/${scope}s/${id}/group-shares`),
  addGroupShare: (scope: 'sheet' | 'workspace', id: string, body: { groupId: string; role: Role; expiresInDays?: number | null }) => request<GroupShare>('POST', `/api/${scope}s/${id}/group-shares`, body),
  updateGroupShare: (scope: 'sheet' | 'workspace', id: string, shareId: string, body: { role?: Role }) => request<GroupShare>('PATCH', `/api/${scope}s/${id}/group-shares/${shareId}`, body),
  revokeGroupShare: (scope: 'sheet' | 'workspace', id: string, shareId: string) => request<void>('DELETE', `/api/${scope}s/${id}/group-shares/${shareId}`),

  addColumn: (id: string, col: { name: string; type: ColumnType; options?: ColumnOptions; formula?: string; afterColumnId?: string }) =>
    request<{ columns: Column[]; rows: Row[] }>('POST', `${s(id)}/columns`, col),
  updateColumn: (id: string, colId: string, patch: Partial<Pick<Column, 'name' | 'type' | 'options' | 'formula' | 'width' | 'isPrimary'>>) =>
    request<{ columns: Column[]; rows: Row[] }>('PATCH', `${s(id)}/columns/${colId}`, patch),
  deleteColumn: (id: string, colId: string) => request<{ columns: Column[]; rows: Row[] }>('DELETE', `${s(id)}/columns/${colId}`),
  reorderColumns: (id: string, columnIds: string[]) => request<{ columns: Column[] }>('POST', `${s(id)}/columns/reorder`, { columnIds }),

  addRow: (id: string, position: string, anchorRowId: string | null, cells: Record<string, unknown> = {}) =>
    request<{ rowId: string; rows: Row[] }>('POST', `${s(id)}/rows`, { position, anchorRowId, cells }),
  updateRow: (id: string, rowId: string, cells: Record<string, unknown>) => request<RowsOrDelta>('PATCH', `${s(id)}/rows/${rowId}?delta=1`, { cells }),
  deleteRow: (id: string, rowId: string) => request<{ rows: Row[] }>('DELETE', `${s(id)}/rows/${rowId}`),
  deleteRows: (id: string, rowIds: string[]) => request<{ rows: Row[] }>('POST', `${s(id)}/rows/delete`, { rowIds }),
  bulkCells: (id: string, body: BulkCellsBody) => request<RowsOrDelta & { createdRowIds: string[] }>('POST', `${s(id)}/cells/bulk?delta=1`, body),
  rowOp: (id: string, rowId: string, op: 'indent' | 'outdent' | 'move-up' | 'move-down') => request<{ rows: Row[] }>('POST', `${s(id)}/rows/${rowId}/${op}`, {}),
  moveRow: (id: string, rowId: string, parentId: string | null, index: number) => request<{ rows: Row[] }>('POST', `${s(id)}/rows/${rowId}/move`, { parentId, index }),
  sortRowsPermanently: (id: string, keys: SortKey[]) => request<{ rows: Row[] }>('POST', `${s(id)}/sort`, { keys }),

  filters: (id: string) => request<SavedFilter[]>('GET', `${s(id)}/filters`),
  createFilter: (id: string, body: { name: string; shared: boolean; definition: FilterDefinition }) => request<SavedFilter>('POST', `${s(id)}/filters`, body),
  updateFilter: (id: string, filterId: string, patch: { name?: string; shared?: boolean; definition?: FilterDefinition }) =>
    request<SavedFilter>('PATCH', `${s(id)}/filters/${filterId}`, patch),
  deleteFilter: (id: string, filterId: string) => request('DELETE', `${s(id)}/filters/${filterId}`),
  views: (id: string) => request<SheetViews>('GET', `${s(id)}/views`),
  createView: (id: string, body: { name: string; shared: boolean; state: ViewState }) => request<SavedView>('POST', `${s(id)}/views`, body),
  updateView: (id: string, viewId: string, patch: { name?: string; shared?: boolean; state?: ViewState }) =>
    request<SavedView>('PATCH', `${s(id)}/views/${viewId}`, patch),
  deleteView: (id: string, viewId: string) => request('DELETE', `${s(id)}/views/${viewId}`),
  setDefaultView: (id: string, viewId: string | null) => request<{ defaultViewId: string | null }>('PUT', `${s(id)}/views/default`, { viewId }),

  addCfRule: (id: string, rule: CfRuleDefinition) => request<{ rule: CfRule; rules: CfRule[] }>('POST', `${s(id)}/cf-rules`, rule),
  updateCfRule: (id: string, ruleId: string, patch: Partial<CfRuleDefinition>) => request<{ rule: CfRule; rules: CfRule[] }>('PATCH', `${s(id)}/cf-rules/${ruleId}`, patch),
  deleteCfRule: (id: string, ruleId: string) => request<{ rules: CfRule[] }>('DELETE', `${s(id)}/cf-rules/${ruleId}`),
  reorderCfRules: (id: string, ruleIds: string[]) => request<{ rules: CfRule[] }>('POST', `${s(id)}/cf-rules/reorder`, { ruleIds }),
  setFormats: (id: string, target: FormatTarget, style: FormatPatch) => request<{ changes: CellFormatChange[] }>('POST', `${s(id)}/formats`, { ...target, style }),

  history: (id: string, rowId: string, columnId?: string) =>
    request<AuditEntry[]>('GET', `${s(id)}/history?rowId=${rowId}${columnId ? `&columnId=${columnId}` : ''}`),
  contacts: (id: string) => request<Contact[]>('GET', `${s(id)}/contacts`),
  setCellLink: (id: string, rowId: string, columnId: string, url: string | null) => request<{ rowId: string; columnId: string; url: string | null }>('PUT', `${s(id)}/links`, { rowId, columnId, url }),

  xrefs: (id: string) => request<{ xrefs: XRefInfo[] }>('GET', `${s(id)}/xrefs`),
  createXRef: (id: string, body: { name: string; sourceSheetId: string; columnIds: string[] }) => request<{ xref: XRefInfo }>('POST', `${s(id)}/xrefs`, body),
  renameXRef: (id: string, xrefId: string, name: string) => request<{ xrefs: XRefInfo[] }>('PATCH', `${s(id)}/xrefs/${xrefId}`, { name }),
  deleteXRef: (id: string, xrefId: string) => request<void>('DELETE', `${s(id)}/xrefs/${xrefId}`),
  xrefSheets: (q: string) => request<{ sheets: { id: string; name: string; workspaceName: string }[] }>('GET', `/api/xref/sheets?q=${encodeURIComponent(q)}`),
  xrefSourceColumns: (sheetId: string) => request<{ sheet: { id: string; name: string }; columns: { id: string; name: string; type: string }[] }>('GET', `/api/xref/sheets/${sheetId}/columns`),

  comments: (id: string, rowId: string) => request<Comment[]>('GET', `${s(id)}/rows/${rowId}/comments`),
  addComment: (id: string, rowId: string, body: string) => request<Comment>('POST', `${s(id)}/rows/${rowId}/comments`, { body }),
  deleteComment: (id: string, commentId: string) => request('DELETE', `${s(id)}/comments/${commentId}`),

  attachments: (id: string, rowId: string) => request<Attachment[]>('GET', `${s(id)}/rows/${rowId}/attachments`),
  async uploadAttachment(id: string, rowId: string, file: File): Promise<Attachment> {
    const headers = { ...(await headerProvider()), 'content-type': 'application/octet-stream' };
    const qs = new URLSearchParams({ fileName: file.name, contentType: file.type || 'application/octet-stream' });
    const res = await fetch(`${s(id)}/rows/${rowId}/attachments?${qs}`, { method: 'POST', headers, body: file });
    const data = await res.json();
    if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText);
    return data;
  },
  async downloadAttachment(id: string, att: Attachment) {
    const res = await fetch(`${s(id)}/attachments/${att.id}/download`, { headers: await headerProvider() });
    if (!res.ok) throw new ApiError(res.status, 'Download failed');
    const url = URL.createObjectURL(await res.blob());
    const a = document.createElement('a');
    a.href = url;
    a.download = att.fileName;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 5000);
  },
  deleteAttachment: (id: string, attId: string) => request('DELETE', `${s(id)}/attachments/${attId}`),

  async uploadImport(file: File): Promise<ImportAnalysis> {
    const headers = { ...(await headerProvider()), 'content-type': 'application/octet-stream' };
    const res = await fetch(`/api/imports?filename=${encodeURIComponent(file.name)}`, { method: 'POST', headers, body: file });
    const data = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, data.error ?? res.statusText);
    return data;
  },
  analyzeImport: (token: string, body: { sheet?: string; headerRow?: number; targetSheetId?: string }) => request<ImportAnalysis>('POST', `/api/imports/${token}/analyze`, body),
  commitImportNew: (token: string, body: unknown) => request<ImportResult & { sheetId: string }>('POST', `/api/imports/${token}/commit-new`, body),
  commitImportExisting: (token: string, body: unknown) => request<ImportResult>('POST', `/api/imports/${token}/commit-existing`, body),
  /** Export returns a file or print HTML; downloads are streamed through a blob so auth headers apply. */
  async exportSheet(id: string, body: Record<string, unknown>): Promise<{ blob: Blob; fileName: string }> {
    const res = await fetch(`${s(id)}/export`, { method: 'POST', headers: { ...(await headerProvider()), 'content-type': 'application/json' }, body: JSON.stringify(body) });
    if (!res.ok) throw new ApiError(res.status, ((await res.json().catch(() => ({}))) as { error?: string }).error ?? 'Export failed');
    const cd = res.headers.get('content-disposition') ?? '';
    const m = /filename\*=UTF-8''([^;]+)/.exec(cd);
    return { blob: await res.blob(), fileName: m ? decodeURIComponent(m[1]!) : 'export' };
  },

  shares: (scope: 'sheet' | 'workspace' | 'report' | 'dashboard', id: string) => request<Share[]>('GET', `/api/${scope}s/${id}/shares`),
  addShare: (scope: 'sheet' | 'workspace' | 'report' | 'dashboard', id: string, body: { email: string; role: Role; expiresInDays: number | null; message?: string }) =>
    request<Share>('POST', `/api/${scope}s/${id}/shares`, body),
  updateShare: (scope: 'sheet' | 'workspace' | 'report' | 'dashboard', id: string, shareId: string, body: { role?: Role; expiresInDays?: number | null }) =>
    request<Share>('PATCH', `/api/${scope}s/${id}/shares/${shareId}`, body),
  revokeShare: (scope: 'sheet' | 'workspace' | 'report' | 'dashboard', id: string, shareId: string) => request('DELETE', `/api/${scope}s/${id}/shares/${shareId}`),

  addSummaryField: (id: string, f: { name: string; type: ColumnType; options?: ColumnOptions; value?: unknown }) =>
    request<SummaryField[]>('POST', `${s(id)}/summary-fields`, f),
  updateSummaryField: (id: string, fieldId: string, patch: { value?: unknown; name?: string }) => request<SummaryField[]>('PATCH', `${s(id)}/summary-fields/${fieldId}`, patch),
  deleteSummaryField: (id: string, fieldId: string) => request<SummaryField[]>('DELETE', `${s(id)}/summary-fields/${fieldId}`),

  sendUpdateRequest: (id: string, rowId: string, body: { email: string; columnIds: string[]; message?: string; expiresInDays?: number }) =>
    request<{ id: string; link: string; expiresAt: string }>('POST', `${s(id)}/rows/${rowId}/update-requests`, body),
  updateRequests: (id: string) => request<UpdateRequestInfo[]>('GET', `${s(id)}/update-requests`),
  revokeUpdateRequest: (id: string, reqId: string) => request('DELETE', `${s(id)}/update-requests/${reqId}`),

  publicUpdateRequest: (token: string) => request<PublicUpdateRequest>('GET', `/api/public/update-requests/${encodeURIComponent(token)}`, undefined, { auth: false }),
  submitUpdateRequest: (token: string, cells: Record<string, unknown>) =>
    request<{ ok: boolean; changed: number }>('POST', `/api/public/update-requests/${encodeURIComponent(token)}`, { cells }, { auth: false }),

  proofs: (id: string, rowId: string) => request<ProofSummary[]>('GET', `${s(id)}/rows/${rowId}/proofs`),
  proof: (id: string, proofId: string) => request<ProofDetail>('GET', `${s(id)}/proofs/${proofId}`),
  async uploadProof(id: string, rowId: string, file: File): Promise<ProofSummary> {
    return uploadBytes<ProofSummary>(`${s(id)}/rows/${rowId}/proofs?${new URLSearchParams({ fileName: file.name })}`, file);
  },
  async uploadProofVersion(id: string, proofId: string, file: File): Promise<ProofDetail> {
    return uploadBytes<ProofDetail>(`${s(id)}/proofs/${proofId}/versions?${new URLSearchParams({ fileName: file.name })}`, file);
  },
  proofFile: (id: string, proofId: string, versionId: string) => fetchBlob(`${s(id)}/proofs/${proofId}/versions/${versionId}/file`, headerProvider()),
  deleteProof: (id: string, proofId: string) => request<void>('DELETE', `${s(id)}/proofs/${proofId}`),
  addProofMarkup: (id: string, proofId: string, m: NewProofMarkup) => request<ProofMarkup>('POST', `${s(id)}/proofs/${proofId}/markups`, m),
  resolveProofMarkup: (id: string, proofId: string, markupId: string, resolved: boolean) => request<ProofMarkup>('PATCH', `${s(id)}/proofs/${proofId}/markups/${markupId}`, { resolved }),
  deleteProofMarkup: (id: string, proofId: string, markupId: string) => request<void>('DELETE', `${s(id)}/proofs/${proofId}/markups/${markupId}`),
  decideProof: (id: string, proofId: string, decision: ProofDecision) => request<{ status: string; detail: ProofDetail }>('POST', `${s(id)}/proofs/${proofId}/decision`, { decision }),
  requestProofReview: (id: string, proofId: string, body: { email: string; message?: string; expiresInDays?: number }) =>
    request<{ id: string; link: string; expiresAt: string }>('POST', `${s(id)}/proofs/${proofId}/reviewers`, body),
  revokeProofReviewer: (id: string, proofId: string, reviewerId: string) => request<void>('DELETE', `${s(id)}/proofs/${proofId}/reviewers/${reviewerId}`),

  publicProof: (token: string) => request<PublicProofView>('GET', `/api/public/proofs/${encodeURIComponent(token)}`, undefined, { auth: false }),
  publicProofFile: (token: string, versionId: string) => fetchBlob(`/api/public/proofs/${encodeURIComponent(token)}/versions/${versionId}/file`, Promise.resolve({})),
  addPublicProofMarkup: (token: string, m: NewProofMarkup) => request<ProofMarkup>('POST', `/api/public/proofs/${encodeURIComponent(token)}/markups`, m, { auth: false }),
  decidePublicProof: (token: string, decision: ProofDecision) => request<{ status: string }>('POST', `/api/public/proofs/${encodeURIComponent(token)}/decision`, { decision }, { auth: false }),

  tokens: () => request<ApiTokenInfo[]>('GET', '/api/tokens'),
  createToken: (body: { name: string; scope: TokenScope; expiresInDays?: number }) => request<NewApiToken>('POST', '/api/tokens', body),
  revokeToken: (id: string) => request<void>('DELETE', `/api/tokens/${id}`),
  adminTokens: () => request<ApiTokenInfo[]>('GET', '/api/admin/api-tokens'),
  adminRevokeToken: (id: string) => request<void>('DELETE', `/api/admin/api-tokens/${id}`),

  myWebhooks: () => request<WebhookInfo[]>('GET', '/api/webhooks'),
  createWebhook: (sheetId: string, body: { name?: string; callbackUrl: string }) => request<NewWebhook>('POST', `${s(sheetId)}/webhooks`, body),
  updateWebhook: (id: string, patch: { name?: string; callbackUrl?: string; enabled?: boolean }) => request<WebhookInfo>('PATCH', `/api/webhooks/${id}`, patch),
  deleteWebhook: (id: string) => request<void>('DELETE', `/api/webhooks/${id}`),
  rotateWebhookSecret: (id: string) => request<NewWebhook>('POST', `/api/webhooks/${id}/rotate-secret`),
  testWebhook: (id: string) => request<{ ok: boolean; statusCode: number | null; error: string | null }>('POST', `/api/webhooks/${id}/test`),
  webhookDeliveries: (id: string) => request<WebhookDelivery[]>('GET', `/api/webhooks/${id}/deliveries`),

  approvals: (id: string, rowId: string) => request<ApprovalInfo[]>('GET', `${s(id)}/rows/${rowId}/approvals`),
  requestApproval: (id: string, rowId: string, body: NewApproval) => request<ApprovalInfo>('POST', `${s(id)}/rows/${rowId}/approvals`, body),
  cancelApproval: (id: string, approvalId: string) => request<ApprovalInfo>('POST', `${s(id)}/approvals/${approvalId}/cancel`),
  approvalInbox: () => request<InboxApproval[]>('GET', '/api/approvals/inbox'),
  decideApproval: (approvalId: string, decision: ApprovalDecision, comment?: string) => request<PublicApprovalView>('POST', `/api/approvals/${approvalId}/decision`, { decision, comment }),
  reviewApproval: (approvalId: string) => request<PublicApprovalView>('GET', `/api/approvals/${approvalId}/review`),
  publicApproval: (token: string) => request<PublicApprovalView>('GET', `/api/public/approvals/${encodeURIComponent(token)}`, undefined, { auth: false }),
  decidePublicApproval: (token: string, decision: ApprovalDecision, comment?: string) =>
    request<PublicApprovalView>('POST', `/api/public/approvals/${encodeURIComponent(token)}/decision`, { decision, comment }, { auth: false }),

  automations: (id: string) => request<AutomationRule[]>('GET', `${s(id)}/automations`),
  createAutomation: (id: string, body: { name: string; enabled: boolean; definition: AutomationDefinition }) => request<AutomationRule>('POST', `${s(id)}/automations`, body),
  updateAutomation: (id: string, ruleId: string, patch: { name?: string; enabled?: boolean; definition?: AutomationDefinition }) =>
    request<AutomationRule>('PATCH', `${s(id)}/automations/${ruleId}`, patch),
  deleteAutomation: (id: string, ruleId: string) => request('DELETE', `${s(id)}/automations/${ruleId}`),
  automationRuns: (id: string, ruleId: string) => request<AutomationRun[]>('GET', `${s(id)}/automations/${ruleId}/runs`),

  setPresence: (id: string, connectionId: string, cell: { rowId: string; columnId: string } | null) => request<void>('POST', `${s(id)}/presence`, { connectionId, cell }),
  notifications: (opts: { unread?: boolean; limit?: number } = {}) =>
    request<NotificationList>('GET', `/api/notifications?limit=${opts.limit ?? 50}${opts.unread ? '&unread=true' : ''}`),
  markNotificationRead: (id: string) => request<{ unread: number }>('POST', `/api/notifications/${encodeURIComponent(id)}/read`),
  markAllNotificationsRead: () => request<{ unread: number }>('POST', '/api/notifications/read-all'),
  notificationPreferences: () => request<NotificationPreference[]>('GET', '/api/notifications/preferences'),
  setNotificationPreferences: (preferences: { type: string; inApp?: boolean; email?: boolean }[]) =>
    request<NotificationPreference[]>('PUT', '/api/notifications/preferences', { preferences }),
};

/** Auth headers for streaming endpoints (fetch-based SSE cannot use EventSource, which cannot send them). */
export const streamHeaders = () => headerProvider();
