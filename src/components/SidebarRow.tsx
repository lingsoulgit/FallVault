import { lazy, Suspense, useState } from 'react';
import { DragDropProvider, DragOverlay, useDraggable, useDroppable } from '@dnd-kit/react';
import type { DragEndEvent } from '@dnd-kit/react';
import { ChevronRight, Folder as FolderIcon, GripVertical, MoreHorizontal } from 'lucide-react';
import { SpaceIcon } from '@/components/SpaceBadge';
import { canMoveFolder } from '@/lib/spaces';
import { useAppStore } from '@/stores/appStore';
import type { Folder, Space, Tag } from '@/types';

const DynamicLucideIcon = lazy(() => import('@/components/LucideIconPicker').then((module) => ({ default: module.DynamicLucideIcon })));
const ENTRY_TYPE = 'application/x-fallvault-entry';

export type TreeNode =
  | { kind: 'space'; item: Space }
  | { kind: 'folder'; item: Folder; space: Space; depth: number }
  | { kind: 'tag'; item: Tag; space: Space };

export type Placement = 'before' | 'after' | 'inside';
export type Drop = { source: TreeNode; target: TreeNode; placement: Placement };

export function nodeKey(node: TreeNode) {
  return node.kind + '-' + node.item.id;
}

function resolveDrop(operation: DragEndEvent['operation'], folders: Folder[]): Drop | null {
  const source: TreeNode | undefined = operation.source?.data.node;
  const target: TreeNode | undefined = operation.target?.data.node;
  const rect = operation.target?.element?.getBoundingClientRect();
  if (!source || !target || !rect || nodeKey(source) === nodeKey(target)) return null;
  const { x, y } = operation.position.current;
  if (x < rect.left || x > rect.right || y < rect.top || y > rect.bottom) return null;
  const fraction = (y - rect.top) / rect.height;
  let placement: Placement = fraction < 0.5 ? 'before' : 'after';
  if (source.kind === 'folder') {
    if (target.kind === 'tag') return null;
    if (target.kind === 'space') {
      if (target.item.id !== source.space.id) return null;
      placement = 'inside';
    } else if (target.space.id !== source.space.id) return null;
    else if (fraction > 0.25 && fraction < 0.75) placement = 'inside';
    const parent = target.kind === 'space' ? null : placement === 'inside' ? target.item.id : target.item.parent_id;
    if (placement === 'inside' && source.item.parent_id === parent) return null;
    if (!canMoveFolder(folders, source.item.id, parent)) return null;
  } else if (source.kind !== target.kind ||
    (source.kind === 'tag' && target.kind === 'tag' && source.space.id !== target.space.id)) {
    return null;
  }
  return { source, target, placement };
}

function NodeIcon({ node }: { node: TreeNode }) {
  switch (node.kind) {
    case 'space': return <SpaceIcon space={node.item} />;
    case 'tag': return <span className="mx-0.5 h-2.5 w-2.5 shrink-0 rounded-full" style={{ background: node.item.color }} />;
    case 'folder': return (
      <Suspense fallback={<FolderIcon size={15} />}>
        <DynamicLucideIcon name={node.item.icon} size={15} className="shrink-0" />
      </Suspense>
    );
  }
}

export function SidebarDrag({ folders, onDrop, children }: {
  folders: Folder[];
  onDrop: (drop: Drop) => void;
  children: (hint: Drop | null) => React.ReactNode;
}) {
  const [hint, setHint] = useState<Drop | null>(null);
  const preview = ({ operation }: Pick<DragEndEvent, 'operation'>) => {
    const drop = resolveDrop(operation, folders);
    setHint(prev => prev && drop && nodeKey(prev.target) === nodeKey(drop.target) &&
      prev.placement === drop.placement ? prev : drop);
  };
  return (
    <DragDropProvider onDragMove={preview} onDragOver={preview} onDragEnd={event => {
      setHint(null);
      const drop = !event.canceled && resolveDrop(event.operation, folders);
      if (drop) onDrop(drop);
    }}>
      {children(hint)}
      <DragOverlay dropAnimation={null}>
        {source => {
          const node: TreeNode = source.data.node;
          return (
            <div className="rune-panel pointer-events-none flex max-w-[190px] items-center gap-2 px-3 py-2 text-[13px] shadow-xl">
              <NodeIcon node={node} /><span className="truncate">{node.item.name}</span>
            </div>
          );
        }}
      </DragOverlay>
    </DragDropProvider>
  );
}

