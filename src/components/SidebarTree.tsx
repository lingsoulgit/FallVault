import { useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { ArrowDown, ArrowUp, ChevronRight, Edit3, FolderInput, FolderPlus, Plus, Tag as TagIcon, Trash2 } from 'lucide-react';
import { SidebarDialog, type TreeDialog } from '@/components/SidebarDialog';
import { nodeKey, SidebarDrag, SidebarRow, type Drop, type TreeNode } from '@/components/SidebarRow';
import {
  deleteFolder, deleteSpace, deleteTag, getDb, moveFolder, reorderFolders, reorderSpaces, reorderTags,
} from '@/lib/db';
import { canMoveFolder, descendantIds, indexFolderChildren, MAX_FOLDER_DEPTH } from '@/lib/spaces';
import { useAppStore } from '@/stores/appStore';
import { useToastStore } from '@/stores/toastStore';
import type { Folder, Space, Tag } from '@/types';

const STORAGE_KEY = 'fallvault-sidebar-collapsed';
const labels = { space: '空间', folder: '文件夹', tag: '标签' };
const reorder = { space: reorderSpaces, folder: reorderFolders, tag: reorderTags };
type Menu = { node: TreeNode; x: number; y: number };

function readCollapsed(): Set<string> {
  try {
    const stored = JSON.parse(localStorage.getItem(STORAGE_KEY) ?? '[]');
    if (Array.isArray(stored)) return new Set(stored.filter(key => typeof key === 'string'));
  } catch { /* Ignore invalid or unavailable storage. */ }
  return new Set();
}

function useTagCounts(tags: Tag[]) {
  const [counts, setCounts] = useState<Map<number, number>>();
  useEffect(() => {
    if (!tags.length) return;
    let stale = false;
    // Filtered entries cannot supply counts for other spaces or tags.
    async function load() {
      const rows = await getDb().select<{ tag_id: number; count: number }[]>(`
        SELECT et.tag_id, COUNT(*) AS count FROM entry_tags et
        JOIN entries e ON e.id = et.entry_id
        WHERE e.deleted_at IS NULL GROUP BY et.tag_id`);
      if (!stale) setCounts(new Map(rows.map(row => [row.tag_id, row.count])));
    }
    load().catch(() => { if (!stale) setCounts(undefined); });
    return () => { stale = true; };
  }, [tags]);
  return counts;
}

function Section({ title, expanded, toggle, add }: {
  title: string;
  expanded?: boolean;
  toggle?: () => void;
  add: () => void;
}) {
  return (
    <div className={`flex items-center justify-between pr-2 text-[var(--moon-faint)] ${toggle ? 'ml-6 mt-1' : 'pl-3 pt-3 pb-1'}`}>
      <button disabled={!toggle} onClick={toggle} aria-expanded={expanded}
        className="flex h-6 flex-1 items-center gap-1 text-[10px] font-semibold tracking-[0.15em] enabled:hover:text-[var(--moon)]">
        {toggle && <ChevronRight size={11} className={`transition-transform ${expanded ? 'rotate-90' : ''}`} />}
        {title}
      </button>
      <button title={'新建' + title} aria-label={'新建' + title} onClick={add}
        className="flex h-5 w-5 items-center justify-center rounded-md hover:bg-[var(--mint-dim)] hover:text-[var(--mint)]">
        <Plus size={13} />
      </button>
    </div>
  );
}

function ContextMenu({ menu, close, children }: { menu: Menu; close: () => void; children: React.ReactNode }) {
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    const panel = ref.current!;
    panel.style.left = Math.max(8, Math.min(menu.x, window.innerWidth - panel.offsetWidth - 8)) + 'px';
    panel.style.top = Math.max(8, Math.min(menu.y, window.innerHeight - panel.offsetHeight - 8)) + 'px';
    const first = panel.querySelector<HTMLButtonElement>('button:enabled');
    first?.focus();
  }, [menu]);
  return createPortal(
    <div className="fixed inset-0 z-[9990]" onPointerDown={close} onContextMenu={e => e.preventDefault()}
      onKeyDown={e => { if (e.key === 'Escape' || e.key === 'Tab') close(); }}>
      <div ref={ref} role="group" aria-label={menu.node.item.name} onPointerDown={e => e.stopPropagation()}
        className="absolute w-40 rounded-xl border border-[var(--glass-border)] bg-[var(--void-light)] p-1 shadow-xl
          [&>button]:flex [&>button]:w-full [&>button]:items-center [&>button]:gap-2 [&>button]:rounded-lg
          [&>button]:px-3 [&>button]:py-2 [&>button]:text-xs [&>button:enabled:hover]:bg-[var(--mint-dim)] [&>button:disabled]:opacity-40">
        {children}
      </div>
    </div>,
    document.body,
  );
}

