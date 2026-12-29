import {
  RECENTS_KEPT,
  SEARCH_MAX_ROWS,
  SEARCH_MIN_CONTENT_CHARS,
  capRole,
  folderPath,
  maxRole,
  snippetAround,
  type BrowseItem,
  type BrowseKind,
  type FolderNode,
  type HomeData,
  type Role,
  type SearchResults,
  type SearchRow,
  type SharedWithMeItem,
  type UserType,
} from '@gridworks/shared';
import type { AuthUser } from '../auth/index.js';
import { iso, json, type Queryable } from '../db/index.js';
import { listAssets } from './assets.js';

type Row = Record<string, unknown>;

export interface SheetAccess {
  id: string;
  name: string;
  workspaceId: string;
  workspaceName: string;
  role: Role;
  updatedAt: string;
  path: string | null;
}

export interface WorkspaceAccess {
  id: string;
  name: string;
  /** Null when the person can only open some sheets inside it. */
  role: Role | null;
}

/** Every live sheet and workspace this person can open, with their role: their own shares plus their groups'. */
export async function accessible(q: Queryable, user: AuthUser): Promise<{ sheets: SheetAccess[]; workspaces: WorkspaceAccess[] }> {
  const shares = await q.query<{ workspace_id: string | null; sheet_id: string | null; role: Role; user_type: UserType }>(
    `SELECT workspace_id, sheet_id, role, user_type FROM access_shares WHERE email = $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2)`,
    [user.email, new Date().toISOString()],
  );
  const userType: UserType = user.userType === 'external' || shares.some((s) => s.user_type === 'external') ? 'external' : 'internal';
  const wsRole = new Map<string, Role | null>();
  const sheetRole = new Map<string, Role | null>();
  for (const s of shares) {
    if (s.workspace_id) wsRole.set(s.workspace_id, maxRole(wsRole.get(s.workspace_id), s.role));
    if (s.sheet_id) sheetRole.set(s.sheet_id, maxRole(sheetRole.get(s.sheet_id), s.role));
  }
  if (user.isSystemAdmin && user.userType === 'internal') {
    for (const w of await q.query<{ id: string }>('SELECT id FROM workspaces WHERE deleted_at IS NULL')) wsRole.set(w.id, 'owner');
  }
  if (!wsRole.size && !sheetRole.size) return { sheets: [], workspaces: [] };

  const rows = await q.query<Row>(
    `SELECT s.id, s.name, s.workspace_id, s.folder_id, s.updated_at, w.name AS workspace_name FROM sheets s JOIN workspaces w ON w.id = s.workspace_id
      WHERE s.deleted_at IS NULL AND w.deleted_at IS NULL AND (s.workspace_id = ANY($1::text[]) OR s.id = ANY($2::text[]))`,
    [[...wsRole.keys()], [...sheetRole.keys()]],
  );
  const folderRows = rows.some((r) => r.folder_id)
    ? await q.query<{ id: string; workspace_id: string; parent_id: string | null; name: string }>('SELECT id, workspace_id, parent_id, name FROM folders WHERE workspace_id = ANY($1::text[])', [[...new Set(rows.map((r) => r.workspace_id as string))]])
    : [];
  const foldersOf = new Map<string, FolderNode[]>();
  for (const f of folderRows) foldersOf.set(f.workspace_id, [...(foldersOf.get(f.workspace_id) ?? []), { id: f.id, parentId: f.parent_id, name: f.name }]);
  const sheets: SheetAccess[] = [];
  const seenWs = new Set<string>();
  for (const r of rows) {
    const role = capRole(maxRole(wsRole.get(r.workspace_id as string), sheetRole.get(r.id as string)), userType);
    if (!role) continue;
    seenWs.add(r.workspace_id as string);
    sheets.push({ id: r.id as string, name: r.name as string, workspaceId: r.workspace_id as string, workspaceName: r.workspace_name as string, role, updatedAt: iso(r.updated_at), path: folderPath(foldersOf.get(r.workspace_id as string) ?? [], r.folder_id as string | null) });
  }
  const wsRows = await q.query<{ id: string; name: string }>('SELECT id, name FROM workspaces WHERE deleted_at IS NULL AND (id = ANY($1::text[]) OR id = ANY($2::text[]))', [[...wsRole.keys()], [...seenWs]]);
  const workspaces = wsRows.map((w) => ({ id: w.id, name: w.name, role: capRole(wsRole.get(w.id) ?? null, userType) }));
  return { sheets, workspaces };
}

const key = (kind: BrowseKind, id: string) => `${kind}:${id}`;

