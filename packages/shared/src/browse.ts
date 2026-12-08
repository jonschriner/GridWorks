import type { Role } from './types.js';

/** Finding things: search, favorites, recents and what has been shared with me. */
export type BrowseKind = 'sheet' | 'workspace' | 'report' | 'dashboard';
export const BROWSE_KINDS: BrowseKind[] = ['sheet', 'workspace', 'report', 'dashboard'];

export interface BrowseItem {
  kind: BrowseKind;
  id: string;
  name: string;
  workspaceId: string | null;
  workspaceName: string | null;
  role: Role | null;
  updatedAt: string | null;
  /** Folder path inside the workspace, e.g. "Design / Drawings", for sheets that are in folders. */
  path?: string | null;
}

export interface SearchRow {
  sheetId: string;
  sheetName: string;
  workspaceName: string;
  rowId: string;
  /** The row's first-column value, to recognise it by. */
  title: string;
  columnName: string;
  /** The matching text, shortened around the match. */
  snippet: string;
}

export interface SearchResults {
  query: string;
  items: BrowseItem[];
  rows: SearchRow[];
  /** True when more matches exist than were returned. */
  truncated: boolean;
}

export interface SharedWithMeItem extends BrowseItem {
  sharedBy: string;
}

export interface HomeData {
  favorites: BrowseItem[];
  recents: BrowseItem[];
  sharedWithMe: SharedWithMeItem[];
}

export const SEARCH_MIN_CONTENT_CHARS = 3;
export const SEARCH_MAX_ROWS = 50;
export const RECENTS_KEPT = 50;

/** Shorten text to a window around the first match, with ellipses where it was cut. */
export function snippetAround(text: string, term: string, width = 80): string {
  const i = text.toLowerCase().indexOf(term.toLowerCase());
  if (text.length <= width) return text;
  if (i < 0) return text.slice(0, width - 1) + '…';
  const start = Math.max(0, Math.min(i - Math.floor((width - term.length) / 2), text.length - width));
  const end = Math.min(text.length, start + width);
  return (start > 0 ? '…' : '') + text.slice(start, end) + (end < text.length ? '…' : '');
}
