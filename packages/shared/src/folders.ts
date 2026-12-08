/** Folders inside a workspace. */
export interface FolderNode {
  id: string;
  parentId: string | null;
  name: string;
}

export const MAX_FOLDER_DEPTH = 8;
export const FOLDER_NAME_MAX = 100;

/** "Design / Drawings" for a folder, or null at the top of the workspace. */
export function folderPath(folders: readonly FolderNode[], id: string | null | undefined): string | null {
  if (!id) return null;
  const byId = new Map(folders.map((f) => [f.id, f]));
  const parts: string[] = [];
  for (let cur = byId.get(id), n = 0; cur && n <= MAX_FOLDER_DEPTH + 1; cur = cur.parentId ? byId.get(cur.parentId) : undefined, n++) parts.unshift(cur.name);
  return parts.length ? parts.join(' / ') : null;
}

/** Levels from the top: a folder at the top of the workspace is 1. */
export function folderDepth(folders: readonly FolderNode[], id: string): number {
  const byId = new Map(folders.map((f) => [f.id, f]));
  let depth = 0;
  for (let cur = byId.get(id); cur && depth <= MAX_FOLDER_DEPTH + 1; cur = cur.parentId ? byId.get(cur.parentId) : undefined) depth++;
  return depth;
}

/** Levels at and below a folder (a folder with no subfolders is 1). */
export function folderHeight(folders: readonly FolderNode[], id: string): number {
  const kids = folders.filter((f) => f.parentId === id);
  return 1 + (kids.length ? Math.max(...kids.map((k) => folderHeight(folders, k.id))) : 0);
}

/** True when `candidate` is the folder itself or sits anywhere inside it, so moving the folder there would make a loop. */
export function isInsideFolder(folders: readonly FolderNode[], folderId: string, candidate: string | null): boolean {
  const byId = new Map(folders.map((f) => [f.id, f]));
  for (let cur = candidate ? byId.get(candidate) : undefined, n = 0; cur && n <= MAX_FOLDER_DEPTH * 4; cur = cur.parentId ? byId.get(cur.parentId) : undefined, n++) {
    if (cur.id === folderId) return true;
  }
  return false;
}

/** Folders in tree order (each folder followed by its subfolders), with their depth, for drawing a tree. */
export function folderTree(folders: readonly FolderNode[]): { folder: FolderNode; depth: number }[] {
  const out: { folder: FolderNode; depth: number }[] = [];
  const walk = (parent: string | null, depth: number) => {
    const kids = folders.filter((f) => (f.parentId ?? null) === parent).sort((a, b) => a.name.localeCompare(b.name));
    for (const k of kids) {
      out.push({ folder: k, depth });
      walk(k.id, depth + 1);
    }
  };
  walk(null, 0);
  return out;
}
