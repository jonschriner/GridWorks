/** Sheet lifecycle: recycle bin, templates, copy and move. */

export type TrashKind = 'sheet' | 'workspace' | 'report' | 'dashboard';
export const TRASH_KINDS: TrashKind[] = ['sheet', 'workspace', 'report', 'dashboard'];
export const DEFAULT_TRASH_RETENTION_DAYS = 30;

export interface TrashItem {
  kind: TrashKind;
  id: string;
  name: string;
  /** Where it lived. For a sheet, report or dashboard whose workspace is also in the bin, restore the workspace first or pick another. */
  workspaceId: string | null;
  workspaceName: string | null;
  /** True when the workspace it lived in is itself in the bin. */
  workspaceDeleted: boolean;
  deletedAt: string;
  deletedBy: string | null;
  /** When it will be removed for good. */
  purgeAt: string;
}

export interface TemplateItem {
  kind: 'sheet' | 'workspace';
  id: string;
  name: string;
  /** For a sheet template, the workspace it is kept in. */
  workspaceName: string | null;
  sheetCount: number;
}

/** What to bring along when copying a sheet or workspace. Automations arrive switched off and forms inactive. */
export interface CopyOptions {
  /** Rows, hierarchy, links, formats and locks (default true). Off gives an empty sheet with the same columns and settings. */
  data?: boolean;
  attachments?: boolean;
  comments?: boolean;
  automations?: boolean;
  forms?: boolean;
}

export interface CopyResult {
  id: string;
  name: string;
  workspaceId: string;
  /** Sheets a workspace copy left out because the person cannot open them. */
  skippedCount?: number;
}

export const COPY_NAME_MAX = 200;

/** "Copy of X", or "Copy of X (2)" when that name is taken. */
export function copyName(name: string, taken: Iterable<string>): string {
  const used = new Set([...taken].map((n) => n.toLowerCase()));
  const base = `Copy of ${name}`.slice(0, COPY_NAME_MAX - 6);
  if (!used.has(base.toLowerCase())) return base;
  for (let i = 2; i < 1000; i++) {
    const candidate = `${base} (${i})`;
    if (!used.has(candidate.toLowerCase())) return candidate;
  }
  return `${base} (${Date.now()})`;
}
