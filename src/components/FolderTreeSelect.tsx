import { lazy, Suspense, useId, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { Check, ChevronDown, ChevronRight, Folder as FolderIcon, FolderMinus } from 'lucide-react';
import { folderPath, indexFolderChildren, MAX_FOLDER_DEPTH } from '@/lib/spaces';
import type { Folder } from '@/types';

const DynamicIcon = lazy(() => import('./LucideIconPicker').then(m => ({ default: m.DynamicLucideIcon })));

function Icon({ folder }: { folder?: Folder }) {
  if (!folder) return <FolderMinus size={15} className="shrink-0" />;
  return (
    <Suspense fallback={<FolderIcon size={15} className="shrink-0" />}>
      <DynamicIcon name={folder.icon} size={15} className="shrink-0" />
    </Suspense>
  );
}

type Row = { folder?: Folder; id: number | null; name: string; depth: number; expanded?: boolean };

export function FolderTreeSelect({ folders, spaceId, value, en, onChange, inline }: {
  folders: Folder[];
  spaceId: number;
  value: number | null;
  en: boolean;
  inline?: {
    rootLabel: string;
    rootIcon: React.ReactNode;
    currentId: number | null;
    disabled: boolean;
  };
  onChange: (id: number | null) => void;
}) {
  const treeId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [popupOpen, setOpen] = useState(false);
  const open = !!inline || popupOpen;
  const [collapsed, setCollapsed] = useState(new Set<number>());
  const [active, setActive] = useState(value);
  const childrenOf = useMemo(() => indexFolderChildren(folders), [folders]);
  const selected = folders.find(f => f.space_id === spaceId && f.id === value);
  const empty = inline?.rootLabel ?? (en ? 'Uncategorized' : '未分类');
  const label = en ? 'Folder' : '文件夹';
  const path = selected ? folderPath(folders, selected.id) : empty;
  const rows: Row[] = [{ id: null, name: empty, depth: 1 }];

  function append(parent: number | null, depth: number) {
    for (const folder of childrenOf(spaceId, parent)) {
      const hasChildren = depth < MAX_FOLDER_DEPTH && childrenOf(spaceId, folder.id).length > 0;
      const expanded = hasChildren ? !collapsed.has(folder.id) : undefined;
      rows.push({ folder, id: folder.id, name: folder.name, depth, expanded });
      if (expanded) append(folder.id, depth + 1);
    }
  }
  if (open) append(null, 1);

  function show() {
    setCollapsed(new Set());
    setActive(selected?.id ?? null);
    setOpen(true);
  }

  function toggle(id: number) {
    if (inline?.disabled) return;
    const next = new Set(collapsed);
    if (next.has(id)) next.delete(id);
    else next.add(id);
    setCollapsed(next);
    setActive(id);
  }

  function choose(id: number | null) {
    if (inline?.disabled) return;
    if (inline) setActive(id);
    else setOpen(false);
    onChange(id);
  }

  // Both dialogs scroll. Render outside their clipping regions and open toward available space.
  useLayoutEffect(() => {
    if (!popupOpen) return;
    const rect = trigger.current!.getBoundingClientRect();
    const panel = menu.current!;
    const below = window.innerHeight - rect.bottom;
    const above = below < 280 && rect.top > below;
    panel.style.left = rect.left + 'px';
    panel.style.width = rect.width + 'px';
    panel.style.maxHeight = Math.min(272, (above ? rect.top : below) - 14) + 'px';
    if (above) panel.style.bottom = window.innerHeight - rect.top + 6 + 'px';
    else panel.style.top = rect.bottom + 6 + 'px';

    function dismiss(event: Event) {
      const target = event.target;
      if (target instanceof Node && (panel.contains(target) || trigger.current?.contains(target))) return;
      setOpen(false);
    }
    document.addEventListener('pointerdown', dismiss, true);
    document.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    return () => {
      document.removeEventListener('pointerdown', dismiss, true);
      document.removeEventListener('scroll', dismiss, true);
      window.removeEventListener('resize', dismiss);
    };
  }, [popupOpen]);

  const activeIndex = Math.max(0, rows.findIndex(row => row.id === active));
  const activeId = treeId + '-' + (rows[activeIndex].id ?? 'none');
  useLayoutEffect(() => {
    if (open) document.getElementById(activeId)?.scrollIntoView({ block: 'nearest' });
  }, [open, activeId]);

  function onKeyDown(e: React.KeyboardEvent<HTMLElement>) {
    if (!open) {
      if (e.key === 'ArrowDown' || e.key === 'ArrowUp') { e.preventDefault(); show(); }
      return;
    }
    const row = rows[activeIndex];
    switch (e.key) {
      case 'Escape':
        if (inline) return;
        setOpen(false);
        break;
      case 'Enter': case ' ': choose(row.id); break;
      case 'Home': setActive(null); break;
      case 'End': setActive(rows[rows.length - 1].id); break;
      case 'ArrowUp': setActive(rows[Math.max(0, activeIndex - 1)].id); break;
      case 'ArrowDown': setActive(rows[Math.min(rows.length - 1, activeIndex + 1)].id); break;
      case 'ArrowRight':
        if (row.expanded === false) toggle(row.id!);
        else if (row.expanded) setActive(rows[activeIndex + 1].id);
        break;
      case 'ArrowLeft':
        if (row.expanded) toggle(row.id!);
        else if (row.folder?.parent_id != null) setActive(row.folder.parent_id);
        break;
      default: return;
    }
    e.preventDefault();
    e.stopPropagation();
  }

  const items = open && rows.map(({ folder, id, name, depth, expanded }, index) => (
    <div key={id ?? 'none'} id={treeId + '-' + (id ?? 'none')} role="treeitem" aria-level={depth}
      aria-expanded={expanded} aria-selected={id === value} aria-label={name} title={name}
      onClick={() => choose(id)} style={{ paddingLeft: (depth - 1) * 16 }}
      className={`flex ${inline ? 'h-9' : 'h-8'} cursor-pointer items-center gap-1.5 rounded-lg pr-2 hover:bg-[var(--mint-dim)]
        ${index === activeIndex ? 'group-focus/tree:ring-1 group-focus/tree:ring-inset group-focus/tree:ring-[var(--mint)]' : ''}
        ${(inline ? id === value : index === activeIndex) ? 'bg-[var(--mint-dim)]' : ''}
        ${id === value ? 'text-[var(--mint)]' : ''}`}>
      {expanded !== undefined ? (
        <button type="button" tabIndex={-1} aria-label={(en ? expanded ? 'Collapse ' : 'Expand ' : expanded ? '收起' : '展开') + name}
          onClick={e => { e.stopPropagation(); toggle(id!); }}
          className="flex h-full w-5 shrink-0 items-center justify-center text-[var(--moon-dim)] hover:text-[var(--mint)]">
          <ChevronRight size={14} className={`transition-transform ${expanded ? 'rotate-90' : ''}`} />
        </button>
      ) : <span className="w-5 shrink-0" />}
      {inline && !folder ? inline.rootIcon : <Icon folder={folder} />}
      <span className="flex-1 truncate">{name}</span>
      {inline && id === inline.currentId && (
        <span className="shrink-0 text-xs text-[var(--moon-dim)]">当前位置</span>
      )}
      {id === value && <Check size={14} className="shrink-0" />}
    </div>
  ));

  if (inline) {
    return (
      <div id={treeId} role="tree" aria-label={label} aria-activedescendant={activeId}
        tabIndex={inline.disabled ? -1 : 0} aria-disabled={inline.disabled} onKeyDown={onKeyDown}
        onMouseDown={e => { e.preventDefault(); e.currentTarget.focus({ preventScroll: true }); }}
        className="group/tree max-h-[50vh] overflow-y-auto overscroll-contain text-[13px] outline-none">
        {items}
      </div>
    );
  }

  return (
    <div className="min-w-0 text-xs text-[var(--moon-faint)]">
      <label htmlFor={treeId + '-button'}>{label}</label>
      <button id={treeId + '-button'} type="button" ref={trigger} role="combobox" aria-haspopup="tree"
        aria-expanded={open} aria-controls={open ? treeId : undefined} aria-activedescendant={open ? activeId : undefined}
        title={path} onClick={() => open ? setOpen(false) : show()} onKeyDown={onKeyDown} onBlur={() => setOpen(false)}
        className="rune-input mt-1 flex w-full items-center gap-2 px-3 py-2.5 text-left text-sm">
        <Icon folder={selected} />
        <span className="min-w-0 flex-1 truncate" dir="rtl"><bdi dir="auto">{path}</bdi></span>
        <ChevronDown size={15} className={`shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
      </button>
      {open && createPortal(
        <div id={treeId} role="tree" aria-label={label} ref={menu} onMouseDown={e => e.preventDefault()}
          className="fixed z-[150] overflow-y-auto overscroll-contain rounded-xl border border-[var(--glass-border)] bg-[var(--void-light)] p-1 text-sm text-[var(--moon)] shadow-2xl">
          {items}
        </div>, document.body
      )}
    </div>
  );
}