export function SidebarRow({ node, active, count, expanded, onToggle, onSelect, onMenu, hint }: {
  node: TreeNode;
  active: boolean;
  count?: number;
  expanded?: boolean;
  onToggle?: () => void;
  onSelect: () => void;
  onMenu: (node: TreeNode, x: number, y: number) => void;
  hint: Drop | null;
}) {
  const id = nodeKey(node);
  const drag = useDraggable({ id, data: { node } });
  const drop = useDroppable({ id, data: { node } });
  const [entryOver, setEntryOver] = useState(false);
  const placement = hint && nodeKey(hint.target) === id ? hint.placement : null;
  const inside = entryOver || placement === 'inside';
  const label = node.item.name;
  const indent = node.kind === 'space' ? 0 : node.kind === 'tag' ? 12 : node.depth * 12;
  const openMenu = (e: React.MouseEvent) => {
    e.preventDefault();
    const rect = e.currentTarget.getBoundingClientRect();
    onMenu(node, e.clientX || rect.left, e.clientY || rect.bottom);
  };

  function acceptsEntry(e: React.DragEvent) {
    return node.kind !== 'tag' && e.dataTransfer.types.includes(ENTRY_TYPE);
  }

  function dropEntries(e: React.DragEvent) {
    setEntryOver(false);
    if (node.kind === 'tag' || !acceptsEntry(e)) return;
    e.preventDefault();
    e.stopPropagation();
    let ids: unknown;
    try { ids = JSON.parse(e.dataTransfer.getData(ENTRY_TYPE)); } catch { return; }
    if (!Array.isArray(ids) || !ids.length || !ids.every(id => Number.isSafeInteger(id) && id > 0)) return;
    const spaceId = node.kind === 'space' ? node.item.id : node.space.id;
    useAppStore.getState().openMoveEntries([...new Set(ids)], spaceId, node.kind === 'folder' ? node.item.id : null);
  }

  return (
    <div ref={drop.ref} onContextMenu={openMenu}
      onDragOver={e => {
        if (!acceptsEntry(e)) return;
        e.preventDefault();
        e.dataTransfer.dropEffect = 'move';
        setEntryOver(true);
      }}
      onDragLeave={e => { if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setEntryOver(false); }}
      onDrop={dropEntries}
      style={{ marginLeft: indent }}
      className={`group relative rounded-xl transition-colors ${inside ? 'bg-[var(--mint-dim)] ring-1 ring-inset ring-[var(--mint)]' : ''}
        ${active ? 'bg-[rgba(210,210,220,0.1)] text-[var(--mint)]' : 'text-[var(--moon-dim)] hover:bg-[rgba(192,200,216,0.05)] hover:text-[var(--moon)]'}`}>
      {placement && !inside && <div className={`absolute inset-x-2 h-0.5 rounded-full bg-[var(--mint)] ${placement === 'before' ? 'top-0' : 'bottom-0'}`} />}
      <div ref={drag.ref} className={`flex items-center pr-1 ${drag.isDragging ? 'opacity-40' : ''}`}>
        <button ref={drag.handleRef} aria-label={'拖动 ' + label} title="拖动排序"
          className="flex h-8 w-4 shrink-0 cursor-grab touch-none items-center justify-center text-[var(--moon-faint)] opacity-0 group-hover:opacity-100 focus:opacity-100">
          <GripVertical size={12} />
        </button>
        {onToggle ? (
          <button onClick={onToggle} aria-expanded={expanded} aria-label={(expanded ? '收起 ' : '展开 ') + label}
            className="flex h-8 w-5 shrink-0 items-center justify-center text-[var(--moon-faint)] hover:text-[var(--mint)]">
            <ChevronRight size={13} className={`transition-transform ${expanded ? 'rotate-90' : ''}`} />
          </button>
        ) : <span className="w-5 shrink-0" />}
        <button onClick={onSelect} aria-current={active || undefined} title={label}
          className={`flex min-w-0 flex-1 items-center gap-2 text-left ${node.kind === 'space' ? 'h-9 text-[13px] font-semibold' : 'h-8 text-xs font-medium'}`}>
          <NodeIcon node={node} />
          <span className="flex-1 truncate">{label}</span>
          {count !== undefined && <span className="text-[10px] tabular-nums opacity-70">{count}</span>}
        </button>
        <button aria-label={label + ' 更多操作'} onClick={openMenu}
          className="ml-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md text-[var(--moon-faint)] opacity-0 hover:bg-[var(--mint-dim)] hover:text-[var(--mint)] group-hover:opacity-100 focus:opacity-100">
          <MoreHorizontal size={14} />
        </button>
      </div>
    </div>
  );
}