function itemOf(kind: BrowseKind, id: string, name: string, role: Role | null, workspaceId: string | null, workspaceName: string | null, updatedAt: string | null, path: string | null = null): BrowseItem {
  return { kind, id, name, role, workspaceId, workspaceName, updatedAt, path };
}

/** Turn saved references into items, dropping anything that is gone, in the bin, or no longer shared with this person. */
export async function resolveItems(q: Queryable, user: AuthUser, refs: { kind: BrowseKind; id: string }[]): Promise<Map<string, BrowseItem>> {
  const out = new Map<string, BrowseItem>();
  if (!refs.length) return out;
  const kinds = new Set(refs.map((r) => r.kind));
  if (kinds.has('sheet') || kinds.has('workspace')) {
    const a = await accessible(q, user);
    for (const s of a.sheets) out.set(key('sheet', s.id), itemOf('sheet', s.id, s.name, s.role, s.workspaceId, s.workspaceName, s.updatedAt, s.path));
    for (const w of a.workspaces) out.set(key('workspace', w.id), itemOf('workspace', w.id, w.name, w.role, null, null, null));
  }
  for (const kind of ['report', 'dashboard'] as const) {
    if (!kinds.has(kind)) continue;
    for (const r of await listAssets(q, user, kind)) out.set(key(kind, r.id), itemOf(kind, r.id, r.name, r.role, r.workspaceId, r.workspaceName, r.updatedAt));
  }
  return out;
}

const likePattern = (term: string) => `%${term.replace(/[\\%_]/g, (c) => '\\' + c)}%`;

/** Names first (sheets, workspaces, reports, dashboards), then cell contents of the sheets this person can open. */
export async function search(q: Queryable, user: AuthUser, term: string, opts: { limit?: number; rows?: boolean } = {}): Promise<SearchResults> {
  const text = term.trim();
  const limit = Math.min(Math.max(opts.limit ?? 20, 1), 50);
  const res: SearchResults = { query: text, items: [], rows: [], truncated: false };
  if (!text) return res;
  const needle = text.toLowerCase();
  const rank = (name: string) => (name.toLowerCase().startsWith(needle) ? 0 : 1);

  const a = await accessible(q, user);
  const byName = <T extends { name: string }>(list: T[]) =>
    list
      .filter((x) => x.name.toLowerCase().includes(needle))
      .sort((x, y) => rank(x.name) - rank(y.name) || x.name.localeCompare(y.name));
  const items: BrowseItem[] = [];
  for (const s of byName(a.sheets)) items.push(itemOf('sheet', s.id, s.name, s.role, s.workspaceId, s.workspaceName, s.updatedAt, s.path));
  for (const w of byName(a.workspaces)) items.push(itemOf('workspace', w.id, w.name, w.role, null, null, null));
  for (const kind of ['report', 'dashboard'] as const) {
    for (const r of byName(await listAssets(q, user, kind))) items.push(itemOf(kind, r.id, r.name, r.role, r.workspaceId, r.workspaceName, r.updatedAt));
  }
  res.items = items.slice(0, limit * 4);
  res.truncated = items.length > res.items.length;

  if (opts.rows !== false && text.length >= SEARCH_MIN_CONTENT_CHARS && a.sheets.length) {
    const sheetById = new Map(a.sheets.map((s) => [s.id, s]));
    const ids = a.sheets.map((s) => s.id);
    const hits: { id: string; sheetId: string; cells: Record<string, unknown> }[] = [];
    // Chunked so a person with thousands of sheets stops reading as soon as there are enough matches.
    for (let i = 0; i < ids.length && hits.length <= SEARCH_MAX_ROWS; i += 150) {
      const found = await q.query<Row>(`SELECT id, sheet_id, cells FROM sheet_rows WHERE sheet_id = ANY($1::text[]) AND cells::text ILIKE $2 LIMIT 400`, [ids.slice(i, i + 150), likePattern(text)]);
      for (const r of found) hits.push({ id: r.id as string, sheetId: r.sheet_id as string, cells: json<Record<string, unknown>>(r.cells, {}) });
    }
    const cols = hits.length
      ? await q.query<{ id: string; sheet_id: string; name: string; is_primary: boolean }>('SELECT id, sheet_id, name, is_primary FROM sheet_columns WHERE sheet_id = ANY($1::text[]) ORDER BY position', [[...new Set(hits.map((h) => h.sheetId))]])
      : [];
    const colsOf = new Map<string, typeof cols>();
    for (const c of cols) colsOf.set(c.sheet_id, [...(colsOf.get(c.sheet_id) ?? []), c]);
    const rows: SearchRow[] = [];
    for (const h of hits) {
      const sheet = sheetById.get(h.sheetId)!;
      const sc = colsOf.get(h.sheetId) ?? [];
      const primary = sc.find((c) => c.is_primary);
      const match = sc.find((c) => {
        const v = h.cells[c.id];
        return (typeof v === 'string' || typeof v === 'number') && !(typeof v === 'string' && v.startsWith('=')) && String(v).toLowerCase().includes(needle);
      });
      if (!match) continue;
      const value = String(h.cells[match.id]);
      const title = primary && h.cells[primary.id] !== undefined ? String(h.cells[primary.id]) : '';
      rows.push({ sheetId: h.sheetId, sheetName: sheet.name, workspaceName: sheet.workspaceName, rowId: h.id, title, columnName: match.name, snippet: snippetAround(value, text) });
    }
    rows.sort((x, y) => x.sheetName.localeCompare(y.sheetName));
    res.rows = rows.slice(0, SEARCH_MAX_ROWS);
    if (rows.length > SEARCH_MAX_ROWS || hits.length > SEARCH_MAX_ROWS) res.truncated = true;
  }
  return res;
}