export function SidebarTree() {
  const {
    spaces, folders, tags, entryCounts, trashEntries, selectedSpaceId, selectedFolderId, selectedTagId,
    setSelectedSpaceId, setSelectedFolderId, setSelectedTagId, setConfirmDialog, refreshAll,
  } = useAppStore();
  const addToast = useToastStore(s => s.addToast);
  const [collapsed, setCollapsed] = useState(readCollapsed);
  const [menu, setMenu] = useState<Menu | null>(null);
  const [dialog, setDialog] = useState<TreeDialog | null>(null);
  const writing = useRef(false);
  const tagCounts = useTagCounts(tags);

  const counts = useMemo(() => {
    const totals = new Map<string, number>();
    const parents = new Map(folders.map(f => [f.id, f.parent_id]));
    const increment = (key: string, n: number) => totals.set(key, (totals.get(key) ?? 0) + n);
    for (const { space_id, folder_id, count } of entryCounts) {
      increment('space-' + space_id, count);
      let id = folder_id;
      for (let depth = 0; id !== null && depth < MAX_FOLDER_DEPTH; depth++) {
        increment('folder-' + id, count);
        id = parents.get(id) ?? null;
      }
    }
    return totals;
  }, [entryCounts, folders]);

  useEffect(() => {
    try { localStorage.setItem(STORAGE_KEY, JSON.stringify([...collapsed])); } catch { /* Keep in memory. */ }
  }, [collapsed]);

  function toggle(key: string) {
    setCollapsed(prev => {
      const next = new Set(prev);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });
  }

  function reveal(spaceId: number, parentId: number | null, section = 'folders') {
    setCollapsed(prev => {
      const next = new Set(prev);
      next.delete('space-' + spaceId);
      next.delete(section + '-' + spaceId);
      let id = parentId;
      for (let depth = 0; id !== null && depth < MAX_FOLDER_DEPTH; depth++) {
        next.delete('folder-' + id);
        id = folders.find(f => f.id === id)?.parent_id ?? null;
      }
      return next;
    });
  }

  function edit(next: TreeDialog) {
    setMenu(null);
    setDialog(next);
  }

  async function save(write: () => Promise<void>, failure: string) {
    if (writing.current) {
      addToast('正在保存，请稍后重试', 'info');
      return;
    }
    writing.current = true;
    try {
      await write();
    } catch {
      addToast(failure, 'error');
    } finally {
      try { await refreshAll(); } finally { writing.current = false; }
    }
  }

  function remove(node: TreeNode) {
    setMenu(null);
    const { id, name } = node.item;
    const label = labels[node.kind];
    if (node.kind === 'space') {
      if (id === 1) return;
      if (counts.get(nodeKey(node)) || [...folders, ...tags, ...trashEntries].some(item => item.space_id === id)) {
        addToast('请先移出所有账号（含回收站），并清空文件夹和标签', 'warning');
        return;
      }
    }
    const extra = node.kind === 'folder' ? '子文件夹将一并删除，账号保留在原空间并变为未分类。' : '';
    setConfirmDialog({
      open: true, title: '删除' + label, message: `确定删除${label}“${name}”吗？${extra}`,
      confirmText: '确认删除', cancelText: '取消',
      onConfirm: () => save(async () => {
        const state = useAppStore.getState();
        if (node.kind === 'space') {
          await deleteSpace(id);
          if (state.selectedSpaceId === id) setSelectedSpaceId(null);
        } else if (node.kind === 'folder') {
          await deleteFolder(id);
          if (state.selectedFolderId !== null && descendantIds(state.folders, id).includes(state.selectedFolderId)) {
            setSelectedSpaceId(node.space.id);
          }
        } else {
          await deleteTag(id);
          if (state.selectedTagId === id) setSelectedSpaceId(node.space.id);
        }
        addToast(label + '已删除', 'success');
      }, label + '删除失败'),
    });
  }

  const childrenOf = useMemo(() => indexFolderChildren(folders), [folders]);

  function siblings(node: TreeNode) {
    switch (node.kind) {
      case 'space': return spaces.map(s => s.id);
      case 'folder': return childrenOf(node.space.id, node.item.parent_id).map(f => f.id);
      case 'tag': return tags.filter(t => t.space_id === node.space.id).map(t => t.id);
    }
  }

  async function move(folder: Folder, parentId: number | null) {
    if (!canMoveFolder(folders, folder.id, parentId)) throw new Error('Invalid folder destination');
    await moveFolder(folder.id, parentId);
    reveal(folder.space_id, parentId);
  }

  function applyDrop({ source, target, placement }: Drop) {
    const id = source.item.id;
    if (placement === 'inside') {
      if (source.kind !== 'folder') return;
      const parent = target.kind === 'space' ? null : target.item.id;
      return save(() => move(source.item, parent), '文件夹移动失败');
    }
    const group = siblings(target);
    const order = group.filter(value => value !== id);
    order.splice(order.indexOf(target.item.id) + Number(placement === 'after'), 0, id);
    if (order.length === group.length && order.every((value, i) => group[i] === value)) return;
    return save(async () => {
      if (source.kind === 'folder' && target.kind === 'folder' && source.item.parent_id !== target.item.parent_id) {
        await move(source.item, target.item.parent_id);
      }
      await reorder[source.kind](order);
    }, labels[source.kind] + '排序保存失败');
  }

  function renderMenu(menu: Menu) {
    const { node } = menu;
    const group = siblings(node);
    const index = group.indexOf(node.item.id);
    const shift = (offset: number) => {
      setMenu(null);
      group.splice(index, 1);
      group.splice(index + offset, 0, node.item.id);
      void save(() => reorder[node.kind](group), labels[node.kind] + '排序保存失败');
    };
    const label = labels[node.kind];
    return (
      <ContextMenu menu={menu} close={() => setMenu(null)}>
        {node.kind === 'space' && <>
          <button onClick={() => edit({ kind: 'folder', space: node.item, parentId: null })}><FolderPlus size={14} />新建文件夹</button>
          <button onClick={() => edit({ kind: 'tag', space: node.item })}><TagIcon size={14} />新建标签</button>
        </>}
        {node.kind === 'folder' && <>
          {node.depth < MAX_FOLDER_DEPTH && (
            <button onClick={() => edit({ kind: 'folder', space: node.space, parentId: node.item.id })}><FolderPlus size={14} />新建子文件夹</button>
          )}
          <button onClick={() => edit({ kind: 'move', item: node.item, space: node.space })}><FolderInput size={14} />移动到…</button>
        </>}
        <button onClick={() => edit(node.kind === 'folder' ? { ...node, parentId: node.item.parent_id } : node)}>
          <Edit3 size={14} />编辑{label}
        </button>
        <button disabled={index <= 0} onClick={() => shift(-1)}><ArrowUp size={14} />上移</button>
        <button disabled={index >= group.length - 1} onClick={() => shift(1)}><ArrowDown size={14} />下移</button>
        {!(node.kind === 'space' && node.item.id === 1) && (
          <button className="text-[var(--danger)]" onClick={() => remove(node)}><Trash2 size={14} />删除{label}</button>
        )}
      </ContextMenu>
    );
  }

  const openMenu = (node: TreeNode, x: number, y: number) => setMenu({ node, x, y });

  function renderFolders(space: Space, group: Folder[], depth: number, hint: Drop | null): React.ReactNode {
    return group.map(folder => {
      const node: TreeNode = { kind: 'folder', item: folder, space, depth };
      const key = nodeKey(node);
      const children = depth < MAX_FOLDER_DEPTH ? childrenOf(space.id, folder.id) : [];
      const open = !collapsed.has(key);
      return (
        <div key={key}>
          <SidebarRow node={node} hint={hint} onMenu={openMenu} count={counts.get(key) ?? 0}
            active={selectedFolderId === folder.id} onSelect={() => setSelectedFolderId(folder.id)}
            expanded={open} onToggle={children.length ? () => toggle(key) : undefined} />
          {open && children.length > 0 && renderFolders(space, children, depth + 1, hint)}
        </div>
      );
    });
  }

  return (
    <>
      <Section title="空间" add={() => edit({ kind: 'space' })} />
      <SidebarDrag folders={folders} onDrop={applyDrop}>
        {hint => spaces.map(space => {
          const node: TreeNode = { kind: 'space', item: space };
          const key = nodeKey(node);
          const open = !collapsed.has(key);
          const showFolders = !collapsed.has('folders-' + space.id);
          const showTags = !collapsed.has('tags-' + space.id);
          return (
            <div key={key} className="pb-1">
              <SidebarRow node={node} hint={hint} onMenu={openMenu} count={counts.get(key) ?? 0}
                active={selectedSpaceId === space.id && selectedFolderId === null && selectedTagId === null}
                onSelect={() => setSelectedSpaceId(space.id)} expanded={open} onToggle={() => toggle(key)} />
              {open && <>
                <Section title="文件夹" expanded={showFolders} toggle={() => toggle('folders-' + space.id)}
                  add={() => edit({ kind: 'folder', space, parentId: null })} />
                {showFolders && renderFolders(space, childrenOf(space.id, null), 1, hint)}
                <Section title="标签" expanded={showTags} toggle={() => toggle('tags-' + space.id)}
                  add={() => edit({ kind: 'tag', space })} />
                {showTags && tags.filter(tag => tag.space_id === space.id).map(tag => (
                  <SidebarRow key={tag.id} node={{ kind: 'tag', item: tag, space }} hint={hint} onMenu={openMenu}
                    active={selectedTagId === tag.id} onSelect={() => setSelectedTagId(tag.id)} count={tagCounts && (tagCounts.get(tag.id) ?? 0)} />
                ))}
              </>}
            </div>
          );
        })}
      </SidebarDrag>
      {menu && renderMenu(menu)}
      {dialog && (
        <SidebarDialog dialog={dialog} folders={folders} onClose={() => setDialog(null)} onMove={move}
          onSaved={async () => {
            if (dialog.kind === 'folder') reveal(dialog.space.id, dialog.parentId);
            if (dialog.kind === 'tag') reveal(dialog.space.id, null, 'tags');
            setDialog(null);
            await refreshAll();
          }} />
      )}
    </>
  );
}
