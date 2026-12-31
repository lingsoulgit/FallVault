import type { Folder } from '@/types';

export const MAX_FOLDER_DEPTH = 3;

// getFolders 已按自定义顺序返回，分组时保持同级顺序。
export function indexFolderChildren(folders: Folder[]) {
  const groups = new Map<string, Folder[]>();
  for (const folder of folders) {
    const key = folder.space_id + '/' + folder.parent_id;
    const siblings = groups.get(key);
    if (siblings) siblings.push(folder);
    else groups.set(key, [folder]);
  }
  return (spaceId: number, parentId: number | null) => groups.get(spaceId + '/' + parentId) ?? [];
}

function ancestors(folders: Folder[], id: number): Folder[] {
  const path: Folder[] = [];
  let node = folders.find(f => f.id === id);
  while (node && !path.includes(node)) {
    path.unshift(node);
    const parentId = node.parent_id;
    node = folders.find(f => f.id === parentId);
  }
  return path;
}

export function folderPath(folders: Folder[], id: number): string {
  return ancestors(folders, id).map(f => f.name).join(' / ');
}

export function descendantIds(folders: Folder[], id: number): number[] {
  const ids = new Set([id]);
  for (const parent of ids) {
    for (const folder of folders) {
      if (folder.parent_id === parent) ids.add(folder.id);
    }
  }
  return [...ids];
}

export function canMoveFolder(folders: Folder[], id: number, parentId: number | null): boolean {
  const folder = folders.find(f => f.id === id);
  if (!folder) return false;
  if (parentId === null) return true;
  const parentPath = ancestors(folders, parentId);
  if (!parentPath.length || parentPath.some(f => f.id === id || f.space_id !== folder.space_id)) return false;
  const currentDepth = ancestors(folders, id).length;
  return descendantIds(folders, id).every(child =>
    parentPath.length + ancestors(folders, child).length - currentDepth + 1 <= MAX_FOLDER_DEPTH
  );
}