export async function favoritesOf(q: Queryable, user: AuthUser): Promise<BrowseItem[]> {
  const refs = await q.query<{ kind: BrowseKind; item_id: string }>('SELECT kind, item_id FROM favorites WHERE email = $1 ORDER BY created_at DESC', [user.email]);
  const map = await resolveItems(q, user, refs.map((r) => ({ kind: r.kind, id: r.item_id })));
  return refs.map((r) => map.get(key(r.kind, r.item_id))).filter((x): x is BrowseItem => !!x);
}

export async function recentsOf(q: Queryable, user: AuthUser, limit = 20): Promise<BrowseItem[]> {
  const refs = await q.query<{ kind: BrowseKind; item_id: string }>('SELECT kind, item_id FROM recent_items WHERE email = $1 ORDER BY opened_at DESC LIMIT $2', [user.email, RECENTS_KEPT]);
  const map = await resolveItems(q, user, refs.map((r) => ({ kind: r.kind, id: r.item_id })));
  return refs.map((r) => map.get(key(r.kind, r.item_id))).filter((x): x is BrowseItem => !!x).slice(0, limit);
}

export async function recordRecent(q: Queryable, email: string, kind: BrowseKind, id: string): Promise<void> {
  await q.query(
    `INSERT INTO recent_items (email, kind, item_id, opened_at) VALUES ($1, $2, $3, $4)
     ON CONFLICT (email, kind, item_id) DO UPDATE SET opened_at = EXCLUDED.opened_at`,
    [email, kind, id, new Date().toISOString()],
  );
  await q.query(
    `DELETE FROM recent_items WHERE email = $1 AND (kind, item_id) NOT IN (SELECT kind, item_id FROM recent_items WHERE email = $1 ORDER BY opened_at DESC LIMIT $2)`,
    [email, RECENTS_KEPT],
  );
}

/** Sheets and workspaces that someone else shared with this person (directly or through a group). */
export async function sharedWithMe(q: Queryable, user: AuthUser, limit = 30): Promise<SharedWithMeItem[]> {
  const shares = await q.query<Row>(
    `SELECT workspace_id, sheet_id, invited_by, created_at FROM access_shares
      WHERE email = $1 AND invited_by <> $1 AND revoked_at IS NULL AND (expires_at IS NULL OR expires_at > $2) ORDER BY created_at DESC`,
    [user.email, new Date().toISOString()],
  );
  const refs = shares.map((s) => ({ kind: (s.sheet_id ? 'sheet' : 'workspace') as BrowseKind, id: (s.sheet_id ?? s.workspace_id) as string, by: s.invited_by as string }));
  const map = await resolveItems(q, user, refs);
  const seen = new Set<string>();
  const out: SharedWithMeItem[] = [];
  for (const r of refs) {
    const item = map.get(key(r.kind, r.id));
    if (!item || item.role === 'owner' || seen.has(key(r.kind, r.id))) continue;
    seen.add(key(r.kind, r.id));
    out.push({ ...item, sharedBy: r.by });
    if (out.length >= limit) break;
  }
  return out;
}

export async function homeData(q: Queryable, user: AuthUser): Promise<HomeData> {
  return { favorites: await favoritesOf(q, user), recents: await recentsOf(q, user, 12), sharedWithMe: await sharedWithMe(q, user) };
}

