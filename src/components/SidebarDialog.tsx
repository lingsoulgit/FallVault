import { lazy, Suspense, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { X } from 'lucide-react';
import { FolderTreeSelect } from './FolderTreeSelect';
import { SpaceIcon } from '@/components/SpaceBadge';
import { createFolder, createSpace, createTag, updateFolder, updateSpace, updateTag } from '@/lib/db';
import { canMoveFolder, folderPath } from '@/lib/spaces';
import type { Folder, Space, Tag } from '@/types';

export type TreeDialog =
  | { kind: 'space'; item?: Space }
  | { kind: 'folder'; item?: Folder; space: Space; parentId: number | null }
  | { kind: 'tag'; item?: Tag; space: Space }
  | { kind: 'move'; item: Folder; space: Space };

const LucideIconPicker = lazy(() => import('@/components/LucideIconPicker').then((module) => ({ default: module.LucideIconPicker })));
const COLORS = ['#7DD3C0', '#9B8DB5', '#C0C8D8', '#D4B070', '#D47070', '#7DB8D3'];

function ColorOptions({ value, onChange }: { value: string; onChange: (color: string) => void }) {
  const isCustomColor = !COLORS.some((color) => color.toLowerCase() === value.toLowerCase());

  return (
    <div className="flex gap-3 flex-wrap px-0.5">
      {COLORS.map((color) => (
        <button
          key={color}
          type="button"
          onClick={() => onChange(color)}
          aria-label={`选择颜色 ${color}`}
          aria-pressed={value.toLowerCase() === color.toLowerCase()}
          className="w-5 h-5 rounded-full transition-all"
          style={{
            background: color,
            boxShadow: value.toLowerCase() === color.toLowerCase() ? `0 0 0 2px var(--void), 0 0 0 4px ${color}` : 'none',
          }}
        />
      ))}
      <label
        className="relative w-5 h-5 rounded-full flex items-center justify-center cursor-pointer transition-all focus-within:ring-2 focus-within:ring-[var(--mint)]"
        style={{
          background: 'conic-gradient(from 0deg, #D47070, #D4B070, #7DD3C0, #7DB8D3, #9B8DB5, #D47070)',
          boxShadow: isCustomColor ? `0 0 0 2px var(--void), 0 0 0 4px ${value}` : 'none',
        }}
        title="更多颜色"
      >
        <span
          className="w-2.5 h-2.5 rounded-full border border-[rgba(255,255,255,0.7)] pointer-events-none"
          style={{ background: value }}
        />
        <input
          type="color"
          value={value}
          onChange={(event) => onChange(event.target.value)}
          aria-label="选择自定义颜色"
          className="absolute inset-0 w-full h-full opacity-0 cursor-pointer"
        />
      </label>
    </div>
  );
}

export function SidebarDialog({ dialog, folders, onClose, onSaved, onMove }: {
  dialog: TreeDialog;
  folders: Folder[];
  onClose: () => void;
  onSaved: () => Promise<void>;
  onMove: (folder: Folder, parentId: number | null) => Promise<void>;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  const [name, setName] = useState(dialog.item?.name ?? '');
  const [icon, setIcon] = useState(dialog.kind === 'space' ? dialog.item?.icon ?? 'Layers'
    : dialog.kind === 'folder' ? dialog.item?.icon ?? 'Folder' : '');
  const [color, setColor] = useState((dialog.kind === 'space' || dialog.kind === 'tag') && dialog.item?.color || COLORS[0]);
  const [targetId, setTargetId] = useState(dialog.kind === 'move' ? dialog.item.parent_id : null);
  const destinations = useMemo(() => dialog.kind === 'move'
    ? folders.filter(folder => folder.space_id === dialog.space.id
      && (folder.id === dialog.item.parent_id || canMoveFolder(folders, dialog.item.id, folder.id)))
    : [], [dialog, folders]);
  const canSubmit = dialog.kind === 'move'
    ? targetId !== dialog.item.parent_id && (targetId === null || destinations.some(folder => folder.id === targetId))
    : !!name.trim();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const label = { space: '空间', folder: '文件夹', tag: '标签', move: '文件夹' }[dialog.kind];
  const title = dialog.kind === 'move' ? '移动文件夹' : (dialog.item ? '编辑' : '新建') + label;

  useEffect(() => {
    const modal = ref.current!;
    modal.showModal();
    return () => modal.close();
  }, []);

  async function submit() {
    const value = name.trim();
    if (pending || !canSubmit) return;
    setPending(true);
    setError('');
    try {
      switch (dialog.kind) {
        case 'space':
          if (dialog.item) await updateSpace(dialog.item.id, value, icon, color);
          else await createSpace(value, icon, color);
          break;
        case 'folder':
          if (dialog.item) await updateFolder(dialog.item.id, value, icon);
          else await createFolder(value, icon, dialog.parentId, dialog.space.id);
          break;
        case 'tag':
          if (dialog.item) await updateTag(dialog.item.id, value, color);
          else await createTag(value, color, dialog.space.id);
          break;
        case 'move':
          await onMove(dialog.item, targetId);
          break;
      }
      await onSaved();
    } catch (reason) {
      setPending(false);
      setError(/unique/i.test(String(reason)) ? label + '名称已存在' : title + '失败，请重试');
    }
  }

  const location = dialog.kind === 'space' ? '' : [
    dialog.space.name,
    dialog.kind === 'folder' && dialog.parentId !== null && folderPath(folders, dialog.parentId),
    dialog.kind === 'move' && folderPath(folders, dialog.item.id),
  ].filter(Boolean).join(' / ');

  return createPortal(
    <dialog ref={ref} aria-labelledby="sidebar-title" onCancel={e => { e.preventDefault(); if (!pending) onClose(); }}
      className="rune-panel m-auto max-h-[90vh] w-[360px] p-5 text-[var(--moon)] backdrop:bg-black/60 backdrop:backdrop-blur-sm">
      <div className="mb-4 flex items-start gap-3">
        {dialog.kind === 'space' && <SpaceIcon space={{ icon, color }} size={22} />}
        <div className="min-w-0 flex-1">
          <h3 id="sidebar-title" className="text-base font-semibold">{title}</h3>
          {location && <p className="mt-1 truncate text-xs text-[var(--moon-dim)]" title={location}>{location}</p>}
        </div>
        <button disabled={pending} onClick={onClose} aria-label="关闭" className="p-1 text-[var(--moon-dim)] hover:text-[var(--moon)]"><X size={16} /></button>
      </div>
      <form onSubmit={e => { e.preventDefault(); void submit(); }}>
        <fieldset disabled={pending} className="min-w-0 space-y-5">
          {dialog.kind === 'move' ? (
            <FolderTreeSelect folders={destinations} spaceId={dialog.space.id} value={targetId} en={false}
              inline={{
                rootLabel: '空间根目录',
                rootIcon: <SpaceIcon space={dialog.space} />,
                currentId: dialog.item.parent_id,
                disabled: pending,
              }}
              onChange={id => { setTargetId(id); setError(''); }}
            />
          ) : (
            <>
              <input autoFocus value={name} onChange={e => { setName(e.target.value); setError(''); }}
                placeholder={label + '名称'} aria-label={label + '名称'} className="rune-input w-full px-3 py-2 text-sm" />
              {dialog.kind !== 'tag' && (
                <Suspense fallback={<div className="h-56" />}>
                  <LucideIconPicker kind={dialog.kind} value={icon} onChange={setIcon} />
                </Suspense>
              )}
              {dialog.kind !== 'folder' && <ColorOptions value={color} onChange={setColor} />}
            </>
          )}
          <div className="flex items-center justify-end gap-2">
            <button type="button" className="rune-btn shrink-0 px-4 py-2 text-sm" onClick={onClose}>取消</button>
            <button type="submit" disabled={!canSubmit} className="rune-btn rune-btn-primary shrink-0 px-4 py-2 text-sm disabled:opacity-40">
              {dialog.kind === 'move' ? '确认移动' : '保存'}
            </button>
          </div>
        </fieldset>
      </form>
      {error && <p role="alert" className="mt-3 text-xs text-[var(--danger)]">{error}</p>}
    </dialog>,
    document.body,
  );
}
